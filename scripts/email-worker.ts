import pg from "pg";
import { loadEnv } from "../src/config/env";
import { TenantConnectionManager } from "../src/tenancy/connectionManager";
import { setupEmail, workerDeps } from "../src/email/runtime";
import { processOutbox, scrubOldPayloads } from "../src/email/queue";
import { dispatchReminders } from "../src/email/reminders";

/**
 * Sends queued email. Run by a systemd timer every minute (deploy/systemd/shoppro-email.*). Safe to run at any time and in parallel:
 * two runs never send the same email. With EMAIL_PROVIDER=none it queues nothing and sends nothing.
 */
const env = loadEnv();
const provider = setupEmail(env);
const control = new pg.Pool({ connectionString: env.CONTROL_DATABASE_URL, max: 3 });
const mgr = new TenantConnectionManager(control, env.SECRETS_MASTER_KEY, { maxTenants: 5, maxConnections: 1, idleMs: 10_000 });
try {
  if (!provider) { console.log("Email is switched off (EMAIL_PROVIDER=none): nothing to send."); }
  else {
    const rem = await dispatchReminders(control);
    const sum = await processOutbox(workerDeps(control, mgr, provider), { limit: 50 });
    const scrubbed = await scrubOldPayloads(control, 30);
    console.log(`Reminders queued ${rem.queued} (skipped ${rem.skipped}). Emails: claimed ${sum.claimed}, accepted ${sum.accepted}, to retry ${sum.retried}, failed ${sum.failed}, recovered ${sum.recovered}${sum.paused ? ", PAUSED (provider configuration problem)" : ""}. Old message data cleared: ${scrubbed}.`);
    if (sum.paused) process.exitCode = 1;
  }
} finally { await mgr.closeAll(); await control.end(); }
