import "../db/pgTypes";
import pg from "pg";
import type { Pool } from "pg";
import { decryptSecret, encryptSecret } from "../crypto/secrets";
import type { DatabaseProvider } from "./providers/types";
import { RolePostgresProvider } from "./providers/localPostgres";

export interface IsolationOutcome { slug: string; databaseName: string; status: "isolated" | "already" | "repaired" | "skipped" | "failed"; note?: string }

/** The login name inside a stored connection string (never the password). */
export function roleInConnectionString(conn: string): string {
  try { return decodeURIComponent(new URL(conn).username); } catch { return ""; }
}

/** True when the stored connection uses this database's own restricted role. */
export function usesOwnRole(databaseName: string, conn: string): boolean {
  return roleInConnectionString(conn) === RolePostgresProvider.roleNameFor(databaseName);
}

/** Checks, by actually connecting, that a connection is restricted and can still use its own database. */
export async function verifyRestrictedConnection(conn: string): Promise<{ ok: boolean; reason?: string }> {
  const pool = new pg.Pool({ connectionString: conn, max: 1, connectionTimeoutMillis: 5000 });
  try {
    const r = await pool.query(
      "SELECT r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolreplication, r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user");
    const row = r.rows[0];
    if (!row) return { ok: false, reason: "role not found" };
    if (row.rolsuper || row.rolcreatedb || row.rolcreaterole || row.rolreplication || row.rolbypassrls)
      return { ok: false, reason: "role has elevated privileges" };
    await pool.query("SELECT 1 FROM schema_migrations LIMIT 1");
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: (e as Error).message.slice(0, 120) };
  } finally { await pool.end().catch(() => {}); }
}

/** `repair`: also re-adopt a database that already uses its own role but contains objects owned by someone else (for example after restoring a backup into it). */
export interface IsolateOptions { dryRun?: boolean; onlySlug?: string; repair?: boolean }

/**
 * Moves clients that still use the old shared login onto their own restricted role.
 * Controlled and repeatable: each client is changed only after the new login is proven to work, the stored
 * connection is swapped with a compare-and-swap, an audit entry is written, and NOTHING is dropped or rewritten.
 * If any step fails for a client, that client keeps its working connection.
 */
export async function isolateExistingTenants(
  control: Pool, provider: DatabaseProvider, masterKey: string, opts: IsolateOptions = {}, actor = "system",
): Promise<IsolationOutcome[]> {
  if (!provider.isolateExistingDatabase) throw new Error(`provider ${provider.name} cannot isolate existing databases`);
  const rows = (await control.query(
    `SELECT t.slug, t.status, d.tenant_id, d.database_name, d.conn_encrypted FROM tenant_databases d
       JOIN tenants t ON t.id = d.tenant_id ${opts.onlySlug ? "WHERE t.slug = $1" : ""} ORDER BY t.slug`,
    opts.onlySlug ? [opts.onlySlug] : [])).rows;
  const out: IsolationOutcome[] = [];
  for (const r of rows) {
    const base = { slug: r.slug as string, databaseName: r.database_name as string };
    try {
      const current = decryptSecret(r.conn_encrypted, masterKey);
      if (usesOwnRole(r.database_name, current) && opts.repair) {
        if (opts.dryRun) { out.push({ ...base, status: "skipped", note: "would be repaired (dry run)" }); continue; }
        const fixed = await provider.isolateExistingDatabase(r.database_name);
        const check = await verifyRestrictedConnection(fixed.connectionString);
        if (!check.ok) { out.push({ ...base, status: "failed", note: `login not usable after repair: ${check.reason}` }); continue; }
        if (fixed.connectionString !== current) await control.query("UPDATE tenant_databases SET conn_encrypted = $2 WHERE tenant_id = $1 AND conn_encrypted = $3", [r.tenant_id, encryptSecret(fixed.connectionString, masterKey), r.conn_encrypted]);
        await control.query("INSERT INTO audit_log (actor, action, tenant_id, detail) VALUES ($1,'tenant.db_repaired',$2,$3)", [actor, r.tenant_id, JSON.stringify({ database: r.database_name, adopted: fixed.report?.adopted ?? {} })]);
        out.push({ ...base, status: "repaired" }); continue;
      }
      if (usesOwnRole(r.database_name, current)) {
        await control.query("UPDATE tenant_databases SET db_role = $2, isolated_at = COALESCE(isolated_at, now()) WHERE tenant_id = $1 AND db_role IS NULL",
          [r.tenant_id, RolePostgresProvider.roleNameFor(r.database_name)]);
        out.push({ ...base, status: "already" }); continue;
      }
      if (opts.dryRun) { out.push({ ...base, status: "skipped", note: "would be isolated (dry run)" }); continue; }
      const ensured = await provider.isolateExistingDatabase(r.database_name);
      const check = await verifyRestrictedConnection(ensured.connectionString);
      if (!check.ok) { out.push({ ...base, status: "failed", note: `new login not usable: ${check.reason}` }); continue; }
      const swap = await control.query(
        `UPDATE tenant_databases SET conn_encrypted = $3, db_role = $4, isolated_at = now()
           WHERE tenant_id = $1 AND conn_encrypted = $2`,
        [r.tenant_id, r.conn_encrypted, encryptSecret(ensured.connectionString, masterKey), RolePostgresProvider.roleNameFor(r.database_name)]);
      if (!swap.rowCount) { out.push({ ...base, status: "failed", note: "connection changed while running; run again" }); continue; }
      await control.query("INSERT INTO audit_log (actor, action, tenant_id, detail) VALUES ($1,'tenant.db_isolated',$2,$3)",
        [actor, r.tenant_id, JSON.stringify({ database: r.database_name, adopted: ensured.report?.adopted ?? {}, extensions: ensured.report?.extensions ?? [] })]);
      out.push({ ...base, status: "isolated" });
    } catch (e) {
      out.push({ ...base, status: "failed", note: (e as Error).message.replace(/postgres(ql)?:\/\/\S+/g, "[redacted]").slice(0, 160) });
    }
  }
  return out;
}
