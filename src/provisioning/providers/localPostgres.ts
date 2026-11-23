import pg from "pg";
import { createHmac } from "node:crypto";
import type { DatabaseProvider, EnsureDatabaseInput, EnsuredDatabase } from "./types";
import { adoptionSql, findForeignOwned, findUnsupportedObjects, listExtensions, ownershipCounts, type AdoptionReport } from "./legacyAdoption";

/**
 * Creates real, separate databases on one PostgreSQL server, and gives EACH tenant database its own
 * restricted login role. Two different kinds of connection exist and must never be mixed:
 *
 *  - the PROVISIONER connection (adminUrl): can create databases and roles. Used only in this file,
 *    only while creating, adopting or dropping a tenant database. Never used to serve a website.
 *  - the TENANT connection (the string returned and stored encrypted): a role that owns exactly one
 *    database. It is NOT a superuser, cannot create roles or databases, and CONNECT on its database
 *    is revoked from everyone else, so it cannot open any other tenant's database or the control database.
 *
 * Used with `local-postgres` (development) and `self-hosted-postgres` (your own VPS).
 */
export class RolePostgresProvider implements DatabaseProvider {
  constructor(
    private readonly adminUrl: string,
    /** Used to derive each role's password (HMAC), so concurrent or repeated provisioning always agrees. */
    private readonly credentialSecret: string,
    readonly name: string = "local-postgres",
  ) {
    if (!credentialSecret) throw new Error("a credential secret is required");
  }

  static databaseNameFor(tenantId: string, slug: string): string {
    // Derived only from server-side values, so the name is deterministic and safe to quote.
    return `tenant_${slug.replace(/-/g, "_")}_${tenantId.replace(/-/g, "").slice(0, 8)}`;
  }
  /** One role per database, derived from the database name (max 63 chars; database names are at most 57). */
  static roleNameFor(databaseName: string): string { return `${databaseName}_u`; }

  private passwordFor(databaseName: string): string {
    return createHmac("sha256", this.credentialSecret).update(`tenant-db-role:${databaseName}`).digest("base64url");
  }

  private tenantUrl(databaseName: string): string {
    const u = new URL(this.adminUrl);
    u.username = RolePostgresProvider.roleNameFor(databaseName);
    u.password = this.passwordFor(databaseName);
    u.pathname = `/${databaseName}`;
    return u.toString();
  }
  private adminUrlFor(databaseName: string): string {
    const u = new URL(this.adminUrl);
    u.pathname = `/${databaseName}`;
    return u.toString();
  }

  private static assertSafe(databaseName: string): void {
    if (!/^tenant_[a-z0-9_]{1,56}$/.test(databaseName)) throw new Error("unsafe database name");
  }

  /** Creates the role if missing and (re)sets its derived password. Safe to repeat. */
  private async ensureRole(admin: pg.Client, databaseName: string): Promise<string> {
    const role = RolePostgresProvider.roleNameFor(databaseName);
    const password = this.passwordFor(databaseName); // base64url: only [A-Za-z0-9_-], safe inside a SQL literal
    const exists = await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
    if (!exists.rowCount) {
      try {
        await admin.query(
          `CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 25 PASSWORD '${password}'`
        );
      } catch (err) {
        if ((err as { code?: string }).code !== "42710") throw err; // duplicate_object: a parallel retry created it
      }
    }
    // Always re-assert the restrictions and password, so a role created by hand or by an older version is corrected.
    await admin.query(
      `ALTER ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 25 PASSWORD '${password}'`
    );
    await admin.query(`ALTER ROLE "${role}" SET idle_in_transaction_session_timeout = '60s'`);
    return role;
  }

  async ensureDatabase({ tenantId, slug }: EnsureDatabaseInput): Promise<EnsuredDatabase> {
    const databaseName = RolePostgresProvider.databaseNameFor(tenantId, slug);
    RolePostgresProvider.assertSafe(databaseName);
    const admin = new pg.Client({ connectionString: this.adminUrl });
    await admin.connect();
    try {
      // Serialise concurrent retries for the same tenant (released automatically when the connection closes).
      await admin.query("SELECT pg_advisory_lock(hashtext($1))", [`provision:${databaseName}`]);
      const role = await this.ensureRole(admin, databaseName);
      const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [databaseName]);
      if (!exists.rowCount) {
        await admin.query(`CREATE DATABASE "${databaseName}" OWNER "${role}"`);
      } else {
        await admin.query(`ALTER DATABASE "${databaseName}" OWNER TO "${role}"`);
      }
      await admin.query(`REVOKE ALL ON DATABASE "${databaseName}" FROM PUBLIC`);
      await admin.query(`GRANT CONNECT ON DATABASE "${databaseName}" TO "${role}"`);
    } finally {
      await admin.end();
    }
    return { databaseName, connectionString: this.tenantUrl(databaseName) };
  }

  /**
   * For a database created by an older version (owned by the shared superuser): create its role, hand over
   * ownership of everything inside it, revoke everyone else's access. Nothing is dropped or rewritten.
   * Returns the new restricted connection string. Safe to repeat.
   */
  async isolateExistingDatabase(databaseName: string): Promise<EnsuredDatabase & { report?: AdoptionReport }> {
    RolePostgresProvider.assertSafe(databaseName);
    const admin = new pg.Client({ connectionString: this.adminUrl });
    await admin.connect();
    let role: string;
    try {
      await admin.query("SELECT pg_advisory_lock(hashtext($1))", [`provision:${databaseName}`]);
      const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [databaseName]);
      if (!exists.rowCount) throw new Error("database does not exist");
      role = await this.ensureRole(admin, databaseName);
      await admin.query(`ALTER DATABASE "${databaseName}" OWNER TO "${role}"`);
      await admin.query(`REVOKE ALL ON DATABASE "${databaseName}" FROM PUBLIC`);
      await admin.query(`GRANT CONNECT ON DATABASE "${databaseName}" TO "${role}"`);
    } finally {
      await admin.end();
    }
    // Inspect, hand over and verify the objects inside the database (connect to that database as the provisioner).
    const inner = new pg.Client({ connectionString: this.adminUrlFor(databaseName) });
    await inner.connect();
    let report: AdoptionReport;
    try {
      const blockers = await findUnsupportedObjects(inner);
      if (blockers.length) {
        throw new Error(`unsupported objects need a manual migration: ${blockers.map((b) => `${b.kind} ${b.name}`).join(", ").slice(0, 300)}`);
      }
      const before = await ownershipCounts(inner, role);
      await inner.query(adoptionSql(role));
      const left = await findForeignOwned(inner, role);
      if (left.length) throw new Error(`could not take over: ${left.map((b) => `${b.kind} ${b.name}`).join(", ").slice(0, 300)}`);
      report = { adopted: before, extensions: await listExtensions(inner) };
    } finally {
      await inner.end();
    }
    return { databaseName, connectionString: this.tenantUrl(databaseName), report };
  }

  async dropDatabase(databaseName: string): Promise<void> {
    RolePostgresProvider.assertSafe(databaseName);
    const admin = new pg.Client({ connectionString: this.adminUrl });
    await admin.connect();
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
      await admin.query(`DROP ROLE IF EXISTS "${RolePostgresProvider.roleNameFor(databaseName)}"`);
    } finally {
      await admin.end();
    }
  }
}

/** Kept under the old name so existing imports keep working. */
export class LocalPostgresProvider extends RolePostgresProvider {
  constructor(adminUrl: string, credentialSecret: string) { super(adminUrl, credentialSecret, "local-postgres"); }
  static databaseNameFor = RolePostgresProvider.databaseNameFor;
}
export class SelfHostedPostgresProvider extends RolePostgresProvider {
  constructor(adminUrl: string, credentialSecret: string) { super(adminUrl, credentialSecret, "self-hosted-postgres"); }
}

/**
 * Keeps the CONTROL database away from tenant roles: removes the default "anyone may connect" right and grants it
 * only to the application's own login. Touches only that one database. Safe to repeat.
 */
export async function protectControlDatabase(adminUrl: string, controlUrl: string): Promise<void> {
  const c = new URL(controlUrl);
  const dbName = decodeURIComponent(c.pathname.replace(/^\//, ""));
  const appRole = decodeURIComponent(c.username);
  if (!/^[A-Za-z0-9_]{1,63}$/.test(dbName) || !/^[A-Za-z0-9_]{1,63}$/.test(appRole)) return; // unusual names: leave to the operator
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`GRANT CONNECT ON DATABASE "${dbName}" TO "${appRole}"`);
    await admin.query(`REVOKE CONNECT ON DATABASE "${dbName}" FROM PUBLIC`);
  } finally { await admin.end(); }
}
