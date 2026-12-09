import "../db/pgTypes";
import type { Pool, PoolClient } from "pg";
import { templateMinTier } from "../config/templates";
import { queueSubscriptionEmail, safely } from "../email/subscriptionMail";
import { addDaysTo, addMonthsAnchored, daysBetween, monthlyEquivalent, parseIsoDate, periodMonths, periodPrice, prorate, todayDhaka, type BillingPeriod } from "./values";

export type SubError =
  | "not_found" | "invalid_plan" | "plan_inactive" | "invalid_period" | "annual_unavailable" | "template_tier_mismatch"
  | "legacy_agreement" | "not_legacy" | "already_subscribed" | "no_subscription" | "status_not_allowed" | "unchanged"
  | "downgrade_needs_confirmation" | "renewal_invoice_paid" | "reason_required" | "confirmation_required" | "invalid_date"
  | "has_payments" | "not_migrated" | "invalid_input";
export type Res<T = object> = ({ ok: true } & T) | { ok: false; error: SubError };

export const LIVE = ["trialing", "pending_payment", "active", "past_due", "suspended"] as const;
const OPEN_BILLING = ["pending_payment", "active", "past_due"] as const; // statuses in which the site is served
const SUB_REASON = "Subscription:";

export interface Settings { trialEnabled: boolean; trialDays: number; graceDays: number; invoiceLeadDays: number; reminderDays: number[] }
export interface Plan { tier: number; name: string; monthlyBdt: number; annualMonthsCharged: number; annualEnabled: boolean; active: boolean; annualBdt: number }

type Q = Pool | PoolClient;
const audit = (q: Q, actor: string, action: string, tenantId: string | null, detail: object) =>
  q.query("INSERT INTO audit_log (actor, action, tenant_id, detail) VALUES ($1,$2,$3,$4)", [actor, action, tenantId, JSON.stringify(detail)]);
const EVENT_EMAIL: Record<string, "trial_started" | "subscription_reactivated" | "subscription_cancelled" | "subscription_expired"> = {
  trial_started: "trial_started", reactivated: "subscription_reactivated", cancelled: "subscription_cancelled", cancel_scheduled: "subscription_cancelled", expired: "subscription_expired",
};
/** Records a history event; for the ones the store owner should hear about, also queues the email (never able to break the change itself). */
const event = async (q: Q, subId: string, tenantId: string, kind: string, detail: object, actor: string): Promise<void> => {
  const id = (await q.query("INSERT INTO subscription_events (subscription_id, tenant_id, kind, detail, actor) VALUES ($1,$2,$3,$4,$5) RETURNING id", [subId, tenantId, kind, JSON.stringify(detail), actor])).rows[0].id;
  const tpl = EVENT_EMAIL[kind];
  if (tpl) await safely(q, () => queueSubscriptionEmail(q, tpl, subId, { eventKey: `subevent:${id}`, endsOn: kind === "cancel_scheduled" ? (detail as { endsOn?: string }).endsOn : undefined }));
};

async function tx<T>(control: Pool, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await control.connect();
  try { await c.query("BEGIN"); const r = await fn(c); await c.query("COMMIT"); return r; }
  catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; }
  finally { c.release(); }
}
class Abort extends Error { constructor(readonly error: SubError) { super(error); } }
async function guarded<T extends object>(control: Pool, fn: (c: PoolClient) => Promise<T>): Promise<Res<T>> {
  try { return { ok: true, ...(await tx(control, fn)) } as Res<T>; }
  catch (e) { if (e instanceof Abort) return { ok: false, error: e.error }; throw e; }
}

// ---------- settings and plans (configurable from Super Admin) ----------
export async function getSettings(q: Q): Promise<Settings> {
  const r = (await q.query("SELECT * FROM subscription_settings WHERE id = 1")).rows[0];
  return { trialEnabled: r.trial_enabled, trialDays: r.trial_days, graceDays: r.grace_days, invoiceLeadDays: r.invoice_lead_days, reminderDays: (r.reminder_days as number[]).slice().sort((a, b) => b - a) };
}
export async function updateSettings(control: Pool, input: { trialEnabled?: unknown; trialDays?: unknown; graceDays?: unknown; invoiceLeadDays?: unknown; reminderDays?: unknown }, actor: string): Promise<Res> {
  const cur = await getSettings(control);
  const int = (v: unknown, lo: number, hi: number, d: number) => { if (v === undefined || v === "") return d; const n = Number(v); return Number.isInteger(n) && n >= lo && n <= hi ? n : NaN; };
  const trialDays = int(input.trialDays, 1, 90, cur.trialDays), graceDays = int(input.graceDays, 0, 90, cur.graceDays), lead = int(input.invoiceLeadDays, 0, 60, cur.invoiceLeadDays);
  let reminders = cur.reminderDays;
  if (input.reminderDays !== undefined) {
    const parts = String(input.reminderDays).split(",").map((s) => s.trim()).filter(Boolean).map(Number);
    if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 60) || parts.length > 6) return { ok: false, error: "invalid_input" };
    reminders = [...new Set(parts)];
  }
  if ([trialDays, graceDays, lead].some(Number.isNaN)) return { ok: false, error: "invalid_input" };
  const trialEnabled = input.trialEnabled === undefined ? cur.trialEnabled : input.trialEnabled === true || input.trialEnabled === "true" || input.trialEnabled === "on";
  await control.query(
    "UPDATE subscription_settings SET trial_enabled=$1, trial_days=$2, grace_days=$3, invoice_lead_days=$4, reminder_days=$5, updated_by=$6, updated_at=now() WHERE id=1",
    [trialEnabled, trialDays, graceDays, lead, reminders, actor]);
  await audit(control, actor, "subscription.settings.changed", null, { trialEnabled, trialDays, graceDays, invoiceLeadDays: lead, reminderDays: reminders });
  return { ok: true };
}

const toPlan = (r: { tier: number; name: string; monthly_bdt: string | number; annual_months_charged: number; annual_enabled: boolean; active: boolean }): Plan => ({
  tier: r.tier, name: r.name, monthlyBdt: Number(r.monthly_bdt), annualMonthsCharged: r.annual_months_charged, annualEnabled: r.annual_enabled, active: r.active,
  annualBdt: periodPrice(Number(r.monthly_bdt), "annual", r.annual_months_charged),
});
export async function listPlans(q: Q): Promise<Plan[]> { return (await q.query("SELECT * FROM subscription_plans ORDER BY tier")).rows.map(toPlan); }
async function getPlan(q: Q, tier: number): Promise<Plan | null> {
  const r = (await q.query("SELECT * FROM subscription_plans WHERE tier = $1", [tier])).rows[0];
  return r ? toPlan(r) : null;
}
/** Changes the price/name/availability of a plan for FUTURE subscriptions. Existing subscriptions keep the price they agreed. */
export async function updatePlan(control: Pool, tier: number, input: { name?: unknown; monthlyBdt?: unknown; annualMonthsCharged?: unknown; annualEnabled?: unknown; active?: unknown }, actor: string): Promise<Res> {
  const cur = await getPlan(control, tier);
  if (!cur) return { ok: false, error: "invalid_plan" };
  const name = input.name === undefined ? cur.name : String(input.name).trim().slice(0, 40);
  const monthly = input.monthlyBdt === undefined ? cur.monthlyBdt : Number(input.monthlyBdt);
  const months = input.annualMonthsCharged === undefined ? cur.annualMonthsCharged : Number(input.annualMonthsCharged);
  if (!name || !Number.isInteger(monthly) || monthly < 0 || monthly > 1_000_000 || !Number.isInteger(months) || months < 1 || months > 12) return { ok: false, error: "invalid_input" };
  const bool = (v: unknown, d: boolean) => (v === undefined ? d : v === true || v === "true" || v === "on");
  const annualEnabled = bool(input.annualEnabled, cur.annualEnabled), active = bool(input.active, cur.active);
  await control.query("UPDATE subscription_plans SET name=$2, monthly_bdt=$3, annual_months_charged=$4, annual_enabled=$5, active=$6, updated_by=$7, updated_at=now() WHERE tier=$1",
    [tier, name, monthly, months, annualEnabled, active, actor]);
  await audit(control, actor, "subscription.plan.changed", null, { tier, from: cur, to: { name, monthly, months, annualEnabled, active } });
  return { ok: true };
}

// ---------- reading ----------
export interface Subscription {
  id: string; tenantId: string; slug: string; planTier: number; period: BillingPeriod; months: number; priceBdt: number; status: string; origin: string;
  periodStart: string; periodEnd: string; trialEndsOn: string | null; graceDays: number; cancelAtPeriodEnd: boolean;
  pendingTier: number | null; pendingPeriod: BillingPeriod | null; nextInvoiceId: string | null; migratedFrom: unknown; createdAt: string; anchorDay: number;
}
const SUB_SQL = `SELECT s.*, t.slug, to_char(s.current_period_start,'YYYY-MM-DD') AS ps, to_char(s.current_period_end,'YYYY-MM-DD') AS pe, to_char(s.trial_ends_on,'YYYY-MM-DD') AS te
                   FROM subscriptions s JOIN tenants t ON t.id = s.tenant_id`;
const toSub = (r: Record<string, any>): Subscription => ({
  id: r.id, tenantId: r.tenant_id, slug: r.slug, planTier: r.plan_tier, period: r.billing_period, months: r.months, priceBdt: Number(r.price_bdt), status: r.status, origin: r.origin,
  periodStart: r.ps, periodEnd: r.pe, trialEndsOn: r.te, graceDays: r.grace_days, cancelAtPeriodEnd: r.cancel_at_period_end,
  pendingTier: r.pending_tier, pendingPeriod: r.pending_period, nextInvoiceId: r.next_invoice_id, migratedFrom: r.migrated_from, createdAt: r.created_at, anchorDay: r.anchor_day,
});
export async function liveSubscription(q: Q, slug: string): Promise<Subscription | null> {
  const r = (await q.query(`${SUB_SQL} WHERE t.slug = $1 AND s.status = ANY($2)`, [slug, LIVE])).rows[0];
  return r ? toSub(r) : null;
}
export async function listSubscriptions(control: Pool): Promise<Subscription[]> {
  return (await control.query(`${SUB_SQL} WHERE s.status = ANY($1) ORDER BY s.current_period_end, t.slug`, [LIVE])).rows.map(toSub);
}
export interface SubscriptionView { current: Subscription | null; history: Subscription[]; events: { kind: string; detail: unknown; actor: string; at: string }[]; invoices: { id: string; number: string; kind: string; amount: number; dueDate: string; status: string; description: string }[]; legacy: boolean }
export async function subscriptionView(control: Pool, slug: string): Promise<SubscriptionView | null> {
  const t = (await control.query("SELECT id FROM tenants WHERE slug = $1", [slug])).rows[0];
  if (!t) return null;
  const all = (await control.query(`${SUB_SQL} WHERE s.tenant_id = $1 ORDER BY s.created_at DESC`, [t.id])).rows.map(toSub);
  const events = (await control.query("SELECT kind, detail, actor, created_at FROM subscription_events WHERE tenant_id = $1 ORDER BY id DESC LIMIT 100", [t.id])).rows
    .map((e) => ({ kind: e.kind, detail: e.detail, actor: e.actor, at: new Date(e.created_at).toISOString() }));
  const invoices = (await control.query(`SELECT id, number, kind, amount_bdt, to_char(due_date,'YYYY-MM-DD') AS due, status, description FROM invoices WHERE tenant_id = $1 AND subscription_id IS NOT NULL ORDER BY issued_at DESC, number DESC`, [t.id])).rows
    .map((i) => ({ id: i.id, number: i.number, kind: i.kind, amount: Number(i.amount_bdt), dueDate: i.due, status: i.status, description: i.description }));
  const legacy = !!(await control.query("SELECT 1 FROM tenant_billing WHERE tenant_id = $1", [t.id])).rowCount;
  return { current: all.find((s) => (LIVE as readonly string[]).includes(s.status)) ?? null, history: all, events, invoices, legacy };
}

/** What a request for this client should be allowed to do, decided on the server. */
export interface Access { mode: "legacy" | "subscription" | "none"; status: string | null; tier: number; served: boolean }
export async function accessFor(control: Pool, tenantId: string): Promise<Access> {
  const t = (await control.query("SELECT status, package_tier FROM tenants WHERE id = $1", [tenantId])).rows[0];
  if (!t) return { mode: "none", status: null, tier: 0, served: false };
  const s = (await control.query("SELECT status FROM subscriptions WHERE tenant_id = $1 AND status = ANY($2)", [tenantId, LIVE])).rows[0];
  if (s) return { mode: "subscription", status: s.status, tier: t.package_tier, served: t.status === "active" && s.status !== "suspended" };
  const legacy = (await control.query("SELECT 1 FROM tenant_billing WHERE tenant_id = $1", [tenantId])).rowCount;
  return { mode: legacy ? "legacy" : "none", status: null, tier: t.package_tier, served: t.status === "active" };
}

// ---------- invoices ----------
const NEW_NUMBER = "'INV-' || to_char(now(),'YYYY') || '-' || lpad(nextval('invoice_number_seq')::text, 5, '0')";
const fmt = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" });
async function insertInvoice(c: PoolClient, a: { tenantId: string; subId: string; kind: "subscription" | "adjustment"; periodStart: string; periodEnd: string; description: string; amount: number; dueDate: string; actor: string }): Promise<string | null> {
  const r = await c.query(
    `INSERT INTO invoices (tenant_id, number, kind, period_start, period_end, description, amount_bdt, due_date, status, paid_at, created_by, subscription_id)
     VALUES ($1, ${NEW_NUMBER}, $2, $3::date, $4::date, $5, $6::bigint, $7::date, CASE WHEN $6::bigint = 0 THEN 'paid' ELSE 'unpaid' END, CASE WHEN $6::bigint = 0 THEN now() END, $8, $9)
     ON CONFLICT (subscription_id, period_start) WHERE kind = 'subscription' AND status <> 'void' DO NOTHING RETURNING id, number`,
    [a.tenantId, a.kind, a.periodStart, a.periodEnd, a.description, a.amount, a.dueDate, a.actor, a.subId]);
  if (!r.rows[0]) return null;
  await audit(c, a.actor, "invoice.created", a.tenantId, { number: r.rows[0].number, kind: a.kind, amount: a.amount, dueDate: a.dueDate, subscription: a.subId });
  if (a.amount > 0) await safely(c, () => queueSubscriptionEmail(c, "invoice_generated", a.subId, { eventKey: `invoice:${r.rows[0].id}:generated`, invoiceId: r.rows[0].id }));
  return r.rows[0].id;
}
const periodLabel = (name: string, period: BillingPeriod, start: string, end: string) => `${name} plan (${period}) ${fmt(start)} to ${fmt(addDaysTo(end, -1))}`;

// ---------- starting ----------
export async function startSubscription(control: Pool, slug: string, input: { tier: unknown; period: unknown; useTrial?: boolean }, actor: string, now = new Date()): Promise<Res<{ subscriptionId: string; status: string }>> {
  const tier = Number(input.tier);
  const period = input.period as BillingPeriod;
  if (period !== "monthly" && period !== "annual") return { ok: false, error: "invalid_period" };
  return guarded(control, async (c) => {
    const t = (await c.query("SELECT id, slug, template_key, package_tier, status FROM tenants WHERE slug = $1 FOR UPDATE", [slug])).rows[0];
    if (!t) throw new Abort("not_found");
    if ((await c.query("SELECT 1 FROM tenant_billing WHERE tenant_id = $1", [t.id])).rowCount) throw new Abort("legacy_agreement");
    if ((await c.query("SELECT 1 FROM subscriptions WHERE tenant_id = $1 AND status = ANY($2)", [t.id, LIVE])).rowCount) throw new Abort("already_subscribed");
    const plan = Number.isInteger(tier) ? await getPlan(c, tier) : null;
    if (!plan) throw new Abort("invalid_plan");
    if (!plan.active) throw new Abort("plan_inactive");
    if (period === "annual" && !plan.annualEnabled) throw new Abort("annual_unavailable");
    if (templateMinTier(t.template_key) > tier) throw new Abort("template_tier_mismatch");
    const settings = await getSettings(c);
    const today = todayDhaka(now);
    const everHad = (await c.query("SELECT 1 FROM subscriptions WHERE tenant_id = $1", [t.id])).rowCount! > 0;
    const trial = settings.trialEnabled && input.useTrial !== false && !everHad;
    const months = periodMonths(period), price = periodPrice(plan.monthlyBdt, period, plan.annualMonthsCharged);
    const anchor = Number(today.slice(8, 10));
    const periodEnd = trial ? addDaysTo(today, settings.trialDays) : addMonthsAnchored(today, months, anchor);
    const s = (await c.query(
      `INSERT INTO subscriptions (tenant_id, plan_tier, billing_period, months, price_bdt, status, origin, anchor_day, current_period_start, current_period_end, trial_ends_on, grace_days, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,'new',$7,$8,$9,$10,$11,$12) RETURNING id`,
      [t.id, tier, period, months, price, trial ? "trialing" : "pending_payment", anchor, today, periodEnd, trial ? periodEnd : null, settings.graceDays, actor])).rows[0];
    if (t.package_tier !== tier) await c.query("UPDATE tenants SET package_tier = $2 WHERE id = $1", [t.id, tier]);
    await event(c, s.id, t.id, "created", { tier, period, priceBdt: price, trial, trialDays: trial ? settings.trialDays : 0, previousTier: t.package_tier }, actor);
    if (trial) await event(c, s.id, t.id, "trial_started", { endsOn: periodEnd }, actor);
    else await insertInvoice(c, { tenantId: t.id, subId: s.id, kind: "subscription", periodStart: today, periodEnd, description: periodLabel(plan.name, period, today, periodEnd), amount: price, dueDate: today, actor });
    await audit(c, actor, "subscription.started", t.id, { slug, tier, period, priceBdt: price, trial });
    return { subscriptionId: s.id as string, status: trial ? "trialing" : "pending_payment" };
  });
}

// ---------- changing plan ----------
export async function changePlan(control: Pool, slug: string, input: { tier?: unknown; period?: unknown; confirmDowngrade?: boolean }, actor: string, now = new Date()): Promise<Res<{ effect: "immediate" | "scheduled" | "cleared"; adjustmentBdt: number }>> {
  return guarded(control, async (c) => {
    const row = (await c.query(`${SUB_SQL} WHERE t.slug = $1 AND s.status = ANY($2) FOR UPDATE OF s`, [slug, LIVE])).rows[0];
    if (!row) throw new Abort("no_subscription");
    const s = toSub(row);
    if (s.status !== "trialing" && s.status !== "active") throw new Abort("status_not_allowed");
    const t = (await c.query("SELECT id, template_key, package_tier FROM tenants WHERE id = $1 FOR UPDATE", [s.tenantId])).rows[0];
    const newTier = input.tier === undefined || input.tier === "" ? s.planTier : Number(input.tier);
    const newPeriod = (input.period === undefined || input.period === "" ? s.period : input.period) as BillingPeriod;
    if (newPeriod !== "monthly" && newPeriod !== "annual") throw new Abort("invalid_period");
    const plan = Number.isInteger(newTier) ? await getPlan(c, newTier) : null;
    if (!plan) throw new Abort("invalid_plan");
    const today = todayDhaka(now);
    const oldPlan = (await getPlan(c, s.planTier))!;
    const tierChanged = newTier !== s.planTier, periodChanged = newPeriod !== s.period;
    if (!tierChanged && !periodChanged) {
      if (s.pendingTier === null && s.pendingPeriod === null) throw new Abort("unchanged");
      await c.query("UPDATE subscriptions SET pending_tier = NULL, pending_period = NULL, updated_at = now() WHERE id = $1", [s.id]);
      await dropUnpaidNextInvoice(c, s, actor);
      await event(c, s.id, s.tenantId, "change_cleared", {}, actor);
      return { effect: "cleared" as const, adjustmentBdt: 0 };
    }
    if (!plan.active) throw new Abort("plan_inactive");
    if (newPeriod === "annual" && !plan.annualEnabled) throw new Abort("annual_unavailable");
    if (tierChanged && templateMinTier(t.template_key) > newTier) throw new Abort("template_tier_mismatch");
    const newPrice = periodPrice(plan.monthlyBdt, newPeriod, plan.annualMonthsCharged);
    const downgrade = tierChanged && newTier < s.planTier;
    if (downgrade && !input.confirmDowngrade) throw new Abort("downgrade_needs_confirmation");

    // Trial: nothing has been charged, so any change is immediate and free.
    if (s.status === "trialing") {
      await c.query("UPDATE subscriptions SET plan_tier=$2, billing_period=$3, months=$4, price_bdt=$5, pending_tier=NULL, pending_period=NULL, updated_at=now() WHERE id=$1",
        [s.id, newTier, newPeriod, periodMonths(newPeriod), newPrice]);
      if (tierChanged) await c.query("UPDATE tenants SET package_tier = $2 WHERE id = $1", [s.tenantId, newTier]);
      await event(c, s.id, s.tenantId, tierChanged ? (downgrade ? "downgraded" : "upgraded") : "period_changed", { from: { tier: s.planTier, period: s.period }, to: { tier: newTier, period: newPeriod }, during: "trial" }, actor);
      await audit(c, actor, "subscription.plan_changed", s.tenantId, { slug, from: s.planTier, to: newTier, period: newPeriod, during: "trial" });
      return { effect: "immediate" as const, adjustmentBdt: 0 };
    }

    // Active. A renewal invoice that is already paid cannot be re-priced.
    if (s.nextInvoiceId) {
      const paid = (await c.query("SELECT 1 FROM payments WHERE invoice_id = $1", [s.nextInvoiceId])).rowCount;
      if (paid) throw new Abort("renewal_invoice_paid");
    }
    let adjustment = 0;
    let effect: "immediate" | "scheduled" = "scheduled";
    if (tierChanged && !downgrade) {
      // Upgrade: effective now. Credit the unused old price, charge the same unused time at the new price (current billing period).
      const curPeriodPrice = periodPrice(plan.monthlyBdt, s.period, plan.annualMonthsCharged);
      const p = prorate(s.priceBdt, curPeriodPrice, s.periodStart, s.periodEnd, today);
      adjustment = p.amount;
      await c.query("UPDATE subscriptions SET plan_tier=$2, price_bdt=$3, updated_at=now() WHERE id=$1", [s.id, newTier, curPeriodPrice]);
      await c.query("UPDATE tenants SET package_tier = $2 WHERE id = $1", [s.tenantId, newTier]);
      if (adjustment > 0) {
        const settings = await getSettings(c);
        const inv = await c.query(
          `INSERT INTO invoices (tenant_id, number, kind, period_start, period_end, description, amount_bdt, due_date, status, created_by, subscription_id)
           VALUES ($1, ${NEW_NUMBER}, 'adjustment', $2::date, $3::date, $4, $5, $6::date, 'unpaid', $7, $8) RETURNING number`,
          [s.tenantId, today, s.periodEnd, `Upgrade ${oldPlan.name} to ${plan.name}: ${p.daysLeft} of ${p.daysTotal} days remaining (credit ${p.credit}, charge ${p.charge})`, adjustment, addDaysTo(today, Math.max(settings.invoiceLeadDays, 3)), actor, s.id]);
        await audit(c, actor, "invoice.created", s.tenantId, { number: inv.rows[0].number, kind: "adjustment", amount: adjustment, subscription: s.id });
        const adjId = (await c.query("SELECT id FROM invoices WHERE number = $1", [inv.rows[0].number])).rows[0].id;
        await safely(c, () => queueSubscriptionEmail(c, "invoice_generated", s.id, { eventKey: `invoice:${adjId}:generated`, invoiceId: adjId }));
      }
      effect = "immediate";
      await event(c, s.id, s.tenantId, "upgraded", { from: s.planTier, to: newTier, adjustmentBdt: adjustment, credit: p.credit, charge: p.charge, daysLeft: p.daysLeft }, actor);
      if (periodChanged) await c.query("UPDATE subscriptions SET pending_period=$2 WHERE id=$1", [s.id, newPeriod]);
    } else {
      // Downgrade and/or billing-period change: applied at the next renewal; nothing is refunded.
      await c.query("UPDATE subscriptions SET pending_tier=$2, pending_period=$3, updated_at=now() WHERE id=$1",
        [s.id, downgrade ? newTier : null, periodChanged ? newPeriod : null]);
      await event(c, s.id, s.tenantId, downgrade ? "downgrade_scheduled" : "period_change_scheduled", { to: { tier: downgrade ? newTier : null, period: periodChanged ? newPeriod : null }, effectiveOn: s.periodEnd }, actor);
    }
    if (effect === "immediate" && !periodChanged) await dropUnpaidNextInvoice(c, s, actor); // re-priced at the next processing run
    if (effect === "scheduled" || periodChanged) await dropUnpaidNextInvoice(c, s, actor);
    await audit(c, actor, "subscription.plan_changed", s.tenantId, { slug, from: { tier: s.planTier, period: s.period }, to: { tier: newTier, period: newPeriod }, effect, adjustment });
    return { effect, adjustmentBdt: adjustment };
  });
}
/** A renewal invoice that was issued but never paid is cancelled so the next run re-issues it with the right plan and price. */
async function dropUnpaidNextInvoice(c: PoolClient, s: Subscription, actor: string): Promise<void> {
  if (!s.nextInvoiceId) return;
  await c.query("UPDATE invoices SET status='void', voided_at=now(), void_reason='Plan change: re-issued at the new plan and price' WHERE id=$1 AND status='unpaid'", [s.nextInvoiceId]);
  await c.query("UPDATE subscriptions SET next_invoice_id=NULL, next_tier=NULL, next_period=NULL, next_months=NULL, next_price_bdt=NULL WHERE id=$1", [s.id]);
  await event(c, s.id, s.tenantId, "renewal_invoice_voided", { invoice: s.nextInvoiceId }, actor);
}

// ---------- cancelling ----------
export async function cancelSubscription(control: Pool, slug: string, input: { atPeriodEnd: boolean; reason: unknown }, actor: string, now = new Date()): Promise<Res<{ status: string }>> {
  const reason = String(input.reason ?? "").trim().slice(0, 300);
  if (!reason) return { ok: false, error: "reason_required" };
  return guarded(control, async (c) => {
    const row = (await c.query(`${SUB_SQL} WHERE t.slug = $1 AND s.status = ANY($2) FOR UPDATE OF s`, [slug, LIVE])).rows[0];
    if (!row) throw new Abort("no_subscription");
    const s = toSub(row);
    if (input.atPeriodEnd && s.status !== "suspended") {
      if (s.cancelAtPeriodEnd) throw new Abort("unchanged");
      await c.query("UPDATE subscriptions SET cancel_at_period_end = true, updated_at = now() WHERE id = $1", [s.id]);
      await dropUnpaidNextInvoice(c, s, actor);
      await event(c, s.id, s.tenantId, "cancel_scheduled", { reason, endsOn: s.periodEnd }, actor);
      await audit(c, actor, "subscription.cancel_scheduled", s.tenantId, { slug, reason });
      return { status: s.status };
    }
    // Immediate: unpaid invoices that have no payments are voided; the website is suspended but NOTHING is deleted.
    await c.query("UPDATE invoices SET status='void', voided_at=now(), void_reason=$2 WHERE subscription_id=$1 AND status='unpaid' AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.invoice_id = invoices.id)", [s.id, `Subscription cancelled: ${reason}`]);
    await c.query("UPDATE subscriptions SET status='cancelled', ended_at=now(), cancel_at_period_end=false, updated_at=now() WHERE id=$1", [s.id]);
    await suspendTenant(c, s.tenantId, `${SUB_REASON} cancelled`);
    await event(c, s.id, s.tenantId, "cancelled", { reason }, actor);
    await audit(c, actor, "subscription.cancelled", s.tenantId, { slug, reason });
    return { status: "cancelled" };
  });
}
/** Undo "cancel at period end" before it takes effect. */
export async function resumeSubscription(control: Pool, slug: string, actor: string): Promise<Res> {
  return guarded(control, async (c) => {
    const row = (await c.query(`${SUB_SQL} WHERE t.slug = $1 AND s.status = ANY($2) FOR UPDATE OF s`, [slug, LIVE])).rows[0];
    if (!row) throw new Abort("no_subscription");
    if (!row.cancel_at_period_end) throw new Abort("unchanged");
    await c.query("UPDATE subscriptions SET cancel_at_period_end=false, updated_at=now() WHERE id=$1", [row.id]);
    await event(c, row.id, row.tenant_id, "cancel_withdrawn", {}, actor);
    return {};
  });
}

async function suspendTenant(c: PoolClient, tenantId: string, reason: string): Promise<void> {
  await c.query("UPDATE tenants SET status='suspended', suspended_reason=$2, suspended_at=now() WHERE id=$1 AND status='active'", [tenantId, reason]);
}
async function reactivateTenantIfBySubscription(c: PoolClient, tenantId: string): Promise<boolean> {
  const r = await c.query("UPDATE tenants SET status='active', suspended_reason=NULL, suspended_at=NULL WHERE id=$1 AND status='suspended' AND suspended_reason LIKE $2 RETURNING id", [tenantId, `${SUB_REASON}%`]);
  return !!r.rowCount;
}

// ---------- the lifecycle engine ----------
export interface RunSummary { processed: number; invoicesCreated: number; renewed: number; suspended: number; reactivated: number; expired: number; remindersQueued: number; trialsEnded: number }
const emptyRun = (): RunSummary => ({ processed: 0, invoicesCreated: 0, renewed: 0, suspended: 0, reactivated: 0, expired: 0, remindersQueued: 0, trialsEnded: 0 });

async function queueReminder(c: PoolClient, s: Subscription, kind: string, offset: number, invoiceId: string | null, dueOn: string | null, run: RunSummary): Promise<void> {
  const r = await c.query(
    "INSERT INTO subscription_reminders (tenant_id, subscription_id, invoice_id, kind, days_offset, ref_key, due_on) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (subscription_id, ref_key) DO NOTHING",
    [s.tenantId, s.id, invoiceId, kind, offset, `${kind}:${offset}:${invoiceId ?? "-"}:${dueOn ?? "-"}`, dueOn]);
  if (r.rowCount) run.remindersQueued++;
}
/** The most urgent reminder offset that has been reached (e.g. 7, 3 or 1 days before), so a late run sends one reminder, not a burst. */
function dueOffset(offsets: number[], daysLeft: number): number | null {
  const reached = offsets.filter((d) => daysLeft <= d);
  return reached.length ? Math.min(...reached) : null;
}

/** Evaluates ONE subscription as of `now`. Idempotent: running it twice changes nothing the second time. */
export async function processSubscription(control: Pool, subscriptionId: string, now = new Date(), actor = "system", run: RunSummary = emptyRun()): Promise<RunSummary> {
  await tx(control, async (c) => {
    const row = (await c.query(`${SUB_SQL} WHERE s.id = $1 FOR UPDATE OF s`, [subscriptionId])).rows[0];
    if (!row || !(LIVE as readonly string[]).includes(row.status)) return;
    let s = toSub(row);
    run.processed++;
    const settings = await getSettings(c);
    const today = todayDhaka(now);
    const reload = async () => { s = toSub((await c.query(`${SUB_SQL} WHERE s.id = $1`, [subscriptionId])).rows[0]); };

    // 1. Trial.
    if (s.status === "trialing") {
      const end = s.trialEndsOn ?? s.periodEnd;
      if (today >= end) {
        run.trialsEnded++;
        if (s.cancelAtPeriodEnd) {
          await c.query("UPDATE subscriptions SET status='expired', ended_at=now(), updated_at=now() WHERE id=$1", [s.id]);
          await suspendTenant(c, s.tenantId, `${SUB_REASON} trial ended`);
          await event(c, s.id, s.tenantId, "expired", { reason: "trial ended after cancellation" }, actor);
          run.expired++; return;
        }
        const plan = (await getPlan(c, s.planTier))!;
        const price = s.priceBdt;
        const newEnd = addMonthsAnchored(end, s.months, Number(end.slice(8, 10)));
        await c.query("UPDATE subscriptions SET status='pending_payment', anchor_day=$2, current_period_start=$3, current_period_end=$4, trial_ends_on=NULL, updated_at=now() WHERE id=$1", [s.id, Number(end.slice(8, 10)), end, newEnd]);
        const inv = await insertInvoice(c, { tenantId: s.tenantId, subId: s.id, kind: "subscription", periodStart: end, periodEnd: newEnd, description: periodLabel(plan.name, s.period, end, newEnd), amount: price, dueDate: end, actor });
        if (inv) run.invoicesCreated++;
        await event(c, s.id, s.tenantId, "trial_ended", { firstInvoice: inv }, actor);
        await reload();
      } else {
        const off = dueOffset(settings.reminderDays, daysBetween(today, end));
        if (off !== null) await queueReminder(c, s, "trial_ending", off, null, end, run);
        return;
      }
    }

    // 2. Cancel-at-period-end reached (current period is paid for, nothing unpaid).
    const unpaidRows = async () => (await c.query(
      `SELECT i.id, i.number, i.kind, i.amount_bdt, to_char(i.due_date,'YYYY-MM-DD') AS due, COALESCE((SELECT sum(amount_bdt) FROM payments WHERE invoice_id = i.id),0) AS paid
         FROM invoices i WHERE i.subscription_id = $1 AND i.status IN ('unpaid','partial') ORDER BY i.due_date, i.issued_at`, [s.id])).rows;
    let unpaid = await unpaidRows();

    if (s.cancelAtPeriodEnd && today >= s.periodEnd && s.status !== "suspended") {
      if (!unpaid.length) {
        await c.query("UPDATE subscriptions SET status='expired', ended_at=now(), updated_at=now() WHERE id=$1", [s.id]);
        await suspendTenant(c, s.tenantId, `${SUB_REASON} ended`);
        await event(c, s.id, s.tenantId, "expired", { reason: "cancelled at period end" }, actor);
        run.expired++; return;
      }
    }

    // 3. Issue the renewal invoice shortly before the period ends.
    if (s.status === "active" && !s.cancelAtPeriodEnd && !s.nextInvoiceId && daysBetween(today, s.periodEnd) <= settings.invoiceLeadDays) {
      const nextTier = s.pendingTier ?? s.planTier, nextPeriod = s.pendingPeriod ?? s.period;
      const plan = (await getPlan(c, nextTier))!;
      const changed = nextTier !== s.planTier || nextPeriod !== s.period;
      const price = changed ? periodPrice(plan.monthlyBdt, nextPeriod, plan.annualMonthsCharged) : s.priceBdt; // price lock unless the plan changes
      const months = periodMonths(nextPeriod);
      const newEnd = addMonthsAnchored(s.periodEnd, months, s.anchorDay);
      const inv = await insertInvoice(c, { tenantId: s.tenantId, subId: s.id, kind: "subscription", periodStart: s.periodEnd, periodEnd: newEnd, description: periodLabel(plan.name, nextPeriod, s.periodEnd, newEnd), amount: price, dueDate: s.periodEnd, actor });
      if (inv) {
        await c.query("UPDATE subscriptions SET next_invoice_id=$2, next_tier=$3, next_period=$4, next_months=$5, next_price_bdt=$6, updated_at=now() WHERE id=$1", [s.id, inv, nextTier, nextPeriod, months, price]);
        await event(c, s.id, s.tenantId, "renewal_invoiced", { invoice: inv, tier: nextTier, period: nextPeriod, priceBdt: price }, actor);
        run.invoicesCreated++;
        await reload(); unpaid = await unpaidRows();
      }
    }

    // 4. Roll over to the next period once its invoice is paid and its start date has arrived.
    if (s.nextInvoiceId && today >= s.periodEnd) {
      const nx = (await c.query("SELECT status FROM invoices WHERE id = $1", [s.nextInvoiceId])).rows[0];
      if (nx?.status === "paid") {
        const r = (await c.query("SELECT next_tier, next_period, next_months, next_price_bdt FROM subscriptions WHERE id = $1", [s.id])).rows[0];
        const newEnd = addMonthsAnchored(s.periodEnd, r.next_months, s.anchorDay);
        const tierChanged = r.next_tier !== s.planTier;
        await c.query(
          `UPDATE subscriptions SET plan_tier=$2, billing_period=$3, months=$4, price_bdt=$5, current_period_start=$6, current_period_end=$7,
             pending_tier=NULL, pending_period=NULL, next_invoice_id=NULL, next_tier=NULL, next_period=NULL, next_months=NULL, next_price_bdt=NULL, updated_at=now() WHERE id=$1`,
          [s.id, r.next_tier, r.next_period, r.next_months, r.next_price_bdt, s.periodEnd, newEnd]);
        if (tierChanged) {
          await c.query("UPDATE tenants SET package_tier = $2 WHERE id = $1", [s.tenantId, r.next_tier]);
          const t = (await c.query("SELECT template_key FROM tenants WHERE id = $1", [s.tenantId])).rows[0];
          if (templateMinTier(t.template_key) > r.next_tier) await event(c, s.id, s.tenantId, "template_needs_review", { template: t.template_key, tier: r.next_tier }, actor);
        }
        await event(c, s.id, s.tenantId, "renewed", { from: s.periodEnd, to: newEnd, tier: r.next_tier, period: r.next_period, priceBdt: Number(r.next_price_bdt) }, actor);
        run.renewed++;
        await reload(); unpaid = await unpaidRows();
      }
    }

    // 5. Work out status from what is owed.
    const oldest = unpaid[0] as { id: string; number: string; due: string } | undefined;
    const t = (await c.query("SELECT status, suspended_reason FROM tenants WHERE id = $1", [s.tenantId])).rows[0];
    if (oldest) {
      const overdueBy = daysBetween(oldest.due, today);
      if (overdueBy > s.graceDays) {
        if (s.status !== "suspended") {
          await c.query("UPDATE subscriptions SET status='suspended', updated_at=now() WHERE id=$1", [s.id]);
          await suspendTenant(c, s.tenantId, `${SUB_REASON} invoice ${oldest.number} unpaid`);
          await event(c, s.id, s.tenantId, "suspended", { invoice: oldest.number, overdueDays: overdueBy, graceDays: s.graceDays }, actor);
          await queueReminder(c, s, "suspended", 0, oldest.id, oldest.due, run);
          run.suspended++;
        }
      } else if (overdueBy > 0) {
        if (s.status !== "past_due") {
          await c.query("UPDATE subscriptions SET status='past_due', updated_at=now() WHERE id=$1", [s.id]);
          await event(c, s.id, s.tenantId, "past_due", { invoice: oldest.number, overdueDays: overdueBy, graceEndsOn: addDaysTo(oldest.due, s.graceDays) }, actor);
        }
        await queueReminder(c, s, "overdue", 0, oldest.id, oldest.due, run);
      } else {
        const off = dueOffset(settings.reminderDays, -overdueBy);
        if (off !== null) await queueReminder(c, s, s.nextInvoiceId === oldest.id ? "renewal_upcoming" : "payment_due", off, oldest.id, oldest.due, run);
      }
    } else if (s.status === "pending_payment" || s.status === "past_due" || s.status === "suspended") {
      await c.query("UPDATE subscriptions SET status='active', updated_at=now() WHERE id=$1", [s.id]);
      const was = s.status;
      const back = t.status === "suspended" ? await reactivateTenantIfBySubscription(c, s.tenantId) : false;
      await event(c, s.id, s.tenantId, was === "suspended" ? "reactivated" : "activated", { websiteReactivated: back }, actor);
      if (back) run.reactivated++;
    }
  });
  return run;
}

/** Runs the engine for every live subscription. Meant for a daily timer; safe to run as often as you like. */
export async function processAllSubscriptions(control: Pool, now = new Date(), actor = "system"): Promise<RunSummary> {
  const ids = (await control.query("SELECT id FROM subscriptions WHERE status = ANY($1) ORDER BY current_period_end", [LIVE])).rows.map((r) => r.id as string);
  const run = emptyRun();
  for (const id of ids) {
    try { await processSubscription(control, id, now, actor, run); }
    catch (e) { await audit(control, actor, "subscription.process_failed", null, { subscription: id, error: (e as Error).message.slice(0, 200) }); }
  }
  return run;
}

// ---------- manual migration of an existing (legacy) client ----------
export async function migrateLegacyClient(control: Pool, slug: string, input: { tier: unknown; period: unknown; effectiveOn?: unknown; reason: unknown; confirm: unknown }, actor: string, now = new Date()): Promise<Res<{ subscriptionId: string }>> {
  const reason = String(input.reason ?? "").trim().slice(0, 300);
  if (!reason) return { ok: false, error: "reason_required" };
  if (input.confirm !== true && input.confirm !== "yes") return { ok: false, error: "confirmation_required" };
  const tier = Number(input.tier), period = input.period as BillingPeriod;
  if (period !== "monthly" && period !== "annual") return { ok: false, error: "invalid_period" };
  const today = todayDhaka(now);
  const eff = input.effectiveOn === undefined || input.effectiveOn === "" ? today : parseIsoDate(input.effectiveOn);
  if (!eff || eff < today || daysBetween(today, eff) > 62) return { ok: false, error: "invalid_date" };
  return guarded(control, async (c) => {
    const t = (await c.query("SELECT id, template_key, package_tier FROM tenants WHERE slug = $1 FOR UPDATE", [slug])).rows[0];
    if (!t) throw new Abort("not_found");
    const agreement = (await c.query("SELECT setup_fee_bdt, monthly_fee_bdt, monthly_discount_bdt, discount_until, service_start, grace_days, notes FROM tenant_billing WHERE tenant_id = $1", [t.id])).rows[0];
    if (!agreement) throw new Abort("not_legacy");
    if ((await c.query("SELECT 1 FROM subscriptions WHERE tenant_id = $1 AND status = ANY($2)", [t.id, LIVE])).rowCount) throw new Abort("already_subscribed");
    const plan = Number.isInteger(tier) ? await getPlan(c, tier) : null;
    if (!plan) throw new Abort("invalid_plan");
    if (!plan.active) throw new Abort("plan_inactive");
    if (period === "annual" && !plan.annualEnabled) throw new Abort("annual_unavailable");
    if (templateMinTier(t.template_key) > tier) throw new Abort("template_tier_mismatch");
    const settings = await getSettings(c);
    const months = periodMonths(period), price = periodPrice(plan.monthlyBdt, period, plan.annualMonthsCharged);
    const anchor = Number(eff.slice(8, 10)), end = addMonthsAnchored(eff, months, anchor);
    const day = (v: unknown): string | null => (v == null ? null : typeof v === "string" ? v.slice(0, 10) : (v as Date).toISOString().slice(0, 10));
    const from = { tier: t.package_tier, template: t.template_key, agreement: { ...agreement, service_start: day(agreement.service_start), discount_until: day(agreement.discount_until) } };
    const s = (await c.query(
      `INSERT INTO subscriptions (tenant_id, plan_tier, billing_period, months, price_bdt, status, origin, anchor_day, current_period_start, current_period_end, grace_days, migrated_from, created_by)
       VALUES ($1,$2,$3,$4,$5,'pending_payment','migrated',$6,$7,$8,$9,$10,$11) RETURNING id`,
      [t.id, tier, period, months, price, anchor, eff, end, Math.min(90, Number(agreement.grace_days) || settings.graceDays), JSON.stringify(from), actor])).rows[0];
    if (t.package_tier !== tier) await c.query("UPDATE tenants SET package_tier = $2 WHERE id = $1", [t.id, tier]);
    await insertInvoice(c, { tenantId: t.id, subId: s.id, kind: "subscription", periodStart: eff, periodEnd: end, description: periodLabel(plan.name, period, eff, end), amount: price, dueDate: eff, actor });
    await event(c, s.id, t.id, "migrated", { reason, from, to: { tier, period, priceBdt: price }, effectiveOn: eff }, actor);
    await audit(c, actor, "subscription.migrated", t.id, { slug, reason, from, to: { tier, period, priceBdt: price }, effectiveOn: eff });
    return { subscriptionId: s.id as string };
  });
}

/** Undo a migration. Allowed only while nothing has been paid on the new subscription; the old agreement was never touched. */
export async function rollbackMigration(control: Pool, slug: string, reasonRaw: unknown, actor: string): Promise<Res> {
  const reason = String(reasonRaw ?? "").trim().slice(0, 300);
  if (!reason) return { ok: false, error: "reason_required" };
  return guarded(control, async (c) => {
    const row = (await c.query(`${SUB_SQL} WHERE t.slug = $1 AND s.status = ANY($2) FOR UPDATE OF s`, [slug, LIVE])).rows[0];
    if (!row) throw new Abort("no_subscription");
    if (row.origin !== "migrated") throw new Abort("not_migrated");
    if ((await c.query("SELECT 1 FROM payments p JOIN invoices i ON i.id = p.invoice_id WHERE i.subscription_id = $1", [row.id])).rowCount) throw new Abort("has_payments");
    await c.query("UPDATE invoices SET status='void', voided_at=now(), void_reason=$2 WHERE subscription_id=$1 AND status IN ('unpaid','partial')", [row.id, `Migration rolled back: ${reason}`]);
    await c.query("UPDATE subscriptions SET status='cancelled', ended_at=now(), updated_at=now() WHERE id=$1", [row.id]);
    const from = row.migrated_from as { tier: number; template: string };
    await c.query("UPDATE tenants SET package_tier = $2 WHERE id = $1", [row.tenant_id, from.tier]);
    await reactivateTenantIfBySubscription(c, row.tenant_id);
    await event(c, row.id, row.tenant_id, "migration_rolled_back", { reason, restoredTier: from.tier }, actor);
    await audit(c, actor, "subscription.migration_rolled_back", row.tenant_id, { slug, reason, restoredTier: from.tier });
    return {};
  });
}

// ---------- reporting ----------
export async function subscriptionMrr(control: Pool): Promise<number> {
  const rows = (await control.query(
    `SELECT s.price_bdt, s.months FROM subscriptions s JOIN tenants t ON t.id = s.tenant_id
      WHERE s.status IN ('active','past_due') AND t.status = 'active'`)).rows;
  return rows.reduce((sum, r) => sum + monthlyEquivalent(Number(r.price_bdt), r.months), 0);
}
export async function pendingReminders(control: Pool, limit = 100) {
  return (await control.query(
    `SELECT r.id, t.slug, r.kind, r.days_offset, to_char(r.due_on,'YYYY-MM-DD') AS due_on, r.status, r.created_at FROM subscription_reminders r JOIN tenants t ON t.id = r.tenant_id
      WHERE r.status = 'pending' ORDER BY r.id LIMIT $1`, [limit])).rows;
}
/** Called by a delivery channel (email) after it really sent, or failed. Nothing else may mark a reminder delivered. */
export async function markReminder(control: Pool, id: number, outcome: { delivered: true } | { delivered: false; error: string }): Promise<void> {
  if (outcome.delivered) await control.query("UPDATE subscription_reminders SET status='delivered', delivered_at=now(), error=NULL WHERE id=$1 AND status='pending'", [id]);
  else await control.query("UPDATE subscription_reminders SET status='failed', error=$2 WHERE id=$1 AND status='pending'", [id, outcome.error.slice(0, 200)]);
}
export { OPEN_BILLING };
