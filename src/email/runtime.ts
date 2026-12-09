import type { Pool } from "pg";
import type { Env } from "../config/env";
import type { TenantConnectionManager } from "../tenancy/connectionManager";
import { configureEmail } from "./config";
import { ResendProvider } from "./resend";
import { SmtpProvider } from "./smtp";
import { processOutbox, type WorkerDeps, type RunSummary } from "./queue";
import { storeOwnerEmail } from "./orderMail";
import type { EmailProvider } from "./types";

/** Builds the provider from settings. Never contacts the provider: starting the application does not depend on it. */
export function createEmailProvider(env: Env): EmailProvider | null {
  if (env.EMAIL_PROVIDER === "resend" && env.RESEND_API_KEY) return new ResendProvider({ apiKey: env.RESEND_API_KEY });
  if (env.EMAIL_PROVIDER === "smtp" && env.SMTP_HOST && env.SMTP_USERNAME && env.SMTP_PASSWORD) {
    return new SmtpProvider({ host: env.SMTP_HOST, port: env.SMTP_PORT, secure: env.SMTP_SECURE, username: env.SMTP_USERNAME, password: env.SMTP_PASSWORD });
  }
  return null;
}
export function setupEmail(env: Env): EmailProvider | null {
  const provider = createEmailProvider(env);
  configureEmail({ enabled: provider !== null, fromAddress: env.EMAIL_FROM_ADDRESS, fromName: env.EMAIL_FROM_NAME, supportAddress: env.EMAIL_SUPPORT_ADDRESS, defaultLocale: env.EMAIL_DEFAULT_LOCALE, maxAttempts: env.EMAIL_MAX_ATTEMPTS, publicBaseUrl: env.PUBLIC_BASE_URL });
  return provider;
}
export function workerDeps(control: Pool, mgr: TenantConnectionManager, provider: EmailProvider): WorkerDeps {
  return { control, provider, resolveOwner: async (tenantId) => storeOwnerEmail(await mgr.getPool(tenantId)) };
}

let running: Promise<RunSummary | null> | null = null;
/**
 * Process newly queued mail immediately. Concurrent requests share the same run;
 * the durable queue and scheduled worker remain the recovery path.
 */
export function kickWorker(control: Pool, mgr: TenantConnectionManager, provider: EmailProvider | null): Promise<RunSummary | null> {
  if (!provider) return Promise.resolve(null);
  if (running) return running.then(() => kickWorker(control, mgr, provider));
  running = processOutbox(workerDeps(control, mgr, provider), { limit: 5 })
    .catch((e) => {
      console.warn("email worker error (queue retained for retry):", (e as Error).message.slice(0, 160));
      return null;
    })
    .finally(() => { running = null; });
  return running;
}
