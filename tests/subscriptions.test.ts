import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { join } from "node:path";
import { mkdtempSync, symlinkSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { ADMIN_URL, createTestWorld } from "./helpers";
import { runMigrations } from "../src/db/migrate";
import { entitlementsFor } from "../src/config/entitlements";
import { setAgreement, createSetupInvoice, generateMonthlyInvoice, recordPayment, billingSummary } from "../src/billing/service";
import {
  startSubscription, changePlan, cancelSubscription, resumeSubscription, processSubscription, processAllSubscriptions, migrateLegacyClient, rollbackMigration,
  liveSubscription, subscriptionView, listPlans, updatePlan, updateSettings, getSettings, accessFor, pendingReminders, markReminder, subscriptionMrr,
} from "../src/subscriptions/service";
import { changePackage } from "../src/clients/packages";
import { getPricingData } from "../src/packages/pricing";
import { addMonthsAnchored, periodPrice, prorate, todayDhaka, monthlyEquivalent, daysBetween } from "../src/subscriptions/values";

const at = (d: string) => new Date(`${d}T06:00:00Z`); // noon in Dhaka
const A = "admin@shoppro.test";
let w: Awaited<ReturnType<typeof createTestWorld>>;
let n = 0;
async function mk(tier = 2, template = "starter"): Promise<{ id: string; slug: string }> {
  const slug = `sub-${++n}`;
  const id = (await w.control.query("INSERT INTO tenants (slug, business_name, package_tier, template_key, status) VALUES ($1,$1,$2,$3,'active') RETURNING id", [slug, tier, template])).rows[0].id as string;
  return { id, slug };
}
const tenant = async (slug: string) => (await w.control.query("SELECT status, package_tier, suspended_reason FROM tenants WHERE slug=$1", [slug])).rows[0];
const sub = async (slug: string) => (await liveSubscription(w.control, slug))!;
const invs = async (slug: string, kind?: string) => (await w.control.query(
  `SELECT i.id, i.number, i.kind, i.amount_bdt::int AS amount, to_char(i.due_date,'YYYY-MM-DD') AS due, i.status, to_char(i.period_start,'YYYY-MM-DD') AS ps FROM invoices i JOIN tenants t ON t.id=i.tenant_id
    WHERE t.slug=$1 AND i.subscription_id IS NOT NULL ${kind ? "AND i.kind='" + kind + "'" : ""} ORDER BY i.issued_at, i.number`, [slug])).rows;
const pay = async (invoiceId: string, amount: number, when: string, ref = `r${Math.random()}`) => {
  const r = await recordPayment(w.control, invoiceId, { amount, method: "bkash", reference: ref, receivedOn: when }, A, at(when));
  expect(r.ok).toBe(true);
};
const proc = async (slug: string, d: string) => processSubscription(w.control, (await sub(slug)).id, at(d), "test");
const eventKinds = async (slug: string) => (await subscriptionView(w.control, slug))!.events.map((e) => e.kind).reverse();

beforeAll(async () => { w = await createTestWorld(); }, 120_000);
afterAll(async () => { await w.cleanup(); }, 120_000);

describe("dates and prices (pure)", () => {
  it("annual billing charges 10 months for 12 months of service", () => {
    expect(periodPrice(499, "annual", 10)).toBe(4990);
    expect(periodPrice(999, "annual", 10)).toBe(9990);
    expect(periodPrice(1599, "annual", 10)).toBe(15990);
    expect(periodPrice(2299, "annual", 10)).toBe(22990);
    expect(periodPrice(2999, "annual", 10)).toBe(29990);
    expect(periodPrice(999, "monthly", 10)).toBe(999);
    expect(monthlyEquivalent(15990, 12)).toBe(1333);
  });
  it("keeps the original day of month and never drifts", () => {
    expect(addMonthsAnchored("2026-01-31", 1, 31)).toBe("2026-02-28");
    expect(addMonthsAnchored("2026-02-28", 1, 31)).toBe("2026-03-31");
    expect(addMonthsAnchored("2026-03-31", 1, 31)).toBe("2026-04-30");
    expect(addMonthsAnchored("2027-01-31", 12, 31)).toBe("2028-01-31");
    expect(addMonthsAnchored("2024-02-29", 12, 29)).toBe("2025-02-28");
    expect(addMonthsAnchored("2026-12-15", 1, 15)).toBe("2027-01-15");
  });
  it("uses the Bangladesh calendar day (UTC+6)", () => {
    expect(todayDhaka(new Date("2026-11-20T17:59:00Z"))).toBe("2026-11-20");
    expect(todayDhaka(new Date("2026-11-20T18:00:00Z"))).toBe("2026-11-21");
  });
  it("prorates an upgrade, never negative", () => {
    expect(prorate(999, 2299, "2026-03-24", "2026-04-24", "2026-04-04")).toMatchObject({ credit: 645, charge: 1483, amount: 838, daysLeft: 20, daysTotal: 31 });
    expect(prorate(2299, 999, "2026-03-24", "2026-04-24", "2026-04-04").amount).toBe(0);
    expect(prorate(999, 2299, "2026-03-24", "2026-04-24", "2026-05-30").daysLeft).toBe(0);
    expect(daysBetween("2026-03-24", "2026-04-24")).toBe(31);
  });
});

describe("plans, prices and settings are configurable and enforced on the server", () => {
  it("launch prices are in place and the old package table is untouched", async () => {
    const plans = await listPlans(w.control);
    expect(plans.map((p) => [p.name, p.monthlyBdt, p.annualBdt])).toEqual([["Starter", 499, 4990], ["Growth", 999, 9990], ["Store", 1599, 15990], ["Professional", 2299, 22990], ["Business", 2999, 29990]]);
    const old = (await w.control.query("SELECT tier, name, monthly_bdt FROM packages ORDER BY tier")).rows;
    expect(old.map((r) => r.monthly_bdt)).toEqual([1000, 1800, 2500, 3500, 5000]);
    expect(old.map((r) => r.name)).toEqual(["Starter", "Business", "E-commerce", "Professional", "Premium"]);
  });
  it("validates plan and setting edits and audits them", async () => {
    for (const bad of [{ monthlyBdt: -1 }, { monthlyBdt: 1.5 }, { monthlyBdt: "abc" }, { annualMonthsCharged: 0 }, { annualMonthsCharged: 13 }, { name: "  " }])
      expect(await updatePlan(w.control, 1, bad, A)).toEqual({ ok: false, error: "invalid_input" });
    expect(await updatePlan(w.control, 9, { monthlyBdt: 5 }, A)).toEqual({ ok: false, error: "invalid_plan" });
    for (const bad of [{ trialDays: 0 }, { trialDays: 91 }, { graceDays: -1 }, { reminderDays: "7,x" }, { reminderDays: "1,2,3,4,5,6,7" }])
      expect(await updateSettings(w.control, bad, A)).toEqual({ ok: false, error: "invalid_input" });
    expect((await getSettings(w.control)).trialDays).toBe(14);
    expect(await updateSettings(w.control, { graceDays: 7 }, A)).toEqual({ ok: true });
    expect((await w.control.query("SELECT 1 FROM audit_log WHERE action='subscription.settings.changed'")).rowCount).toBeGreaterThan(0);
  });
  it("cannot start on an inactive plan, an unavailable annual option, a bad plan or a template the plan does not allow", async () => {
    const t = await mk(1);
    expect(await startSubscription(w.control, t.slug, { tier: 9, period: "monthly" }, A, at("2026-03-10"))).toEqual({ ok: false, error: "invalid_plan" });
    expect(await startSubscription(w.control, t.slug, { tier: 1, period: "weekly" }, A, at("2026-03-10"))).toEqual({ ok: false, error: "invalid_period" });
    expect(await startSubscription(w.control, "ghost", { tier: 1, period: "monthly" }, A)).toEqual({ ok: false, error: "not_found" });
    await updatePlan(w.control, 1, { active: false }, A);
    expect(await startSubscription(w.control, t.slug, { tier: 1, period: "monthly" }, A, at("2026-03-10"))).toEqual({ ok: false, error: "plan_inactive" });
    await updatePlan(w.control, 1, { active: true, annualEnabled: false }, A);
    expect(await startSubscription(w.control, t.slug, { tier: 1, period: "annual" }, A, at("2026-03-10"))).toEqual({ ok: false, error: "annual_unavailable" });
    await updatePlan(w.control, 1, { annualEnabled: true }, A);
    const premium = await mk(5, "ecommerce-premium");
    expect(await startSubscription(w.control, premium.slug, { tier: 2, period: "monthly" }, A, at("2026-03-10"))).toEqual({ ok: false, error: "template_tier_mismatch" });
    expect(await liveSubscription(w.control, t.slug)).toBeNull();
  });
});

describe("lifecycle: trial, first payment, renewals, grace, suspension, reactivation", () => {
  const t = { slug: "" };
  it("starts a 14-day trial with no invoice and gives the plan's full tier", async () => {
    const m = await mk(1); t.slug = m.slug;
    const r = await startSubscription(w.control, m.slug, { tier: 2, period: "monthly" }, A, at("2026-03-10"));
    expect(r).toMatchObject({ ok: true, status: "trialing" });
    const s = await sub(m.slug);
    expect(s).toMatchObject({ status: "trialing", planTier: 2, priceBdt: 999, periodEnd: "2026-03-24", trialEndsOn: "2026-03-24", graceDays: 7, origin: "new" });
    expect(await invs(m.slug)).toEqual([]);
    expect((await tenant(m.slug)).package_tier).toBe(2);
    expect(entitlementsFor(2).shop.maxProducts).toBeGreaterThan(entitlementsFor(1).shop.maxProducts);
    expect(await startSubscription(w.control, m.slug, { tier: 2, period: "monthly" }, A)).toEqual({ ok: false, error: "already_subscribed" });
  });
  it("queues (never sends) trial reminders, once each", async () => {
    await proc(t.slug, "2026-03-22"); await proc(t.slug, "2026-03-22");
    const r = (await pendingReminders(w.control)).filter((x) => x.slug === t.slug);
    expect(r.map((x) => [x.kind, x.days_offset, x.status])).toEqual([["trial_ending", 3, "pending"]]);
    await markReminder(w.control, r[0].id, { delivered: false, error: "no email provider configured" });
    expect((await w.control.query("SELECT status, error FROM subscription_reminders WHERE id=$1", [r[0].id])).rows[0]).toEqual({ status: "failed", error: "no email provider configured" });
  });
  it("the trial ends with the first invoice at the locked price; the site keeps running until it is overdue past the grace period", async () => {
    await proc(t.slug, "2026-03-24");
    const s = await sub(t.slug);
    expect(s).toMatchObject({ status: "pending_payment", periodStart: "2026-03-24", periodEnd: "2026-04-24", trialEndsOn: null });
    const i = await invs(t.slug);
    expect(i).toHaveLength(1);
    expect(i[0]).toMatchObject({ kind: "subscription", amount: 999, due: "2026-03-24", status: "unpaid" });
    await proc(t.slug, "2026-03-24"); expect(await invs(t.slug)).toHaveLength(1); // idempotent
    await proc(t.slug, "2026-03-30");
    expect((await sub(t.slug)).status).toBe("past_due"); expect((await tenant(t.slug)).status).toBe("active");
    expect((await accessFor(w.control, s.tenantId))).toMatchObject({ mode: "subscription", status: "past_due", served: true });
    await proc(t.slug, "2026-03-31"); expect((await sub(t.slug)).status).toBe("past_due"); // 7 days late is still inside the 7-day grace
    await proc(t.slug, "2026-04-01");
    expect((await sub(t.slug)).status).toBe("suspended");
    expect(await tenant(t.slug)).toMatchObject({ status: "suspended" });
    expect((await tenant(t.slug)).suspended_reason).toMatch(/^Subscription:/);
    expect((await accessFor(w.control, s.tenantId)).served).toBe(false);
  });
  it("a recorded payment reactivates the subscription and the website, with nothing lost", async () => {
    const i = (await invs(t.slug))[0];
    await pay(i.id, 999, "2026-04-02");
    expect((await sub(t.slug)).status).toBe("active");
    expect((await tenant(t.slug)).status).toBe("active");
    expect((await invs(t.slug))[0].status).toBe("paid");
    expect(await eventKinds(t.slug)).toEqual(expect.arrayContaining(["created", "trial_started", "trial_ended", "past_due", "suspended", "reactivated"]));
  });
  it("an administrator's own suspension is never lifted by a payment", async () => {
    const m = await mk(1);
    await updateSettings(w.control, { trialEnabled: false }, A);
    await startSubscription(w.control, m.slug, { tier: 1, period: "monthly" }, A, at("2026-05-01"));
    await w.control.query("UPDATE tenants SET status='suspended', suspended_reason='Abuse report', suspended_at=now() WHERE slug=$1", [m.slug]);
    await pay((await invs(m.slug))[0].id, 499, "2026-05-01");
    expect((await sub(m.slug)).status).toBe("active");
    expect(await tenant(m.slug)).toMatchObject({ status: "suspended", suspended_reason: "Abuse report" });
    await updateSettings(w.control, { trialEnabled: true }, A);
  });
  it("renews: invoices ahead at the locked price, reminds, rolls over on the date, never twice", async () => {
    const m = await mk(1); await updateSettings(w.control, { trialEnabled: false }, A);
    await startSubscription(w.control, m.slug, { tier: 2, period: "monthly" }, A, at("2026-04-24"));
    await updateSettings(w.control, { trialEnabled: true }, A);
    const first = (await invs(m.slug))[0];
    expect(first).toMatchObject({ amount: 999, due: "2026-04-24" });
    await pay(first.id, 999, "2026-04-24");
    await updatePlan(w.control, 2, { monthlyBdt: 1200 }, A);                     // price rise for NEW subscriptions only
    await proc(m.slug, "2026-05-10"); expect(await invs(m.slug)).toHaveLength(1); // too early (lead is 7 days)
    await proc(m.slug, "2026-05-17"); await proc(m.slug, "2026-05-17");
    const i = await invs(m.slug);
    expect(i).toHaveLength(2);
    expect(i[1]).toMatchObject({ kind: "subscription", amount: 999, due: "2026-05-24", ps: "2026-05-24" });  // locked price
    await proc(m.slug, "2026-05-17");
    expect((await pendingReminders(w.control)).some((r) => r.slug === m.slug && r.kind === "renewal_upcoming" && r.days_offset === 7)).toBe(true);
    await pay(i[1].id, 999, "2026-05-20");
    await proc(m.slug, "2026-05-23"); expect((await sub(m.slug)).periodStart).toBe("2026-04-24"); // not before the date
    await proc(m.slug, "2026-05-24"); await proc(m.slug, "2026-05-24");
    expect(await sub(m.slug)).toMatchObject({ status: "active", periodStart: "2026-05-24", periodEnd: "2026-06-24", priceBdt: 999 });
    expect(await invs(m.slug)).toHaveLength(2);
    expect((await eventKinds(m.slug)).filter((k) => k === "renewed")).toHaveLength(1);
    await updatePlan(w.control, 2, { monthlyBdt: 999 }, A);
  });
  it("an unpaid renewal goes past due, then suspends after the grace period; late payment renews and reactivates", async () => {
    const m = await mk(1); await updateSettings(w.control, { trialEnabled: false }, A);
    await startSubscription(w.control, m.slug, { tier: 1, period: "monthly" }, A, at("2026-06-01"));
    await updateSettings(w.control, { trialEnabled: true }, A);
    await pay((await invs(m.slug))[0].id, 499, "2026-06-01");
    await proc(m.slug, "2026-06-25");
    await proc(m.slug, "2026-07-02"); expect((await sub(m.slug)).status).toBe("past_due");
    await proc(m.slug, "2026-07-09"); expect((await sub(m.slug)).status).toBe("suspended");
    expect((await pendingReminders(w.control)).filter((r) => r.slug === m.slug).map((r) => r.kind)).toEqual(expect.arrayContaining(["overdue", "suspended"]));
    await pay((await invs(m.slug))[1].id, 499, "2026-07-10");
    expect(await sub(m.slug)).toMatchObject({ status: "active", periodStart: "2026-07-01", periodEnd: "2026-08-01" });
    expect((await tenant(m.slug)).status).toBe("active");
  });
  it("month-end subscriptions keep their anchor (31 Jan, 28 Feb, 31 Mar)", async () => {
    const m = await mk(1); await updateSettings(w.control, { trialEnabled: false }, A);
    await startSubscription(w.control, m.slug, { tier: 1, period: "monthly" }, A, at("2026-01-31"));
    await updateSettings(w.control, { trialEnabled: true }, A);
    await pay((await invs(m.slug))[0].id, 499, "2026-01-31");
    await proc(m.slug, "2026-02-21");
    await pay((await invs(m.slug))[1].id, 499, "2026-02-21");
    await proc(m.slug, "2026-02-28");
    expect(await sub(m.slug)).toMatchObject({ periodStart: "2026-02-28", periodEnd: "2026-03-31" });
  });
  it("annual billing: 10 months' price, 12 months of service, locked", async () => {
    const m = await mk(1); await updateSettings(w.control, { trialEnabled: false }, A);
    await startSubscription(w.control, m.slug, { tier: 3, period: "annual" }, A, at("2026-02-10"));
    await updateSettings(w.control, { trialEnabled: true }, A);
    const s = await sub(m.slug);
    expect(s).toMatchObject({ priceBdt: 15990, months: 12, periodStart: "2026-02-10", periodEnd: "2027-02-10", period: "annual" });
    expect((await invs(m.slug))[0].amount).toBe(15990);
    await pay((await invs(m.slug))[0].id, 15990, "2026-02-10");
    await proc(m.slug, "2027-02-03");
    expect((await invs(m.slug))[1]).toMatchObject({ amount: 15990, ps: "2027-02-10" });
  });
});

describe("upgrade, downgrade, billing-period change", () => {
  const prep = async (tier: number, template = "starter") => {
    const m = await mk(tier, template); await updateSettings(w.control, { trialEnabled: false }, A);
    await startSubscription(w.control, m.slug, { tier, period: "monthly" }, A, at("2026-03-24"));
    await updateSettings(w.control, { trialEnabled: true }, A);
    await pay((await invs(m.slug))[0].id, (await invs(m.slug))[0].amount, "2026-03-24");
    return m;
  };
  it("an upgrade takes effect at once with a prorated invoice, and the next renewal uses the new plan", async () => {
    const m = await prep(2);
    const r = await changePlan(w.control, m.slug, { tier: 4 }, A, at("2026-04-04"));
    expect(r).toEqual({ ok: true, effect: "immediate", adjustmentBdt: 838 });
    expect((await tenant(m.slug)).package_tier).toBe(4);
    expect(await sub(m.slug)).toMatchObject({ planTier: 4, priceBdt: 2299 });
    const adj = await invs(m.slug, "adjustment");
    expect(adj).toHaveLength(1); expect(adj[0]).toMatchObject({ amount: 838, status: "unpaid" });
    await proc(m.slug, "2026-04-17");
    expect((await invs(m.slug, "subscription"))[1]).toMatchObject({ amount: 2299 });
  });
  it("a downgrade needs confirmation, waits for the next renewal and then applies the plan's price", async () => {
    const m = await prep(4);
    expect(await changePlan(w.control, m.slug, { tier: 3 }, A, at("2026-04-04"))).toEqual({ ok: false, error: "downgrade_needs_confirmation" });
    expect(await changePlan(w.control, m.slug, { tier: 3, confirmDowngrade: true }, A, at("2026-04-04"))).toEqual({ ok: true, effect: "scheduled", adjustmentBdt: 0 });
    expect((await tenant(m.slug)).package_tier).toBe(4);               // still has what was paid for
    expect(await sub(m.slug)).toMatchObject({ planTier: 4, pendingTier: 3 });
    await proc(m.slug, "2026-04-17");
    const renewal = (await invs(m.slug, "subscription"))[1];
    expect(renewal.amount).toBe(1599);
    await pay(renewal.id, 1599, "2026-04-20");
    await proc(m.slug, "2026-04-24");
    expect(await sub(m.slug)).toMatchObject({ planTier: 3, priceBdt: 1599, pendingTier: null, periodStart: "2026-04-24" });
    expect((await tenant(m.slug)).package_tier).toBe(3);
  });
  it("a scheduled change can be cleared; a paid renewal invoice cannot be re-priced", async () => {
    const m = await prep(4);
    await changePlan(w.control, m.slug, { tier: 2, confirmDowngrade: true }, A, at("2026-04-01"));
    expect(await changePlan(w.control, m.slug, { tier: 4 }, A, at("2026-04-02"))).toEqual({ ok: true, effect: "cleared", adjustmentBdt: 0 });
    expect(await changePlan(w.control, m.slug, { tier: 4 }, A, at("2026-04-02"))).toEqual({ ok: false, error: "unchanged" });
    await proc(m.slug, "2026-04-17");
    await pay((await invs(m.slug, "subscription"))[1].id, 2299, "2026-04-18");
    expect(await changePlan(w.control, m.slug, { tier: 5 }, A, at("2026-04-19"))).toEqual({ ok: false, error: "renewal_invoice_paid" });
  });
  it("an unpaid renewal invoice is voided and re-issued at the new plan when the plan changes", async () => {
    const m = await prep(2);
    await proc(m.slug, "2026-04-17");
    expect((await invs(m.slug, "subscription"))[1].amount).toBe(999);
    await changePlan(w.control, m.slug, { tier: 3 }, A, at("2026-04-18"));
    const all = await invs(m.slug, "subscription");
    expect(all[1].status).toBe("void");
    await proc(m.slug, "2026-04-18");
    const live = (await invs(m.slug, "subscription")).filter((x) => x.status !== "void");
    expect(live).toHaveLength(2); expect(live[1].amount).toBe(1599);
  });
  it("a downgrade is refused if the current template needs the higher plan", async () => {
    const m = await prep(5, "ecommerce-premium");
    expect(await changePlan(w.control, m.slug, { tier: 4, confirmDowngrade: true }, A, at("2026-04-04"))).toEqual({ ok: false, error: "template_tier_mismatch" });
  });
  it("monthly to annual is applied at the next renewal", async () => {
    const m = await prep(2);
    expect(await changePlan(w.control, m.slug, { period: "annual" }, A, at("2026-04-01"))).toMatchObject({ ok: true, effect: "scheduled" });
    await proc(m.slug, "2026-04-17");
    const renewal = (await invs(m.slug, "subscription"))[1];
    expect(renewal.amount).toBe(9990);
    await pay(renewal.id, 9990, "2026-04-20");
    await proc(m.slug, "2026-04-24");
    expect(await sub(m.slug)).toMatchObject({ period: "annual", months: 12, periodStart: "2026-04-24", periodEnd: "2027-04-24", priceBdt: 9990 });
  });
  it("during the trial a change is immediate and free; unpaid/suspended subscriptions cannot be changed", async () => {
    const m = await mk(1);
    await startSubscription(w.control, m.slug, { tier: 1, period: "monthly" }, A, at("2026-08-01"));
    expect(await changePlan(w.control, m.slug, { tier: 3 }, A, at("2026-08-02"))).toEqual({ ok: true, effect: "immediate", adjustmentBdt: 0 });
    expect(await sub(m.slug)).toMatchObject({ planTier: 3, priceBdt: 1599 });
    expect((await tenant(m.slug)).package_tier).toBe(3);
    expect(await invs(m.slug)).toEqual([]);
    await proc(m.slug, "2026-08-15");
    expect(await changePlan(w.control, m.slug, { tier: 4 }, A, at("2026-08-16"))).toEqual({ ok: false, error: "status_not_allowed" });
    expect(await changePlan(w.control, "ghost", { tier: 4 }, A)).toEqual({ ok: false, error: "no_subscription" });
  });
});

describe("cancellation and expiry never delete data", () => {
  it("cancel at period end: runs to the end, then expires and suspends; can be resumed before; can resubscribe without a second trial", async () => {
    const m = await mk(2); await updateSettings(w.control, { trialEnabled: false }, A);
    await startSubscription(w.control, m.slug, { tier: 2, period: "monthly" }, A, at("2026-03-24"));
    await updateSettings(w.control, { trialEnabled: true }, A);
    await pay((await invs(m.slug))[0].id, 999, "2026-03-24");
    expect(await cancelSubscription(w.control, m.slug, { atPeriodEnd: true, reason: "" }, A)).toEqual({ ok: false, error: "reason_required" });
    expect(await cancelSubscription(w.control, m.slug, { atPeriodEnd: true, reason: "closing shop" }, A, at("2026-04-01"))).toMatchObject({ ok: true });
    expect(await resumeSubscription(w.control, m.slug, A)).toEqual({ ok: true });
    await cancelSubscription(w.control, m.slug, { atPeriodEnd: true, reason: "closing shop" }, A, at("2026-04-01"));
    await proc(m.slug, "2026-04-17");
    expect(await invs(m.slug, "subscription")).toHaveLength(1);                   // no renewal invoice for a cancelling client
    await proc(m.slug, "2026-04-23"); expect((await sub(m.slug)).status).toBe("active");
    await proc(m.slug, "2026-04-24");
    expect(await liveSubscription(w.control, m.slug)).toBeNull();
    expect((await subscriptionView(w.control, m.slug))!.history[0]).toMatchObject({ status: "expired" });
    expect(await tenant(m.slug)).toMatchObject({ status: "suspended" });
    // Nothing is deleted: tenant row, invoices, payments, history all remain.
    expect((await w.control.query("SELECT count(*)::int AS n FROM payments p JOIN tenants t ON t.id=p.tenant_id WHERE t.slug=$1", [m.slug])).rows[0].n).toBe(1);
    expect((await subscriptionView(w.control, m.slug))!.events.length).toBeGreaterThan(3);
    // Resubscribing: no second trial, the new first invoice is due at once, and the site stays off until it is paid.
    const again = await startSubscription(w.control, m.slug, { tier: 2, period: "monthly" }, A, at("2026-06-01"));
    expect(again).toMatchObject({ ok: true, status: "pending_payment" });
    expect((await tenant(m.slug)).status).toBe("suspended");
    await pay((await invs(m.slug))[1].id, 999, "2026-06-01");
    expect((await tenant(m.slug)).status).toBe("active");
  });
  it("cancel now voids unpaid invoices (keeps paid ones) and suspends the site", async () => {
    const m = await mk(2);
    await startSubscription(w.control, m.slug, { tier: 2, period: "monthly" }, A, at("2026-03-01"));
    await proc(m.slug, "2026-03-15");
    expect((await invs(m.slug))[0].status).toBe("unpaid");
    expect(await cancelSubscription(w.control, m.slug, { atPeriodEnd: false, reason: "customer asked" }, A, at("2026-03-16"))).toEqual({ ok: true, status: "cancelled" });
    expect((await invs(m.slug))[0].status).toBe("void");
    expect(await tenant(m.slug)).toMatchObject({ status: "suspended" });
    expect(await cancelSubscription(w.control, m.slug, { atPeriodEnd: false, reason: "again" }, A)).toEqual({ ok: false, error: "no_subscription" });
  });
  it("a trial that is cancelled expires when the trial ends, without any invoice", async () => {
    const m = await mk(2);
    await startSubscription(w.control, m.slug, { tier: 2, period: "monthly" }, A, at("2026-09-01"));
    await cancelSubscription(w.control, m.slug, { atPeriodEnd: true, reason: "not interested" }, A, at("2026-09-05"));
    await proc(m.slug, "2026-09-15");
    expect(await liveSubscription(w.control, m.slug)).toBeNull();
    expect(await invs(m.slug)).toEqual([]);
  });
});

describe("existing (legacy) clients are never changed silently", () => {
  let legacy: { id: string; slug: string };
  const snapshot = async (id: string) => ({
    tenant: (await w.control.query("SELECT slug, package_tier, template_key, status, suspended_reason FROM tenants WHERE id=$1", [id])).rows,
    billing: (await w.control.query("SELECT setup_fee_bdt, monthly_fee_bdt, monthly_discount_bdt, discount_until, service_start, grace_days, notes FROM tenant_billing WHERE tenant_id=$1", [id])).rows,
    invoices: (await w.control.query("SELECT number, kind, period_start, description, amount_bdt, due_date, status FROM invoices WHERE tenant_id=$1 AND subscription_id IS NULL ORDER BY number", [id])).rows,
    payments: (await w.control.query("SELECT amount_bdt, method, reference, received_on FROM payments WHERE tenant_id=$1 ORDER BY id", [id])).rows,
  });
  let before: Awaited<ReturnType<typeof snapshot>>;
  beforeAll(async () => {
    legacy = await mk(3, "ecommerce");
    const ok = await setAgreement(w.control, legacy.slug, { setupFee: "22000", monthlyFee: "2500", monthlyDiscount: "300", discountUntil: "2027-12-31", serviceStart: "2026-02-05", graceDays: "10", notes: "negotiated" }, A);
    expect(ok.ok).toBe(true);
    const s = await createSetupInvoice(w.control, legacy.slug, "2026-02-05", A); if (!s.ok) throw new Error(s.error);
    await recordPayment(w.control, s.invoiceId, { amount: 22000, method: "bank", reference: "SETUP-1", receivedOn: "2026-02-05" }, A);
    const m = await generateMonthlyInvoice(w.control, legacy.slug, "2026-02-05", A, at("2026-02-05")); if (!m.ok) throw new Error(m.error);
    await recordPayment(w.control, m.invoiceId, { amount: 2200, method: "bkash", reference: "M-1", receivedOn: "2026-02-06" }, A);
    await generateMonthlyInvoice(w.control, legacy.slug, "2026-03-05", A, at("2026-03-01"));   // an unpaid, overdue legacy invoice
    before = await snapshot(legacy.id);
  });
  it("is reported as a legacy agreement and is not served differently", async () => {
    expect(await accessFor(w.control, legacy.id)).toMatchObject({ mode: "legacy", status: null, served: true, tier: 3 });
  });
  it("the daily run, plan price edits, settings changes and other clients' lifecycles do not touch it (even when its invoice is long overdue)", async () => {
    await updatePlan(w.control, 3, { monthlyBdt: 5555, name: "Renamed" }, A);
    await updateSettings(w.control, { graceDays: 0, trialDays: 30 }, A);
    await processAllSubscriptions(w.control, at("2027-06-01"));
    await processAllSubscriptions(w.control, at("2027-06-02"));
    expect(await snapshot(legacy.id)).toEqual(before);
    await updatePlan(w.control, 3, { monthlyBdt: 1599, name: "Store" }, A);
    await updateSettings(w.control, { graceDays: 7, trialDays: 14 }, A);
  });
  it("cannot be given a new-style subscription by accident", async () => {
    expect(await startSubscription(w.control, legacy.slug, { tier: 3, period: "monthly" }, A, at("2026-04-01"))).toEqual({ ok: false, error: "legacy_agreement" });
    expect(await changePlan(w.control, legacy.slug, { tier: 4 }, A)).toEqual({ ok: false, error: "no_subscription" });
    expect(await snapshot(legacy.id)).toEqual(before);
  });
  it("manual migration needs a reason and an explicit confirmation, and a failure changes nothing", async () => {
    const base = { tier: 3, period: "monthly", reason: "customer agreed to move", confirm: true };
    expect(await migrateLegacyClient(w.control, legacy.slug, { ...base, reason: " " }, A, at("2026-04-01"))).toEqual({ ok: false, error: "reason_required" });
    expect(await migrateLegacyClient(w.control, legacy.slug, { ...base, confirm: false }, A, at("2026-04-01"))).toEqual({ ok: false, error: "confirmation_required" });
    expect(await migrateLegacyClient(w.control, legacy.slug, { ...base, tier: 9 }, A, at("2026-04-01"))).toEqual({ ok: false, error: "invalid_plan" });
    expect(await migrateLegacyClient(w.control, legacy.slug, { ...base, period: "weekly" }, A, at("2026-04-01"))).toEqual({ ok: false, error: "invalid_period" });
    expect(await migrateLegacyClient(w.control, legacy.slug, { ...base, effectiveOn: "2026-03-01" }, A, at("2026-04-01"))).toEqual({ ok: false, error: "invalid_date" });
    expect(await migrateLegacyClient(w.control, legacy.slug, { ...base, effectiveOn: "2026-12-01" }, A, at("2026-04-01"))).toEqual({ ok: false, error: "invalid_date" });
    expect(await migrateLegacyClient(w.control, "ghost", base, A)).toEqual({ ok: false, error: "not_found" });
    const fresh = await mk(2);
    expect(await migrateLegacyClient(w.control, fresh.slug, base, A, at("2026-04-01"))).toEqual({ ok: false, error: "not_legacy" });
    expect((await w.control.query("SELECT count(*)::int AS n FROM subscriptions WHERE tenant_id=$1", [legacy.id])).rows[0].n).toBe(0);
    expect(await snapshot(legacy.id)).toEqual(before);
  });
  it("a migration creates the new subscription, keeps the old agreement and every old invoice, and stops double billing", async () => {
    const r = await migrateLegacyClient(w.control, legacy.slug, { tier: 3, period: "monthly", reason: "customer agreed to move", confirm: true, effectiveOn: "2026-04-05" }, A, at("2026-04-01"));
    expect(r.ok).toBe(true);
    const s = await sub(legacy.slug);
    expect(s).toMatchObject({ origin: "migrated", status: "pending_payment", planTier: 3, priceBdt: 1599, periodStart: "2026-04-05", periodEnd: "2026-05-05" });
    const after = await snapshot(legacy.id);
    expect(after.billing).toEqual(before.billing);        // the old agreement is untouched
    expect(after.payments).toEqual(before.payments);
    expect(after.invoices).toEqual(before.invoices);      // historical invoices untouched (the new invoice is separate)
    expect((await invs(legacy.slug))).toHaveLength(1);
    expect(await generateMonthlyInvoice(w.control, legacy.slug, "2026-04-05", A, at("2026-04-01"))).toEqual({ ok: false, error: "has_subscription" });
    expect(await startSubscription(w.control, legacy.slug, { tier: 3, period: "monthly" }, A)).toEqual({ ok: false, error: "legacy_agreement" });
    expect(await migrateLegacyClient(w.control, legacy.slug, { tier: 3, period: "monthly", reason: "again", confirm: true }, A, at("2026-04-01"))).toEqual({ ok: false, error: "already_subscribed" });
    const kinds = await eventKinds(legacy.slug); expect(kinds).toContain("migrated");
    expect((await w.control.query("SELECT 1 FROM audit_log WHERE action='subscription.migrated' AND tenant_id=$1", [legacy.id])).rowCount).toBe(1);
  });
  it("a migration with nothing paid can be rolled back: tier restored, new invoice voided, agreement still there", async () => {
    expect(await rollbackMigration(w.control, legacy.slug, "", A)).toEqual({ ok: false, error: "reason_required" });
    expect(await rollbackMigration(w.control, legacy.slug, "customer changed mind", A)).toEqual({ ok: true });
    expect(await liveSubscription(w.control, legacy.slug)).toBeNull();
    expect((await tenant(legacy.slug)).package_tier).toBe(3);
    const after = await snapshot(legacy.id);
    expect(after.billing).toEqual(before.billing); expect(after.payments).toEqual(before.payments);
    expect((await invs(legacy.slug))[0].status).toBe("void");
    expect(await accessFor(w.control, legacy.id)).toMatchObject({ mode: "legacy" });
    const g = await generateMonthlyInvoice(w.control, legacy.slug, "2026-04-05", A, at("2026-04-01"));
    expect(g.ok || g.error !== "has_subscription").toBe(true);   // legacy billing works again
  });
  it("a migration whose invoice was paid cannot be rolled back; a tier change is restored on rollback", async () => {
    const m = await mk(1); await setAgreement(w.control, m.slug, { setupFee: "7000", monthlyFee: "1000", monthlyDiscount: "0", discountUntil: "", serviceStart: "2026-01-05", graceDays: "7", notes: "" }, A);
    const mig = await migrateLegacyClient(w.control, m.slug, { tier: 4, period: "annual", reason: "upgrade deal", confirm: "yes" }, A, at("2026-05-01"));
    expect(mig.ok).toBe(true);
    expect((await tenant(m.slug)).package_tier).toBe(4);
    expect(await sub(m.slug)).toMatchObject({ priceBdt: 22990, months: 12 });
    await pay((await invs(m.slug))[0].id, 22990, "2026-05-01");
    expect(await rollbackMigration(w.control, m.slug, "oops", A)).toEqual({ ok: false, error: "has_payments" });
    const m2 = await mk(1); await setAgreement(w.control, m2.slug, { setupFee: "7000", monthlyFee: "1000", monthlyDiscount: "0", discountUntil: "", serviceStart: "2026-01-05", graceDays: "7", notes: "" }, A);
    await migrateLegacyClient(w.control, m2.slug, { tier: 4, period: "monthly", reason: "deal", confirm: true }, A, at("2026-05-01"));
    expect((await tenant(m2.slug)).package_tier).toBe(4);
    await rollbackMigration(w.control, m2.slug, "changed mind", A);
    expect((await tenant(m2.slug)).package_tier).toBe(1);
    expect(await rollbackMigration(w.control, m2.slug, "twice", A)).toEqual({ ok: false, error: "no_subscription" });
  });
  it("a non-migrated subscription cannot be 'rolled back'", async () => {
    const m = await mk(1);
    await startSubscription(w.control, m.slug, { tier: 1, period: "monthly" }, A, at("2026-05-01"));
    expect(await rollbackMigration(w.control, m.slug, "x", A)).toEqual({ ok: false, error: "not_migrated" });
  });
});

describe("revenue figures, reminders, concurrency", () => {
  it("recurring revenue adds subscriptions (annual counted per month) and ignores later price edits", async () => {
    const before = await billingSummary(w.control, "2026-06-01");
    const base = await subscriptionMrr(w.control);
    const a = await mk(1), b = await mk(1);
    await updateSettings(w.control, { trialEnabled: false }, A);
    await startSubscription(w.control, a.slug, { tier: 2, period: "monthly" }, A, at("2026-06-01"));
    await startSubscription(w.control, b.slug, { tier: 3, period: "annual" }, A, at("2026-06-01"));
    await updateSettings(w.control, { trialEnabled: true }, A);
    await pay((await invs(a.slug))[0].id, 999, "2026-06-01"); await pay((await invs(b.slug))[0].id, 15990, "2026-06-01");
    expect(await subscriptionMrr(w.control)).toBe(base + 999 + 1333);
    await updatePlan(w.control, 2, { monthlyBdt: 1500 }, A);
    expect(await subscriptionMrr(w.control)).toBe(base + 999 + 1333);
    await updatePlan(w.control, 2, { monthlyBdt: 999 }, A);
    expect((await billingSummary(w.control, "2026-06-01")).monthlyRecurring).toBe(Number(before.monthlyRecurring) + 999 + 1333);
  });
  it("two simultaneous runs create one renewal invoice; two simultaneous starts create one subscription", async () => {
    const m = await mk(1); await updateSettings(w.control, { trialEnabled: false }, A);
    await startSubscription(w.control, m.slug, { tier: 1, period: "monthly" }, A, at("2026-03-01"));
    await updateSettings(w.control, { trialEnabled: true }, A);
    await pay((await invs(m.slug))[0].id, 499, "2026-03-01");
    const id = (await sub(m.slug)).id;
    await Promise.all([1, 2, 3].map(() => processSubscription(w.control, id, at("2026-03-26"), "test")));
    expect(await invs(m.slug)).toHaveLength(2);
    const f = await mk(1);
    const results = await Promise.all([1, 2, 3].map(() => startSubscription(w.control, f.slug, { tier: 1, period: "monthly" }, A, at("2026-03-01"))));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect((await w.control.query("SELECT count(*)::int AS n FROM subscriptions WHERE tenant_id=(SELECT id FROM tenants WHERE slug=$1)", [f.slug])).rows[0].n).toBe(1);
  });
  it("the database refuses a second live subscription or a second invoice for the same period", async () => {
    const m = await mk(1);
    await startSubscription(w.control, m.slug, { tier: 1, period: "monthly" }, A, at("2026-03-01"));
    const s = await sub(m.slug);
    await expect(w.control.query("INSERT INTO subscriptions (tenant_id, plan_tier, billing_period, months, price_bdt, status, anchor_day, current_period_start, current_period_end, grace_days, created_by) VALUES ($1,1,'monthly',1,1,'active',1,'2026-01-01','2026-02-01',7,'x')", [s.tenantId])).rejects.toThrow();
    await updateSettings(w.control, { trialEnabled: false }, A);
    const g = await mk(1);
    await startSubscription(w.control, g.slug, { tier: 1, period: "monthly" }, A, at("2026-03-01"));
    await updateSettings(w.control, { trialEnabled: true }, A);
    const gs = await sub(g.slug);
    await expect(w.control.query("INSERT INTO invoices (tenant_id, number, kind, period_start, description, amount_bdt, due_date, created_by, subscription_id) VALUES ($1,'INV-DUP','subscription','2026-03-01','dup',1,'2026-03-01','x',$2)", [gs.tenantId, gs.id])).rejects.toThrow();
  });
  it("a trial can be switched off and on from settings", async () => {
    await updateSettings(w.control, { trialEnabled: false }, A);
    const m = await mk(1);
    expect(await startSubscription(w.control, m.slug, { tier: 1, period: "monthly" }, A, at("2026-03-01"))).toMatchObject({ status: "pending_payment" });
    await updateSettings(w.control, { trialEnabled: true, trialDays: 7 }, A);
    const x = await mk(1);
    await startSubscription(w.control, x.slug, { tier: 1, period: "monthly" }, A, at("2026-03-01"));
    expect(await sub(x.slug)).toMatchObject({ status: "trialing", periodEnd: "2026-03-08" });
    await updateSettings(w.control, { trialDays: 14 }, A);
    const y = await mk(1);
    await startSubscription(w.control, y.slug, { tier: 1, period: "monthly" }, A, at("2026-03-01"), );
    expect((await sub(y.slug)).periodEnd).toBe("2026-03-15");
    const z = await mk(1);
    await startSubscription(w.control, z.slug, { tier: 1, period: "monthly", useTrial: false }, A, at("2026-03-01"));
    expect((await sub(z.slug)).status).toBe("pending_payment");
  });
});

describe("entitlements and public prices follow the subscription, on the server", () => {
  it("a client with a subscription cannot be moved to another tier directly (only through the subscription), but its template can still change", async () => {
    const m = await mk(2, "professional");
    await startSubscription(w.control, m.slug, { tier: 2, period: "monthly" }, A, at("2026-03-01"));
    expect(await changePackage(w.control, m.slug, 4, "ecommerce-pro", true, A)).toEqual({ ok: false, error: "managed_by_subscription" });
    expect(await changePackage(w.control, m.slug, 2, "starter", false, A)).toMatchObject({ ok: true });
    expect((await tenant(m.slug)).package_tier).toBe(2);
    const legacy = await mk(2, "professional");
    await setAgreement(w.control, legacy.slug, { setupFee: "1000", monthlyFee: "1800", monthlyDiscount: "0", discountUntil: "", serviceStart: "2026-01-05", graceDays: "7", notes: "" }, A);
    expect(await changePackage(w.control, legacy.slug, 3, "ecommerce", false, A)).toMatchObject({ ok: true });   // legacy clients keep the old direct path
  });
  it("access is decided from the database: suspended subscriptions are not served, and the tier comes from the client record", async () => {
    const m = await mk(1);
    await updateSettings(w.control, { trialEnabled: false }, A);
    await startSubscription(w.control, m.slug, { tier: 3, period: "monthly" }, A, at("2026-03-01"));
    await updateSettings(w.control, { trialEnabled: true }, A);
    const id = (await sub(m.slug)).tenantId;
    expect(await accessFor(w.control, id)).toMatchObject({ mode: "subscription", tier: 3, served: true });
    await processSubscription(w.control, (await sub(m.slug)).id, at("2026-03-20"), "t");
    expect(await accessFor(w.control, id)).toMatchObject({ status: "suspended", served: false });
    expect(entitlementsFor(3).shop.cart).toBe(true);
    expect(await accessFor(w.control, "00000000-0000-0000-0000-000000000000")).toMatchObject({ mode: "none", served: false });
  });
  it("the public pricing data shows the new plans (no setup fee, annual price) and hides plans that are off, while the old package table is unchanged", async () => {
    const d = await getPricingData(w.control);
    expect(d.packages.map((p) => [p.name, p.setup, p.monthly, p.annual])).toEqual([["Starter", 0, 499, 4990], ["Growth", 0, 999, 9990], ["Store", 0, 1599, 15990], ["Professional", 0, 2299, 22990], ["Business", 0, 2999, 29990]]);
    await updatePlan(w.control, 5, { active: false }, A);
    expect((await getPricingData(w.control)).packages.map((p) => p.tier)).toEqual([1, 2, 3, 4]);
    await updatePlan(w.control, 5, { active: true, annualEnabled: false }, A);
    expect((await getPricingData(w.control)).packages[4]!.annual).toBeNull();
    await updatePlan(w.control, 5, { annualEnabled: true }, A);
    expect((await w.control.query("SELECT monthly_bdt FROM packages ORDER BY tier")).rows.map((r) => r.monthly_bdt)).toEqual([1000, 1800, 2500, 3500, 5000]);
  });
});

describe("the migration itself leaves existing control-plane data untouched", () => {
  it("applying 0010 to a database that already holds clients, agreements, invoices and payments changes none of them", async () => {
    const name = `agency_test_mig_${Date.now()}`;
    const admin = new pg.Client({ connectionString: ADMIN_URL }); await admin.connect(); await admin.query(`CREATE DATABASE "${name}"`); await admin.end();
    const u = new URL(ADMIN_URL); u.pathname = `/${name}`;
    const pool = new pg.Pool({ connectionString: u.toString(), max: 2 });
    try {
      const dir = join(process.cwd(), "migrations/control");
      const partial = mkdtempSync(join(tmpdir(), "ctl-"));
      for (const f of readdirSync(dir).filter((f) => f < "0010")) symlinkSync(join(dir, f), join(partial, f));
      await runMigrations(pool, partial);
      const tid = (await pool.query("INSERT INTO tenants (slug, business_name, package_tier, template_key, status) VALUES ('old-shop','Old Shop',2,'professional','active') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO tenant_billing (tenant_id, setup_fee_bdt, monthly_fee_bdt, service_start, updated_by) VALUES ($1, 15000, 1800, '2025-01-05', 'x')", [tid]);
      const inv = (await pool.query("INSERT INTO invoices (tenant_id, number, kind, period_start, description, amount_bdt, due_date, created_by) VALUES ($1,'INV-2025-00001','monthly','2025-01-05','Monthly',1800,'2025-01-05','x') RETURNING id", [tid])).rows[0].id;
      await pool.query("INSERT INTO payments (invoice_id, tenant_id, amount_bdt, method, reference, received_on, recorded_by) VALUES ($1,$2,1800,'bkash','T1','2025-01-06','x')", [inv, tid]);
      const snap = async () => JSON.stringify([
        (await pool.query("SELECT * FROM tenants ORDER BY id")).rows, (await pool.query("SELECT * FROM tenant_billing")).rows,
        (await pool.query("SELECT id, tenant_id, number, kind, period_start, description, amount_bdt, due_date, status, paid_at FROM invoices")).rows,
        (await pool.query("SELECT * FROM payments")).rows, (await pool.query("SELECT * FROM packages ORDER BY tier")).rows, (await pool.query("SELECT * FROM package_features ORDER BY tier, feature_key")).rows]);
      const before = await snap();
      await runMigrations(pool, dir);
      expect(await snap()).toBe(before);
      expect((await pool.query("SELECT count(*)::int AS n FROM subscriptions")).rows[0].n).toBe(0);
      expect((await pool.query("SELECT count(*)::int AS n FROM subscription_plans")).rows[0].n).toBe(5);
      await runMigrations(pool, dir); // repeatable
      expect(await snap()).toBe(before);
    } finally {
      await pool.end();
      const a2 = new pg.Client({ connectionString: ADMIN_URL }); await a2.connect(); await a2.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); await a2.end();
    }
  });
});
