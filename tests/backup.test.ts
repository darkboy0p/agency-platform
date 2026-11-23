import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { ADMIN_URL, createTestWorld } from "./helpers";
import { startLocalS3, type LocalS3 } from "./s3server";
import { provisionTenant } from "../src/provisioning/provisionTenant";
import { TenantConnectionManager } from "../src/tenancy/connectionManager";
import { encryptStream, decryptStream, encryptFile, decryptFile, parseBackupKey, BackupCryptoError, CHUNK } from "../src/backup/crypto";
import { runBackup, verifyBackup, restoreTest, restoreToNewDatabase, pruneBackups, planRetention, backupStatus, latestBackup, readManifest, type BackupDeps } from "../src/backup/service";
import { MemoryObjectStore } from "../src/storage/memoryStore";
import { createBackupStore, createMediaStore } from "../src/storage/config";
import { loadEnv, ConfigError } from "../src/config/env";
import { encryptSecret, decryptSecret } from "../src/crypto/secrets";
import { isolateExistingTenants, verifyRestrictedConnection } from "../src/provisioning/isolateTenants";

const collect = async (r: Readable) => { const parts: Buffer[] = []; for await (const c of r) parts.push(c as Buffer); return Buffer.concat(parts); };
const enc = async (plain: Buffer, key: Buffer, kid = "k1") => collect(encryptStream(Readable.from([plain]), key, kid));
const dec = async (blob: Buffer, resolve: (k: string) => Buffer | null) => collect(decryptStream(Readable.from([blob]), resolve));
const KEY = randomBytes(32), KEY2 = randomBytes(32);
const only = (key: Buffer, id = "k1") => (k: string) => (k === id ? key : null);

describe("backup file encryption", () => {
  it("round-trips empty, small, exactly one chunk, and multi-chunk data", async () => {
    for (const n of [0, 1, 1000, CHUNK - 1, CHUNK, CHUNK + 1, 3 * CHUNK + 12345]) {
      const plain = randomBytes(n);
      const blob = await enc(plain, KEY);
      expect((await dec(blob, only(KEY))).equals(plain), `size ${n}`).toBe(true);
    }
  });
  it("is randomised (same data, different file every time) and hides the content", async () => {
    const plain = Buffer.from("SENTINEL-PLAINTEXT-".repeat(100));
    const a = await enc(plain, KEY), b = await enc(plain, KEY);
    expect(a.equals(b)).toBe(false);
    expect(a.includes(Buffer.from("SENTINEL-PLAINTEXT"))).toBe(false);
  });
  it("refuses the wrong key, an unknown key id, and something that is not a backup", async () => {
    const blob = await enc(randomBytes(5000), KEY);
    await expect(dec(blob, only(KEY2))).rejects.toThrow(/wrong key|damaged/);
    await expect(dec(blob, only(KEY, "other"))).rejects.toThrow(/no key available/);
    await expect(dec(Buffer.from("hello world, definitely not a backup"), only(KEY))).rejects.toBeInstanceOf(BackupCryptoError);
    await expect(dec(Buffer.alloc(0), only(KEY))).rejects.toBeInstanceOf(BackupCryptoError);
  });
  it("reads old backups with an old key after rotation (by key id)", async () => {
    const blob = await enc(Buffer.from("old data"), KEY, "2025-key");
    const resolve = (k: string) => (k === "2026-key" ? KEY2 : k === "2025-key" ? KEY : null);
    expect((await dec(blob, resolve)).toString()).toBe("old data");
  });
  it("detects ANY change: flipped bytes anywhere, truncation, extra data, removed or reordered chunks", async () => {
    const plain = randomBytes(3 * CHUNK + 500);
    const blob = await enc(plain, KEY);
    const headerLen = 22 + 2;
    for (const pos of [6, 10, headerLen + 10, Math.floor(blob.length / 2), blob.length - 1, blob.length - 20]) {
      const t = Buffer.from(blob); t[pos] = t[pos]! ^ 0x01;
      await expect(dec(t, only(KEY)), `flip at ${pos}`).rejects.toBeInstanceOf(BackupCryptoError);
    }
    await expect(dec(blob.subarray(0, blob.length - 1), only(KEY))).rejects.toBeInstanceOf(BackupCryptoError);   // cut inside the last chunk
    const frame = 4 + CHUNK + 16;                                                                                  // cut exactly at a chunk boundary
    await expect(dec(blob.subarray(0, headerLen + frame), only(KEY))).rejects.toThrow(/cut short|truncated|damaged/);
    await expect(dec(Buffer.concat([blob, randomBytes(30)]), only(KEY))).rejects.toBeInstanceOf(BackupCryptoError);
    const chunks = [0, 1, 2, 3].map((i) => blob.subarray(headerLen + i * frame, i === 3 ? undefined : headerLen + (i + 1) * frame));
    await expect(dec(Buffer.concat([blob.subarray(0, headerLen), chunks[1]!, chunks[0]!, chunks[2]!, chunks[3]!]), only(KEY))).rejects.toThrow(/damaged|reordered/);
    await expect(dec(Buffer.concat([blob.subarray(0, headerLen), chunks[0]!, chunks[2]!, chunks[3]!]), only(KEY))).rejects.toThrow(/damaged|reordered/);
  });
  it("encrypts and decrypts files and reports sizes and checksums of both sides", async () => {
    const dir = mkdtempSync(join(tmpdir(), "enc-"));
    try {
      const data = randomBytes(2 * CHUNK + 77); writeFileSync(join(dir, "p"), data);
      const e = await encryptFile(join(dir, "p"), join(dir, "e"), KEY, "k1");
      expect(e.plaintextBytes).toBe(data.length); expect(e.encryptedBytes).toBe(readFileSync(join(dir, "e")).length);
      const d = await decryptFile(join(dir, "e"), join(dir, "d"), only(KEY));
      expect(d.plaintextSha256).toBe(e.plaintextSha256); expect(readFileSync(join(dir, "d")).equals(data)).toBe(true);
      await expect(encryptFile(join(dir, "p"), join(dir, "e"), KEY, "k1")).rejects.toThrow(); // never overwrites an existing file
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("rejects a key that is not 32 bytes", () => { expect(() => parseBackupKey(Buffer.alloc(16).toString("base64"))).toThrow(BackupCryptoError); });
});

describe("retention policy", () => {
  const day = (n: number, h = 3) => new Date(Date.UTC(2026, 5, 30 - n, h));
  it("keeps recent days, weeks and months, plus the newest three and the newest verified, and removes the rest", () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({ id: `b${i}`, created_at: day(i), status: i === 150 ? "verified" : "uploaded" }));
    const { keep, remove } = planRetention(rows, { daily: 7, weekly: 4, monthly: 6 });
    expect(keep).toContain("b0"); expect(keep).toContain("b1"); expect(keep).toContain("b2");
    for (let i = 0; i < 7; i++) expect(keep).toContain(`b${i}`);                 // last 7 days
    expect(keep).toContain("b150");                                               // newest verified is protected whatever its age
    expect(keep.length).toBeLessThan(25); expect(remove.length).toBe(200 - keep.length);
    expect(remove).toContain("b60");
    expect(new Set([...keep, ...remove]).size).toBe(200);
  });
  it("keeps one per day when several are made in a day, and never removes the only backup", () => {
    const rows = [{ id: "a", created_at: day(0, 1), status: "uploaded" }, { id: "b", created_at: day(0, 5), status: "uploaded" }, { id: "c", created_at: day(0, 9), status: "uploaded" }, { id: "d", created_at: day(0, 12), status: "uploaded" }];
    expect(planRetention(rows, { daily: 1, weekly: 0, monthly: 0 }).keep.sort()).toEqual(["b", "c", "d"]);                // newest three always kept
    expect(planRetention([{ id: "only", created_at: day(900), status: "uploaded" }], { daily: 1, weekly: 0, monthly: 0 })).toEqual({ keep: ["only"], remove: [] });
  });
});

describe("backing up real databases", () => {
  let w: Awaited<ReturnType<typeof createTestWorld>>; let mgr: TenantConnectionManager; let s3: LocalS3;
  let deps: BackupDeps; let tmp: string; const leaks: string[] = [];
  let A: { id: string; pool: pg.Pool }, B: { id: string; pool: pg.Pool };
  const controlUrl = () => { const u = new URL(ADMIN_URL); u.pathname = `/${controlDb}`; return u.toString(); };
  let controlDb = "";
  const dropped: string[] = [];

  beforeAll(async () => {
    w = await createTestWorld(); mgr = new TenantConnectionManager(w.control, w.masterKey);
    controlDb = (await w.control.query("SELECT current_database() AS d")).rows[0].d;
    const mk = async (slug: string, marker: string) => {
      const t = await provisionTenant(w.control, w.provider, w.masterKey, { slug, businessName: slug, packageTier: 4, templateKey: "ecommerce-pro" });
      const pool = await mgr.getPool(t.tenantId);
      await pool.query("INSERT INTO inquiries (name, email, message) VALUES ($1,'x@y.test',$2)", [`Customer of ${slug}`, marker]).catch(async () => {
        await pool.query("INSERT INTO shop_categories (name, slug) VALUES ($1,$2)", [marker, slug]);
      });
      return { id: t.tenantId, pool };
    };
    A = await mk("bk-a", "SENTINEL-PLAINTEXT-AAA"); B = await mk("bk-b", "SENTINEL-PLAINTEXT-BBB");
    s3 = await startLocalS3("backups-test");
    tmp = mkdtempSync(join(tmpdir(), "bk-work-"));
    deps = { control: w.control, store: s3.store({ keyPrefix: "env-test/", retries: 1, retryBaseMs: 5 }), controlUrl: controlUrl(), masterKey: w.masterKey, backupKey: KEY, keyId: "k1", tmpDir: tmp,
      retention: { daily: 7, weekly: 4, monthly: 6 } };
    leaks.push(w.masterKey, KEY.toString("base64"), s3.creds.secretAccessKey);
  }, 240_000);
  afterAll(async () => {
    const a = new pg.Client({ connectionString: ADMIN_URL }); await a.connect();
    for (const d of dropped) await a.query(`DROP DATABASE IF EXISTS "${d}" WITH (FORCE)`).catch(() => {});
    await a.end();
    await mgr.closeAll(); await s3.stop(); s3.cleanup(); rmSync(tmp, { recursive: true, force: true }); await w.cleanup();
  }, 180_000);

  it("backs up the control database and every client, encrypted, to the backup bucket, leaving nothing readable behind", async () => {
    const r = await runBackup(deps, { actor: "test" });
    expect(r.status).toBe("completed");
    expect(r.items.map((i) => i.label).sort()).toEqual(["bk-a", "bk-b", "control"]);
    expect(readdirSync(tmp)).toEqual([]);                                        // no temporary (unencrypted) dump left on disk
    const keys = [...(await deps.store.list("control")), ...(await deps.store.list("tenants"))];
    expect(keys.filter((k) => k.endsWith(".dump.enc"))).toHaveLength(3);
    expect(keys.filter((k) => k.endsWith(".manifest.json"))).toHaveLength(3);
    for (const k of keys.filter((k) => k.endsWith(".dump.enc"))) {
      const body = Buffer.from((await deps.store.get(k))!.body);
      expect(body.subarray(0, 4).toString()).toBe("SPBK");
      expect(body.includes(Buffer.from("SENTINEL-PLAINTEXT"))).toBe(false);       // customer data is not readable in the bucket
      expect(body.includes(Buffer.from("PGDMP"))).toBe(false);
    }
    const id = (await latestBackup(deps, "bk-a"))!;
    const row = (await w.control.query("SELECT * FROM backup_items WHERE id=$1", [id])).rows[0];
    const m = await readManifest(deps.store, row.manifest_key);
    expect(m).toMatchObject({ format: "SPBK1", label: "bk-a", keyId: "k1", database: row.database_name });
    expect(JSON.stringify(m)).not.toContain(w.masterKey);
    expect(Object.keys(m!.rowCounts).length).toBeGreaterThan(5);
    // nothing secret in the catalogue, the run summaries or any error text
    const catalogue = JSON.stringify((await w.control.query("SELECT * FROM backup_items")).rows) + JSON.stringify((await w.control.query("SELECT * FROM backup_runs")).rows);
    for (const secret of leaks) expect(catalogue.includes(secret)).toBe(false);
  }, 120_000);

  it("verifies: checksum, decryption, content checksum, readable by PostgreSQL", async () => {
    for (const label of ["control", "bk-a", "bk-b"]) {
      const v = await verifyBackup(deps, (await latestBackup(deps, label))!);
      expect(v.ok, `${label}: ${v.error}`).toBe(true);
      expect(v.checks).toHaveLength(4);
    }
    expect((await backupStatus(w.control)).every((s) => s.lastVerifiedAt !== null)).toBe(true);
  }, 120_000);

  it("restore test: restores into a throwaway database, compares every table's row count, and cleans up", async () => {
    const before = (await new pg.Client({ connectionString: ADMIN_URL }).connect().then(async () => 0).catch(() => 0));
    void before;
    const r = await restoreTest(deps, (await latestBackup(deps, "bk-a"))!, ADMIN_URL);
    expect(r).toMatchObject({ ok: true, mismatches: [] });
    expect(r.tables).toBeGreaterThan(5);
    const a = new pg.Client({ connectionString: ADMIN_URL }); await a.connect();
    expect((await a.query("SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'restore_test_%'")).rows[0].n).toBe(0);
    await a.end();
    expect((await backupStatus(w.control)).find((s) => s.label === "bk-a")!.lastRestoreTestAt).not.toBeNull();
    expect((await restoreTest(deps, (await latestBackup(deps, "control"))!, ADMIN_URL)).ok).toBe(true);
  }, 120_000);

  it("a restored client database contains that client's data and none of another client's", async () => {
    const id = (await latestBackup(deps, "bk-a"))!;
    const name = "restore_bk_a_check"; dropped.push(name);
    expect(await restoreToNewDatabase(deps, id, ADMIN_URL, name)).toEqual({ ok: true });
    const u = new URL(ADMIN_URL); u.pathname = `/${name}`;
    const c = new pg.Client({ connectionString: u.toString() }); await c.connect();
    const text = JSON.stringify((await c.query("SELECT * FROM inquiries")).rows) + JSON.stringify((await c.query("SELECT * FROM shop_categories")).rows);
    await c.end();
    expect(text).toContain("SENTINEL-PLAINTEXT-AAA"); expect(text).not.toContain("SENTINEL-PLAINTEXT-BBB");
  }, 120_000);

  it("disaster recovery: a client's lost database is restored from backup and put back into service under its own restricted login", async () => {
    const id = (await latestBackup(deps, "bk-a"))!;
    const row = (await w.control.query("SELECT database_name FROM tenant_databases WHERE tenant_id=$1", [A.id])).rows[0];
    const live = row.database_name as string, restored = "restore_bk_a_swap", old = `${live}_lost`; dropped.push(restored, old);
    // The disaster: the client's data is wrecked.
    await A.pool.query("DELETE FROM inquiries"); await A.pool.query("DELETE FROM shop_categories");
    expect(await restoreToNewDatabase(deps, id, ADMIN_URL, restored)).toEqual({ ok: true });
    // Operator steps (docs/09-backups.md): move the damaged database aside, give the restored one the live name, repair ownership.
    const admin = new pg.Client({ connectionString: ADMIN_URL }); await admin.connect();
    await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ANY($1) AND pid <> pg_backend_pid()", [[live, restored]]);
    await admin.query(`ALTER DATABASE "${live}" RENAME TO "${old}"`);
    await admin.query(`ALTER DATABASE "${restored}" RENAME TO "${live}"`);
    await admin.end();
    const r = await isolateExistingTenants(w.control, w.provider, w.masterKey, { onlySlug: "bk-a", repair: true }, "test");
    expect(r[0]).toMatchObject({ status: "repaired" });
    const conn = decryptSecret((await w.control.query("SELECT conn_encrypted FROM tenant_databases WHERE tenant_id=$1", [A.id])).rows[0].conn_encrypted, w.masterKey);
    expect(await verifyRestrictedConnection(conn)).toEqual({ ok: true });
    const p = new pg.Pool({ connectionString: conn, max: 1 });
    try {
      const text = JSON.stringify((await p.query("SELECT * FROM inquiries")).rows) + JSON.stringify((await p.query("SELECT * FROM shop_categories")).rows);
      expect(text).toContain("SENTINEL-PLAINTEXT-AAA");                         // the data is back
      await p.query("INSERT INTO shop_categories (name, slug) VALUES ('after restore','after-restore')");   // and the app can write again
      expect((await p.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public' AND tableowner <> current_user")).rows[0].n).toBe(0);
    } finally { await p.end(); }
    expect((await isolateExistingTenants(w.control, w.provider, w.masterKey, { onlySlug: "bk-a" }))[0]!.status).toBe("already");
  }, 120_000);

  it("never restores over an existing or live-looking database", async () => {
    const id = (await latestBackup(deps, "bk-a"))!;
    expect(await restoreToNewDatabase(deps, id, ADMIN_URL, "restore_bk_a_check")).toMatchObject({ ok: false });   // already exists
    const live = (await w.control.query("SELECT database_name FROM tenant_databases LIMIT 1")).rows[0].database_name;
    expect(await restoreToNewDatabase(deps, id, ADMIN_URL, live)).toMatchObject({ ok: false });
    expect(await restoreToNewDatabase(deps, id, ADMIN_URL, "postgres")).toMatchObject({ ok: false });
    expect(await restoreToNewDatabase(deps, id, ADMIN_URL, "restore_x; DROP DATABASE y")).toMatchObject({ ok: false });
    expect(await restoreToNewDatabase(deps, "00000000-0000-0000-0000-000000000000", ADMIN_URL, "restore_nothing")).toEqual({ ok: false, error: "no such backup" });
  });

  it("detects a backup whose row counts do not match, and a wrong key", async () => {
    const id = (await latestBackup(deps, "bk-b"))!;
    const orig = (await w.control.query("SELECT row_counts FROM backup_items WHERE id=$1", [id])).rows[0].row_counts;
    const wrong = { ...orig, "public.inquiries": 999 };
    await w.control.query("UPDATE backup_items SET row_counts=$2 WHERE id=$1", [id, JSON.stringify(wrong)]);
    const r = await restoreTest(deps, id, ADMIN_URL);
    expect(r.ok).toBe(false); expect(r.mismatches.join()).toMatch(/inquiries: backup had 999 rows, restore has/);
    await w.control.query("UPDATE backup_items SET row_counts=$2 WHERE id=$1", [id, JSON.stringify(orig)]);
    const bad = await verifyBackup({ ...deps, backupKey: KEY2 }, id);
    expect(bad.ok).toBe(false); expect(bad.error).toMatch(/wrong key|damaged/);
    expect((await verifyBackup(deps, id)).ok).toBe(true);
  }, 120_000);

  it("separates what the backup bucket holds per client and per date", async () => {
    const keys = [...(await deps.store.list("control")), ...(await deps.store.list("tenants"))].filter((k) => k.endsWith(".dump.enc"));
    expect(keys.some((k) => /^control\/\d{4}\/\d{2}\//.test(k))).toBe(true);
    expect(keys.some((k) => /^tenants\/bk-a\/\d{4}\/\d{2}\//.test(k))).toBe(true);
    expect(keys.some((k) => /^tenants\/bk-b\//.test(k))).toBe(true);
  });
});

describe("failure handling (in-memory store)", () => {
  let w: Awaited<ReturnType<typeof createTestWorld>>; let tmp: string; let controlUrl = ""; let controlDb = "";
  beforeAll(async () => {
    w = await createTestWorld(); tmp = mkdtempSync(join(tmpdir(), "bk-fail-"));
    controlDb = (await w.control.query("SELECT current_database() AS d")).rows[0].d;
    const u = new URL(ADMIN_URL); u.pathname = `/${controlDb}`; controlUrl = u.toString();
  }, 120_000);
  afterAll(async () => { rmSync(tmp, { recursive: true, force: true }); await w.cleanup(); }, 120_000);
  const mk = (store: MemoryObjectStore, over: Partial<BackupDeps> = {}): BackupDeps => ({ control: w.control, store, controlUrl, masterKey: w.masterKey, backupKey: KEY, keyId: "k1", tmpDir: tmp, retention: { daily: 3, weekly: 0, monthly: 0 }, ...over });

  it("an interrupted upload fails that item only, leaves nothing behind, and the next run succeeds", async () => {
    const store = new MemoryObjectStore(); const d = mk(store);
    store.failNext("put", 1, false);
    const r1 = await runBackup(d, { actor: "t", only: ["control"] });
    expect(r1.status).toBe("failed"); expect(r1.items[0]!.error).toMatch(/injected put failure/);
    expect(readdirSync(tmp)).toEqual([]);
    expect([...store.objects.keys()]).toEqual([]);                                  // no half-uploaded backup
    expect((await w.control.query("SELECT status FROM backup_items WHERE label='control' ORDER BY created_at DESC LIMIT 1")).rows[0].status).toBe("failed");
    expect(await latestBackup(d, "control")).toBeNull();                            // a failed attempt is never offered as a backup
    const r2 = await runBackup(d, { actor: "t", only: ["control"] });
    expect(r2.status).toBe("completed");
  }, 120_000);

  it("one client failing does not stop the others, and the error shows no secrets", async () => {
    const t1 = await provisionTenant(w.control, w.provider, w.masterKey, { slug: "bk-ok", businessName: "ok", packageTier: 3, templateKey: "ecommerce" });
    const t2 = await provisionTenant(w.control, w.provider, w.masterKey, { slug: "bk-broken", businessName: "broken", packageTier: 3, templateKey: "ecommerce" });
    await w.control.query("UPDATE tenant_databases SET conn_encrypted=$2 WHERE tenant_id=$1", [t2.tenantId, encryptSecret("postgres://nobody:TOP-SECRET-PW@127.0.0.1:5432/does_not_exist", w.masterKey)]);
    const store = new MemoryObjectStore(); const d = mk(store);
    const r = await runBackup(d, { actor: "t", only: ["bk-ok", "bk-broken"] });
    expect(r.status).toBe("partial");
    expect(r.items.find((i) => i.label === "bk-ok")!.ok).toBe(true);
    const bad = r.items.find((i) => i.label === "bk-broken")!;
    expect(bad.ok).toBe(false); expect(JSON.stringify(bad)).not.toContain("TOP-SECRET-PW");
    expect(JSON.stringify((await w.control.query("SELECT * FROM backup_items")).rows)).not.toContain("TOP-SECRET-PW");
    expect(t1.tenantId).toBeTruthy();
  }, 120_000);

  it("damaged or missing backups are detected, recorded, and never offered as good", async () => {
    const store = new MemoryObjectStore(); const d = mk(store);
    await runBackup(d, { actor: "t", only: ["control"] });
    const id = (await latestBackup(d, "control"))!;
    const row = (await w.control.query("SELECT object_key FROM backup_items WHERE id=$1", [id])).rows[0];
    const original = Uint8Array.from(store.objects.get(row.object_key)!.body);
    const damaged = Uint8Array.from(original); damaged[Math.floor(damaged.length / 2)] = (damaged[Math.floor(damaged.length / 2)] ?? 0) ^ 0xff;
    store.tamper(row.object_key, damaged);
    const v = await verifyBackup(d, id);
    expect(v.ok).toBe(false); expect(v.error).toMatch(/checksum/);
    expect((await w.control.query("SELECT error FROM backup_items WHERE id=$1", [id])).rows[0].error).toMatch(/checksum/);
    expect((await restoreTest(d, id, ADMIN_URL)).ok).toBe(false);
    store.objects.delete(row.object_key);
    expect((await verifyBackup(d, id)).error).toMatch(/missing/);
    expect((await verifyBackup(d, "00000000-0000-0000-0000-000000000000")).ok).toBe(false);
  }, 120_000);

  it("prunes by policy: dry run changes nothing; a real run removes only expired backups, objects and manifests, and keeps the newest verified", async () => {
    const store = new MemoryObjectStore(); const d = mk(store);
    await w.control.query("UPDATE backup_items SET status='pruned' WHERE label='control'");   // start from a clean slate for this source
    for (let i = 14; i >= 0; i--) await runBackup(d, { actor: "t", only: ["control"], now: new Date(Date.UTC(2026, 6, 30 - i, 3)) });
    expect(store.objects.size).toBe(30);                                  // 15 backups + 15 manifests
    const oldest = (await w.control.query("SELECT id FROM backup_items WHERE label='control' AND status='uploaded' ORDER BY created_at LIMIT 1")).rows[0].id;
    await verifyBackup(d, oldest);                                        // the oldest is the newest *verified*: protected
    const dry = await pruneBackups(d, { actor: "t", dryRun: true });
    const plan = dry.plans.find((p) => p.label === "control")!;
    expect(store.objects.size).toBe(30); expect(plan.remove.length).toBe(11); expect(plan.keep.length).toBe(4);
    const real = await pruneBackups(d, { actor: "t" });
    const left = (await w.control.query("SELECT id, status FROM backup_items WHERE label='control' AND status IN ('uploaded','verified')")).rows;
    expect(left.map((r) => r.id)).toContain(oldest);
    expect(left.length).toBe(3 + 1);                                      // newest 3 (also the last 3 days) + the verified one
    expect(real.removed).toBe(11);
    expect(store.objects.size).toBe(left.length * 2);                     // objects and manifests removed together
    expect((await w.control.query("SELECT count(*)::int AS n FROM backup_items WHERE status='pruned'")).rows[0].n).toBeGreaterThanOrEqual(11);
    expect((await verifyBackup(d, oldest)).ok).toBe(true);                // what is kept is still restorable
  }, 240_000);
});

describe("backups stay logically separate from image storage", () => {
  const base = { APP_ENV: "development", CONTROL_DATABASE_URL: "postgres://u:p@localhost/x", TENANT_DB_PROVIDER: "local-postgres", SECRETS_MASTER_KEY: Buffer.alloc(32, 1).toString("base64") };
  const media = { MEDIA_STORAGE: "s3", MEDIA_S3_ENDPOINT: "https://acc.r2.cloudflarestorage.com", MEDIA_S3_BUCKET: "shoppro-media", MEDIA_S3_ACCESS_KEY_ID: "media-id", MEDIA_S3_SECRET_ACCESS_KEY: "media-secret" };
  const backup = { BACKUP_STORAGE: "s3", BACKUP_S3_ENDPOINT: "https://acc.r2.cloudflarestorage.com", BACKUP_S3_BUCKET: "shoppro-backups", BACKUP_S3_ACCESS_KEY_ID: "backup-id", BACKUP_S3_SECRET_ACCESS_KEY: "backup-secret", BACKUP_ENCRYPTION_KEY: KEY.toString("base64") };
  it("accepts a separate bucket, separate credentials and a separate key", () => {
    const env = loadEnv({ ...base, ...media, ...backup });
    expect(createBackupStore(env)?.name).toBe("s3:shoppro-backups"); expect(createMediaStore(env)?.name).toBe("s3:shoppro-media");
  });
  it("refuses the same bucket, the same credentials, the master key as backup key, or a missing/short key", () => {
    expect(() => loadEnv({ ...base, ...media, ...backup, BACKUP_S3_BUCKET: "shoppro-media" })).toThrow(/different bucket/);
    expect(() => loadEnv({ ...base, ...media, ...backup, BACKUP_S3_ACCESS_KEY_ID: "media-id" })).toThrow(/different storage credentials/);
    expect(() => loadEnv({ ...base, ...media, ...backup, BACKUP_S3_SECRET_ACCESS_KEY: "media-secret" })).toThrow(/different storage credentials/);
    expect(() => loadEnv({ ...base, ...media, ...backup, BACKUP_ENCRYPTION_KEY: base.SECRETS_MASTER_KEY })).toThrow(/different from SECRETS_MASTER_KEY/);
    expect(() => loadEnv({ ...base, ...backup, BACKUP_ENCRYPTION_KEY: undefined })).toThrow(ConfigError);
    expect(() => loadEnv({ ...base, ...backup, BACKUP_ENCRYPTION_KEY: Buffer.alloc(16).toString("base64") })).toThrow(/32 random bytes/);
    expect(() => loadEnv({ ...base, APP_ENV: "production", CONTROL_DATABASE_URL: "postgres://app:p@db.example.com/x", ...backup, BACKUP_S3_ENDPOINT: "http://insecure.example.com" })).toThrow(ConfigError);
  });
  it("is off by default", () => { const env = loadEnv(base); expect(env.BACKUP_STORAGE).toBe("none"); expect(createBackupStore(env)).toBeNull(); });
});
