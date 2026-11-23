import type { Env } from "../config/env";
import { S3ObjectStore } from "./s3Store";
import { StorageError, type ObjectStore } from "./types";

/** Builds the image store from environment settings. Returns null when image storage is off (images stay in the database). */
export function createMediaStore(env: Env): ObjectStore | null {
  if (env.MEDIA_STORAGE !== "s3") return null;
  if (!env.MEDIA_S3_ENDPOINT || !env.MEDIA_S3_BUCKET || !env.MEDIA_S3_ACCESS_KEY_ID || !env.MEDIA_S3_SECRET_ACCESS_KEY)
    throw new StorageError("not_configured", "MEDIA_STORAGE=s3 needs MEDIA_S3_ENDPOINT, MEDIA_S3_BUCKET, MEDIA_S3_ACCESS_KEY_ID and MEDIA_S3_SECRET_ACCESS_KEY");
  return new S3ObjectStore({
    endpoint: env.MEDIA_S3_ENDPOINT, region: env.MEDIA_S3_REGION, bucket: env.MEDIA_S3_BUCKET, accessKeyId: env.MEDIA_S3_ACCESS_KEY_ID,
    secretAccessKey: env.MEDIA_S3_SECRET_ACCESS_KEY, forcePathStyle: env.MEDIA_S3_FORCE_PATH_STYLE, keyPrefix: env.MEDIA_S3_KEY_PREFIX,
  });
}

/** The BACKUP bucket. Separate settings, separate credentials, separate object: the image code never receives this and vice versa. */
export function createBackupStore(env: Env): ObjectStore | null {
  if (env.BACKUP_STORAGE !== "s3") return null;
  if (!env.BACKUP_S3_ENDPOINT || !env.BACKUP_S3_BUCKET || !env.BACKUP_S3_ACCESS_KEY_ID || !env.BACKUP_S3_SECRET_ACCESS_KEY)
    throw new StorageError("not_configured", "BACKUP_STORAGE=s3 needs the BACKUP_S3_* settings");
  return new S3ObjectStore({
    endpoint: env.BACKUP_S3_ENDPOINT, region: env.BACKUP_S3_REGION, bucket: env.BACKUP_S3_BUCKET, accessKeyId: env.BACKUP_S3_ACCESS_KEY_ID,
    secretAccessKey: env.BACKUP_S3_SECRET_ACCESS_KEY, forcePathStyle: env.BACKUP_S3_FORCE_PATH_STYLE, keyPrefix: env.BACKUP_S3_KEY_PREFIX, requestTimeoutMs: 600_000,
  });
}
