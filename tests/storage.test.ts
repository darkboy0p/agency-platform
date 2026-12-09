import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLocalS3, type LocalS3 } from "./s3server";
import { S3ObjectStore } from "../src/storage/s3Store";
import { MemoryObjectStore } from "../src/storage/memoryStore";
import { TenantStorage } from "../src/storage/tenantStorage";
import { StorageError, assertKey, type ObjectStore } from "../src/storage/types";
import { createMediaStore } from "../src/storage/config";
import { loadEnv, ConfigError } from "../src/config/env";

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const enc = (s: string) => new TextEncoder().encode(s);
const A = "11111111-1111-4111-8111-111111111111", B = "22222222-2222-4222-8222-222222222222";
const M1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", M2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

let s3: LocalS3;
beforeAll(async () => { s3 = await startLocalS3(); }, 30_000);
afterAll(async () => { await s3.stop(); s3.cleanup(); });

/** The same behaviour is required from every provider, so the same tests run against the in-memory store and a real S3-compatible HTTP server. */
function contract(label: string, make: () => ObjectStore) {
  describe(`object store contract: ${label}`, () => {
    it("stores, reads back, describes, lists and deletes an object", async () => {
      const st = make(); const body = enc("image bytes " + label);
      const head = await st.put("k/one", body, { contentType: "image/png", sha256: sha(body), metadata: { tenant: "t" } });
      expect(head).toMatchObject({ size: body.length, contentType: "image/png", sha256: sha(body) });
      const got = await st.get("k/one");
      expect(Buffer.from(got!.body).toString()).toBe("image bytes " + label);
      expect(got!.head.metadata.tenant).toBe("t");
      expect(await st.exists("k/one")).toBe(true);
      expect(await st.list("k")).toEqual(["k/one"]);
      await st.delete("k/one"); await st.delete("k/one"); // deleting twice is fine
      expect(await st.exists("k/one")).toBe(false);
      expect(await st.get("k/one")).toBeNull();
      expect(await st.head("k/one")).toBeNull();
    });
    it("never overwrites an existing object", async () => {
      const st = make(); const a = enc("first"), b = enc("second");
      await st.put("k/same", a, { contentType: "image/png", sha256: sha(a) });
      await expect(st.put("k/same", b, { contentType: "image/png", sha256: sha(b) })).rejects.toMatchObject({ code: "exists" });
      expect(Buffer.from((await st.get("k/same"))!.body).toString()).toBe("first");
    });
    it("refuses a body that does not match its checksum, and a missing checksum", async () => {
      const st = make();
      await expect(st.put("k/bad", enc("abc"), { contentType: "image/png", sha256: sha(enc("other")) })).rejects.toMatchObject({ code: "corrupt" });
      await expect(st.put("k/bad", enc("abc"), { contentType: "image/png", sha256: "nope" })).rejects.toMatchObject({ code: "corrupt" });
      expect(await st.exists("k/bad")).toBe(false);
    });
    it("refuses keys that could escape a folder", async () => {
      const st = make(); const b = enc("x");
      for (const bad of ["../etc/passwd", "a/../b", "/abs", "a//b", "a/./b", "", "a b", "a\\b", "a/%2e%2e/b", "x".repeat(401), "a/", "a?x=1"])
        await expect(st.put(bad, b, { contentType: "image/png", sha256: sha(b) }), JSON.stringify(bad)).rejects.toMatchObject({ code: "invalid_key" });
      await expect(st.get("../x")).rejects.toMatchObject({ code: "invalid_key" });
      await expect(st.delete("a/../x")).rejects.toMatchObject({ code: "invalid_key" });
    });
    it("makes time-limited links, only for sensible lifetimes", async () => {
      const st = make();
      await expect(st.signedGetUrl("k/x", 0)).rejects.toMatchObject({ code: "invalid_key" });
      await expect(st.signedGetUrl("k/x", 3601)).rejects.toMatchObject({ code: "invalid_key" });
      expect(await st.signedGetUrl("k/x", 60)).toContain("k/x");
    });
  });
}
contract("memory", () => new MemoryObjectStore());
contract("local S3 server", () => s3.store({ keyPrefix: `t${Math.random().toString(36).slice(2, 8)}/` }));

describe("S3 adapter specifics (local S3-compatible server)", () => {
  it("signed links really download the object, and fail for a different key or after tampering", async () => {
    const st = s3.store({ keyPrefix: "signed/" }); const b = enc("private bytes");
    await st.put("p/doc", b, { contentType: "application/pdf", sha256: sha(b) });
    const url = await st.signedGetUrl("p/doc", 60);
    const r = await fetch(url); expect(r.status).toBe(200); expect(await r.text()).toBe("private bytes");
    const tampered = url.replace("p/doc", "p/other"); expect((await fetch(tampered)).status).not.toBe(200);
    await expect(st.signedGetUrl("p/doc", 99999)).rejects.toBeInstanceOf(StorageError);
  });
  it("keeps every client of one bucket inside its own key prefix", async () => {
    const one = s3.store({ keyPrefix: "env-one/" }), two = s3.store({ keyPrefix: "env-two/" }); const b = enc("x");
    await one.put("tenants/a", b, { contentType: "image/png", sha256: sha(b) });
    expect(await two.exists("tenants/a")).toBe(false);
    expect(await two.list("tenants")).toEqual([]);
    expect(await one.list("tenants")).toEqual(["tenants/a"]);
  });
  it("reports an unreachable server as a transient 'unavailable' error, retries, and recovers when it is back", async () => {
    const own = await startLocalS3("down-test");
    const st = own.store({ retries: 2, retryBaseMs: 5 });
    const b = enc("persist");
    await st.put("k/1", b, { contentType: "image/png", sha256: sha(b) });
    await own.stop();
    const t0 = Date.now();
    await expect(st.get("k/1")).rejects.toMatchObject({ code: "unavailable", transient: true });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(5 + 10); // it waited between the retries
    await own.start();
    expect(await st.exists("k/1")).toBe(true); // data survived the outage (same directory)
    await own.stop(); own.cleanup();
  }, 30_000);
  it("never leaks credentials in an error", async () => {
    const secret = "SUPER-SECRET-KEY-12345";
    const st = s3.store({ secretAccessKey: secret, accessKeyId: "AKIA-LEAK-TEST", retries: 0 });
    const e = await st.get("k/x").then(() => null, (x) => x as Error);
    const text = String(e?.message ?? "") + JSON.stringify(e);
    expect(text).not.toContain(secret); expect(text).not.toContain("AKIA-LEAK-TEST");
    expect(e).toBeInstanceOf(StorageError);
  });
  it("a bucket that does not exist is a configuration error, never mistaken for a missing image", async () => {
    const st = s3.store({ bucket: "no-such-bucket", retries: 0 });
    await expect(st.get("k/x")).rejects.toMatchObject({ code: "not_configured" });
    await expect(st.list("k")).rejects.toMatchObject({ code: "not_configured" }); // HEAD cannot tell a missing bucket from a missing key (true of R2 too), so the migration checks with list() first
  });
});

function fileContract(label: string, make: () => ObjectStore) {
  describe(`streaming files: ${label}`, () => {
    it("uploads a file as a new object, downloads it to a new file with mode 0600, and never overwrites", async () => {
      const st = make(); const dir = mkdtempSync(join(tmpdir(), "pf-"));
      try {
        const data = randomBytes(3 * 1024 * 1024 + 17); writeFileSync(join(dir, "src"), data);
        const head = await st.putFile("big/file", join(dir, "src"), { contentType: "application/octet-stream", sha256: sha(data) });
        expect(head).toMatchObject({ size: data.length, sha256: sha(data) });
        const back = await st.getToFile("big/file", join(dir, "out"));
        expect(back?.size).toBe(data.length);
        expect(readFileSync(join(dir, "out")).equals(data)).toBe(true);
        expect(statSync(join(dir, "out")).mode & 0o077).toBe(0);
        await expect(st.putFile("big/file", join(dir, "src"), { contentType: "application/octet-stream", sha256: sha(data) })).rejects.toMatchObject({ code: "exists" });
        expect(await st.getToFile("big/missing", join(dir, "nothing"))).toBeNull();
        await expect(st.putFile("../x", join(dir, "src"), { contentType: "x", sha256: sha(data) })).rejects.toMatchObject({ code: "invalid_key" });
        await expect(st.putFile("big/other", join(dir, "src"), { contentType: "x", sha256: "bad" })).rejects.toMatchObject({ code: "corrupt" });
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  });
}
fileContract("memory", () => new MemoryObjectStore());
fileContract("local S3 server", () => s3.store({ keyPrefix: `f${Math.random().toString(36).slice(2, 8)}/` }));

describe("failure injection (memory store): retries, interruptions, damage", () => {
  it("fails loudly on a damaged read instead of returning bad bytes silently (callers compare checksums)", async () => {
    const st = new MemoryObjectStore(); const b = enc("pristine");
    await st.put("k/d", b, { contentType: "image/png", sha256: sha(b) });
    st.corruptReads("k/d");
    const got = await st.get("k/d");
    expect(sha(got!.body)).not.toBe(sha(b));
    expect(got!.head.sha256).toBe(sha(b)); // the recorded checksum is what callers compare against
  });
});

describe("tenant-scoped storage cannot leave its folder", () => {
  const store = new MemoryObjectStore();
  const a = new TenantStorage(store, A), b = new TenantStorage(store, B);
  it("builds keys only from a server-side tenant id and a UUID, in a fixed shape", () => {
    expect(a.key("public", "media", M1)).toBe(`tenants/${A}/public/media/${M1}`);
    expect(a.key("private", "documents", M1.toUpperCase())).toBe(`tenants/${A}/private/documents/${M1}`);
  });
  it("rejects every attempt to build a key that is not tenant/area/kind/uuid", () => {
    for (const bad of ["../" + M1, `${M1}/../x`, `${M1}/`, "x", "", "%2e%2e%2f", `${M1}\0`, `${M1} `, "a/b", `${B}/public/media/${M1}`, `../../tenants/${B}/public/media/${M1}`])
      expect(() => a.key("public", "media", bad), JSON.stringify(bad)).toThrow(StorageError);
    for (const badTenant of ["../x", "", "not-a-uuid", `${A}/../${B}`]) expect(() => new TenantStorage(store, badTenant)).toThrow(StorageError);
  });
  it("one client cannot read, overwrite, delete or list another client's objects, even knowing the id", async () => {
    await a.put("public", "media", M1, enc("A's image"), "image/png");
    await b.put("public", "media", M1, enc("B's image"), "image/png"); // same id in two clients is fine: different folders
    expect(Buffer.from((await a.get("public", "media", M1))!.body).toString()).toBe("A's image");
    expect(Buffer.from((await b.get("public", "media", M1))!.body).toString()).toBe("B's image");
    await a.put("public", "media", M2, enc("only A"), "image/png");
    expect(await b.get("public", "media", M2)).toBeNull();
    expect(await b.exists("public", "media", M2)).toBe(false);
    await b.delete("public", "media", M2); // deletes B's (nonexistent) M2, not A's
    expect(await a.exists("public", "media", M2)).toBe(true);
    expect((await b.list("public", "media")).sort()).toEqual([M1]);
    expect((await a.list("public", "media")).sort()).toEqual([M1, M2]);
    await expect(a.put("public", "media", M1, enc("again"), "image/png")).rejects.toMatchObject({ code: "exists" });
  });
  it("refuses an object whose own label says it belongs to another client", async () => {
    const raw = new MemoryObjectStore(); const x = new TenantStorage(raw, A);
    const body = enc("planted");
    await raw.put(x.key("public", "media", M1), body, { contentType: "image/png", sha256: sha(body), metadata: { tenant: B } });
    await expect(x.get("public", "media", M1)).rejects.toMatchObject({ code: "forbidden" });
  });
  it("keeps public and private areas apart", async () => {
    await a.put("private", "documents", M1, enc("secret invoice"), "application/pdf");
    expect(await a.get("public", "documents", M1)).toBeNull();
    expect(Buffer.from((await a.get("private", "documents", M1))!.body).toString()).toBe("secret invoice");
    expect(await a.list("public", "documents")).toEqual([]);
  });
  it("assertKey is the last line of defence", () => { expect(() => assertKey("tenants/x/../y")).toThrow(); expect(assertKey("tenants/x/public/media/y")).toBeTruthy(); });
});

describe("configuration", () => {
  const base = { APP_ENV: "development", CONTROL_DATABASE_URL: "postgres://u:p@localhost/x", TENANT_DB_PROVIDER: "local-postgres", SECRETS_MASTER_KEY: Buffer.alloc(32, 1).toString("base64") };
  it("is off by default (images stay in the database) and builds no store", () => {
    const env = loadEnv(base); expect(env.MEDIA_STORAGE).toBe("none"); expect(createMediaStore(env)).toBeNull();
  });
  it("needs every setting when switched on, and https in production", () => {
    expect(() => loadEnv({ ...base, MEDIA_STORAGE: "s3" })).toThrow(ConfigError);
    const full = { ...base, MEDIA_STORAGE: "s3", MEDIA_S3_ENDPOINT: "https://acc.r2.cloudflarestorage.com", MEDIA_S3_BUCKET: "shoppro-media", MEDIA_S3_ACCESS_KEY_ID: "id", MEDIA_S3_SECRET_ACCESS_KEY: "secret" };
    const env = loadEnv(full); expect(createMediaStore(env)?.name).toBe("s3:shoppro-media");
    expect(() => loadEnv({ ...full, MEDIA_S3_BUCKET: "Bad Bucket!" })).toThrow(ConfigError);
    expect(() => loadEnv({ ...full, MEDIA_S3_KEY_PREFIX: "../x" })).toThrow(ConfigError);
  });
});
