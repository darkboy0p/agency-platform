import "../db/pgTypes";
import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { StorageError } from "./types";
import type { TenantStorage } from "./tenantStorage";

/**
 * Copies a client's images from their database to object storage, one client at a time, without ever deleting or changing the
 * database copy. Every step is repeatable. The database copy is the source of truth until the client is cut over, and even
 * afterwards it remains the fallback (and the way back).
 */
export interface ItemFailure { id: string; reason: string }
export interface MigrationReport {
  total: number; alreadyVerified: number; copied: number; adopted: number; wouldCopy: number; conflicts: number; failed: number; bytes: number;
  failures: ItemFailure[]; aborted?: string; storageReachable?: boolean;
}
const emptyReport = (): MigrationReport => ({ total: 0, alreadyVerified: 0, copied: 0, adopted: 0, wouldCopy: 0, conflicts: 0, failed: 0, bytes: 0, failures: [] });
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const short = (e: unknown) => (e instanceof StorageError ? `${e.code}: ${e.message}` : String((e as Error).message ?? e)).replace(/postgres(?:ql)?:\/\/\S+/gi, "[redacted]").slice(0, 160);

const LOCK = "media-storage-migration";
async function withLock<T>(pool: Pool, fn: (c: PoolClient) => Promise<T>): Promise<T | "busy"> {
  const c = await pool.connect();
  try {
    if (!(await c.query("SELECT pg_try_advisory_lock(hashtext($1)) AS ok", [LOCK])).rows[0].ok) return "busy";
    try { return await fn(c); } finally { await c.query("SELECT pg_advisory_unlock(hashtext($1))", [LOCK]).catch(() => {}); }
  } finally { c.release(); }
}

async function startEvent(pool: Pool, kind: string, actor: string): Promise<number> {
  // A run that died (process killed, server restarted) leaves a 'running' row behind; mark it so the history is honest.
  await pool.query("UPDATE media_storage_events SET status='interrupted', finished_at=now() WHERE status='running'");
  return (await pool.query("INSERT INTO media_storage_events (kind, status, actor) VALUES ($1,'running',$2) RETURNING id", [kind, actor])).rows[0].id;
}
async function endEvent(pool: Pool, id: number, status: "completed" | "failed" | "refused", report: object): Promise<void> {
  await pool.query("UPDATE media_storage_events SET status=$2, finished_at=now(), report=$3 WHERE id=$1", [id, status, JSON.stringify(report)]);
}

export async function storageMode(pool: Pool): Promise<"database" | "object"> {
  const r = await pool.query("SELECT mode FROM media_storage WHERE id = 1").catch(() => null);
  return r?.rows[0]?.mode === "object" ? "object" : "database";
}

export interface StatusReport { mode: "database" | "object"; total: number; bytes: number; none: number; copied: number; verified: number; failed: number; lastEvents: { kind: string; status: string; actor: string; at: string }[] }
export async function mediaStorageStatus(pool: Pool): Promise<StatusReport> {
  const c = (await pool.query(
    `SELECT count(*)::int AS total, COALESCE(sum(size_bytes),0)::bigint AS bytes,
            count(*) FILTER (WHERE storage_status='none')::int AS none, count(*) FILTER (WHERE storage_status='copied')::int AS copied,
            count(*) FILTER (WHERE storage_status='verified')::int AS verified, count(*) FILTER (WHERE storage_status='failed')::int AS failed FROM media`)).rows[0];
  const ev = (await pool.query("SELECT kind, status, actor, started_at FROM media_storage_events ORDER BY id DESC LIMIT 8")).rows
    .map((e) => ({ kind: e.kind, status: e.status, actor: e.actor, at: new Date(e.started_at).toISOString() }));
  return { mode: await storageMode(pool), total: c.total, bytes: Number(c.bytes), none: c.none, copied: c.copied, verified: c.verified, failed: c.failed, lastEvents: ev };
}

interface Row { id: string; content_type: string; size_bytes: number; data: Buffer; sha256: string | null; storage_status: string }

/** Copies ONE image and proves the copy: size, content type and checksum are compared after reading the object back. Never overwrites. */
async function copyOne(pool: Pool, storage: TenantStorage, row: Row, report: MigrationReport, retries: number): Promise<void> {
  const bytes = new Uint8Array(row.data);
  const digest = sha(bytes);
  if (bytes.length !== row.size_bytes) throw new StorageError("corrupt", "database copy has an unexpected size");
  if (row.sha256 && row.sha256 !== digest) throw new StorageError("corrupt", "database copy changed since it was recorded");
  const key = storage.key("public", "media", row.id);
  let attempt = 0;
  for (;;) {
    try {
      const existing = await storage.head("public", "media", row.id);
      if (existing) {
        // Never overwrite. An identical object (same size and checksum) from an earlier, interrupted run is adopted; anything else is a conflict.
        if (existing.size === bytes.length && existing.sha256 === digest) { report.adopted++; break; }
        throw new StorageError("exists", "a different object already exists at this key");
      }
      try { await storage.put("public", "media", row.id, bytes, row.content_type, { filename: "media" }); report.copied++; }
      catch (e) {
        if (e instanceof StorageError && e.code === "exists") continue; // lost a race with another writer: re-check (adopt or conflict)
        throw e;
      }
      break;
    } catch (e) {
      if (e instanceof StorageError && e.transient && attempt < retries) { attempt++; await new Promise((r) => setTimeout(r, 50 * 2 ** attempt)); continue; }
      throw e;
    }
  }
  await pool.query("UPDATE media SET sha256 = $2, storage_status='copied', storage_key=$3, storage_error=NULL WHERE id = $1", [row.id, digest, key]);
  // Read it back and compare everything. Only then is it 'verified'.
  const back = await storage.get("public", "media", row.id);
  if (!back) throw new StorageError("not_found", "object missing right after upload");
  if (back.body.length !== bytes.length) throw new StorageError("corrupt", `size differs (${back.body.length} vs ${bytes.length})`);
  if (back.head.contentType !== row.content_type) throw new StorageError("corrupt", `content type differs (${back.head.contentType})`);
  if (sha(back.body) !== digest) throw new StorageError("corrupt", "checksum differs");
  await pool.query("UPDATE media SET storage_status='verified', storage_sha256=$2, storage_verified_at=now(), storage_error=NULL WHERE id = $1", [row.id, digest]);
  report.bytes += bytes.length;
}

export interface RunOptions { actor: string; dryRun?: boolean; retries?: number; abortAfterUnavailable?: number; batchSize?: number }

/** Plan or perform the copy. Safe to run again after any failure: verified images are skipped, interrupted ones are finished. */
export async function runMigration(pool: Pool, storage: TenantStorage, opts: RunOptions): Promise<{ ok: true; report: MigrationReport } | { ok: false; error: "busy" }> {
  const locked = await withLock(pool, async () => {
    const eventId = await startEvent(pool, opts.dryRun ? "dry_run" : "migrate", opts.actor);
    const report = emptyReport();
    try {
      // Can we reach the bucket at all? (A read-only question: nothing is written in a dry run.)
      try { await storage.list("public", "media", 1); report.storageReachable = true; }
      catch (e) { report.storageReachable = false; report.aborted = `storage not reachable: ${short(e)}`; await endEvent(pool, eventId, "failed", report); return report; }
      report.total = (await pool.query("SELECT count(*)::int AS n FROM media")).rows[0].n;
      const batch = opts.batchSize ?? 25;
      let consecutiveUnavailable = 0;
      let after = "00000000-0000-0000-0000-000000000000";
      for (;;) {
        const rows: Row[] = (await pool.query(
          `SELECT id, content_type, size_bytes, data, sha256, storage_status FROM media WHERE id > $1 ORDER BY id LIMIT $2`, [after, batch])).rows;
        if (!rows.length) break;
        for (const row of rows) {
          after = row.id;
          if (row.storage_status === "verified") { report.alreadyVerified++; continue; }
          if (opts.dryRun) {
            const h = await storage.head("public", "media", row.id).catch(() => null);
            const digest = sha(new Uint8Array(row.data));
            if (!h) report.wouldCopy++; else if (h.size === row.size_bytes && h.sha256 === digest) report.adopted++;
            else { report.conflicts++; report.failures.push({ id: row.id, reason: "a different object already exists at this key" }); }
            continue;
          }
          try { await copyOne(pool, storage, row, report, opts.retries ?? 2); consecutiveUnavailable = 0; }
          catch (e) {
            const reason = short(e);
            if (e instanceof StorageError && e.code === "exists") report.conflicts++; else report.failed++;
            report.failures.push({ id: row.id, reason });
            await pool.query("UPDATE media SET storage_status='failed', storage_error=$2 WHERE id=$1 AND storage_status <> 'verified'", [row.id, reason]);
            if (e instanceof StorageError && (e.code === "unavailable" || e.code === "forbidden")) consecutiveUnavailable++; else consecutiveUnavailable = 0;
            if (consecutiveUnavailable >= (opts.abortAfterUnavailable ?? 5)) { report.aborted = "storage kept failing; stopped. Run again when it is back."; break; }
          }
        }
        if (report.aborted) break;
      }
      report.failures = report.failures.slice(0, 200);
      await endEvent(pool, eventId, report.aborted || report.failed ? "failed" : "completed", report);
      return report;
    } catch (e) {
      report.aborted = short(e);
      await endEvent(pool, eventId, "failed", report).catch(() => {});
      return report;
    }
  });
  return locked === "busy" ? { ok: false, error: "busy" } : { ok: true, report: locked };
}

/** Re-reads every copied object and compares it with the database copy. Changes only the status of images that fail. */
export async function verifyAll(pool: Pool, storage: TenantStorage, actor: string): Promise<{ ok: true; report: MigrationReport } | { ok: false; error: "busy" }> {
  const res = await withLock(pool, async () => {
    const eventId = await startEvent(pool, "verify", actor);
    const report = emptyReport();
    try {
      const ids: string[] = (await pool.query("SELECT id FROM media ORDER BY id")).rows.map((r) => r.id);
      report.total = ids.length;
      for (const id of ids) {
        const row = (await pool.query("SELECT id, content_type, size_bytes, data, sha256, storage_status FROM media WHERE id=$1", [id])).rows[0] as Row | undefined;
        if (!row) continue;
        if (row.storage_status === "none") continue;
        try {
          const dbSha = sha(new Uint8Array(row.data));
          if (row.sha256 && row.sha256 !== dbSha) throw new StorageError("corrupt", "database copy changed");
          const obj = await storage.get("public", "media", id);
          if (!obj) throw new StorageError("not_found", "object missing");
          if (obj.body.length !== row.size_bytes || sha(obj.body) !== dbSha) throw new StorageError("corrupt", "object differs from the database copy");
          if (obj.head.contentType !== row.content_type) throw new StorageError("corrupt", "content type differs");
          await pool.query("UPDATE media SET storage_status='verified', storage_sha256=$2, storage_verified_at=now(), storage_error=NULL WHERE id=$1", [id, dbSha]);
          report.alreadyVerified++;
        } catch (e) {
          report.failed++; report.failures.push({ id, reason: short(e) });
          await pool.query("UPDATE media SET storage_status='failed', storage_error=$2 WHERE id=$1", [id, short(e)]);
        }
      }
      report.failures = report.failures.slice(0, 200);
      await endEvent(pool, eventId, report.failed ? "failed" : "completed", report);
      return report;
    } catch (e) { report.aborted = short(e); await endEvent(pool, eventId, "failed", report).catch(() => {}); return report; }
  });
  return res === "busy" ? { ok: false, error: "busy" } : { ok: true, report: res };
}

/** Switches serving to object storage. Refused unless EVERY image has just been verified. Reversible with rollback(). */
export async function cutover(pool: Pool, storage: TenantStorage, actor: string): Promise<{ ok: true } | { ok: false; error: "not_ready" | "busy"; detail?: MigrationReport }> {
  const st = await mediaStorageStatus(pool);
  if (st.mode === "object") return { ok: true };
  if (st.none || st.copied || st.failed) {
    const id = await startEvent(pool, "cutover", actor);
    await endEvent(pool, id, "refused", { reason: "not every image is verified", none: st.none, copied: st.copied, failed: st.failed });
    return { ok: false, error: "not_ready" };
  }
  const v = await verifyAll(pool, storage, actor);
  if (!v.ok) return { ok: false, error: "busy" };
  if (v.report.failed || v.report.aborted) {
    const id = await startEvent(pool, "cutover", actor);
    await endEvent(pool, id, "refused", { reason: "verification failed", failed: v.report.failed });
    return { ok: false, error: "not_ready", detail: v.report };
  }
  const id = await startEvent(pool, "cutover", actor);
  await pool.query("UPDATE media_storage SET mode='object', changed_at=now(), changed_by=$1 WHERE id=1", [actor]);
  await endEvent(pool, id, "completed", { images: v.report.total });
  return { ok: true };
}

/** Back to serving from the database. Instant, needs no copying, always allowed; objects are left in place. */
export async function rollback(pool: Pool, actor: string): Promise<{ ok: true; wasObject: boolean }> {
  const was = (await storageMode(pool)) === "object";
  const id = await startEvent(pool, "rollback", actor);
  await pool.query("UPDATE media_storage SET mode='database', changed_at=now(), changed_by=$1 WHERE id=1", [actor]);
  await endEvent(pool, id, "completed", { wasObject: was });
  return { ok: true, wasObject: was };
}

/**
 * After a new upload in 'object' mode: the database copy is always written first (that is the normal upload). This adds the object
 * copy. It never throws and never blocks the upload: if it fails the image simply stays served from the database until the next run.
 */
export async function mirrorNewMedia(pool: Pool, storage: TenantStorage | null, mediaId: string): Promise<boolean> {
  try {
    if (!storage || (await storageMode(pool)) !== "object") return false;
    const row = (await pool.query("SELECT id, content_type, size_bytes, data, sha256, storage_status FROM media WHERE id=$1", [mediaId])).rows[0] as Row | undefined;
    if (!row) return false;
    await copyOne(pool, storage, row, emptyReport(), 1);
    return true;
  } catch (e) {
    await pool.query("UPDATE media SET storage_status='failed', storage_error=$2 WHERE id=$1 AND storage_status <> 'verified'", [mediaId, short(e)]).catch(() => {});
    return false;
  }
}

// ---------- orphans (explicit, never automatic) ----------
export async function findOrphans(pool: Pool, storage: TenantStorage): Promise<string[]> {
  const inDb = new Set((await pool.query("SELECT id FROM media")).rows.map((r) => r.id as string));
  return (await storage.list("public", "media", 100_000)).filter((id) => !inDb.has(id));
}
/** Deletes objects that have no image record. Requires explicit confirmation; touches only this client's folder; never touches the database. */
export async function deleteOrphans(pool: Pool, storage: TenantStorage, actor: string, confirm: boolean): Promise<{ ok: true; deleted: number } | { ok: false; error: "confirmation_required" }> {
  if (!confirm) return { ok: false, error: "confirmation_required" };
  const orphans = await findOrphans(pool, storage);
  const id = await startEvent(pool, "orphan_delete", actor);
  let deleted = 0;
  for (const o of orphans) { await storage.delete("public", "media", o); deleted++; }
  await endEvent(pool, id, "completed", { deleted });
  return { ok: true, deleted };
}
