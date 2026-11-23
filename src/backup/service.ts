import "../db/pgTypes";
import pg from "pg";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decryptSecret } from "../crypto/secrets";
import { redactSecrets } from "../util/redact";
import { StorageError, type ObjectStore } from "../storage/types";
import { BackupCryptoError, decryptFile, encryptFile, parseBackupKey, sha256File } from "./crypto";
import { PgToolError, pgDump, pgDumpVersion, pgEnv, pgRestore, pgRestoreList } from "./pgTools";
import type { Env } from "../config/env";

/**
 * Encrypted backups. Each database is dumped on its own (so one client can be restored without touching anyone else),
 * encrypted on THIS server before it leaves, and uploaded to a backup bucket that is separate from the image bucket.
 * Tenant databases are dumped with that client's own restricted login: backups need no superuser.
 */
export interface BackupDeps {
  control: pg.Pool;
  store: ObjectStore;
  controlUrl: string;
  /** SECRETS_MASTER_KEY: only used to read each client's stored connection string. */
  masterKey: string;
  backupKey: Buffer; keyId: string; oldKeys?: Record<string, Buffer>;
  keyPrefix?: string; tmpDir?: string;
  retention: { daily: number; weekly: number; monthly: number };
}
export function backupDepsFromEnv(env: Env, control: pg.Pool, store: ObjectStore): BackupDeps {
  if (!env.BACKUP_ENCRYPTION_KEY) throw new BackupCryptoError("BACKUP_ENCRYPTION_KEY is not set");
  const old: Record<string, Buffer> = {};
  for (const part of (env.BACKUP_ENCRYPTION_OLD_KEYS ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const [id, b64] = part.split(":"); if (id && b64) old[id] = parseBackupKey(b64);
  }
  return { control, store, controlUrl: env.CONTROL_DATABASE_URL, masterKey: env.SECRETS_MASTER_KEY, backupKey: parseBackupKey(env.BACKUP_ENCRYPTION_KEY), keyId: env.BACKUP_ENCRYPTION_KEY_ID,
    oldKeys: old, retention: { daily: env.BACKUP_KEEP_DAILY, weekly: env.BACKUP_KEEP_WEEKLY, monthly: env.BACKUP_KEEP_MONTHLY } };
}
const resolver = (d: BackupDeps) => (kid: string) => (kid === d.keyId ? d.backupKey : d.oldKeys?.[kid] ?? null);
const clean = (e: unknown) => redactSecrets(e instanceof Error ? e.message : String(e)).slice(0, 300);
const pad = (n: number) => String(n).padStart(2, "0");

export interface Manifest {
  format: "SPBK1"; createdAt: string; source: "control" | "tenant"; label: string; database: string; tenantId: string | null; pgDump: string;
  keyId: string; plaintextBytes: number; plaintextSha256: string; encryptedBytes: number; encryptedSha256: string; rowCounts: Record<string, number>;
}
interface Source { source: "control" | "tenant"; label: string; tenantId: string | null; database: string; url: string }

async function listSources(d: BackupDeps): Promise<Source[]> {
  const out: Source[] = [{ source: "control", label: "control", tenantId: null, database: pgEnv(d.controlUrl).database, url: d.controlUrl }];
  const rows = (await d.control.query("SELECT t.id, t.slug, x.database_name, x.conn_encrypted FROM tenants t JOIN tenant_databases x ON x.tenant_id = t.id ORDER BY t.slug")).rows;
  for (const r of rows) out.push({ source: "tenant", label: r.slug, tenantId: r.id, database: r.database_name, url: decryptSecret(r.conn_encrypted, d.masterKey) });
  return out;
}

/** Exact row counts of every ordinary table, read inside the same snapshot that is dumped, so a restore test can compare precisely. */
async function snapshotAndDump(url: string, file: string): Promise<Record<string, number>> {
  const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 10_000 });
  await c.connect();
  try {
    await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const snap = (await c.query("SELECT pg_export_snapshot() AS s")).rows[0].s as string;
    const tables = (await c.query("SELECT schemaname, tablename FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema') ORDER BY 1,2 LIMIT 500")).rows;
    const counts: Record<string, number> = {};
    for (const t of tables) counts[`${t.schemaname}.${t.tablename}`] = Number((await c.query(`SELECT count(*) AS n FROM "${t.schemaname}"."${t.tablename}"`)).rows[0].n);
    await pgDump(url, file, undefined, snap);
    await c.query("COMMIT");
    return counts;
  } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; }
  finally { await c.end().catch(() => {}); }
}

export interface RunReport { runId: string; status: "completed" | "partial" | "failed"; items: { label: string; ok: boolean; bytes?: number; error?: string }[] }

export async function runBackup(d: BackupDeps, opts: { actor: string; only?: string[]; now?: Date }): Promise<RunReport> {
  const now = opts.now ?? new Date();
  await d.control.query("UPDATE backup_runs SET status='interrupted', finished_at=now() WHERE status='running' AND kind='backup' AND started_at < now() - interval '6 hours'");
  const runId = (await d.control.query("INSERT INTO backup_runs (kind, status, actor, started_at) VALUES ('backup','running',$1,$2) RETURNING id", [opts.actor, now])).rows[0].id as string;
  const items: RunReport["items"] = [];
  const version = await pgDumpVersion().catch(() => "unknown");
  let sources: Source[] = [];
  try { sources = await listSources(d); } catch (e) { items.push({ label: "(list clients)", ok: false, error: clean(e) }); }
  if (opts.only) sources = sources.filter((s) => opts.only!.includes(s.label));
  for (const s of sources) {
    const work = await mkdtemp(join(d.tmpDir ?? tmpdir(), "spbk-"));    // mode 0700; removed below whatever happens
    const plain = join(work, "dump"), enc = join(work, "dump.enc");
    try {
      const counts = await snapshotAndDump(s.url, plain);
      const e = await encryptFile(plain, enc, d.backupKey, d.keyId);
      await rm(plain, { force: true });                                  // the unencrypted dump never stays on disk
      const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
      const base = `${d.keyPrefix ?? ""}${s.source === "control" ? "control" : `tenants/${s.label}`}/${now.getUTCFullYear()}/${pad(now.getUTCMonth() + 1)}/${stamp}-${runId.slice(0, 8)}`;
      const objectKey = `${base}.dump.enc`, manifestKey = `${base}.manifest.json`;
      const manifest: Manifest = { format: "SPBK1", createdAt: now.toISOString(), source: s.source, label: s.label, database: s.database, tenantId: s.tenantId, pgDump: version, keyId: d.keyId,
        plaintextBytes: e.plaintextBytes, plaintextSha256: e.plaintextSha256, encryptedBytes: e.encryptedBytes, encryptedSha256: e.encryptedSha256, rowCounts: counts };
      const head = await d.store.putFile(objectKey, enc, { contentType: "application/octet-stream", sha256: e.encryptedSha256, metadata: { source: s.label } });
      if (head.size !== e.encryptedBytes || head.sha256 !== e.encryptedSha256) throw new StorageError("corrupt", "uploaded backup does not match what was sent");
      const mBytes = new TextEncoder().encode(JSON.stringify(manifest, null, 2));
      const { createHash } = await import("node:crypto");
      await d.store.put(manifestKey, mBytes, { contentType: "application/json", sha256: createHash("sha256").update(mBytes).digest("hex") });
      await d.control.query(
        `INSERT INTO backup_items (run_id, source, tenant_id, label, database_name, status, object_key, manifest_key, plaintext_bytes, encrypted_bytes, plaintext_sha256, encrypted_sha256, key_id, pg_dump_version, row_counts, created_at)
         VALUES ($1,$2,$3,$4,$5,'uploaded',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [runId, s.source, s.tenantId, s.label, s.database, objectKey, manifestKey, e.plaintextBytes, e.encryptedBytes, e.plaintextSha256, e.encryptedSha256, d.keyId, version, JSON.stringify(counts), now]);
      items.push({ label: s.label, ok: true, bytes: e.encryptedBytes });
    } catch (err) {
      const msg = clean(err);
      items.push({ label: s.label, ok: false, error: msg });
      await d.control.query("INSERT INTO backup_items (run_id, source, tenant_id, label, database_name, status, error, created_at) VALUES ($1,$2,$3,$4,$5,'failed',$6,$7)",
        [runId, s.source, s.tenantId, s.label, s.database, msg, now]).catch(() => {});
    } finally { await rm(work, { recursive: true, force: true }); }
  }
  const okN = items.filter((i) => i.ok).length;
  const status: RunReport["status"] = items.length && okN === items.length ? "completed" : okN ? "partial" : "failed";
  await d.control.query("UPDATE backup_runs SET status=$2, finished_at=now(), summary=$3 WHERE id=$1", [runId, status, JSON.stringify({ items })]);
  return { runId, status, items };
}

interface ItemRow { id: string; label: string; database_name: string; status: string; object_key: string; manifest_key: string; plaintext_sha256: string; encrypted_sha256: string; encrypted_bytes: string; plaintext_bytes: string; row_counts: Record<string, number>; created_at: Date; key_id: string }
async function item(d: BackupDeps, id: string): Promise<ItemRow | null> {
  return ((await d.control.query("SELECT * FROM backup_items WHERE id=$1 AND status IN ('uploaded','verified')", [id])).rows[0] as ItemRow | undefined) ?? null;
}
/** The newest usable backup of one source (a client slug or 'control'). */
export async function latestBackup(d: BackupDeps, label: string): Promise<string | null> {
  return (await d.control.query("SELECT id FROM backup_items WHERE label=$1 AND status IN ('uploaded','verified') ORDER BY created_at DESC LIMIT 1", [label])).rows[0]?.id ?? null;
}

export interface VerifyResult { ok: boolean; checks: string[]; error?: string }
/**
 * Downloads a backup and proves it is intact and readable: the encrypted file matches its checksum, it decrypts with the key,
 * the decrypted data matches the checksum recorded at backup time, and PostgreSQL can read its table of contents.
 */
export async function verifyBackup(d: BackupDeps, itemId: string, actor = "system"): Promise<VerifyResult> {
  const it = await item(d, itemId);
  if (!it) return { ok: false, checks: [], error: "no such backup" };
  const checks: string[] = [];
  const work = await mkdtemp(join(d.tmpDir ?? tmpdir(), "spbk-"));
  try {
    const encPath = join(work, "dump.enc"), plainPath = join(work, "dump");
    const head = await d.store.getToFile(it.object_key, encPath);
    if (!head) throw new StorageError("not_found", "backup object is missing from the bucket");
    if (await sha256File(encPath) !== it.encrypted_sha256) throw new BackupCryptoError("downloaded file does not match its recorded checksum");
    checks.push("encrypted file matches its checksum");
    const dec = await decryptFile(encPath, plainPath, resolver(d));
    checks.push("decrypts with the key");
    if (dec.plaintextSha256 !== it.plaintext_sha256 || String(dec.plaintextBytes) !== String(it.plaintext_bytes)) throw new BackupCryptoError("decrypted data does not match what was backed up");
    checks.push("decrypted data matches the checksum taken at backup time");
    const toc = await pgRestoreList(plainPath);
    if (!/TABLE DATA|TABLE /.test(toc)) throw new PgToolError("backup contains no tables");
    checks.push("PostgreSQL can read it");
    await d.control.query("UPDATE backup_items SET status='verified', verified_at=now(), error=NULL WHERE id=$1", [itemId]);
    await d.control.query("INSERT INTO backup_runs (kind, status, actor, finished_at, summary) VALUES ('verify','completed',$1,now(),$2)", [actor, JSON.stringify({ item: itemId, label: it.label, checks })]);
    return { ok: true, checks };
  } catch (e) {
    const msg = clean(e);
    await d.control.query("UPDATE backup_items SET error=$2 WHERE id=$1", [itemId, msg]);
    await d.control.query("INSERT INTO backup_runs (kind, status, actor, finished_at, summary) VALUES ('verify','failed',$1,now(),$2)", [actor, JSON.stringify({ item: itemId, label: it.label, checks, error: msg })]);
    return { ok: false, checks, error: msg };
  } finally { await rm(work, { recursive: true, force: true }); }
}

const scratchName = () => `restore_test_${randomBytes(4).toString("hex")}`;
async function withScratchDb<T>(adminUrl: string, name: string, fn: (url: string) => Promise<T>, keep = false): Promise<T> {
  if (!/^[a-z0-9_]{3,60}$/.test(name)) throw new PgToolError("unsafe database name");
  const admin = new pg.Client({ connectionString: adminUrl }); await admin.connect();
  try {
    if ((await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount) throw new PgToolError("database already exists; refusing to overwrite it");
    await admin.query(`CREATE DATABASE "${name}"`);
    const u = new URL(adminUrl); u.pathname = `/${name}`;
    try { return await fn(u.toString()); }
    finally { if (!keep) await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => {}); }
  } finally { await admin.end(); }
}

export interface RestoreTestResult { ok: boolean; tables: number; mismatches: string[]; error?: string }
/** The real test of a backup: restore it into a throwaway database and compare every table's row count with the snapshot it was taken from. */
export async function restoreTest(d: BackupDeps, itemId: string, adminUrl: string, actor = "system"): Promise<RestoreTestResult> {
  const v = await verifyBackup(d, itemId, actor);
  if (!v.ok) return { ok: false, tables: 0, mismatches: [], error: v.error };
  const it = (await item(d, itemId))!;
  const work = await mkdtemp(join(d.tmpDir ?? tmpdir(), "spbk-"));
  try {
    const encPath = join(work, "dump.enc"), plainPath = join(work, "dump");
    await d.store.getToFile(it.object_key, encPath);
    await decryptFile(encPath, plainPath, resolver(d));
    const mismatches: string[] = [];
    let tables = 0;
    await withScratchDb(adminUrl, scratchName(), async (url) => {
      await pgRestore(url, plainPath);
      const c = new pg.Client({ connectionString: url }); await c.connect();
      try {
        for (const [t, expected] of Object.entries(it.row_counts)) {
          const [s, n] = t.split(".");
          const got = Number((await c.query(`SELECT count(*) AS n FROM "${s}"."${n}"`)).rows[0].n);
          tables++;
          if (got !== expected) mismatches.push(`${t}: backup had ${expected} rows, restore has ${got}`);
        }
      } finally { await c.end(); }
    });
    const ok = mismatches.length === 0;
    if (ok) await d.control.query("UPDATE backup_items SET restore_tested_at=now() WHERE id=$1", [itemId]);
    await d.control.query("INSERT INTO backup_runs (kind, status, actor, finished_at, summary) VALUES ('restore_test',$1,$2,now(),$3)", [ok ? "completed" : "failed", actor, JSON.stringify({ item: itemId, label: it.label, tables, mismatches })]);
    return { ok, tables, mismatches };
  } catch (e) {
    const msg = clean(e);
    await d.control.query("INSERT INTO backup_runs (kind, status, actor, finished_at, summary) VALUES ('restore_test','failed',$1,now(),$2)", [actor, JSON.stringify({ item: itemId, error: msg })]);
    return { ok: false, tables: 0, mismatches: [], error: msg };
  } finally { await rm(work, { recursive: true, force: true }); }
}

/**
 * Restores a backup into a NEW database with the given name (refuses if it exists). Never touches a live database.
 * Putting the restored database into service is a deliberate manual step (docs/09-backups.md).
 */
export async function restoreToNewDatabase(d: BackupDeps, itemId: string, adminUrl: string, newDatabase: string): Promise<{ ok: boolean; error?: string }> {
  const it = await item(d, itemId);
  if (!it) return { ok: false, error: "no such backup" };
  if (it.label !== "control" && !/^restore_/.test(newDatabase)) return { ok: false, error: "restore into a database whose name starts with restore_" };
  if (/^(tenant_|postgres$|template)/.test(newDatabase)) return { ok: false, error: "refusing to restore over a live-looking database name" };
  const work = await mkdtemp(join(d.tmpDir ?? tmpdir(), "spbk-"));
  try {
    const encPath = join(work, "dump.enc"), plainPath = join(work, "dump");
    if (!(await d.store.getToFile(it.object_key, encPath))) return { ok: false, error: "backup object is missing from the bucket" };
    if (await sha256File(encPath) !== it.encrypted_sha256) return { ok: false, error: "backup is damaged (checksum)" };
    const dec = await decryptFile(encPath, plainPath, resolver(d));
    if (dec.plaintextSha256 !== it.plaintext_sha256) return { ok: false, error: "backup is damaged (decrypted checksum)" };
    await withScratchDb(adminUrl, newDatabase, (url) => pgRestore(url, plainPath), true);
    return { ok: true };
  } catch (e) { return { ok: false, error: clean(e) }; }
  finally { await rm(work, { recursive: true, force: true }); }
}

// ---------- retention ----------
export interface PrunePlan { label: string; keep: string[]; remove: string[] }
const dayKey = (t: Date) => t.toISOString().slice(0, 10);
const monthKey = (t: Date) => t.toISOString().slice(0, 7);
const weekKey = (t: Date) => { const x = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate())); const dow = (x.getUTCDay() + 6) % 7; x.setUTCDate(x.getUTCDate() - dow); return x.toISOString().slice(0, 10); };
/**
 * Keeps, per source: the newest backup of each of the last `daily` days, of each of the last `weekly` weeks and of each of the last `monthly`
 * months; always keeps the newest 3 backups and the newest VERIFIED one, whatever their age. Everything else is removed.
 */
export function planRetention(rows: { id: string; created_at: Date; status: string }[], r: { daily: number; weekly: number; monthly: number }): { keep: string[]; remove: string[] } {
  const sorted = [...rows].sort((a, b) => b.created_at.getTime() - a.created_at.getTime());
  const keep = new Set<string>();
  sorted.slice(0, 3).forEach((x) => keep.add(x.id));
  const newestVerified = sorted.find((x) => x.status === "verified"); if (newestVerified) keep.add(newestVerified.id);
  const take = (keyOf: (t: Date) => string, n: number) => {
    const seen = new Set<string>();
    for (const x of sorted) { const k = keyOf(x.created_at); if (seen.has(k)) continue; if (seen.size >= n) break; seen.add(k); keep.add(x.id); }
  };
  take(dayKey, r.daily); take(weekKey, r.weekly); take(monthKey, r.monthly);
  return { keep: sorted.filter((x) => keep.has(x.id)).map((x) => x.id), remove: sorted.filter((x) => !keep.has(x.id)).map((x) => x.id) };
}
export async function pruneBackups(d: BackupDeps, opts: { actor: string; dryRun?: boolean }): Promise<{ plans: PrunePlan[]; removed: number }> {
  const labels: string[] = (await d.control.query("SELECT DISTINCT label FROM backup_items WHERE status IN ('uploaded','verified')")).rows.map((r) => r.label);
  const plans: PrunePlan[] = []; let removed = 0;
  for (const label of labels) {
    const rows = (await d.control.query("SELECT id, created_at, status FROM backup_items WHERE label=$1 AND status IN ('uploaded','verified')", [label])).rows;
    const plan = planRetention(rows, d.retention);
    plans.push({ label, ...plan });
    if (opts.dryRun) continue;
    for (const id of plan.remove) {
      const r = (await d.control.query("SELECT object_key, manifest_key FROM backup_items WHERE id=$1", [id])).rows[0];
      try {
        await d.store.delete(r.object_key); if (r.manifest_key) await d.store.delete(r.manifest_key);
        await d.control.query("UPDATE backup_items SET status='pruned', pruned_at=now() WHERE id=$1", [id]);
        removed++;
      } catch { /* leave it recorded as usable; the next run tries again */ }
    }
  }
  if (!opts.dryRun) await d.control.query("INSERT INTO backup_runs (kind, status, actor, finished_at, summary) VALUES ('prune','completed',$1,now(),$2)", [opts.actor, JSON.stringify({ removed })]);
  return { plans, removed };
}

export interface BackupStatus { label: string; lastBackupAt: string | null; ageHours: number | null; lastVerifiedAt: string | null; lastRestoreTestAt: string | null; usable: number }
export async function backupStatus(control: pg.Pool, now = new Date()): Promise<BackupStatus[]> {
  const rows = (await control.query(
    `SELECT label, max(created_at) FILTER (WHERE status IN ('uploaded','verified')) AS last_ok, max(verified_at) AS last_verified, max(restore_tested_at) AS last_restore,
            count(*) FILTER (WHERE status IN ('uploaded','verified'))::int AS usable
       FROM backup_items GROUP BY label ORDER BY label`)).rows;
  return rows.map((r) => ({ label: r.label, lastBackupAt: r.last_ok ? new Date(r.last_ok).toISOString() : null,
    ageHours: r.last_ok ? Math.round((now.getTime() - new Date(r.last_ok).getTime()) / 36e5) : null,
    lastVerifiedAt: r.last_verified ? new Date(r.last_verified).toISOString() : null, lastRestoreTestAt: r.last_restore ? new Date(r.last_restore).toISOString() : null, usable: r.usable }));
}
export async function readManifest(store: ObjectStore, key: string): Promise<Manifest | null> {
  const r = await store.get(key); return r ? (JSON.parse(Buffer.from(r.body).toString()) as Manifest) : null;
}
void readFile;
