import S3rver from "s3rver";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { S3ObjectStore, type S3StoreConfig } from "../src/storage/s3Store";

/** A real S3-compatible HTTP server running locally for tests (no cloud account needed). It is NOT Cloudflare R2. */
export interface LocalS3 { endpoint: string; port: number; bucket: string; creds: { accessKeyId: string; secretAccessKey: string }; stop(): Promise<void>; start(): Promise<void>; cleanup(): void; store(over?: Partial<S3StoreConfig>): S3ObjectStore }
export async function startLocalS3(bucket = "media-test", port = 0): Promise<LocalS3> {
  const dir = mkdtempSync(join(tmpdir(), "s3-"));
  let server: any = null; // eslint-disable-line
  let boundPort = port;
  const creds = { accessKeyId: "S3RVER", secretAccessKey: "S3RVER" };
  const start = async () => {
    server = new S3rver({ port: boundPort, address: "127.0.0.1", silent: true, directory: dir, configureBuckets: [{ name: bucket, configs: [] }], allowMismatchedSignatures: false });
    boundPort = await new Promise<number>((res, rej) => { server!.run((err: Error | null, addr: { port: number }) => (err ? rej(err) : res(addr.port))); });
  };
  await start();
  return {
    get endpoint() { return `http://127.0.0.1:${boundPort}`; }, get port() { return boundPort; }, bucket, creds,
    async stop() { if (server) { await server.close(); server = null; } },
    async start() { if (!server) await start(); },
    store(over = {}) { return new S3ObjectStore({ endpoint: `http://127.0.0.1:${boundPort}`, region: "us-east-1", bucket, ...creds, forcePathStyle: true, retries: 1, retryBaseMs: 10, ...over }); },
    cleanup() { rmSync(dir, { recursive: true, force: true }); },
  };
}
