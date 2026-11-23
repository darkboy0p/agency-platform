import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { StorageError, assertKey, type ObjectHead, type ObjectStore, type PutOptions } from "./types";

type Op = "put" | "get" | "head" | "delete" | "list";
/** An in-memory store with the same rules as the real one, plus failure injection. For tests and local experiments only. */
export class MemoryObjectStore implements ObjectStore {
  readonly name = "memory";
  readonly objects = new Map<string, { body: Uint8Array; contentType: string; metadata: Record<string, string> }>();
  private failures = new Map<Op, { n: number; transient: boolean }>();
  private corrupt = new Set<string>();
  calls: Record<Op, number> = { put: 0, get: 0, head: 0, delete: 0, list: 0 };

  /** Make the next `n` calls of an operation fail (transient = a retry may succeed). */
  failNext(op: Op, n: number, transient = true) { this.failures.set(op, { n, transient }); }
  /** Make every read of this key return damaged bytes. */
  corruptReads(key: string) { this.corrupt.add(key); }
  /** Replace the stored bytes directly (simulates silent damage at the provider). */
  tamper(key: string, body: Uint8Array) { const o = this.objects.get(key); if (o) o.body = body; }
  private hit(op: Op) {
    this.calls[op]++;
    const f = this.failures.get(op);
    if (f && f.n > 0) { f.n--; throw new StorageError("unavailable", `injected ${op} failure`, f.transient); }
  }
  private headOf(key: string, o: { body: Uint8Array; contentType: string; metadata: Record<string, string> }): ObjectHead {
    return { key, size: o.body.length, contentType: o.contentType, sha256: o.metadata.sha256, metadata: { ...o.metadata } };
  }
  async put(key: string, body: Uint8Array, opts: PutOptions): Promise<ObjectHead> {
    assertKey(key); this.hit("put");
    if (createHash("sha256").update(body).digest("hex") !== opts.sha256) throw new StorageError("corrupt", "body does not match its checksum");
    if (this.objects.has(key)) throw new StorageError("exists", "object already exists");
    const o = { body: Uint8Array.from(body), contentType: opts.contentType, metadata: { ...(opts.metadata ?? {}), sha256: opts.sha256 } };
    this.objects.set(key, o);
    return this.headOf(key, o);
  }
  async putFile(key: string, path: string, opts: PutOptions): Promise<ObjectHead> { return this.put(key, new Uint8Array(await readFile(path)), opts); }
  async getToFile(key: string, path: string): Promise<ObjectHead | null> {
    const r = await this.get(key); if (!r) return null;
    await writeFile(path, r.body, { mode: 0o600 }); return r.head;
  }
  async get(key: string) {
    assertKey(key); this.hit("get");
    const o = this.objects.get(key); if (!o) return null;
    const body = this.corrupt.has(key) ? Uint8Array.from(o.body, (b, i) => (i === 0 ? b ^ 0xff : b)) : Uint8Array.from(o.body);
    return { head: this.headOf(key, o), body };
  }
  async head(key: string) { assertKey(key); this.hit("head"); const o = this.objects.get(key); return o ? this.headOf(key, o) : null; }
  async exists(key: string) { return (await this.head(key)) !== null; }
  async delete(key: string) { assertKey(key); this.hit("delete"); this.objects.delete(key); }
  async list(prefix: string, limit = 1000) { this.hit("list"); const p = assertKey(prefix.replace(/\/$/, "")) + "/"; return [...this.objects.keys()].filter((k) => k.startsWith(p)).sort().slice(0, limit); }
  async signedGetUrl(key: string, ttl: number) { assertKey(key); if (!Number.isInteger(ttl) || ttl < 1 || ttl > 3600) throw new StorageError("invalid_key", "link lifetime must be 1 to 3600 seconds"); return `memory://${key}?expires=${ttl}`; }
}
