import { z } from "zod";

/**
 * Three environments, kept strictly apart:
 *  - development : your computer. Local Postgres (Docker). Fake data allowed.
 *  - demo        : free hosting for showing the product. NOT for real customers.
 *  - production  : paid, real customers. Requires a production database provider.
 */
export const APP_ENVS = ["development", "demo", "production"] as const;
export type AppEnv = (typeof APP_ENVS)[number];

export const DB_PROVIDERS = ["local-postgres", "self-hosted-postgres", "neon", "managed-postgres"] as const;
export type DbProviderName = (typeof DB_PROVIDERS)[number];

const schema = z.object({
  APP_ENV: z.enum(APP_ENVS),
  CONTROL_DATABASE_URL: z.string().min(1),
  TENANT_DB_PROVIDER: z.enum(DB_PROVIDERS),
  // Provisioner connection (can create databases and roles). Used ONLY while creating/adopting/dropping a tenant database,
  // never to serve a website. In production it must be a different login from CONTROL_DATABASE_URL.
  PROVISIONER_ADMIN_URL: z.string().optional(),
  // 32 random bytes, base64. Encrypts stored tenant connection strings.
  SECRETS_MASTER_KEY: z.string().min(1),
  // Comma-separated hostnames where the platform home and admin live, e.g. "admin.myagency.com".
  // Development defaults to localhost. Demo/production have NO admin host until you set this.
  PLATFORM_HOSTS: z.string().optional(),
  // Shown to owners who connect their own domain: where to point it. Leave unset until you know your hosting address.
  DOMAIN_CNAME_TARGET: z.string().optional(),
  DOMAIN_A_RECORD: z.string().optional(),
  // Image storage in an S3-compatible bucket (Cloudflare R2 first). "none" keeps every image in the client's database.
  // These credentials belong to the IMAGE bucket only; backups use their own, separate bucket and credentials.
  MEDIA_STORAGE: z.enum(["none", "s3"]).default("none"),
  MEDIA_S3_ENDPOINT: z.string().url().optional(),
  MEDIA_S3_REGION: z.string().default("auto"),
  MEDIA_S3_BUCKET: z.string().regex(/^[a-z0-9][a-z0-9.-]{2,62}$/).optional(),
  MEDIA_S3_ACCESS_KEY_ID: z.string().min(1).optional(),
  MEDIA_S3_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  MEDIA_S3_FORCE_PATH_STYLE: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  MEDIA_S3_KEY_PREFIX: z.string().regex(/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*\/?$/).refine((v) => !v.split("/").some((p) => p === "." || p === ".."), "no . or .. segments").optional(),
  // Backups: a SEPARATE bucket with SEPARATE credentials from the image bucket, and their own encryption key.
  BACKUP_STORAGE: z.enum(["none", "s3"]).default("none"),
  BACKUP_S3_ENDPOINT: z.string().url().optional(),
  BACKUP_S3_REGION: z.string().default("auto"),
  BACKUP_S3_BUCKET: z.string().regex(/^[a-z0-9][a-z0-9.-]{2,62}$/).optional(),
  BACKUP_S3_ACCESS_KEY_ID: z.string().min(1).optional(),
  BACKUP_S3_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  BACKUP_S3_FORCE_PATH_STYLE: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  BACKUP_S3_KEY_PREFIX: z.string().regex(/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*\/?$/).refine((v) => !v.split("/").some((p) => p === "." || p === ".."), "no . or .. segments").optional(),
  // 32 random bytes, base64. NOT the same as SECRETS_MASTER_KEY. Keep an offline copy: without it no backup can be read.
  BACKUP_ENCRYPTION_KEY: z.string().optional(),
  BACKUP_ENCRYPTION_KEY_ID: z.string().regex(/^[A-Za-z0-9._-]{1,40}$/).default("k1"),
  // Older keys still needed to read old backups after a rotation, as "id:base64,id2:base64".
  BACKUP_ENCRYPTION_OLD_KEYS: z.string().optional(),
  BACKUP_KEEP_DAILY: z.coerce.number().int().min(1).max(60).default(7),
  BACKUP_KEEP_WEEKLY: z.coerce.number().int().min(0).max(26).default(4),
  BACKUP_KEEP_MONTHLY: z.coerce.number().int().min(0).max(36).default(6),
  TENANT_POOL_MAX_TENANTS: z.coerce.number().int().min(1).default(20),
  TENANT_POOL_MAX_CONNECTIONS: z.coerce.number().int().min(1).default(3),
  TENANT_POOL_IDLE_MS: z.coerce.number().int().min(1000).default(30_000),
});

export type Env = z.infer<typeof schema>;

export class ConfigError extends Error {}

export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new ConfigError(`Invalid environment configuration: ${msg}`);
  }
  const env = parsed.data;
  assertEnvironmentRules(env);
  if (env.MEDIA_STORAGE === "s3") {
    if (!env.MEDIA_S3_ENDPOINT || !env.MEDIA_S3_BUCKET || !env.MEDIA_S3_ACCESS_KEY_ID || !env.MEDIA_S3_SECRET_ACCESS_KEY)
      throw new ConfigError("MEDIA_STORAGE=s3 needs MEDIA_S3_ENDPOINT, MEDIA_S3_BUCKET, MEDIA_S3_ACCESS_KEY_ID and MEDIA_S3_SECRET_ACCESS_KEY.");
    if (env.APP_ENV === "production" && !/^https:\/\//.test(env.MEDIA_S3_ENDPOINT)) throw new ConfigError("production MEDIA_S3_ENDPOINT must use https.");
  }
  if (env.BACKUP_STORAGE === "s3") {
    if (!env.BACKUP_S3_ENDPOINT || !env.BACKUP_S3_BUCKET || !env.BACKUP_S3_ACCESS_KEY_ID || !env.BACKUP_S3_SECRET_ACCESS_KEY || !env.BACKUP_ENCRYPTION_KEY)
      throw new ConfigError("BACKUP_STORAGE=s3 needs BACKUP_S3_ENDPOINT, BACKUP_S3_BUCKET, BACKUP_S3_ACCESS_KEY_ID, BACKUP_S3_SECRET_ACCESS_KEY and BACKUP_ENCRYPTION_KEY.");
    if (Buffer.from(env.BACKUP_ENCRYPTION_KEY, "base64").length !== 32) throw new ConfigError("BACKUP_ENCRYPTION_KEY must be 32 random bytes, base64 encoded.");
    if (env.BACKUP_ENCRYPTION_KEY === env.SECRETS_MASTER_KEY) throw new ConfigError("BACKUP_ENCRYPTION_KEY must be different from SECRETS_MASTER_KEY.");
    if (env.APP_ENV === "production" && !/^https:\/\//.test(env.BACKUP_S3_ENDPOINT)) throw new ConfigError("production BACKUP_S3_ENDPOINT must use https.");
    // Backups and images must stay logically separate: different bucket, different credentials.
    if (env.MEDIA_STORAGE === "s3") {
      if (env.BACKUP_S3_ENDPOINT === env.MEDIA_S3_ENDPOINT && env.BACKUP_S3_BUCKET === env.MEDIA_S3_BUCKET) throw new ConfigError("backups must use a different bucket from the image storage.");
      if (env.BACKUP_S3_ACCESS_KEY_ID === env.MEDIA_S3_ACCESS_KEY_ID || env.BACKUP_S3_SECRET_ACCESS_KEY === env.MEDIA_S3_SECRET_ACCESS_KEY) throw new ConfigError("backups must use different storage credentials from the image storage.");
    }
  }
  return env;
}

/** Safety rules that stop dev/demo shortcuts from leaking into production. */
export function assertEnvironmentRules(env: Env): void {
  if (env.APP_ENV === "production") {
    if (env.TENANT_DB_PROVIDER === "local-postgres") {
      throw new ConfigError("production must not use the local-postgres tenant provider (use self-hosted-postgres on your own server).");
    }
    // A database on the same server is only acceptable with the self-hosted provider (restricted role per tenant).
    if (env.TENANT_DB_PROVIDER !== "self-hosted-postgres" && /localhost|127\.0\.0\.1/.test(env.CONTROL_DATABASE_URL)) {
      throw new ConfigError("production CONTROL_DATABASE_URL must not point at localhost.");
    }
    if (env.TENANT_DB_PROVIDER === "self-hosted-postgres") {
      if (!env.PROVISIONER_ADMIN_URL) throw new ConfigError("self-hosted-postgres requires PROVISIONER_ADMIN_URL.");
      const user = (u: string) => { try { return decodeURIComponent(new URL(u).username); } catch { return ""; } };
      const cu = user(env.CONTROL_DATABASE_URL), pu = user(env.PROVISIONER_ADMIN_URL);
      if (!cu || cu === pu) throw new ConfigError("production: the application login (CONTROL_DATABASE_URL) must be a different PostgreSQL user from the provisioner (PROVISIONER_ADMIN_URL).");
      if (cu === "postgres") throw new ConfigError("production: the application must not connect to PostgreSQL as the superuser \"postgres\".");
    }
  }
  if (env.APP_ENV === "demo" && env.TENANT_DB_PROVIDER === "managed-postgres") {
    throw new ConfigError("demo must not use the production provider (managed-postgres).");
  }
  const key = Buffer.from(env.SECRETS_MASTER_KEY, "base64");
  if (key.length !== 32) {
    throw new ConfigError("SECRETS_MASTER_KEY must be 32 random bytes encoded as base64.");
  }
}
