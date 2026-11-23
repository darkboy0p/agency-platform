import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { ADMIN_URL, createTestWorld } from "./helpers";
import { provisionTenant } from "../src/provisioning/provisionTenant";
import { TenantConnectionManager } from "../src/tenancy/connectionManager";
import { decryptSecret, encryptSecret } from "../src/crypto/secrets";
import { protectControlDatabase, RolePostgresProvider } from "../src/provisioning/providers/localPostgres";
import { isolateExistingTenants, roleInConnectionString, usesOwnRole, verifyRestrictedConnection } from "../src/provisioning/isolateTenants";
import { loadEnv, ConfigError } from "../src/config/env";

let w: Awaited<ReturnType<typeof createTestWorld>>;
let A: { tenantId: string; databaseName: string }, B: { tenantId: string; databaseName: string };
let connA = "", connB = "", controlUrl = "";

const open = (conn: string) => new pg.Client({ connectionString: conn, connectionTimeoutMillis: 5000 });
async function rejects(conn: string, sql?: string): Promise<string> {
  const c = open(conn);
  try { await c.connect(); if (sql) await c.query(sql); return "ALLOWED"; }
  catch (e) { return (e as { code?: string }).code ?? "ERR"; }
  finally { await c.end().catch(() => {}); }
}
const withDb = (conn: string, db: string) => { const u = new URL(conn); u.pathname = `/${db}`; return u.toString(); };

beforeAll(async () => {
  w = await createTestWorld();
  const u = new URL(ADMIN_URL);
  controlUrl = (await w.control.query("SELECT current_database() AS d")).rows[0].d;
  u.pathname = `/${controlUrl}`; controlUrl = u.toString();
  await protectControlDatabase(ADMIN_URL, controlUrl);
  A = await provisionTenant(w.control, w.provider, w.masterKey, { slug: "iso-a", businessName: "Iso A", packageTier: 3, templateKey: "ecommerce" });
  B = await provisionTenant(w.control, w.provider, w.masterKey, { slug: "iso-b", businessName: "Iso B", packageTier: 3, templateKey: "ecommerce" });
  const conn = async (id: string) => decryptSecret((await w.control.query("SELECT conn_encrypted FROM tenant_databases WHERE tenant_id=$1", [id])).rows[0].conn_encrypted, w.masterKey);
  connA = await conn(A.tenantId); connB = await conn(B.tenantId);
  // private data in each tenant
  for (const [c, tag] of [[connA, "A"], [connB, "B"]] as const) {
    const p = new pg.Pool({ connectionString: c, max: 1 });
    await p.query("INSERT INTO media (kind, filename, content_type, size_bytes, data, created_by) VALUES ('logo', $1, 'image/png', 4, $2, 'test')", [`secret-${tag}.png`, Buffer.from("PNG" + tag)]);
    await p.query("UPDATE shop_courier_config SET api_key_enc = $1 WHERE id = 1", [`enc-key-${tag}`]);
    await p.end();
  }
}, 240_000);
afterAll(async () => { await w.cleanup(); }, 180_000);

describe("each tenant uses its own restricted database login", () => {
  it("is not the superuser, not the provisioner, and has no elevated rights", async () => {
    for (const [conn, t] of [[connA, A], [connB, B]] as const) {
      expect(roleInConnectionString(conn)).toBe(RolePostgresProvider.roleNameFor(t.databaseName));
      expect(roleInConnectionString(conn)).not.toBe(new URL(ADMIN_URL).username);
      expect(await verifyRestrictedConnection(conn)).toEqual({ ok: true });
    }
    expect(roleInConnectionString(connA)).not.toBe(roleInConnectionString(connB));
  });
  it("owns its database and the tables migrations created inside it", async () => {
    const p = new pg.Pool({ connectionString: connA, max: 1 });
    const db = (await p.query("SELECT pg_get_userbyid(datdba) AS o FROM pg_database WHERE datname = current_database()")).rows[0].o;
    const foreign = (await p.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public' AND tableowner <> current_user")).rows[0].n;
    await p.end();
    expect(db).toBe(roleInConnectionString(connA));
    expect(foreign).toBe(0);
  });
  it("records the role in the control database and never logs passwords", async () => {
    const r = (await w.control.query("SELECT db_role, isolated_at FROM tenant_databases WHERE tenant_id=$1", [A.tenantId])).rows[0];
    expect(r.db_role).toBe(roleInConnectionString(connA));
    expect(r.isolated_at).not.toBeNull();
    const pw = decodeURIComponent(new URL(connA).password);
    const logs = JSON.stringify((await w.control.query("SELECT * FROM provisioning_jobs")).rows) + JSON.stringify((await w.control.query("SELECT * FROM audit_log")).rows);
    expect(logs).not.toContain(pw);
    const stored = (await w.control.query("SELECT conn_encrypted FROM tenant_databases WHERE tenant_id=$1", [A.tenantId])).rows[0].conn_encrypted as string;
    expect(stored).not.toContain(pw);
  });
});

describe("one merchant cannot reach another merchant's database", () => {
  it("cannot connect to another tenant's database", async () => {
    expect(await rejects(withDb(connA, B.databaseName))).toBe("42501");
    expect(await rejects(withDb(connB, A.databaseName))).toBe("42501");
  });
  it("cannot connect to the control database (platform data, tenant connection strings, billing)", async () => {
    expect(await rejects(withDb(connA, new URL(controlUrl).pathname.slice(1)))).toBe("42501");
  });
  it("cannot log in as another tenant's role with its own password", async () => {
    const u = new URL(connA); u.username = roleInConnectionString(connB);
    expect(await rejects(u.toString())).toBe("28P01");
  });
  it("cannot read the other tenant's products, customers, orders, files or credentials", async () => {
    // Everything lives inside the other database, which cannot even be opened (above); also check from inside: only own rows.
    const p = new pg.Pool({ connectionString: connA, max: 1 });
    const files = (await p.query("SELECT filename FROM media")).rows.map((r) => r.filename);
    const cred = (await p.query("SELECT api_key_enc FROM shop_courier_config")).rows[0].api_key_enc;
    await p.end();
    expect(files).toEqual(["secret-A.png"]);
    expect(cred).toBe("enc-key-A");
    const pb = new pg.Pool({ connectionString: connB, max: 1 });
    expect((await pb.query("SELECT filename FROM media")).rows.map((r) => r.filename)).toEqual(["secret-B.png"]);
    await pb.end();
  });
  it("cannot use cross-database tricks", async () => {
    expect(await rejects(connA, "SELECT dblink_connect('x')")).toBe("42883");           // dblink not installed
    expect(await rejects(connA, "CREATE EXTENSION dblink")).not.toBe("ALLOWED");          // not a trusted extension, needs superuser
    expect(await rejects(connA, "CREATE EXTENSION postgres_fdw")).not.toBe("ALLOWED");
  });
});

describe("a tenant login cannot escalate", () => {
  const forbidden: [string, string][] = [
    ["create a role", "CREATE ROLE evil LOGIN PASSWORD 'x'"],
    ["create a database", "CREATE DATABASE evil"],
    ["become the superuser", "SET ROLE postgres"],
    ["become another tenant", `SET ROLE "tenant_iso_b_x"`],
    ["read password hashes", "SELECT * FROM pg_authid"],
    ["run a program", "COPY (SELECT 1) TO PROGRAM 'id'"],
    ["read server files", "SELECT pg_read_file('/etc/passwd')"],
    ["write server files", "COPY (SELECT 1) TO '/tmp/pwned'"],
    ["alter another login", "ALTER ROLE postgres PASSWORD 'x'"],
    ["drop another tenant's database", "__DROP_OTHER__"],
    ["change server settings", "ALTER SYSTEM SET log_statement = 'all'"],
    ["lift its own limits", `ALTER ROLE CURRENT_USER SUPERUSER`],
  ];
  for (const [label, sql] of forbidden) {
    it(`cannot ${label}`, async () => {
      const s = sql === "__DROP_OTHER__" ? `DROP DATABASE "${B.databaseName}"` : sql;
      expect(await rejects(connA, s)).not.toBe("ALLOWED");
    });
  }
  it("could not do those things even indirectly: the other tenant's data is intact", async () => {
    const pb = new pg.Pool({ connectionString: connB, max: 1 });
    expect((await pb.query("SELECT count(*)::int AS n FROM media")).rows[0].n).toBe(1);
    await pb.end();
  });
});

describe("the application reaches only the right tenant", () => {
  it("the connection manager serves each tenant id its own database", async () => {
    const m = new TenantConnectionManager(w.control, w.masterKey);
    try {
      const pa = await m.getPool(A.tenantId), pb = await m.getPool(B.tenantId);
      expect((await pa.query("SELECT current_database() AS d")).rows[0].d).toBe(A.databaseName);
      expect((await pb.query("SELECT current_database() AS d")).rows[0].d).toBe(B.databaseName);
      expect((await pa.query("SELECT filename FROM media")).rows[0].filename).toBe("secret-A.png");
      expect((await pa.query("SELECT rolsuper FROM pg_roles WHERE rolname = current_user")).rows[0].rolsuper).toBe(false);
    } finally { await m.closeAll(); }
  });
  it("provisioning is repeatable and keeps working credentials (same derived password)", async () => {
    const again = await provisionTenant(w.control, w.provider, w.masterKey, { slug: "iso-a", businessName: "Iso A", packageTier: 3, templateKey: "ecommerce" });
    expect(again.databaseName).toBe(A.databaseName);
    expect(await verifyRestrictedConnection(connA)).toEqual({ ok: true });
    const ensured = await w.provider.ensureDatabase({ tenantId: A.tenantId, slug: "iso-a" });
    expect(ensured.connectionString).toBe(connA);
  });
});

describe("moving an existing client from the shared superuser to its own login", () => {
  let legacyId = "", legacyDb = "", legacyConn = "";
  beforeAll(async () => {
    // Recreate exactly the old situation: database created and owned by the shared admin login, with data.
    legacyId = (await w.control.query("INSERT INTO tenants (slug, business_name, package_tier, template_key, status) VALUES ('legacy-shop','Legacy',3,'ecommerce','active') RETURNING id")).rows[0].id;
    legacyDb = `tenant_legacy_shop_${legacyId.replace(/-/g, "").slice(0, 8)}`;
    const admin = new pg.Client({ connectionString: ADMIN_URL }); await admin.connect();
    await admin.query(`CREATE DATABASE "${legacyDb}"`); await admin.end();
    legacyConn = withDb(ADMIN_URL, legacyDb);
    const p = new pg.Pool({ connectionString: legacyConn, max: 1 });
    await p.query("CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ DEFAULT now())");
    await p.query("INSERT INTO schema_migrations (name) VALUES ('0001_init.sql')");
    await p.query("CREATE TABLE shop_orders_demo (id SERIAL PRIMARY KEY, note TEXT)");
    await p.query("INSERT INTO shop_orders_demo (note) VALUES ('keep me'), ('and me')");
    await p.query("CREATE TABLE products (id INT, name TEXT)"); // an older same-named table must stay untouched
    await p.query("INSERT INTO products VALUES (1, 'old product')");
    await p.end();
    await w.control.query("INSERT INTO tenant_databases (tenant_id, provider, database_name, conn_encrypted) VALUES ($1,'local-postgres',$2,$3)",
      [legacyId, legacyDb, encryptSecret(legacyConn, w.masterKey)]);
  }, 60_000);

  it("a dry run changes nothing", async () => {
    const before = (await w.control.query("SELECT conn_encrypted FROM tenant_databases WHERE tenant_id=$1", [legacyId])).rows[0].conn_encrypted;
    const r = await isolateExistingTenants(w.control, w.provider, w.masterKey, { dryRun: true, onlySlug: "legacy-shop" });
    expect(r[0]!.status).toBe("skipped");
    expect((await w.control.query("SELECT conn_encrypted FROM tenant_databases WHERE tenant_id=$1", [legacyId])).rows[0].conn_encrypted).toBe(before);
  });
  it("isolates it, keeps every row, and stops using the superuser", async () => {
    expect(usesOwnRole(legacyDb, legacyConn)).toBe(false);
    const r = await isolateExistingTenants(w.control, w.provider, w.masterKey, { onlySlug: "legacy-shop" }, "test");
    expect(r[0]!).toMatchObject({ slug: "legacy-shop", status: "isolated" });
    const row = (await w.control.query("SELECT conn_encrypted, db_role, isolated_at FROM tenant_databases WHERE tenant_id=$1", [legacyId])).rows[0];
    const now = decryptSecret(row.conn_encrypted, w.masterKey);
    expect(usesOwnRole(legacyDb, now)).toBe(true);
    expect(row.db_role).toBe(RolePostgresProvider.roleNameFor(legacyDb));
    expect(await verifyRestrictedConnection(now)).toEqual({ ok: true });
    const p = new pg.Pool({ connectionString: now, max: 1 });
    expect((await p.query("SELECT note FROM shop_orders_demo ORDER BY id")).rows.map((x) => x.note)).toEqual(["keep me", "and me"]);
    expect((await p.query("SELECT name FROM products")).rows).toEqual([{ name: "old product" }]);
    await p.query("INSERT INTO shop_orders_demo (note) VALUES ('new row')"); // sequence ownership moved too
    expect((await p.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public' AND tableowner <> current_user")).rows[0].n).toBe(0);
    await p.end();
    expect((await w.control.query("SELECT 1 FROM audit_log WHERE action='tenant.db_isolated' AND tenant_id=$1", [legacyId])).rowCount).toBe(1);
    expect(await rejects(withDb(now, A.databaseName))).toBe("42501");
  });
  it("is safe to repeat", async () => {
    const r = await isolateExistingTenants(w.control, w.provider, w.masterKey, { onlySlug: "legacy-shop" });
    expect(r[0]!.status).toBe("already");
  });
  it("keeps the old working connection if the new login fails, and reports no secrets", async () => {
    const id2 = (await w.control.query("INSERT INTO tenants (slug, business_name, package_tier, template_key, status) VALUES ('legacy-two','L2',3,'ecommerce','active') RETURNING id")).rows[0].id;
    const db2 = `tenant_legacy_two_${id2.replace(/-/g, "").slice(0, 8)}`;
    const admin = new pg.Client({ connectionString: ADMIN_URL }); await admin.connect(); await admin.query(`CREATE DATABASE "${db2}"`); await admin.end();
    const conn2 = withDb(ADMIN_URL, db2);
    const enc = encryptSecret(conn2, w.masterKey);
    await w.control.query("INSERT INTO tenant_databases (tenant_id, provider, database_name, conn_encrypted) VALUES ($1,'local-postgres',$2,$3)", [id2, db2, enc]);
    const broken = { name: "broken", ensureDatabase: w.provider.ensureDatabase.bind(w.provider), dropDatabase: w.provider.dropDatabase.bind(w.provider),
      isolateExistingDatabase: async () => { throw new Error(`boom ${conn2}`); } };
    const r = await isolateExistingTenants(w.control, broken, w.masterKey, { onlySlug: "legacy-two" });
    expect(r[0]!.status).toBe("failed");
    expect(r[0]!.note).not.toContain(new URL(conn2).password || "postgres://");
    expect((await w.control.query("SELECT conn_encrypted FROM tenant_databases WHERE tenant_id=$1", [id2])).rows[0].conn_encrypted).toBe(enc);
    // cleanup of the two hand-made databases happens in the world's cleanup via tenant_databases
  });
});

describe("production settings keep the provisioner and the application apart", () => {
  const base = { APP_ENV: "production", TENANT_DB_PROVIDER: "self-hosted-postgres", SECRETS_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
    CONTROL_DATABASE_URL: "postgres://shop_app:p@127.0.0.1:5432/shoppro_control", PROVISIONER_ADMIN_URL: "postgres://shop_provisioner:q@127.0.0.1:5432/postgres" };
  it("accepts a separate application login on the same server", () => { expect(() => loadEnv(base)).not.toThrow(); });
  it("refuses the same login for both", () => {
    expect(() => loadEnv({ ...base, PROVISIONER_ADMIN_URL: "postgres://shop_app:q@127.0.0.1:5432/postgres" })).toThrow(ConfigError);
  });
  it("refuses the application connecting as the superuser", () => {
    expect(() => loadEnv({ ...base, CONTROL_DATABASE_URL: "postgres://postgres:p@127.0.0.1:5432/shoppro_control" })).toThrow(/superuser/);
  });
  it("requires a provisioner login", () => {
    const { PROVISIONER_ADMIN_URL: _x, ...rest } = base; expect(() => loadEnv(rest)).toThrow(ConfigError);
  });
  it("still blocks the development provider and localhost in production for other providers", () => {
    expect(() => loadEnv({ ...base, TENANT_DB_PROVIDER: "local-postgres" })).toThrow(ConfigError);
    expect(() => loadEnv({ ...base, TENANT_DB_PROVIDER: "neon" })).toThrow(/localhost/);
  });
});
