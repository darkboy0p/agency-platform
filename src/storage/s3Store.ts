import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import {
  S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand, ListObjectsV2Command,
  type PutObjectCommandInput,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { StorageError, assertKey, type ObjectHead, type ObjectStore, type PutOptions } from "./types";

export interface S3StoreConfig {
  endpoint: string; region: string; bucket: string; accessKeyId: string; secretAccessKey: string;
  /** Needed for MinIO and some local servers; Cloudflare R2 uses virtual-hosted style and does not need it. */
  forcePathStyle?: boolean;
  /** Optional folder inside the bucket, e.g. "prod/". Every key is stored under it. */
  keyPrefix?: string;
  /** How many times a transient failure is retried (network error, timeout, 5xx, throttling). */
  retries?: number; retryBaseMs?: number; requestTimeoutMs?: number;
  /** "auto" tries a conditional write (If-None-Match: *) and falls back to a check-then-write if the provider does not support it. */
  conditionalWrites?: "auto" | "on" | "off";
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type AwsErr = { name?: string; Code?: string; $metadata?: { httpStatusCode?: number }; message?: string };
const status = (e: unknown) => (e as AwsErr).$metadata?.httpStatusCode;
const codeOf = (e: unknown) => (e as AwsErr).name ?? (e as AwsErr).Code ?? "";

/** Never lets a key, secret or endpoint credential reach a log line or an error shown to a person. */
function scrub(text: string, cfg: S3StoreConfig): string {
  let t = text;
  for (const s of [cfg.secretAccessKey, cfg.accessKeyId]) if (s) t = t.split(s).join("[redacted]");
  return t.replace(/(secret|token|signature|credential|authorization)[^\s,;"']*/gi, "[redacted]").slice(0, 200);
}

export class S3ObjectStore implements ObjectStore {
  readonly name: string;
  private readonly client: S3Client;
  private conditional: "on" | "off";
  private readonly prefix: string;
  constructor(private readonly cfg: S3StoreConfig, client?: S3Client) {
    this.name = `s3:${cfg.bucket}`;
    this.prefix = (cfg.keyPrefix ?? "").replace(/^\/+/, "");
    if (this.prefix && (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*\/?$/.test(this.prefix) || this.prefix.split("/").some((p) => p === "." || p === ".."))) throw new StorageError("invalid_key", "invalid key prefix");
    this.conditional = cfg.conditionalWrites === "off" ? "off" : "on";
    this.client = client ?? new S3Client({
      endpoint: cfg.endpoint, region: cfg.region, forcePathStyle: cfg.forcePathStyle ?? false,
      credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
      maxAttempts: 1, // retries are done below so they are visible, bounded and testable
      requestHandler: new NodeHttpHandler({ connectionTimeout: 5000, requestTimeout: cfg.requestTimeoutMs ?? 20_000 }),
    });
  }
  private full(key: string): string { return this.prefix ? `${this.prefix.replace(/\/$/, "")}/${assertKey(key)}` : assertKey(key); }
  private strip(full: string): string { return this.prefix ? full.slice(this.prefix.replace(/\/$/, "").length + 1) : full; }

  private fail(e: unknown): StorageError {
    if (e instanceof StorageError) return e;
    const st = status(e), name = codeOf(e);
    const msg = scrub(`${name || "error"}${st ? ` (HTTP ${st})` : ""}`, this.cfg);
    if (st === 403 || name === "AccessDenied" || name === "InvalidAccessKeyId" || name === "SignatureDoesNotMatch") return new StorageError("forbidden", `storage refused the request: ${msg}`);
    // A missing BUCKET is a configuration problem, never "the image is missing": it must not look like a normal miss.
    if (name === "NoSuchBucket") return new StorageError("not_configured", `bucket does not exist: ${msg}`);
    if (st === 404 || name === "NoSuchKey" || name === "NotFound") return new StorageError("not_found", `not found: ${msg}`);
    if (st === 412 || name === "PreconditionFailed") return new StorageError("exists", "object already exists");
    const transient = st === undefined || st >= 500 || st === 429 || name === "SlowDown" || name === "RequestTimeout" || /ECONN|ETIMEDOUT|EPIPE|socket|timeout|network/i.test(String((e as Error).message ?? "") + name);
    return new StorageError("unavailable", `storage unavailable: ${msg}`, transient);
  }
  private async retry<T>(fn: () => Promise<T>): Promise<T> {
    const attempts = (this.cfg.retries ?? 3) + 1;
    let last: StorageError | undefined;
    for (let i = 0; i < attempts; i++) {
      try { return await fn(); }
      catch (e) {
        const err = this.fail(e);
        if (!err.transient) throw err;
        last = err;
        if (i < attempts - 1) await sleep((this.cfg.retryBaseMs ?? 200) * 2 ** i);
      }
    }
    throw last!;
  }

  async head(key: string): Promise<ObjectHead | null> {
    const k = assertKey(key);
    try {
      const r = await this.retry(() => this.client.send(new HeadObjectCommand({ Bucket: this.cfg.bucket, Key: this.full(k) })));
      return { key: k, size: Number(r.ContentLength ?? 0), contentType: r.ContentType ?? "", etag: r.ETag, sha256: r.Metadata?.sha256, metadata: { ...(r.Metadata ?? {}) } };
    } catch (e) { if (e instanceof StorageError && e.code === "not_found") return null; throw e; }
  }
  async exists(key: string): Promise<boolean> { return (await this.head(key)) !== null; }

  async get(key: string): Promise<{ head: ObjectHead; body: Uint8Array } | null> {
    const k = assertKey(key);
    try {
      return await this.retry(async () => {
        const r = await this.client.send(new GetObjectCommand({ Bucket: this.cfg.bucket, Key: this.full(k) }));
        const body = r.Body ? await r.Body.transformToByteArray() : new Uint8Array();
        // A body shorter than announced means an interrupted download: treat as a transient failure and retry.
        if (r.ContentLength !== undefined && body.length !== Number(r.ContentLength)) throw new StorageError("unavailable", "download was cut short", true);
        return { head: { key: k, size: body.length, contentType: r.ContentType ?? "", etag: r.ETag, sha256: r.Metadata?.sha256, metadata: { ...(r.Metadata ?? {}) } }, body };
      });
    } catch (e) { if (e instanceof StorageError && e.code === "not_found") return null; throw e; }
  }

  async put(key: string, body: Uint8Array, opts: PutOptions): Promise<ObjectHead> {
    const k = assertKey(key);
    if (!/^[0-9a-f]{64}$/.test(opts.sha256)) throw new StorageError("corrupt", "a SHA-256 checksum is required");
    if (createHash("sha256").update(body).digest("hex") !== opts.sha256) throw new StorageError("corrupt", "body does not match its checksum");
    // Always check first (cheap). The conditional header below closes the small race window where the provider supports it.
    if (await this.head(k)) throw new StorageError("exists", "object already exists");
    const input: PutObjectCommandInput = {
      Bucket: this.cfg.bucket, Key: this.full(k), Body: body, ContentType: opts.contentType, ContentLength: body.length,
      ChecksumSHA256: Buffer.from(opts.sha256, "hex").toString("base64"),
      Metadata: { ...(opts.metadata ?? {}), sha256: opts.sha256 },
      ...(this.conditional === "on" ? { IfNoneMatch: "*" } : {}),
    };
    try {
      await this.retry(() => this.client.send(new PutObjectCommand(input)));
    } catch (e) {
      // Some S3-compatible servers do not implement conditional writes. Switch to check-then-write and say so once.
      const st = e instanceof StorageError ? undefined : status(e);
      if (this.conditional === "on" && (st === 501 || codeOf(e) === "NotImplemented")) {
        this.conditional = "off";
        return this.put(key, body, opts);
      }
      throw this.fail(e);
    }
    const h = await this.head(k);
    if (!h) throw new StorageError("unavailable", "object not visible after upload", true);
    return h;
  }

  async putFile(key: string, path: string, opts: PutOptions): Promise<ObjectHead> {
    const k = assertKey(key);
    if (!/^[0-9a-f]{64}$/.test(opts.sha256)) throw new StorageError("corrupt", "a SHA-256 checksum is required");
    if (await this.head(k)) throw new StorageError("exists", "object already exists");
    const size = (await stat(path)).size;
    try {
      // The file is re-opened for every attempt, so a retry never resends a half-consumed stream.
      await this.retry(() => this.client.send(new PutObjectCommand({
        Bucket: this.cfg.bucket, Key: this.full(k), Body: createReadStream(path), ContentLength: size, ContentType: opts.contentType,
        ChecksumSHA256: Buffer.from(opts.sha256, "hex").toString("base64"), Metadata: { ...(opts.metadata ?? {}), sha256: opts.sha256 },
        ...(this.conditional === "on" ? { IfNoneMatch: "*" } : {}),
      })));
    } catch (e) { throw this.fail(e); }
    const h = await this.head(k);
    if (!h) throw new StorageError("unavailable", "object not visible after upload", true);
    return h;
  }

  async getToFile(key: string, path: string): Promise<ObjectHead | null> {
    const k = assertKey(key);
    try {
      return await this.retry(async () => {
        const r = await this.client.send(new GetObjectCommand({ Bucket: this.cfg.bucket, Key: this.full(k) }));
        if (!r.Body) throw new StorageError("unavailable", "empty response", true);
        await pipeline(r.Body as Readable, createWriteStream(path, { flags: "w", mode: 0o600 }));
        return { key: k, size: Number(r.ContentLength ?? 0), contentType: r.ContentType ?? "", etag: r.ETag, sha256: r.Metadata?.sha256, metadata: { ...(r.Metadata ?? {}) } };
      });
    } catch (e) { if (e instanceof StorageError && e.code === "not_found") return null; throw e; }
  }

  async delete(key: string): Promise<void> {
    const k = assertKey(key);
    try { await this.retry(() => this.client.send(new DeleteObjectCommand({ Bucket: this.cfg.bucket, Key: this.full(k) }))); }
    catch (e) { if (e instanceof StorageError && e.code === "not_found") return; throw e; }
  }

  async list(prefix: string, limit = 1000): Promise<string[]> {
    const p = assertKey(prefix.replace(/\/$/, "")) + "/";
    const out: string[] = [];
    let token: string | undefined;
    do {
      const r = await this.retry(() => this.client.send(new ListObjectsV2Command({ Bucket: this.cfg.bucket, Prefix: this.full(p.slice(0, -1)) + "/", ContinuationToken: token, MaxKeys: Math.min(1000, limit - out.length) })));
      for (const o of r.Contents ?? []) if (o.Key) out.push(this.strip(o.Key));
      token = r.IsTruncated ? r.NextContinuationToken : undefined;
    } while (token && out.length < limit);
    return out.slice(0, limit);
  }

  async signedGetUrl(key: string, ttlSeconds: number): Promise<string> {
    const k = assertKey(key);
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 3600) throw new StorageError("invalid_key", "link lifetime must be 1 to 3600 seconds");
    try { return await getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.cfg.bucket, Key: this.full(k) }), { expiresIn: ttlSeconds }); }
    catch (e) { throw this.fail(e); }
  }
}
