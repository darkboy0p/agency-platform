import "../db/pgTypes";
import type { Pool } from "pg";
import { emailConfig } from "./config";
import { queueSubscriptionEmail } from "./subscriptionMail";
import type { TemplateName } from "./templates";

const KIND_TO_TEMPLATE: Record<string, TemplateName> = { trial_ending: "trial_ending", renewal_upcoming: "renewal_upcoming", payment_due: "payment_due", overdue: "payment_overdue", suspended: "subscription_suspended" };
const STALE_DAYS = 3;

/**
 * Turns the queued subscription reminders into emails. A reminder becomes 'delivered' only when its email is confirmed delivered
 * (see queue.ts), 'failed' when the email permanently fails or bounces, and stays 'pending' while the email is in flight.
 * With email switched off nothing is queued: the reminders simply wait. A reminder older than 3 days is never sent (it would be stale),
 * and a "renewal" reminder that falls on the day the invoice email already went out is skipped as redundant.
 */
export async function dispatchReminders(control: Pool, now = new Date()): Promise<{ queued: number; skipped: number }> {
  const out = { queued: 0, skipped: 0 };
  const stale = await control.query("UPDATE subscription_reminders SET status='skipped', error='too old to send' WHERE status='pending' AND email_id IS NULL AND created_at < $1::timestamptz - ($2 || ' days')::interval RETURNING id", [now, String(STALE_DAYS)]);
  out.skipped += stale.rowCount ?? 0;
  if (!emailConfig().enabled) return out;
  const rows = (await control.query("SELECT r.id, r.kind, r.days_offset, r.subscription_id, r.invoice_id, to_char(r.due_on,'YYYY-MM-DD') AS due_on, s.grace_days FROM subscription_reminders r JOIN subscriptions s ON s.id = r.subscription_id WHERE r.status='pending' AND r.email_id IS NULL ORDER BY r.id LIMIT 200")).rows;
  for (const r of rows) {
    const template = KIND_TO_TEMPLATE[r.kind];
    if (!template) { await control.query("UPDATE subscription_reminders SET status='skipped', error='no email for this reminder' WHERE id=$1", [r.id]); out.skipped++; continue; }
    if ((r.kind === "renewal_upcoming" || r.kind === "payment_due") && r.invoice_id) {
      const dup = (await control.query("SELECT 1 FROM email_outbox WHERE event_key = $1 AND created_at > $2::timestamptz - interval '24 hours'", [`invoice:${r.invoice_id}:generated`, now])).rowCount;
      if (dup) { await control.query("UPDATE subscription_reminders SET status='skipped', error='covered by the invoice email' WHERE id=$1", [r.id]); out.skipped++; continue; }
    }
    const overdueDays = r.kind === "overdue" && r.due_on ? Math.max(1, Math.round((now.getTime() - new Date(`${r.due_on}T00:00:00Z`).getTime()) / 86_400_000)) : undefined;
    const graceEndsOn = r.due_on ? new Date(new Date(`${r.due_on}T00:00:00Z`).getTime() + (r.grace_days ?? 7) * 86_400_000).toISOString().slice(0, 10) : undefined;
    await queueSubscriptionEmail(control, template, r.subscription_id, { eventKey: `reminder:${r.id}`, invoiceId: r.invoice_id ?? undefined, daysBefore: r.days_offset, overdueDays, graceEndsOn });
    const e = (await control.query("SELECT id FROM email_outbox WHERE event_key = $1", [`reminder:${r.id}`])).rows[0];
    if (e) { await control.query("UPDATE subscription_reminders SET email_id = $2 WHERE id = $1", [r.id, e.id]); out.queued++; }
  }
  return out;
}
