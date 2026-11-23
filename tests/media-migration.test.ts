import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { mkdtempSync, symlinkSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { ADMIN_URL, createTestWorld } from "./helpers";
import { startLocalS3, type LocalS3 } from "./s3server";
import { provisionTenant } from "../src/provisioning/provisionTenant";
import { TenantConnectionManager } from "../src/tenancy/connectionManager";
import { entitlementsFor } from "../src/config/entitlements";
import { saveMedia } from "../src/store/media";
import { serveMedia, serveStats } from "../src/store/mediaServe";
import { MemoryObjectStore } from "../src/storage/memoryStore";
import { TenantStorage } from "../src/storage/tenantStorage";
import { runMigration, verifyAll, cutover, rollback, mirrorNewMedia, mediaStorageStatus, storageMode, findOrphans, deleteOrphans } from "../src/storage/mediaMigration";
import { runMigrations } from "../src/db/migrate";

const ENT = entitlementsFor(4);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const png = (n = 600) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(n)]);
const ACTOR = "ops@shoppro.test";

let w: Awaited<ReturnType<typeof createTestWorld>>;
let mgr: TenantConnectionManager;
let T: { A: { id: string; pool: pg.Pool }; B: { id: string; pool: pg.Pool } };
let s3: LocalS3;

async function addImages(pool: pg.Pool, n: number, kind: "product" | "logo" = "product"): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const r = await saveMedia(pool, ENT, { kind, filename: `p${i}.png`, alt: "x", bytes: png() }, "test");
    if (!r.ok) throw new Error(r.error);
    ids.push(r.id);
  }
  return ids;
}
const dbFingerprint = async (pool: pg.Pool) => (await pool.query(
  "SELECT md5(string_agg(id::text || kind || filename || content_type || size_bytes::text || alt || encode(data,'hex') || created_at::text, '|' ORDER BY id)) AS h, count(*)::int AS n FROM media")).rows[0] as { h: string | null; n: number };
const reset = async (pool: pg.Pool) => { await pool.query("DELETE FROM media"); await pool.query("UPDATE media_storage SET mode='database'"); await pool.query("DELETE FROM media_storage_events"); };

beforeAll(async () => {
  w = await createTestWorld();
  mgr = new TenantConnectionManager(w.control, w.masterKey);
  const mk = async (slug: string) => {
    const t = await provisionTenant(w.control, w.provider, w.masterKey, { slug, businessName: slug, packageTier: 4, templateKey: "ecommerce-pro" });
    return { id: t.tenantId, pool: await mgr.getPool(t.tenantId) };
  };
  T = { A: await mk("img-a"), B: await mk("img-b") };
  s3 = await startLocalS3("media-e2e");
}, 240_000);
afterAll(async () => { await mgr.closeAll(); await s3.stop(); s3.cleanup(); await w.cleanup(); }, 180_000);

describe("migrating one client's images to object storage", () => {
  it("a dry run writes nothing and reports the plan", async () => {
    await reset(T.A.pool);
    const ids = await addImages(T.A.pool, 4);
    const store = new MemoryObjectStore(); const st = new TenantStorage(store, T.A.id);
    const before = await dbFingerprint(T.A.pool);
    const r = await runMigration(T.A.pool, st, { actor: ACTOR, dryRun: true });
    expect(r).toMatchObject({ ok: true, report: { total: 4, wouldCopy: 4, copied: 0, failed: 0, storageReachable: true } });
    expect(store.objects.size).toBe(0);
    expect(store.calls.put).toBe(0);
    expect(await dbFingerprint(T.A.pool)).toEqual(before);
    expect((await mediaStorageStatus(T.A.pool))).toMatchObject({ none: 4, verified: 0, mode: "database" });
    expect(ids).toHaveLength(4);
  });

  it("copies and verifies every image; keeps the database copy, the ids and the serving mode untouched until cutover", async () => {
    const store = new MemoryObjectStore(); const st = new TenantStorage(store, T.A.id);
    const before = await dbFingerprint(T.A.pool);
    const ids: string[] = (await T.A.pool.query("SELECT id FROM media ORDER BY id")).rows.map((r) => r.id);
    const r = await runMigration(T.A.pool, st, { actor: ACTOR });
    expect(r).toMatchObject({ ok: true, report: { total: 4, copied: 4, failed: 0, conflicts: 0 } });
    expect(store.objects.size).toBe(4);
    for (const id of ids) {
      const o = store.objects.get(st.key("public", "media", id))!;
      const row = (await T.A.pool.query("SELECT data, sha256, storage_status, storage_sha256, storage_verified_at, content_type FROM media WHERE id=$1", [id])).rows[0];
      expect(row.storage_status).toBe("verified");
      expect(sha(o.body)).toBe(row.sha256); expect(row.storage_sha256).toBe(row.sha256); expect(sha(row.data)).toBe(row.sha256);
      expect(o.contentType).toBe(row.content_type);
      expect(o.metadata.tenant).toBe(T.A.id);
    }
    // The database fingerprint of the image content is unchanged (only the new bookkeeping columns differ).
    expect(await dbFingerprint(T.A.pool)).toEqual(before);
    // Still served from the database: the client has not been cut over.
    const served = await serveMedia(T.A.pool, ids[0]!, st);
    expect(served?.source).toBe("database");
    expect((await runMigration(T.A.pool, st, { actor: ACTOR })).ok && store.calls.put).toBe(4); // a second run copies nothing
  });

  it("cuts over only when everything is verified, serves from storage after, and rolls back instantly", async () => {
    const store = new MemoryObjectStore(); const st = new TenantStorage(store, T.A.id);
    await reset(T.A.pool);
    const ids = await addImages(T.A.pool, 3);
    expect(await cutover(T.A.pool, st, ACTOR)).toMatchObject({ ok: false, error: "not_ready" }); // nothing copied yet
    expect(await storageMode(T.A.pool)).toBe("database");
    await runMigration(T.A.pool, st, { actor: ACTOR });
    expect(await cutover(T.A.pool, st, ACTOR)).toEqual({ ok: true });
    expect(await storageMode(T.A.pool)).toBe("object");
    const fromObject = await serveMedia(T.A.pool, ids[0]!, st);
    expect(fromObject?.source).toBe("object");
    const dbBytes = (await T.A.pool.query("SELECT data FROM media WHERE id=$1", [ids[0]])).rows[0].data as Buffer;
    expect(Buffer.from(fromObject!.bytes).equals(dbBytes)).toBe(true);
    expect(await rollback(T.A.pool, ACTOR)).toEqual({ ok: true, wasObject: true });
    expect((await serveMedia(T.A.pool, ids[0]!, st))?.source).toBe("database");
    expect(store.objects.size).toBe(3); // rollback deletes nothing
    expect((await T.A.pool.query("SELECT kind, status FROM media_storage_events ORDER BY id")).rows.map((r) => `${r.kind}:${r.status}`)).toEqual(
      expect.arrayContaining(["migrate:completed", "cutover:completed", "rollback:completed", "cutover:refused"]));
  });

  it("with storage switched off or absent, every image is served from the database exactly as before", async () => {
    const [id] = (await T.A.pool.query("SELECT id FROM media LIMIT 1")).rows.map((r) => r.id as string);
    expect((await serveMedia(T.A.pool, id!, null))?.source).toBe("database");
    expect(await serveMedia(T.A.pool, "not-a-uuid", null)).toBeNull();
    expect(await serveMedia(T.A.pool, "99999999-9999-4999-8999-999999999999", null)).toBeNull();
  });
});

describe("failures never break a storefront image", () => {
  it("a partial migration leaves unfinished images served from the database; cutover is refused; resume finishes only what is left", async () => {
    await reset(T.A.pool);
    const ids = await addImages(T.A.pool, 6);
    const store = new MemoryObjectStore(); const st = new TenantStorage(store, T.A.id);
    store.failNext("put", 2, false);                 // two uploads fail for good
    const r1 = await runMigration(T.A.pool, st, { actor: ACTOR, retries: 0 });
    expect(r1).toMatchObject({ ok: true, report: { copied: 4, failed: 2 } });
    const s1 = await mediaStorageStatus(T.A.pool);
    expect(s1).toMatchObject({ verified: 4, failed: 2 });
    expect(await cutover(T.A.pool, st, ACTOR)).toMatchObject({ ok: false, error: "not_ready" });
    for (const id of ids) expect((await serveMedia(T.A.pool, id, st))?.source).toBe("database"); // nothing broken
    const putsBefore = store.calls.put;
    const r2 = await runMigration(T.A.pool, st, { actor: ACTOR });
    expect(r2).toMatchObject({ ok: true, report: { copied: 2, alreadyVerified: 4, failed: 0 } });
    expect(store.calls.put - putsBefore).toBe(2);   // resumed: only the failed two were copied
    expect(await cutover(T.A.pool, st, ACTOR)).toEqual({ ok: true });
    await rollback(T.A.pool, ACTOR);
  });

  it("retries transient failures and succeeds; does not hammer on permanent ones", async () => {
    await reset(T.A.pool); await addImages(T.A.pool, 3);
    const store = new MemoryObjectStore(); const st = new TenantStorage(store, T.A.id);
    store.failNext("put", 2, true);
    const r = await runMigration(T.A.pool, st, { actor: ACTOR, retries: 3 });
    expect(r).toMatchObject({ ok: true, report: { copied: 3, failed: 0 } });
    expect(store.calls.put).toBe(5); // 3 images + 2 retried attempts
  });

  it("stops after repeated storage outages and reports it; images stay served from the database", async () => {
    await reset(T.A.pool); const ids = await addImages(T.A.pool, 8);
    const store = new MemoryObjectStore(); const st = new TenantStorage(store, T.A.id);
    store.failNext("head", 1000, false);
    const r = await runMigration(T.A.pool, st, { actor: ACTOR, retries: 0, abortAfterUnavailable: 3 });
    expect(r).toMatchObject({ ok: true, report: { failed: 3 } });
    expect((r as { report: { aborted?: string } }).report.aborted).toMatch(/stopped/);
    expect((await serveMedia(T.A.pool, ids[0]!, st))?.source).toBe("database");
    expect((await T.A.pool.query("SELECT status FROM media_storage_events ORDER BY id DESC LIMIT 1")).rows[0].status).toBe("failed");
  });

  it("reports an unreachable bucket without changing anything", async () => {
    await reset(T.A.pool); await addImages(T.A.pool, 2);
    const store = new MemoryObjectStore(); const st = new TenantStorage(store, T.A.id);
    store.failNext("list", 5, false);
    const r = await runMigration(T.A.pool, st, { actor: ACTOR });
    expect(r).toMatchObject({ ok: true, report: { storageReachable: false } });
    expect((await mediaStorageStatus(T.A.pool))).toMatchObject({ none: 2, copied: 0, verified: 0 });
  });

  it("never overwrites an existing object: a different one is a conflict, an identical one is adopted", async () => {
    await reset(T.A.pool);
    const [a, b] = await addImages(T.A.pool, 2);
    const store = new MemoryObjectStore(); const st = new TenantStorage(store, T.A.id);
    await st.put("public", "media", a!, Buffer.from("SOMEONE ELSE'S BYTES"), "image/png");
    const rowB = (await T.A.pool.query("SELECT data, content_type FROM media WHERE id=$1", [b])).rows[0];
    await st.put("public", "media", b!, rowB.data, rowB.content_type); // an identical leftover from an interrupted run
    const r = await runMigration(T.A.pool, st, { actor: ACTOR });
    expect(r).toMatchObject({ ok: true, report: { conflicts: 1, adopted: 1, copied: 0 } });
    expect(Buffer.from(store.objects.get(st.key("public", "media", a!))!.body).toString()).toBe("SOMEONE ELSE'S BYTES"); // untouched
    expect((await T.A.pool.query("SELECT storage_status FROM media WHERE id=$1", [a])).rows[0].storage_status).toBe("failed");
    expect((await T.A.pool.query("SELECT storage_status FROM media WHERE id=$1", [b])).rows[0].storage_status).toBe("verified");
    expect((await runMigration(T.A.pool, st, { actor: ACTOR, dryRun: true }))).toMatchObject({ report: { conflicts: 1 } });
  });

  it("a damaged upload (read back differently) is never marked verified", async () => {
    await reset(T.A.pool);
    const [a] = await addImages(T.A.pool, 1);
    const store = new MemoryObjectStore(); const st = new TenantStorage(store, T.A.id);
    store.corruptReads(st.key("public", "media", a!));
    const r = await runMigration(T.A.pool, st, { actor: ACTOR, retries: 0 });
    expect(r).toMatchObject({ ok: true, report: { failed: 1 } });
    const row = (await T.A.pool.query("SELECT storage_status, storage_error FROM media WHERE id=$1", [a])).rows[0];
    expect(row.storage_status).toBe("failed"); expect(row.storage_error).toMatch(/checksum|size/);
    expect(await cutover(T.A.pool, st, ACTOR)).toMatchObject({ ok: false });
  });

  it("an object damaged or deleted AFTER cutover is detected: the database copy is served instead, byte for byte", async () => {
    await reset(T.A.pool);
    const ids = await addImages(T.A.pool, 3);
    const store = new MemoryObjectStore(); const st = new TenantStorage(store, T.A.id);
    await runMigration(T.A.pool, st, { actor: ACTOR }); await cutover(T.A.pool, st, ACTOR);
    const key0 = st.key("public", "media", ids[0]!), key1 = st.key("public", "media", ids[1]!);
    store.tamper(key0, Buffer.from("garbage")); store.objects.delete(key1);
    const fb = serveStats.fallbacks;
    for (const id of [ids[0]!, ids[1]!]) {
      const s = await serveMedia(T.A.pool, id, st);
      const db = (await T.A.pool.query("SELECT data FROM media WHERE id=$1", [id])).rows[0].data as Buffer;
      expect(s?.source).toBe("database"); expect(Buffer.from(s!.bytes).equals(db)).toBe(true);
    }
    expect(serveStats.fallbacks).toBe(fb + 2);
    expect((await serveMedia(T.A.pool, ids[2]!, st))?.source).toBe("object");
    store.failNext("get", 10, true);                  // storage outage: still served
    expect((await serveMedia(T.A.pool, ids[2]!, st))?.source).toBe("database");
    store.failNext("get", 0);                         // the outage is over
    const v = await verifyAll(T.A.pool, st, ACTOR);
    expect(v).toMatchObject({ ok: true, report: { failed: 2 } });
    expect(await rollback(T.A.pool, ACTOR)).toMatchObject({ ok: true });
  });

  it("a second run at the same time is refused; a dead run is recorded as interrupted", async () => {
    await reset(T.A.pool); await addImages(T.A.pool, 2);
    const store = new MemoryObjectStore(); const st = new TenantStorage(store, T.A.id);
    const holder = await T.A.pool.connect();
    await holder.query("SELECT pg_advisory_lock(hashtext('media-storage-migration'))");
    expect(await runMigration(T.A.pool, st, { actor: ACTOR })).toEqual({ ok: false, error: "busy" });
    await holder.query("SELECT pg_advisory_unlock(hashtext('media-storage-migration'))"); holder.release();
    await T.A.pool.query("INSERT INTO media_storage_events (kind, status, actor) VALUES ('migrate','running','crashed-process')");
    expect(await runMigration(T.A.pool, st, { actor: ACTOR })).toMatchObject({ ok: true });
    expect((await T.A.pool.query("SELECT status FROM media_storage_events WHERE actor='crashed-process'")).rows[0].status).toBe("interrupted");
  });

  it("new uploads are always saved in the database; in object mode they are mirrored, and a mirror failure never loses the image", async () => {
    await reset(T.A.pool);
    const store = new MemoryObjectStore(); const st = new TenantStorage(store, T.A.id);
    const [first] = await addImages(T.A.pool, 1); await runMigration(T.A.pool, st, { actor: ACTOR }); await cutover(T.A.pool, st, ACTOR);
    const [fresh] = await addImages(T.A.pool, 1);
    expect(await mirrorNewMedia(T.A.pool, st, fresh!)).toBe(true);
    expect((await serveMedia(T.A.pool, fresh!, st))?.source).toBe("object");
    const [flaky] = await addImages(T.A.pool, 1);
    store.failNext("head", 5, false);
    expect(await mirrorNewMedia(T.A.pool, st, flaky!)).toBe(false);
    store.failNext("head", 0);                        // the outage is over
    expect((await serveMedia(T.A.pool, flaky!, st))?.source).toBe("database");
    expect((await mediaStorageStatus(T.A.pool))).toMatchObject({ failed: 1 });
    expect(await cutover(T.A.pool, st, ACTOR)).toEqual({ ok: true });   // already cut over; stays so, unverified ones fall back
    await runMigration(T.A.pool, st, { actor: ACTOR });                  // the next run repairs it
    expect((await serveMedia(T.A.pool, flaky!, st))?.source).toBe("object");
    await rollback(T.A.pool, ACTOR);
    const [more] = await addImages(T.A.pool, 1);
    expect(await mirrorNewMedia(T.A.pool, st, more!)).toBe(false);       // database mode: nothing is written to storage
    expect(store.objects.has(st.key("public", "media", more!))).toBe(false);
    expect(first).toBeTruthy();
  });
});

describe("tenant isolation of images and files", () => {
  it("one client cannot reach another's images by guessing ids, through the serving code, the storage layer or listings", async () => {
    await reset(T.A.pool); await reset(T.B.pool);
    const idsA = await addImages(T.A.pool, 2), idsB = await addImages(T.B.pool, 2);
    const store = new MemoryObjectStore();
    const sa = new TenantStorage(store, T.A.id), sb = new TenantStorage(store, T.B.id);
    await runMigration(T.A.pool, sa, { actor: ACTOR }); await runMigration(T.B.pool, sb, { actor: ACTOR });
    await cutover(T.A.pool, sa, ACTOR); await cutover(T.B.pool, sb, ACTOR);
    // Serving: the id of B's image asked on A's site finds nothing (A's database does not hold it).
    for (const id of idsB) expect(await serveMedia(T.A.pool, id, sa)).toBeNull();
    for (const id of idsA) expect(await serveMedia(T.B.pool, id, sb)).toBeNull();
    // Storage: A's view of B's id is empty even though the object exists in the bucket under B's folder.
    for (const id of idsB) { expect(await sa.get("public", "media", id)).toBeNull(); expect(await sa.exists("public", "media", id)).toBe(false); }
    expect((await sa.list("public", "media")).sort()).toEqual([...idsA].sort());
    expect(store.objects.size).toBe(4);
    // A cannot delete B's object, and cannot overwrite it.
    await sa.delete("public", "media", idsB[0]!);
    expect(store.objects.has(sb.key("public", "media", idsB[0]!))).toBe(true);
    // A planted object in A's folder that claims to be B's is refused.
    const planted = idsB[0]!;
    store.objects.set(sa.key("public", "media", planted), { ...store.objects.get(sb.key("public", "media", planted))! });
    await expect(sa.get("public", "media", planted)).rejects.toMatchObject({ code: "forbidden" });
    // ... and the serving layer falls back safely instead of serving it.
    expect(await serveMedia(T.A.pool, planted, sa)).toBeNull();
    store.objects.delete(sa.key("public", "media", planted));
    await rollback(T.A.pool, ACTOR); await rollback(T.B.pool, ACTOR);
  });

  it("the public image route serves images only, never private files, and private files need authorized access", async () => {
    await reset(T.A.pool);
    const store = new MemoryObjectStore(); const sa = new TenantStorage(store, T.A.id);
    const [img] = await addImages(T.A.pool, 1);
    const privateId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    await sa.put("private", "documents", privateId, Buffer.from("%PDF invoice"), "application/pdf");
    expect(await serveMedia(T.A.pool, privateId, sa)).toBeNull();                        // not an image of this site
    await T.A.pool.query("INSERT INTO media (id, kind, filename, content_type, size_bytes, data, created_by) SELECT $1, 'product', 'x.png', 'image/png', size_bytes, data, 'x' FROM media WHERE id=$2", [privateId, img]);
    await runMigration(T.A.pool, sa, { actor: ACTOR }); await cutover(T.A.pool, sa, ACTOR);
    const served = await serveMedia(T.A.pool, privateId, sa);                            // even with the same id, the public area is used
    expect(served?.contentType).toBe("image/png"); expect(Buffer.from(served!.bytes).toString()).not.toContain("%PDF");
    expect(await sa.exists("public", "documents", privateId)).toBe(false);
    expect(await findOrphans(T.A.pool, sa)).toEqual([]);                                 // private files are not "orphan images"
    await rollback(T.A.pool, ACTOR);
  });

  it("orphans are only listed unless deletion is confirmed, and deletion stays inside one client", async () => {
    await reset(T.A.pool); await reset(T.B.pool);
    const store = new MemoryObjectStore(); const sa = new TenantStorage(store, T.A.id), sb = new TenantStorage(store, T.B.id);
    const [a1] = await addImages(T.A.pool, 1); await addImages(T.B.pool, 1);
    await runMigration(T.A.pool, sa, { actor: ACTOR }); await runMigration(T.B.pool, sb, { actor: ACTOR });
    const ghost = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    await sa.put("public", "media", ghost, Buffer.from("deleted image"), "image/png");
    await sb.put("public", "media", ghost, Buffer.from("B ghost"), "image/png");
    expect(await findOrphans(T.A.pool, sa)).toEqual([ghost]);
    expect(await deleteOrphans(T.A.pool, sa, ACTOR, false)).toEqual({ ok: false, error: "confirmation_required" });
    expect(store.objects.size).toBe(4);
    expect(await deleteOrphans(T.A.pool, sa, ACTOR, true)).toEqual({ ok: true, deleted: 1 });
    expect(await sa.exists("public", "media", ghost)).toBe(false);
    expect(await sb.exists("public", "media", ghost)).toBe(true);                       // B untouched
    expect(await sa.exists("public", "media", a1!)).toBe(true);
    expect((await T.A.pool.query("SELECT count(*)::int AS n FROM media")).rows[0].n).toBe(1); // database untouched
  });
});

describe("end to end against a real S3-compatible server", () => {
  it("migrates, verifies, cuts over, survives an outage with the database fallback, and rolls back", async () => {
    await reset(T.A.pool);
    const ids = await addImages(T.A.pool, 5);
    const fingerprint = await dbFingerprint(T.A.pool);
    const st = new TenantStorage(s3.store({ keyPrefix: "e2e/", retries: 1, retryBaseMs: 5 }), T.A.id);
    expect(await runMigration(T.A.pool, st, { actor: ACTOR, dryRun: true })).toMatchObject({ report: { wouldCopy: 5, storageReachable: true } });
    expect(await runMigration(T.A.pool, st, { actor: ACTOR })).toMatchObject({ ok: true, report: { copied: 5, failed: 0 } });
    expect(await verifyAll(T.A.pool, st, ACTOR)).toMatchObject({ ok: true, report: { failed: 0 } });
    expect(await cutover(T.A.pool, st, ACTOR)).toEqual({ ok: true });
    expect((await serveMedia(T.A.pool, ids[0]!, st))?.source).toBe("object");
    expect((await st.list("public", "media")).length).toBe(5);
    await s3.stop();                                                       // outage
    expect((await serveMedia(T.A.pool, ids[0]!, st))?.source).toBe("database");
    await s3.start();
    expect((await serveMedia(T.A.pool, ids[0]!, st))?.source).toBe("object");
    await rollback(T.A.pool, ACTOR);
    expect((await serveMedia(T.A.pool, ids[0]!, st))?.source).toBe("database");
    expect(await dbFingerprint(T.A.pool)).toEqual(fingerprint);           // the database copies were never touched
    expect((await st.list("public", "media")).length).toBe(5);             // and nothing was deleted from storage
  }, 60_000);
});

describe("the schema change keeps existing images exactly as they were", () => {
  it("applying 0008 to a database that already holds images changes none of them, and is repeatable", async () => {
    const name = `agency_test_media_${Date.now()}`;
    const admin = new pg.Client({ connectionString: ADMIN_URL }); await admin.connect(); await admin.query(`CREATE DATABASE "${name}"`); await admin.end();
    const u = new URL(ADMIN_URL); u.pathname = `/${name}`;
    const pool = new pg.Pool({ connectionString: u.toString(), max: 2 });
    try {
      const dir = join(process.cwd(), "migrations/tenant"), partial = mkdtempSync(join(tmpdir(), "tn-"));
      for (const f of readdirSync(dir).filter((f) => f < "0008")) symlinkSync(join(dir, f), join(partial, f));
      await runMigrations(pool, partial);
      const bytes = png(2000);
      const id = (await pool.query("INSERT INTO media (kind, filename, content_type, size_bytes, alt, data, created_by) VALUES ('logo','logo.png','image/png',$1,'Logo',$2,'old') RETURNING id", [bytes.length, bytes])).rows[0].id;
      const snap = async () => JSON.stringify((await pool.query("SELECT id, kind, filename, content_type, size_bytes, alt, encode(data,'hex') AS d, created_by, created_at FROM media")).rows);
      const before = await snap();
      await runMigrations(pool, dir); await runMigrations(pool, dir);
      expect(await snap()).toBe(before);
      expect((await pool.query("SELECT storage_status, sha256, storage_key FROM media WHERE id=$1", [id])).rows[0]).toEqual({ storage_status: "none", sha256: null, storage_key: null });
      expect((await pool.query("SELECT mode FROM media_storage")).rows).toEqual([{ mode: "database" }]);
      expect((await serveMedia(pool, id, null))?.source).toBe("database");
    } finally {
      await pool.end();
      const a2 = new pg.Client({ connectionString: ADMIN_URL }); await a2.connect(); await a2.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); await a2.end();
    }
  });
});
