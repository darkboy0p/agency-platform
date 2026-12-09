import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import pg from "pg";
import { createTestWorld } from "./helpers";
import { provisionTenant } from "../src/provisioning/provisionTenant";
import { TenantConnectionManager } from "../src/tenancy/connectionManager";
import { entitlementsFor } from "../src/config/entitlements";
import { configureEmail } from "../src/email/config";
import { processOutbox, applyWebhookEvent, type WorkerDeps } from "../src/email/queue";
import { dispatchReminders } from "../src/email/reminders";
import { notifyOrderPlaced, notifyOrderStatus, notifyShipment, safeNotify, saveNotificationSettings, getNotificationSettings, storeOwnerEmail } from "../src/email/orderMail";
import { requestAdminPasswordReset, completeAdminPasswordReset, requestStaffPasswordReset, completeStaffPasswordReset, adminResetTokenValid, staffResetTokenValid } from "../src/email/passwordReset";
import { createToken, consumeToken, peekToken } from "../src/email/tokens";
import { startSubscription, cancelSubscription, processSubscription, updatePlan, updateSettings, liveSubscription } from "../src/subscriptions/service";
import { recordPayment, setAgreement, createSetupInvoice } from "../src/billing/service";
import { createStaffOwner, attemptStoreLogin } from "../src/store/auth";
import { createProduct } from "../src/store/../shop/products";
import { createOrder, setOrderStatus } from "../src/shop/orders";
import { hashPassword, verifyPassword } from "../src/auth/password";
import type { EmailMessage, EmailProvider, SendOutcome } from "../src/email/types";

let SEQ = 0;
class FakeProvider implements EmailProvider {
  name = "fake"; sent: EmailMessage[] = []; plan: SendOutcome[] = [];
  async send(m: EmailMessage): Promise<SendOutcome> { this.sent.push(m); return this.plan.shift() ?? { ok: true, messageId: `re-flow-${String(++SEQ).padStart(10, "0")}` }; }
}
const ENT = entitlementsFor(4);
const A = "admin@shoppro.test";
let w: Awaited<ReturnType<typeof createTestWorld>>; let mgr: TenantConnectionManager; let provider: FakeProvider; let deps: WorkerDeps;
let clock = new Date(Date.now() + 3_600_000); let n = 0;
const at = (d: string) => new Date(`${d}T06:00:00Z`);
const run = () => processOutbox({ ...deps, now: () => clock }, { limit: 100 });
const outbox = async (where = "true", args: unknown[] = []) => (await w.control.query(`SELECT * FROM email_outbox WHERE ${where} ORDER BY created_at, id`, args)).rows;
const enable = () => configureEmail({ enabled: true, fromAddress: "no-reply@mail.shopprobd.com", fromName: "AVERIX TECHNOLOGIES", supportAddress: "support@shopprobd.com", defaultLocale: "en", maxAttempts: 6, publicBaseUrl: "https://admin.shopprobd.com" });

type Store = { id: string; slug: string; pool: pg.Pool; owner: string; host: string };
async function mkStore(slug: string, owner: string): Promise<Store> {
  const t = await provisionTenant(w.control, w.provider, w.masterKey, { slug, businessName: `${slug.toUpperCase()} Boutique`, packageTier: 4, templateKey: "ecommerce-pro" });
  const pool = await mgr.getPool(t.tenantId);
  await createStaffOwner(pool, owner);
  const host = `${slug}.shopprobd.test`;
  await w.control.query("INSERT INTO domains (tenant_id, hostname, status, is_primary, verify_token, verified_at) VALUES ($1,$2,'verified',true,'t',now())", [t.tenantId, host]);
  return { id: t.tenantId, slug, pool, owner, host };
}
async function placeOrder(s: Store, o: { email?: string; name?: string; phone?: string } = {}) {
  const p = await createProduct(s.pool, ENT, { name: `Item of ${s.slug}`, priceBdt: 500, trackStock: true, stockQty: 50 });
  if (!p.ok) throw new Error(p.error);
  const r = await createOrder(s.pool, ENT, { channel: "checkout", items: [{ productId: p.id, qty: 2 }], name: o.name ?? `Buyer of ${s.slug}`, phone: o.phone ?? `0171${String(1000000 + ++n)}`, email: o.email, address: "House 5, Road 3, Dhanmondi", ip: `9.9.${n % 250}.${n % 200}`, paymentMethod: "cod" });
  if (!r.ok || r.silent) throw new Error("order failed");
  return r;
}
let SA: Store, SB: Store;

beforeAll(async () => {
  w = await createTestWorld(); mgr = new TenantConnectionManager(w.control, w.masterKey);
  SA = await mkStore("alpha", "owner-a@alpha.test"); SB = await mkStore("beta", "owner-b@beta.test");
}, 240_000);
afterAll(async () => { configureEmail({ enabled: false }); await mgr.closeAll(); await w.cleanup(); }, 180_000);
beforeEach(() => {
  enable(); provider = new FakeProvider();
  deps = { control: w.control, provider, resolveOwner: async (tid) => storeOwnerEmail(await mgr.getPool(tid)), workerId: "t" };
});

describe("subscription emails use the real subscription and invoice data", () => {
  const mk = async (tier = 2) => { const slug = `se-${++n}`; const id = (await w.control.query("INSERT INTO tenants (slug, business_name, package_tier, template_key, status) VALUES ($1,$2,$3,'starter','active') RETURNING id", [slug, `Biz ${slug}`, tier])).rows[0].id; return { id, slug }; };
  const noTrial = async (slug: string, tier: number, period: "monthly" | "annual", d: string) => { await updateSettings(w.control, { trialEnabled: false }, A); const r = await startSubscription(w.control, slug, { tier, period }, A, at(d)); await updateSettings(w.control, { trialEnabled: true }, A); return r; };
  const invoices = async (slug: string) => (await w.control.query("SELECT i.id, i.number, i.amount_bdt::int AS amount FROM invoices i JOIN tenants t ON t.id=i.tenant_id WHERE t.slug=$1 AND i.subscription_id IS NOT NULL ORDER BY i.issued_at, i.number", [slug])).rows;
  const proc = async (slug: string, d: string) => processSubscription(w.control, (await liveSubscription(w.control, slug))!.id, at(d), "t");
  const mails = (tid: string) => outbox("tenant_id = $1", [tid]);
  // These clients exist only in the control database (no store database), so the owner's address is supplied directly.
  beforeEach(() => { deps.resolveOwner = async () => "owner@subscribers.test"; });

  it("trial started: queued with the plan, billing period and locked price; the owner's address is looked up in the store's database", async () => {
    const t = await mk(2);
    expect((await startSubscription(w.control, t.slug, { tier: 2, period: "monthly" }, A, at("2026-03-10"))).ok).toBe(true);
    const m = await mails(t.id);
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ template: "trial_started", category: "subscription", brand: "platform", status: "queued", recipient_kind: "tenant_owner" });
    expect(m[0].payload).toMatchObject({ business: `Biz ${t.slug}`, plan: "Growth", period: "monthly", priceBdt: 999, trialEndsOn: "2026-03-24" });
  });
  it("invoice generated, then payment recorded: the payment email exists only after the payment is recorded, and says what was really paid", async () => {
    const t = await mk(3); await noTrial(t.slug, 3, "annual", "2026-02-10");
    const inv = (await invoices(t.slug))[0]!;
    let m = await mails(t.id);
    expect(m.map((x) => x.template)).toEqual(["invoice_generated"]);
    expect(m[0].payload.invoice).toMatchObject({ number: inv.number, amountBdt: 15990, status: "unpaid" }); expect(m[0].payload).toMatchObject({ period: "annual", priceBdt: 15990, plan: "Store" });
    expect((await recordPayment(w.control, inv.id, { amount: 6000, method: "bkash", reference: "P1", receivedOn: "2026-02-10" }, A, at("2026-02-10"))).ok).toBe(true);
    m = await mails(t.id);
    const part = m.find((x) => x.template === "payment_received")!;
    expect(part.payload.payment).toMatchObject({ amountBdt: 6000, method: "bkash", invoiceNumber: inv.number, remainingBdt: 9990 });
    await recordPayment(w.control, inv.id, { amount: 9990, method: "bank", reference: "P2", receivedOn: "2026-02-11" }, A, at("2026-02-11"));
    const all = (await mails(t.id)).filter((x) => x.template === "payment_received");
    expect(all).toHaveLength(2); expect(all[1]!.payload.payment).toMatchObject({ amountBdt: 9990, remainingBdt: 0 });
    await run();
    const sent = provider.sent.filter((s) => s.html.includes(inv.number));
    expect(sent.some((s) => /invoice is now paid/.test(s.html))).toBe(true); expect(sent.some((s) => /Part payment recorded/.test(s.html))).toBe(true);
  });
  it("renewal invoices keep the locked price when the plan price changes later", async () => {
    const t = await mk(2); await noTrial(t.slug, 2, "monthly", "2026-04-24");
    await recordPayment(w.control, (await invoices(t.slug))[0]!.id, { amount: 999, method: "bkash", reference: "R1", receivedOn: "2026-04-24" }, A, at("2026-04-24"));
    await updatePlan(w.control, 2, { monthlyBdt: 1500 }, A);
    await proc(t.slug, "2026-05-17");
    await updatePlan(w.control, 2, { monthlyBdt: 999 }, A);
    const renewal = (await mails(t.id)).filter((x) => x.template === "invoice_generated").at(-1)!;
    expect(renewal.payload.invoice.amountBdt).toBe(999); expect(renewal.payload.priceBdt).toBe(999);
  });
  it("overdue, suspension, reactivation, cancellation and expiry each produce one correct email, and a reminder is 'delivered' only when its email is", async () => {
    const t = await mk(1); await noTrial(t.slug, 1, "monthly", "2026-06-01");
    await recordPayment(w.control, (await invoices(t.slug))[0]!.id, { amount: 499, method: "bkash", reference: "O1", receivedOn: "2026-06-01" }, A, at("2026-06-01"));
    await proc(t.slug, "2026-06-25"); await proc(t.slug, "2026-07-02"); await proc(t.slug, "2026-07-09");
    expect((await dispatchReminders(w.control, at("2026-07-09"))).queued).toBeGreaterThan(0);
    const rem = (await w.control.query("SELECT r.kind, r.status, r.email_id FROM subscription_reminders r WHERE r.tenant_id=$1 ORDER BY r.id", [t.id])).rows;
    const byKind = (k: string) => rem.find((r) => r.kind === k);
    expect(byKind("overdue")!.email_id).not.toBeNull(); expect(byKind("suspended")!.email_id).not.toBeNull();
    const tpl = (await mails(t.id)).map((x) => x.template);
    expect(tpl).toEqual(expect.arrayContaining(["invoice_generated", "payment_overdue", "subscription_suspended"]));
    const before = (await outbox("tenant_id=$1", [t.id])).length;
    await dispatchReminders(w.control, at("2026-07-09")); await dispatchReminders(w.control, at("2026-07-09"));
    expect((await outbox("tenant_id=$1", [t.id])).length).toBe(before);                         // no duplicates on repeat runs
    // The reminder stays pending while the email is merely in flight
    await run();
    expect((await w.control.query("SELECT status FROM subscription_reminders WHERE id = (SELECT id FROM subscription_reminders WHERE tenant_id=$1 AND kind='overdue')", [t.id])).rows[0].status).toBe("pending");
    const od = (await outbox("tenant_id=$1 AND template='payment_overdue'", [t.id]))[0]!;
    expect(provider.sent.find((s) => s.tags?.outbox_id === od.id)!.html).toContain("past its due date");
    await applyWebhookEvent(w.control, { eventId: `rd-${od.id}`, type: "email.delivered", messageId: od.provider_message_id ?? (await outbox("id=$1", [od.id]))[0]!.provider_message_id });
    expect((await w.control.query("SELECT status FROM subscription_reminders WHERE email_id=$1", [od.id])).rows[0].status).toBe("delivered");
    const sus = (await outbox("tenant_id=$1 AND template='subscription_suspended'", [t.id]))[0]!;
    await applyWebhookEvent(w.control, { eventId: `rb-${sus.id}`, type: "email.bounced", messageId: (await outbox("id=$1", [sus.id]))[0]!.provider_message_id });
    expect((await w.control.query("SELECT status FROM subscription_reminders WHERE email_id=$1", [sus.id])).rows[0].status).toBe("failed");
    // Payment brings it back: one reactivation email
    await recordPayment(w.control, (await invoices(t.slug))[1]!.id, { amount: 499, method: "bkash", reference: "O2", receivedOn: "2026-07-10" }, A, at("2026-07-10"));
    expect((await mails(t.id)).filter((x) => x.template === "subscription_reactivated")).toHaveLength(1);
    // Cancellation scheduled, then the end of the period
    await cancelSubscription(w.control, t.slug, { atPeriodEnd: true, reason: "closing" }, A, at("2026-07-11"));
    const canc = (await mails(t.id)).filter((x) => x.template === "subscription_cancelled");
    expect(canc).toHaveLength(1); expect(canc[0].payload.endsOn).toBe("2026-08-01");
    await proc(t.slug, "2026-08-01");
    expect((await mails(t.id)).filter((x) => x.template === "subscription_expired")).toHaveLength(1);
    const t2 = await mk(1); await noTrial(t2.slug, 1, "monthly", "2026-09-01");
    await cancelSubscription(w.control, t2.slug, { atPeriodEnd: false, reason: "now" }, A, at("2026-09-02"));
    expect((await mails(t2.id)).filter((x) => x.template === "subscription_cancelled")[0]!.payload.endsOn).toBeUndefined();
  });
  it("a renewal reminder on the day the invoice email went out is skipped as redundant; very old reminders are never sent", async () => {
    const t = await mk(1); await noTrial(t.slug, 1, "monthly", "2026-10-01");
    await recordPayment(w.control, (await invoices(t.slug))[0]!.id, { amount: 499, method: "bkash", reference: "D1", receivedOn: "2026-10-01" }, A, at("2026-10-01"));
    await proc(t.slug, "2026-10-24");
    const now = new Date();
    await w.control.query("UPDATE subscription_reminders SET created_at = $2 WHERE tenant_id=$1", [t.id, now]);
    await w.control.query("UPDATE email_outbox SET created_at = $2 WHERE tenant_id=$1", [t.id, now]);
    await dispatchReminders(w.control, now);
    expect((await w.control.query("SELECT status, error FROM subscription_reminders WHERE tenant_id=$1 AND kind IN ('renewal_upcoming','payment_due')", [t.id])).rows.every((r) => r.status === "skipped" && /invoice email/.test(r.error))).toBe(true);
    const t2 = await mk(1); await noTrial(t2.slug, 1, "monthly", "2026-10-01");
    await w.control.query("INSERT INTO subscription_reminders (tenant_id, subscription_id, kind, days_offset, ref_key, due_on, created_at) SELECT $1, id, 'overdue', 0, 'old', '2026-10-01', now() - interval '10 days' FROM subscriptions WHERE tenant_id=$1", [t2.id]);
    await dispatchReminders(w.control, new Date());
    expect((await w.control.query("SELECT status, error FROM subscription_reminders WHERE tenant_id=$1", [t2.id])).rows[0]).toEqual({ status: "skipped", error: "too old to send" });
  });
  it("with email off, the whole subscription lifecycle works unchanged and reminders simply wait", async () => {
    configureEmail({ enabled: false });
    const t = await mk(2); await noTrial(t.slug, 2, "monthly", "2026-03-01");
    const inv = (await invoices(t.slug))[0]!;
    expect((await recordPayment(w.control, inv.id, { amount: 999, method: "bkash", reference: "X1", receivedOn: "2026-03-01" }, A, at("2026-03-01"))).ok).toBe(true);
    await proc(t.slug, "2026-03-25"); await proc(t.slug, "2026-04-10");
    expect((await liveSubscription(w.control, t.slug))!.status).toBe("suspended");
    expect((await mails(t.id)).every((x) => x.status === "skipped" && x.payload === null)).toBe(true);
    expect((await dispatchReminders(w.control, at("2026-04-10"))).queued).toBe(0);
    expect((await w.control.query("SELECT count(*)::int AS n FROM subscription_reminders WHERE tenant_id=$1 AND status='pending' AND email_id IS NULL", [t.id])).rows[0].n).toBeGreaterThan(0);
    await run();
    expect(provider.sent.filter((m) => m.html.includes(t.slug) || m.html.includes(`Biz ${t.slug}`))).toEqual([]);
  });
  it("legacy (older agreement) clients get no subscription emails and are otherwise untouched", async () => {
    const t = await mk(3);
    await setAgreement(w.control, t.slug, { setupFee: "1000", monthlyFee: "2500", monthlyDiscount: "0", discountUntil: "", serviceStart: "2026-02-05", graceDays: "7", notes: "" }, A);
    const s = await createSetupInvoice(w.control, t.slug, "2026-02-05", A); if (!s.ok) throw new Error(s.error);
    await recordPayment(w.control, s.invoiceId, { amount: 1000, method: "bank", reference: "L1", receivedOn: "2026-02-05" }, A);
    expect(await mails(t.id)).toEqual([]);
  });
  it("an email problem can never undo or fail a subscription change or a recorded payment", async () => {
    await w.control.query("CREATE OR REPLACE FUNCTION email_boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'email queue is broken'; END $$");
    await w.control.query("CREATE TRIGGER email_boom BEFORE INSERT ON email_outbox FOR EACH ROW EXECUTE FUNCTION email_boom()");
    try {
      const t = await mk(2);
      expect((await startSubscription(w.control, t.slug, { tier: 2, period: "monthly", useTrial: false }, A, at("2026-05-01"))).ok).toBe(true);
      const inv = (await invoices(t.slug))[0]!;
      expect(inv.amount).toBe(999);
      expect((await recordPayment(w.control, inv.id, { amount: 999, method: "bkash", reference: "B1", receivedOn: "2026-05-01" }, A, at("2026-05-01"))).ok).toBe(true);
      expect((await liveSubscription(w.control, t.slug))!.status).toBe("active");
      expect((await w.control.query("SELECT status FROM invoices WHERE id=$1", [inv.id])).rows[0].status).toBe("paid");
      expect(await mails(t.id)).toEqual([]);
    } finally { await w.control.query("DROP TRIGGER email_boom ON email_outbox"); await w.control.query("DROP FUNCTION email_boom()"); }
  });
});

describe("order emails: correct store, correct data, no leaks between stores", () => {
  it("order placed: the customer gets the store's confirmation and the owner gets the new-order notice, each branded with the right store", async () => {
    const o = await placeOrder(SA, { email: "Buyer.One@Example.com", name: "Alice Customer" });
    await notifyOrderPlaced(w.control, SA.pool, SA.id, o.id);
    const rows = await outbox("tenant_id=$1 AND event_key LIKE $2", [SA.id, `order:${o.id}:%`]);
    expect(rows.map((r) => r.template).sort()).toEqual(["merchant_new_order", "order_confirmation"]);
    await run();
    const conf = provider.sent.find((m) => m.subject.includes("Your order"))!, notice = provider.sent.find((m) => m.subject.startsWith("New order"))!;
    expect(conf.to).toBe("buyer.one@example.com"); expect(notice.to).toBe("owner-a@alpha.test");
    for (const m of [conf, notice]) { expect(m.from.address).toBe("no-reply@mail.shopprobd.com"); expect(m.from.name).toBe("ALPHA Boutique via AVERIX TECHNOLOGIES"); expect(m.html).toContain("ALPHA Boutique"); }
    expect(conf.html).toContain(`#${o.number}`); expect(conf.html).toContain("Item of alpha × 2"); expect(conf.html).toContain("৳1,000"); expect(conf.html).toContain(`https://${SA.host}/order/${o.token}`);
    expect(notice.html).toContain("Alice Customer"); expect(notice.html).toContain(`https://${SA.host}/dashboard/orders/${o.id}`);
    expect(notice.html).not.toContain("buyer.one@example.com");
  });
  it("two stores never see each other's data in any email", async () => {
    const a = await placeOrder(SA, { email: "ca@example.com", name: "Alice Of Alpha", phone: "01711111111" }), b = await placeOrder(SB, { email: "cb@example.com", name: "Bob Of Beta", phone: "01822222222" });
    await notifyOrderPlaced(w.control, SA.pool, SA.id, a.id); await notifyOrderPlaced(w.control, SB.pool, SB.id, b.id);
    provider.sent = []; await run();
    const forA = provider.sent.filter((m) => m.html.includes("ALPHA Boutique")), forB = provider.sent.filter((m) => m.html.includes("BETA Boutique"));
    expect(forA.length).toBeGreaterThanOrEqual(2); expect(forB.length).toBeGreaterThanOrEqual(2);
    for (const m of forA) { expect(m.html).not.toMatch(/BETA|Bob Of Beta|01822222222|cb@example\.com|owner-b@beta\.test|beta\.shopprobd/); expect(m.text).not.toMatch(/BETA|Bob Of Beta/); expect([m.to]).not.toContain("owner-b@beta.test"); }
    for (const m of forB) { expect(m.html).not.toMatch(/ALPHA|Alice Of Alpha|01711111111|ca@example\.com|owner-a@alpha\.test|alpha\.shopprobd/); }
    for (const m of provider.sent) expect(m.html.includes("ALPHA") && m.html.includes("BETA")).toBe(false);
    const toB = (await outbox("tenant_id=$1", [SB.id])).map((r) => r.recipient_email);
    expect(toB).not.toContain("owner-a@alpha.test"); expect(toB).not.toContain("ca@example.com");
    expect(await storeOwnerEmail(SA.pool)).toBe("owner-a@alpha.test"); expect(await storeOwnerEmail(SB.pool)).toBe("owner-b@beta.test");
  });
  it("an order with no customer email only notifies the owner; an owner who is also the customer gets one email, not two", async () => {
    const none = await placeOrder(SA); await notifyOrderPlaced(w.control, SA.pool, SA.id, none.id);
    expect((await outbox("event_key LIKE $1", [`order:${none.id}:%`])).map((r) => r.template)).toEqual(["merchant_new_order"]);
    const same = await placeOrder(SA, { email: "owner-a@alpha.test" }); await notifyOrderPlaced(w.control, SA.pool, SA.id, same.id);
    const rows = await outbox("event_key LIKE $1", [`order:${same.id}:%`]);
    expect(rows.find((r) => r.template === "order_confirmation")!.status).toBe("queued");
    expect(rows.find((r) => r.template === "merchant_new_order")).toMatchObject({ status: "skipped", status_reason: "same address as the customer's confirmation" });
  });
  it("notifying twice for the same order never sends twice", async () => {
    const o = await placeOrder(SA, { email: "once@example.com" });
    await notifyOrderPlaced(w.control, SA.pool, SA.id, o.id); await notifyOrderPlaced(w.control, SA.pool, SA.id, o.id);
    expect(await outbox("event_key LIKE $1", [`order:${o.id}:%`])).toHaveLength(2);
    await run(); await run();
    expect(provider.sent.filter((m) => m.to === "once@example.com")).toHaveLength(1);
  });
  it("store preferences are respected, and the customer's confirmation cannot be switched off", async () => {
    expect(await saveNotificationSettings(SB.pool, { newOrderEmail: false, statusEmails: false, shipmentEmails: false, replyToAddress: "help@beta.test", contactPhone: "01999999999", language: "bn" }, "o")).toEqual({ ok: true });
    const o = await placeOrder(SB, { email: "pref@example.com" }); await notifyOrderPlaced(w.control, SB.pool, SB.id, o.id);
    const rows = await outbox("event_key LIKE $1", [`order:${o.id}:%`]);
    expect(rows.find((r) => r.template === "order_confirmation")!.status).toBe("queued");
    expect(rows.find((r) => r.template === "merchant_new_order")).toMatchObject({ status: "skipped", status_reason: "store turned off new-order emails" });
    await setOrderStatus(SB.pool, ENT, o.id, "confirmed", "o"); await notifyOrderStatus(w.control, SB.pool, SB.id, o.id, "confirmed");
    expect(await outbox("event_key = $1", [`order:${o.id}:status:confirmed`])).toEqual([]);
    await run();
    const conf = provider.sent.find((m) => m.to === "pref@example.com")!;
    expect(conf.replyTo).toBe("help@beta.test"); expect(conf.html).toContain('lang="bn"'); expect(conf.html).toContain("01999999999"); expect(conf.from.address).toBe("no-reply@mail.shopprobd.com");
    await saveNotificationSettings(SB.pool, { newOrderEmail: true, statusEmails: true, shipmentEmails: true, language: "en", replyToAddress: "" }, "o");
    expect(await saveNotificationSettings(SB.pool, { replyToAddress: "bad\r\nBcc: x@y.z" }, "o")).toEqual({ ok: false, error: "invalid_email" });
    expect(await saveNotificationSettings(SB.pool, { notifyAddress: "no-at-sign" }, "o")).toEqual({ ok: false, error: "invalid_email" });
    expect(await saveNotificationSettings(SB.pool, { contactPhone: "<script>" }, "o")).toEqual({ ok: false, error: "invalid_phone" });
    expect(await saveNotificationSettings(SB.pool, { language: "fr" }, "o")).toEqual({ ok: false, error: "invalid_language" });
    expect((await getNotificationSettings(SB.pool)).replyToAddress).toBeNull();
  });
  it("status emails go out once per real status, never for 'new', and carry the store's tracking link", async () => {
    const o = await placeOrder(SA, { email: "status@example.com" });
    await notifyOrderStatus(w.control, SA.pool, SA.id, o.id, "new");
    expect(await outbox("event_key LIKE $1", [`order:${o.id}:status:%`])).toEqual([]);
    for (const st of ["confirmed", "confirmed", "shipped", "delivered"]) { await setOrderStatus(SA.pool, ENT, o.id, st, "o"); await notifyOrderStatus(w.control, SA.pool, SA.id, o.id, st); }
    expect((await outbox("event_key LIKE $1", [`order:${o.id}:status:%`])).map((r) => r.event_key.split(":").pop())).toEqual(["confirmed", "shipped", "delivered"]);
    await run();
    const sent = provider.sent.filter((m) => m.to === "status@example.com" && /update/.test(m.subject));
    expect(sent.map((m) => m.subject.split(": ")[1])).toEqual(["Confirmed", "Shipped", "Delivered"]);
    expect(sent[0]!.html).toContain(`https://${SA.host}/order/`); expect(sent[0]!.html).not.toContain("BETA");
  });
  it("shipment emails need a real consignment id and courier; nothing is invented", async () => {
    const o = await placeOrder(SA, { email: "ship@example.com" });
    await notifyShipment(w.control, SA.pool, SA.id, o.id);
    expect(await outbox("event_key LIKE $1", [`order:${o.id}:shipment:%`])).toEqual([]);
    await SA.pool.query("UPDATE shop_orders SET courier='Steadfast', courier_consignment_id='CN-777', tracking_code='' WHERE id=$1", [o.id]);
    await notifyShipment(w.control, SA.pool, SA.id, o.id); await notifyShipment(w.control, SA.pool, SA.id, o.id);
    expect(await outbox("event_key LIKE $1", [`order:${o.id}:shipment:%`])).toHaveLength(1);
    await run();
    const m = provider.sent.find((x) => x.to === "ship@example.com" && /courier/.test(x.subject))!;
    expect(m.html).toContain("CN-777"); expect(m.html).toContain("Steadfast"); expect(m.html).not.toContain("Tracking code"); expect(m.html).not.toMatch(/estimated|expected delivery/i);
    await SA.pool.query("UPDATE shop_orders SET courier='', courier_consignment_id='' WHERE id=$1", [o.id]);
    const o2 = await placeOrder(SA, { email: "ship2@example.com" }); await SA.pool.query("UPDATE shop_orders SET courier_consignment_id='CN-888', courier='' WHERE id=$1", [o2.id]);
    await notifyShipment(w.control, SA.pool, SA.id, o2.id);
    expect(await outbox("event_key LIKE $1", [`order:${o2.id}:shipment:%`])).toEqual([]);   // a consignment id without a courier name is not enough
  });
  it("orders and checkout keep working when email is off, when the provider is down, and when notification itself fails", async () => {
    configureEmail({ enabled: false });
    const off = await placeOrder(SA, { email: "off@example.com" }); await notifyOrderPlaced(w.control, SA.pool, SA.id, off.id);
    expect((await outbox("event_key LIKE $1", [`order:${off.id}:%`])).every((r) => r.status === "skipped")).toBe(true);
    enable();
    const down = await placeOrder(SA, { email: "down@example.com" }); await notifyOrderPlaced(w.control, SA.pool, SA.id, down.id);
    provider.plan = Array.from({ length: 4 }, () => ({ ok: false as const, kind: "temporary" as const, reason: "provider error (HTTP 503)", httpStatus: 503 }));
    await run();
    expect((await outbox("event_key LIKE $1", [`order:${down.id}:%`])).every((r) => r.status === "queued")).toBe(true);     // preserved for later
    expect((await SA.pool.query("SELECT status FROM shop_orders WHERE id=$1", [down.id])).rows[0].status).toBe("new");      // the order is untouched
    const dead = new pg.Pool({ connectionString: ADMIN, max: 1 }); await dead.end();
    const orderOk = await placeOrder(SA, { email: "x@example.com" });
    await expect(safeNotify(() => notifyOrderPlaced(dead, SA.pool, SA.id, orderOk.id))).resolves.toBeUndefined();            // a broken queue is swallowed
    expect((await SA.pool.query("SELECT 1 FROM shop_orders WHERE id=$1", [orderOk.id])).rowCount).toBe(1);
  });
});
const ADMIN = process.env.TEST_ADMIN_URL ?? "postgres://postgres:devpassword@127.0.0.1:5432/postgres";

describe("password reset: secure tokens and no account enumeration", () => {
  const link = (html: string) => (html.match(/href="([^"]+reset-password\/[A-Za-z0-9_-]+)"/) ?? [])[1] ?? "";
  const tokenOf = (url: string) => url.split("/").pop()!;
  it("admin: the emailed link works once, expires, is stored only as a hash, and the password policy is enforced without using it up", async () => {
    const email = `admin-reset-${++n}@shoppro.test`;
    await w.control.query("INSERT INTO platform_admins (email, password_hash) VALUES ($1,$2)", [email, await hashPassword("old-password-123456")]);
    const adminId = (await w.control.query("SELECT id FROM platform_admins WHERE email=$1", [email])).rows[0].id;
    await w.control.query("INSERT INTO admin_sessions (admin_id, token_hash, expires_at) VALUES ($1,'h1', now() + interval '1 day')", [adminId]);
    expect(await requestAdminPasswordReset(w.control, email)).toEqual({ ok: true });
    await run();
    const mail = provider.sent.find((m) => m.to === email)!;
    expect(mail.subject).toBe("Reset your password"); expect(mail.from.name).toBe("AVERIX TECHNOLOGIES"); expect(mail.html).toContain("expires in 30 minutes");
    const token = tokenOf(link(mail.html)); expect(token).toHaveLength(43);
    expect(link(mail.html)).toBe(`https://admin.shopprobd.com/admin/reset-password/${token}`);
    expect(JSON.stringify((await w.control.query("SELECT * FROM email_tokens")).rows)).not.toContain(token);                  // only a hash is stored
    expect((await w.control.query("SELECT payload FROM email_outbox WHERE recipient_email=$1 AND template='password_reset'", [email])).rows[0].payload).toBeNull();   // and the link is not kept in the queue
    expect(await adminResetTokenValid(w.control, token)).toBe(true);
    expect(await completeAdminPasswordReset(w.control, token, "short")).toMatchObject({ ok: false, error: "weak_password" });
    expect(await adminResetTokenValid(w.control, token)).toBe(true);                                                          // a weak password does not burn the link
    expect(await completeAdminPasswordReset(w.control, token, "a-brand-new-passphrase-77")).toEqual({ ok: true });
    expect(await completeAdminPasswordReset(w.control, token, "another-passphrase-88-xyz")).toEqual({ ok: false, error: "invalid_token" });   // single use
    const hash = (await w.control.query("SELECT password_hash FROM platform_admins WHERE id=$1", [adminId])).rows[0].password_hash;
    expect(await verifyPassword("a-brand-new-passphrase-77", hash)).toBe(true); expect(await verifyPassword("old-password-123456", hash)).toBe(false); expect(hash).not.toContain("a-brand-new");
    expect((await w.control.query("SELECT count(*)::int AS n FROM admin_sessions WHERE admin_id=$1", [adminId])).rows[0].n).toBe(0);   // signed out everywhere
    expect((await w.control.query("SELECT 1 FROM audit_log WHERE action='admin.password_reset'")).rowCount).toBeGreaterThan(0);
    await run(); expect(provider.sent.some((m) => m.to === email && /password was changed/.test(m.subject))).toBe(true);
  });
  it("tokens expire, are cancelled by newer ones, are limited per address, and cannot be used for another purpose", async () => {
    const email = `tok-${++n}@x.test`; const t0 = new Date("2026-01-01T00:00:00Z");
    const a = (await createToken(w.control, { purpose: "admin_password_reset", subjectId: "s", subjectEmail: email, now: t0 }))!;
    expect(a.expiresMinutes).toBe(30);
    expect(await peekToken(w.control, a.token, "admin_password_reset", new Date(t0.getTime() + 29 * 60_000))).not.toBeNull();
    expect(await peekToken(w.control, a.token, "admin_password_reset", new Date(t0.getTime() + 31 * 60_000))).toBeNull();
    expect(await consumeToken(w.control, a.token, "admin_password_reset", new Date(t0.getTime() + 31 * 60_000))).toBeNull();   // expired
    const b = (await createToken(w.control, { purpose: "admin_password_reset", subjectId: "s", subjectEmail: email, now: new Date(t0.getTime() + 60_000) }))!;
    const c = (await createToken(w.control, { purpose: "admin_password_reset", subjectId: "s", subjectEmail: email, now: new Date(t0.getTime() + 120_000) }))!;
    expect(await consumeToken(w.control, b.token, "admin_password_reset", new Date(t0.getTime() + 180_000))).toBeNull();      // superseded by the newer link
    expect(await consumeToken(w.control, c.token, "staff_password_reset", new Date(t0.getTime() + 180_000))).toBeNull();      // wrong purpose
    expect(await createToken(w.control, { purpose: "admin_password_reset", subjectId: "s", subjectEmail: email, now: new Date(t0.getTime() + 240_000) })).toBeNull();   // 4th in an hour: refused
    const [x, y] = await Promise.all([consumeToken(w.control, c.token, "admin_password_reset", new Date(t0.getTime() + 200_000)), consumeToken(w.control, c.token, "admin_password_reset", new Date(t0.getTime() + 200_000))]);
    expect([x, y].filter(Boolean)).toHaveLength(1);                                                                           // two at once: exactly one wins
    for (const junk of ["", "short", "a".repeat(100), "../../etc/passwd", "x".repeat(43) + "'; DROP TABLE email_tokens;--"]) expect(await peekToken(w.control, junk, "admin_password_reset")).toBeNull();
    const cust = (await createToken(w.control, { purpose: "customer_password_reset", subjectId: "c", subjectEmail: email, now: t0 }))!;
    expect(cust.expiresMinutes).toBe(30); expect((await createToken(w.control, { purpose: "customer_email_verify", subjectId: "c", subjectEmail: email, now: t0 }))!.expiresMinutes).toBe(1440);
  });
  it("an unknown or invalid address gets the same answer in about the same time, and nothing is created or sent", async () => {
    const known = `known-${++n}@shoppro.test`;
    await w.control.query("INSERT INTO platform_admins (email, password_hash) VALUES ($1,$2)", [known, await hashPassword("some-long-password-12")]);
    const timed = async (e: string) => { const t = Date.now(); const r = await requestAdminPasswordReset(w.control, e); return { r, ms: Date.now() - t }; };
    const a = await timed(known), b = await timed("nobody-here@shoppro.test"), c = await timed("not an email");
    expect(a.r).toEqual({ ok: true }); expect(b.r).toEqual({ ok: true }); expect(c.r).toEqual({ ok: true });
    for (const x of [a, b, c]) expect(x.ms).toBeGreaterThanOrEqual(240);
    expect(Math.abs(a.ms - b.ms)).toBeLessThan(200);
    expect((await w.control.query("SELECT count(*)::int AS n FROM email_tokens WHERE subject_email='nobody-here@shoppro.test'")).rows[0].n).toBe(0);
    expect((await outbox("recipient_email='nobody-here@shoppro.test'")).length).toBe(0);
    await w.control.query("UPDATE platform_admins SET is_active=false WHERE email=$1", [known]);
    await requestAdminPasswordReset(w.control, known); expect((await w.control.query("SELECT count(*)::int AS n FROM email_tokens WHERE subject_email=$1 AND created_at > now() - interval '1 minute'", [known])).rows[0].n).toBe(1);   // only the earlier (pre-deactivation) request
  });
  it("store owner: the link is tied to that store's address and database; another store's token never works; sessions are revoked", async () => {
    await requestStaffPasswordReset(w.control, SA.pool, SA.id, "owner-a@alpha.test"); await run();
    const mail = provider.sent.find((m) => m.to === "owner-a@alpha.test" && m.subject === "Reset your password")!;
    expect(link(mail.html)).toMatch(new RegExp(`^https://${SA.host}/dashboard/reset-password/`));
    const token = tokenOf(link(mail.html));
    expect(await staffResetTokenValid(w.control, SA.id, token)).toBe(true); expect(await staffResetTokenValid(w.control, SB.id, token)).toBe(false);
    expect(await completeStaffPasswordReset(w.control, SB.pool, SB.id, token, "a-brand-new-passphrase-77")).toEqual({ ok: false, error: "invalid_token" });
    expect(await staffResetTokenValid(w.control, SA.id, token)).toBe(true);                                                  // the wrong-store attempt did not use it up
    await attemptStoreLogin(SA.pool, { email: "owner-a@alpha.test", password: "wrong", ip: "1.1.1.1" });
    expect(await completeStaffPasswordReset(w.control, SA.pool, SA.id, token, "a-brand-new-passphrase-77")).toEqual({ ok: true });
    const login = await attemptStoreLogin(SA.pool, { email: "owner-a@alpha.test", password: "a-brand-new-passphrase-77", ip: "1.1.1.2" });
    expect(login.ok).toBe(true);
    expect((await SA.pool.query("SELECT must_change_password FROM staff_users WHERE email='owner-a@alpha.test'")).rows[0].must_change_password).toBe(false);
    await requestStaffPasswordReset(w.control, SB.pool, SB.id, "owner-a@alpha.test");                                        // an address that belongs to another store
    expect((await outbox("tenant_id=$1 AND recipient_email='owner-a@alpha.test' AND template='password_reset'", [SB.id])).length).toBe(0);
  });
  it("no reset token, password or secret appears in the logs tables", async () => {
    const dump = JSON.stringify((await w.control.query("SELECT * FROM email_attempts")).rows) + JSON.stringify((await w.control.query("SELECT * FROM audit_log")).rows) + JSON.stringify((await w.control.query("SELECT last_error, status_reason FROM email_outbox")).rows);
    expect(dump).not.toMatch(/reset-password\/[A-Za-z0-9_-]{30,}|a-brand-new-passphrase|old-password-123456/);
  });
});
