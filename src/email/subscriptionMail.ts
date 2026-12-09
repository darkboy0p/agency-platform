import "../db/pgTypes";
import type { Pool, PoolClient } from "pg";
import { enqueueEmail } from "./queue";
import { tenantBaseUrl } from "./links";
import { emailConfig } from "./config";
import type { SubscriptionPayload, TemplateName } from "./templates";

type Q = Pool | PoolClient;
const isClient = (q: Q): q is PoolClient => typeof (q as PoolClient).release === "function";

/**
 * Runs `fn` so that a failure here can NEVER undo or break the subscription change that triggered it: inside a transaction it uses a
 * savepoint and rolls back only the email part. Email trouble is recorded and swallowed.
 */
export async function safely(q: Q, fn: () => Promise<unknown>): Promise<void> {
  try {
    if (isClient(q)) {
      await q.query("SAVEPOINT email_hook");
      try { await fn(); await q.query("RELEASE SAVEPOINT email_hook"); }
      catch (e) { await q.query("ROLLBACK TO SAVEPOINT email_hook"); await q.query("RELEASE SAVEPOINT email_hook").catch(() => {}); throw e; }
    } else await fn();
  } catch (e) { console.warn("email hook failed (ignored):", (e as Error).message.slice(0, 160)); }
}

export interface SubMailOpts { eventKey: string; invoiceId?: string; paymentId?: string; daysBefore?: number; overdueDays?: number; endsOn?: string; graceEndsOn?: string }

/** Builds the message data from the real subscription, plan and invoice rows, and queues the email for the store owner. */
export async function queueSubscriptionEmail(q: Q, template: TemplateName, subscriptionId: string, o: SubMailOpts): Promise<void> {
  const s = (await q.query(
    `SELECT s.id, s.tenant_id, s.plan_tier, s.billing_period, s.price_bdt, to_char(s.current_period_start,'YYYY-MM-DD') AS ps, to_char(s.current_period_end,'YYYY-MM-DD') AS pe,
            to_char(s.trial_ends_on,'YYYY-MM-DD') AS te, s.grace_days, t.business_name, COALESCE(p.name, 'Plan ' || s.plan_tier::text) AS plan_name
       FROM subscriptions s JOIN tenants t ON t.id = s.tenant_id LEFT JOIN subscription_plans p ON p.tier = s.plan_tier WHERE s.id = $1`, [subscriptionId])).rows[0];
  if (!s) return;
  const base = (await tenantBaseUrl(q, s.tenant_id)) ?? emailConfig().publicBaseUrl ?? "";
  const payload: SubscriptionPayload = {
    business: s.business_name, plan: s.plan_name, period: s.billing_period, priceBdt: Number(s.price_bdt), periodStart: s.ps, periodEnd: s.pe, trialEndsOn: s.te ?? undefined,
    manageUrl: `${base}/dashboard/package`, endsOn: o.endsOn, graceEndsOn: o.graceEndsOn, daysBefore: o.daysBefore, overdueDays: o.overdueDays,
  };
  if (o.invoiceId) {
    const i = (await q.query(
      `SELECT i.number, i.amount_bdt, i.description, i.status, to_char(i.due_date,'YYYY-MM-DD') AS due, COALESCE((SELECT sum(amount_bdt) FROM payments WHERE invoice_id = i.id),0) AS paid
         FROM invoices i WHERE i.id = $1 AND i.tenant_id = $2`, [o.invoiceId, s.tenant_id])).rows[0];
    if (i) payload.invoice = { number: i.number, amountBdt: Number(i.amount_bdt), dueDate: i.due, status: i.status, description: i.description, remainingBdt: Math.max(0, Number(i.amount_bdt) - Number(i.paid)) };
  }
  if (o.paymentId) {
    const pay = (await q.query(
      `SELECT p.amount_bdt, p.method, to_char(p.received_on,'YYYY-MM-DD') AS rec, i.number, i.amount_bdt AS inv_amount, COALESCE((SELECT sum(amount_bdt) FROM payments WHERE invoice_id = i.id),0) AS paid
         FROM payments p JOIN invoices i ON i.id = p.invoice_id WHERE p.id = $1 AND p.tenant_id = $2`, [o.paymentId, s.tenant_id])).rows[0];
    if (pay) payload.payment = { amountBdt: Number(pay.amount_bdt), method: pay.method, receivedOn: pay.rec, invoiceNumber: pay.number, remainingBdt: Math.max(0, Number(pay.inv_amount) - Number(pay.paid)) };
  }
  await enqueueEmail(q, { eventKey: o.eventKey, tenantId: s.tenant_id, template, recipient: { tenantOwner: true }, payload });
}
