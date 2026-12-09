import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { Readable, Transform } from "node:stream";

/**
 * Backup file encryption: AES-256-GCM in 1 MiB chunks, so a multi-gigabyte backup never has to fit in memory.
 *
 *   header:  "SPBK" | version(1) | salt(16) | keyIdLength(1) | keyId
 *   chunks:  length(4, big endian) | ciphertext+tag(16)          (the last chunk is marked "final")
 *
 * Every chunk is authenticated together with the header, its position and a "final" flag, so ANY change is detected:
 * flipped bytes, a chunk removed, added, reordered, or the file cut short. A wrong key fails on the first chunk.
 * The file key is derived (HKDF-SHA256) from the backup key and a random per-file salt, so no key is ever reused.
 */
const MAGIC = Buffer.from("SPBK");
const VERSION = 1;
export const CHUNK = 1024 * 1024;

export class BackupCryptoError extends Error { constructor(msg: string) { super(msg); this.name = "BackupCryptoError"; } }

export function parseBackupKey(b64: string): Buffer {
  const k = Buffer.from(b64, "base64");
  if (k.length !== 32) throw new BackupCryptoError("the backup key must be 32 random bytes, base64 encoded");
  return k;
}
const fileKey = (master: Buffer, salt: Buffer) => Buffer.from(hkdfSync("sha256", master, salt, "shoppro-backup-v1", 32));
const nonce = (i: number) => { const n = Buffer.alloc(12); n.writeBigUInt64BE(BigInt(i), 4); return n; };
const aad = (header: Buffer, i: number, final: boolean) => { const b = Buffer.alloc(9); b.writeBigUInt64BE(BigInt(i), 0); b[8] = final ? 1 : 0; return Buffer.concat([header, b]); };

async function* encryptChunks(input: AsyncIterable<Buffer>, master: Buffer, keyId: string): AsyncGenerator<Buffer> {
  const kid = Buffer.from(keyId, "utf8");
  if (kid.length === 0 || kid.length > 64) throw new BackupCryptoError("key id must be 1 to 64 bytes");
  const salt = randomBytes(16);
  const header = Buffer.concat([MAGIC, Buffer.from([VERSION]), salt, Buffer.from([kid.length]), kid]);
  const key = fileKey(master, salt);
  yield header;
  let index = 0;
  const seal = (plain: Buffer, final: boolean) => {
    const c = createCipheriv("aes-256-gcm", key, nonce(index), { authTagLength: 16 });
    c.setAAD(aad(header, index, final));
    const ct = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
    index++;
    const len = Buffer.alloc(4); len.writeUInt32BE(ct.length);
    return Buffer.concat([len, ct]);
  };
  let pending: Buffer = Buffer.alloc(0), held: Buffer | null = null;
  for await (const part of input) {
    pending = Buffer.concat([pending, part]);
    while (pending.length >= CHUNK) {
      if (held) yield seal(held, false);
      held = pending.subarray(0, CHUNK); pending = pending.subarray(CHUNK);
    }
  }
  if (held) yield seal(held, false);
  yield seal(pending, true); // the final chunk is always written, even when empty
}

export function encryptStream(input: Readable, masterKey: Buffer, keyId: string): Readable { return Readable.from(encryptChunks(input, masterKey, keyId)); }

async function* decryptChunks(input: AsyncIterable<Buffer>, resolveKey: (keyId: string) => Buffer | null): AsyncGenerator<Buffer> {
  let buf: Buffer = Buffer.alloc(0);
  const it = input[Symbol.asyncIterator]();
  const need = async (n: number): Promise<boolean> => {
    while (buf.length < n) { const r = await it.next(); if (r.done) return false; buf = Buffer.concat([buf, r.value]); }
    return true;
  };
  if (!(await need(6)) || !buf.subarray(0, 4).equals(MAGIC)) throw new BackupCryptoError("not a backup file");
  if (buf[4] !== VERSION) throw new BackupCryptoError("unsupported backup version");
  if (!(await need(22))) throw new BackupCryptoError("backup file is cut short");
  const kidLen = buf[21]!;
  if (kidLen === 0 || !(await need(22 + kidLen))) throw new BackupCryptoError("backup file is cut short");
  const header = Buffer.from(buf.subarray(0, 22 + kidLen));
  const salt = header.subarray(5, 21), keyId = header.subarray(22).toString("utf8");
  buf = buf.subarray(22 + kidLen);
  const master = resolveKey(keyId);
  if (!master) throw new BackupCryptoError(`no key available for key id "${keyId}"`);
  const key = fileKey(master, salt);
  for (let index = 0; ; index++) {
    if (!(await need(4))) throw new BackupCryptoError("backup file is cut short (no final chunk)");
    const len = buf.readUInt32BE(0);
    if (len < 16 || len > CHUNK + 16) throw new BackupCryptoError("backup file is damaged");
    if (!(await need(4 + len))) throw new BackupCryptoError("backup file is cut short");
    const ct = buf.subarray(4, 4 + len); buf = buf.subarray(4 + len);
    // Is this the last chunk? Only if nothing follows it. Authenticate with the flag that matches what is actually there.
    let more = buf.length > 0; if (!more) { const r = await it.next(); if (!r.done) { buf = Buffer.concat([buf, r.value]); more = true; } }
    const open = (final: boolean) => {
      const d = createDecipheriv("aes-256-gcm", key, nonce(index), { authTagLength: 16 });
      d.setAAD(aad(header, index, final)); d.setAuthTag(ct.subarray(ct.length - 16));
      return Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
    };
    let plain: Buffer;
    try { plain = open(!more); }
    catch { throw new BackupCryptoError(index === 0 ? "wrong key or damaged backup" : "backup is damaged, truncated or reordered"); }
    if (plain.length) yield plain;
    if (!more) { return; }
  }
}
export function decryptStream(input: Readable, resolveKey: (keyId: string) => Buffer | null): Readable { return Readable.from(decryptChunks(input, resolveKey)); }

export function hashing(): { stream: Transform; digest: () => string; bytes: () => number } {
  const h = createHash("sha256"); let n = 0;
  return { stream: new Transform({ transform(c, _e, cb) { h.update(c); n += c.length; cb(null, c); } }), digest: () => h.digest("hex"), bytes: () => n };
}

/** Encrypts `src` into `dest`; returns the size and SHA-256 of both the plaintext and the encrypted file. */
export async function encryptFile(src: string, dest: string, masterKey: Buffer, keyId: string) {
  const plain = hashing(), enc = hashing();
  await pipeline(createReadStream(src), plain.stream, (s) => encryptStream(s as unknown as Readable, masterKey, keyId), enc.stream, createWriteStream(dest, { flags: "wx", mode: 0o600 }));
  return { plaintextBytes: plain.bytes(), plaintextSha256: plain.digest(), encryptedBytes: enc.bytes(), encryptedSha256: enc.digest() };
}
export async function decryptFile(src: string, dest: string, resolveKey: (keyId: string) => Buffer | null) {
  const plain = hashing();
  await pipeline(createReadStream(src), (s) => decryptStream(s as unknown as Readable, resolveKey), plain.stream, createWriteStream(dest, { flags: "wx", mode: 0o600 }));
  return { plaintextBytes: plain.bytes(), plaintextSha256: plain.digest() };
}
export async function sha256File(path: string): Promise<string> {
  const h = createHash("sha256");
  await pipeline(createReadStream(path), async function* (s) { for await (const c of s) { h.update(c as Buffer); } });
  return h.digest("hex");
}
