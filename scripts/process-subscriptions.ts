import pg from "pg";
import { loadEnv } from "../src/config/env";
import { processAllSubscriptions } from "../src/subscriptions/service";

/**
 * Daily job: issues renewal invoices, queues reminders, rolls periods over, applies grace and suspension, reactivates paid clients.
 * Safe to run as often as you like (it is idempotent). Run it once a day from a systemd timer or cron:
 *   npm run subscriptions:process
 */
const env = loadEnv();
const control = new pg.Pool({ connectionString: env.CONTROL_DATABASE_URL, max: 2 });
try {
  const r = await processAllSubscriptions(control, new Date(), "daily-job");
  console.log(`Checked ${r.processed} subscriptions: ${r.invoicesCreated} invoices, ${r.renewed} renewed, ${r.suspended} suspended, ${r.reactivated} reactivated, ${r.expired} ended, ${r.trialsEnded} trials ended, ${r.remindersQueued} reminders queued.`);
} finally { await control.end(); }
