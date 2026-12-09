import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { createTestWorld } from "./helpers";
import { configureEmail } from "../src/email/config";
import { enqueueEmail, processOutbox, applyWebhookEvent, backoffMs, scrubOldPayloads, type WorkerDeps } from "../src/email/queue";
import { handleResendWebhook } from "../src/email/webhookHandler";
import { signForTest } from "../src/email/webhook";
import { listEmails, queueHealth, retryEmail, providerStatus } from "../src/email/admin";
import type { EmailMessage, EmailProvider, SendOutcome } from "../src/email/types";

class FakeProvider implements EmailProvider {
  name = "fake"; sent: EmailMessage[] = []; plan: SendOutcome[] = []; delayMs = 0;
  async send(m: EmailMessage): Promise<SendOutcome> {
    this.sent.push(m);
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    return this.plan.shift() ?? { ok: true, messageId: `re-fake-${String(++SEQ).padStart(10, "0")}` };
  }
}
const SUB = { business: "Rahim Fashion", plan: "Store", period: "monthly" as const, priceBdt: 1599, periodEnd: "2027-01-01", manageUrl: "https://x.test/dashboard/package",
  invoice: { number: "INV-1", amountBdt: 1599, dueDate: "2027-01-01", status: "unpaid" as const, description: "Store plan", remainingBdt: 1599 } };
const ORDER = { store: { name: "Shop A" }, order: { number: 1001, totalBdt: 500, status: "confirmed" }, trackUrl: "https://shop-a.test/order/t" };

let w: Awaited<ReturnType<typeof createTestWorld>>; let provider: FakeProvider; let deps: WorkerDeps; let n = 0; let clock = new Date(Date.now() + 3_600_000);   // an hour ahead of the database clock, so freshly queued rows are already due
let SEQ = 0;
const key = () => `test:${++n}`;
const q = async (over: Partial<Parameters<typeof enqueueEmail>[1]> = {}) => enqueueEmail(w.control, { eventKey: key(), template: "invoice_generated", recipient: { email: `u${n}@example.com` }, payload: SUB, ...over });
const row = async (id: string) => (await w.control.query("SELECT * FROM email_outbox WHERE id=$1", [id])).rows[0];
const run = (limit = 20) => processOutbox({ ...deps, now: () => clock, rng: () => 0.5 }, { limit });
const advance = (ms: number) => { clock = new Date(clock.getTime() + ms); };

beforeAll(async () => { w = await createTestWorld(); }, 120_000);
afterAll(async () => { configureEmail({ enabled: false }); await w.cleanup(); }, 120_000);
beforeEach(async () => {
  configureEmail({ enabled: true, fromAddress: "no-reply@mail.shopprobd.com", fromName: "AVERIX TECHNOLOGIES", supportAddress: "support@shopprobd.com", defaultLocale: "en", maxAttempts: 6 });
  provider = new FakeProvider();
  deps = { control: w.control, provider, resolveOwner: async () => "owner@shop.test", workerId: "t" };
  await w.control.query("UPDATE email_outbox SET status='skipped' WHERE status IN ('queued','sending')");   // isolate each test from earlier leftovers
});

describe("queue: persistence and idempotency", () => {
  it("stores the email with its event key, recipient, template and data before anything is sent", async () => {
    const r = await q({ eventKey: "order:1:confirmation", template: "invoice_generated", recipient: { email: "Buyer@Example.com " } });
    expect(r).toMatchObject({ created: true, status: "queued" });
    const e = await row(r.id);
    expect(e).toMatchObject({ event_key: "order:1:confirmation", template: "invoice_generated", recipient_email: "buyer@example.com", category: "subscription", brand: "platform", status: "queued", attempts: 0, max_attempts: 6 });
    expect(e.payload.business).toBe("Rahim Fashion");
    expect(provider.sent).toHaveLength(0);
  });
  it("the same event can never be queued twice, even concurrently", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => q({ eventKey: "dup:event" })));
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.id)).size).toBe(1);
    expect((await w.control.query("SELECT count(*)::int AS n FROM email_outbox WHERE event_key='dup:event'")).rows[0].n).toBe(1);
    await run(); await run();
    expect(provider.sent.filter((m) => m.idempotencyKey.startsWith(results[0]!.id))).toHaveLength(1);
  });
  it("records invalid recipients as failed, throttles customer floods, and honours skip reasons", async () => {
    expect(await q({ recipient: { email: "not-an-email" } })).toMatchObject({ status: "failed_permanent" });
    const addr = "flood@example.com";
    const statuses: string[] = [];
    for (let i = 0; i < 7; i++) statuses.push((await q({ template: "order_confirmation", payload: ORDER, recipient: { email: addr }, throttlePerHour: 5 })).status);
    expect(statuses.filter((s) => s === "queued")).toHaveLength(5); expect(statuses.slice(5)).toEqual(["skipped", "skipped"]);
    expect(await q({ skipReason: "same address as the customer" })).toMatchObject({ status: "skipped" });
    expect((await w.control.query("SELECT payload FROM email_outbox WHERE status='skipped' ORDER BY created_at DESC LIMIT 1")).rows[0].payload).toBeNull();   // nothing kept for emails that are not sent
  });
  it("with email switched off, records 'not sent' and sends nothing; the app carries on", async () => {
    configureEmail({ enabled: false });
    const r = await q({ eventKey: "off:1" });
    expect(r.status).toBe("skipped"); expect((await row(r.id)).status_reason).toBe("email is switched off");
    await run(); expect(provider.sent).toHaveLength(0);
  });
});

describe("queue: sending, states and retries", () => {
  it("a send moves the email to 'accepted' with the provider's id and an attempt record, and NOT to 'delivered'", async () => {
    const r = await q();
    const s = await run();
    expect(s).toMatchObject({ claimed: 1, accepted: 1 });
    const e = await row(r.id);
    expect(e).toMatchObject({ status: "accepted", attempts: 1, provider: "fake" }); expect(e.provider_message_id).toMatch(/^re-fake-/); expect(e.accepted_at).not.toBeNull(); expect(e.delivered_at).toBeNull();
    expect((await w.control.query("SELECT outcome, provider_message_id FROM email_attempts WHERE email_id=$1", [r.id])).rows).toEqual([{ outcome: "accepted", provider_message_id: e.provider_message_id }]);
    const m = provider.sent[0]!;
    expect(m.to).toMatch(/@example.com$/); expect(m.from.address).toBe("no-reply@mail.shopprobd.com"); expect(m.html).toContain("INV-1"); expect(m.text).toContain("INV-1");
    expect(m.idempotencyKey).toBe(`${r.id}:0`); expect(m.tags?.outbox_id).toBe(r.id);
  });
  it("a temporary failure keeps the email queued, waits with growing delays, and succeeds later", async () => {
    const r = await q();
    provider.plan = [{ ok: false, kind: "temporary", reason: "provider error (HTTP 500)", httpStatus: 500 }, { ok: false, kind: "temporary", reason: "timed out waiting for the provider" }];
    await run();
    let e = await row(r.id); expect(e).toMatchObject({ status: "queued", attempts: 1 }); expect(e.last_error).toMatch(/500/);
    expect(new Date(e.next_attempt_at).getTime()).toBe(clock.getTime() + 60_000);       // first wait: 1 minute
    expect((await run()).claimed).toBe(0);                                              // not due yet: nothing is sent early
    advance(61_000); await run();
    e = await row(r.id); expect(e).toMatchObject({ status: "queued", attempts: 2 }); expect(new Date(e.next_attempt_at).getTime()).toBe(clock.getTime() + 120_000);   // then 2 minutes
    advance(121_000); await run();
    expect((await row(r.id)).status).toBe("accepted");
    expect((await w.control.query("SELECT outcome FROM email_attempts WHERE email_id=$1 ORDER BY attempt_no", [r.id])).rows.map((x) => x.outcome)).toEqual(["temporary", "temporary", "accepted"]);
    expect(new Set(provider.sent.map((m) => m.idempotencyKey)).size).toBe(1);          // every retry used the same provider key: no double sending
  });
  it("stops after the maximum number of attempts instead of retrying for ever", async () => {
    const r = await q(); await w.control.query("UPDATE email_outbox SET max_attempts = 3 WHERE id=$1", [r.id]);
    provider.plan = Array.from({ length: 10 }, () => ({ ok: false as const, kind: "temporary" as const, reason: "provider error (HTTP 503)", httpStatus: 503 }));
    for (let i = 0; i < 6; i++) { await run(); advance(7 * 3_600_000); }
    const e = await row(r.id);
    expect(e).toMatchObject({ status: "failed_permanent", attempts: 3 }); expect(e.status_reason).toMatch(/gave up after 3 attempts/);
    expect(provider.sent).toHaveLength(3);
  });
  it("a permanent rejection fails at once, without retrying", async () => {
    const r = await q(); provider.plan = [{ ok: false, kind: "permanent", reason: "rejected: Invalid `to` field", httpStatus: 422 }];
    await run(); advance(10 * 3_600_000); await run();
    expect(await row(r.id)).toMatchObject({ status: "failed_permanent", attempts: 1 }); expect(provider.sent).toHaveLength(1);
  });
  it("rate limiting honours the provider's wait time", async () => {
    const r = await q(); provider.plan = [{ ok: false, kind: "rate_limited", reason: "provider rate limit", httpStatus: 429, retryAfterMs: 90_000 }];
    await run(); const e = await row(r.id);
    expect(e.status).toBe("queued"); expect(new Date(e.next_attempt_at).getTime()).toBe(clock.getTime() + 90_000);
    expect((await w.control.query("SELECT outcome FROM email_attempts WHERE email_id=$1", [r.id])).rows[0].outcome).toBe("rate_limited");
  });
  it("a provider configuration problem pauses the queue without using up anyone's attempts", async () => {
    const ids = [(await q()).id, (await q()).id, (await q()).id];
    provider.plan = [{ ok: false, kind: "config", reason: "provider refused our credentials or sender domain", httpStatus: 403 }];
    const s = await run();
    expect(s.paused).toBe(true); expect(provider.sent).toHaveLength(1);                 // it stopped after the first, instead of hammering
    for (const id of ids) { const e = await row(id); expect(e.status).toBe("queued"); expect(e.attempts).toBe(0); }
    expect(new Date((await row(ids[0]!)).next_attempt_at).getTime()).toBe(clock.getTime() + 15 * 60_000);
    advance(16 * 60_000); expect((await run()).accepted).toBe(3);                       // once fixed, everything goes out
  });
  it("an email that cannot be built or has no recipient fails permanently with a clear reason", async () => {
    const bad = await q({ payload: { business: "x" } }); const noOwner = await q({ recipient: { tenantOwner: true } });
    deps.resolveOwner = async () => null;
    await run();
    expect((await row(bad.id)).status_reason).toMatch(/cannot build the email/); expect((await row(noOwner.id)).status_reason).toBe("no valid recipient address");
    expect(provider.sent).toHaveLength(0);
  });
  it("resolves the store owner's address at send time", async () => {
    const t = (await w.control.query("INSERT INTO tenants (slug, business_name, package_tier, template_key, status) VALUES ('mail-t','Mail T',2,'starter','active') RETURNING id")).rows[0].id;
    const r = await q({ tenantId: t, recipient: { tenantOwner: true } });
    deps.resolveOwner = async (id) => (id === t ? "boss@mail-t.test" : null);
    await run();
    expect(provider.sent[0]!.to).toBe("boss@mail-t.test"); expect((await row(r.id)).recipient_email).toBe("boss@mail-t.test");
  });
  it("backoff doubles from one minute to a six-hour ceiling", () => {
    expect([1, 2, 3, 4, 5].map((a) => backoffMs(a, () => 0.5))).toEqual([60_000, 120_000, 240_000, 480_000, 960_000]);
    expect(backoffMs(20, () => 0.5)).toBe(6 * 3_600_000); expect(backoffMs(3, () => 0)).toBeLessThan(backoffMs(3, () => 1));
  });
});

describe("queue: concurrency and recovery", () => {
  it("two or more workers at the same time never send the same email twice", async () => {
    const ids = await Promise.all(Array.from({ length: 30 }, () => q().then((r) => r.id)));
    provider.delayMs = 15;
    await Promise.all([1, 2, 3, 4].map(() => processOutbox({ ...deps, workerId: `w${Math.random()}`, now: () => clock }, { limit: 10 })));
    await run(30);
    const keys = provider.sent.map((m) => m.idempotencyKey);
    expect(keys).toHaveLength(30); expect(new Set(keys).size).toBe(30);
    for (const id of ids) expect((await row(id)).status).toBe("accepted");
  }, 30_000);
  it("recovers after a restart: an email left 'sending' is retried once with the same provider key", async () => {
    const r = await q();
    await w.control.query("UPDATE email_outbox SET status='sending', attempts=1, locked_by='dead-worker', locked_until=$2 WHERE id=$1", [r.id, new Date(clock.getTime() - 60_000)]);
    const s = await run();
    expect(s.recovered).toBe(1);
    expect((await row(r.id)).status).toBe("accepted"); expect(provider.sent).toHaveLength(1); expect(provider.sent[0]!.idempotencyKey).toBe(`${r.id}:0`);
    const stuck = await q(); await w.control.query("UPDATE email_outbox SET status='sending', attempts=6, locked_until=$2 WHERE id=$1", [stuck.id, new Date(clock.getTime() - 60_000)]);
    await run(); expect((await row(stuck.id)).status).toBe("failed_permanent");
  });
  it("does not touch an email another worker is still sending", async () => {
    const r = await q();
    await w.control.query("UPDATE email_outbox SET status='sending', attempts=1, locked_by='busy', locked_until=$2 WHERE id=$1", [r.id, new Date(clock.getTime() + 60_000)]);
    expect(await run()).toMatchObject({ claimed: 0, recovered: 0 }); expect(provider.sent).toHaveLength(0);
  });
});

describe("delivery reports (webhook)", () => {
  const secret = "whsec_" + Buffer.from("webhook-test-secret-0123456789ab").toString("base64");
  const post = (type: string, messageId: string, over: { id?: string; to?: string[]; bounce?: { type: string }; sign?: boolean; now?: Date; raw?: string } = {}) => {
    const raw = over.raw ?? JSON.stringify({ type, created_at: "2026-11-22T10:00:01Z", data: { email_id: messageId, ...(over.to ? { to: over.to } : {}), ...(over.bounce ? { bounce: over.bounce } : {}) } });
    const id = over.id ?? `msg_${Math.random().toString(36).slice(2)}`; const t = Math.floor((over.now ?? clock).getTime() / 1000);
    return handleResendWebhook(w.control, secret, { rawBody: raw, headers: { id, timestamp: String(t), signature: over.sign === false ? "v1,AAAA" : signForTest(secret, id, t, raw) } }, over.now ?? clock);
  };
  const sentEmail = async (over: Partial<Parameters<typeof enqueueEmail>[1]> = {}) => { const r = await q(over); await run(); const e = await row(r.id); return { id: r.id, mid: e.provider_message_id as string, to: e.recipient_email as string }; };

  it("a signed 'delivered' report marks the email delivered (and only then)", async () => {
    const e = await sentEmail();
    expect((await row(e.id)).status).toBe("accepted");
    expect(await post("email.delivered", e.mid, { to: [e.to] })).toEqual({ status: 200, body: { ok: true } });
    const x = await row(e.id); expect(x.status).toBe("delivered"); expect(x.delivered_at).not.toBeNull();
  });
  it("bounces and complaints are recorded with their own states", async () => {
    const b = await sentEmail(), c = await sentEmail();
    await post("email.bounced", b.mid, { to: [b.to], bounce: { type: "Permanent" } }); await post("email.complained", c.mid);
    expect(await row(b.id)).toMatchObject({ status: "bounced", status_reason: "bounced (Permanent)" }); expect((await row(c.id)).status).toBe("complained");
    const d = await sentEmail(); await post("email.delivered", d.mid); await post("email.complained", d.mid);
    expect((await row(d.id)).status).toBe("complained");                                 // a complaint can follow delivery
  });
  it("rejects forged, unsigned, stale, tampered and malformed requests, and changes nothing", async () => {
    const e = await sentEmail();
    expect((await post("email.delivered", e.mid, { sign: false })).status).toBe(401);
    expect((await post("email.delivered", e.mid, { now: new Date(clock.getTime() - 3_600_000) , id: "old"} )).status).toBe(200);   // correctly signed at its own (old) time...
    const stale = await handleResendWebhook(w.control, secret, { rawBody: "{}", headers: { id: "x", timestamp: String(Math.floor(clock.getTime() / 1000) - 3600), signature: signForTest(secret, "x", Math.floor(clock.getTime() / 1000) - 3600, "{}") } }, clock);
    expect(stale.status).toBe(401);                                                      // ...but refused when checked now
    expect((await handleResendWebhook(w.control, secret, { rawBody: JSON.stringify({ type: "email.delivered", data: { email_id: e.mid } }), headers: {} }, clock)).status).toBe(401);
    expect((await handleResendWebhook(w.control, undefined, { rawBody: "{}", headers: {} }, clock)).status).toBe(503);
    expect((await handleResendWebhook(w.control, secret, { rawBody: "x".repeat(200_000), headers: { id: "big", timestamp: "1", signature: "v1,x" } }, clock)).status).toBe(413);
    const bad = "not json"; const id = "malformed", t = Math.floor(clock.getTime() / 1000);
    expect((await handleResendWebhook(w.control, secret, { rawBody: bad, headers: { id, timestamp: String(t), signature: signForTest(secret, id, t, bad) } }, clock)).status).toBe(400);
    const shape = JSON.stringify({ type: "email.delivered", data: {} });
    expect((await handleResendWebhook(w.control, secret, { rawBody: shape, headers: { id: "shape", timestamp: String(t), signature: signForTest(secret, "shape", t, shape) } }, clock)).status).toBe(400);
    const x = await row(e.id);
    // The one valid-but-old request above was applied because its own signature+clock matched; everything forged changed nothing:
    expect(["accepted", "delivered"]).toContain(x.status);
    const e2 = await sentEmail(); await post("email.delivered", e2.mid, { sign: false });
    expect((await row(e2.id)).status).toBe("accepted");
    const body = JSON.stringify((await post("email.delivered", e2.mid, { sign: false })).body); expect(body).not.toContain(secret); expect(body).toMatch(/invalid signature/);
  });
  it("the same report delivered twice (provider retries) is applied once", async () => {
    const e = await sentEmail();
    expect(await applyWebhookEvent(w.control, { eventId: "evt-dup", type: "email.delivered", messageId: e.mid })).toBe("applied");
    expect(await applyWebhookEvent(w.control, { eventId: "evt-dup", type: "email.delivered", messageId: e.mid })).toBe("duplicate");
    expect((await w.control.query("SELECT count(*)::int AS n FROM email_webhook_events WHERE event_id='evt-dup'")).rows[0].n).toBe(1);
    expect((await post("email.delivered", e.mid, { id: "evt-dup" })).status).toBe(200);
  });
  it("ignores report types that must not change state, and reports for unknown messages are kept, then applied when the message becomes known", async () => {
    const e = await sentEmail();
    for (const t of ["email.sent", "email.opened", "email.clicked", "email.delivery_delayed", "email.something_new"]) await post(t, e.mid);
    expect((await row(e.id)).status).toBe("accepted");
    // The report arrives BEFORE we recorded the provider's acceptance (a real race):
    const r = await q();
    provider.plan = [{ ok: true, messageId: "re-early-0000000001" }];
    await applyWebhookEvent(w.control, { eventId: "early-1", type: "email.delivered", messageId: "re-early-0000000001" });
    expect((await w.control.query("SELECT result FROM email_webhook_events WHERE event_id='early-1'")).rows[0].result).toBe("unknown_message");
    await run();
    expect((await row(r.id)).status).toBe("delivered");
    expect((await w.control.query("SELECT result FROM email_webhook_events WHERE event_id='early-1'")).rows[0].result).toBe("applied");
  });
  it("a report naming a different recipient is not applied, and states only move forward", async () => {
    const e = await sentEmail();
    expect((await applyWebhookEvent(w.control, { eventId: "mm-1", type: "email.delivered", messageId: e.mid, to: ["someone-else@example.com"] }))).toBe("recipient_mismatch");
    expect((await row(e.id)).status).toBe("accepted");
    const f = await q(); provider.plan = [{ ok: false, kind: "permanent", reason: "rejected", httpStatus: 422 }]; await run();
    expect(await applyWebhookEvent(w.control, { eventId: "fp-1", type: "email.delivered", messageId: "re-fake-9999999999" })).toBe("unknown_message");
    expect((await row(f.id)).status).toBe("failed_permanent");
    expect(await applyWebhookEvent(w.control, { eventId: "st-1", type: "email.delivered", messageId: e.mid })).toBe("applied");
    expect(await applyWebhookEvent(w.control, { eventId: "st-2", type: "email.delivered", messageId: e.mid })).toBe("stale");
  });
});

describe("admin monitoring and retry", () => {
  it("shows delivery facts with masked addresses and no content, and filters and searches", async () => {
    const a = await q({ recipient: { email: "findme@example.com" }, eventKey: "admin:1" }); await run();
    const list = await listEmails(w.control, { q: "findme" });
    expect(list.total).toBe(1);
    const r = list.rows[0]!;
    expect(r.recipient).toBe("f***@e***.com"); expect(JSON.stringify(list)).not.toContain("findme@example.com"); expect(JSON.stringify(list)).not.toContain("Rahim Fashion");
    expect(r).toMatchObject({ id: a.id, status: "accepted", template: "invoice_generated", category: "subscription" }); expect(r.providerMessageId).toMatch(/^re-fake/);
    expect((await listEmails(w.control, { status: "accepted", category: "subscription" })).total).toBeGreaterThan(0);
    expect((await listEmails(w.control, { status: "bounced", q: "findme" })).total).toBe(0);
    expect((await listEmails(w.control, { q: "%" })).total).toBe(0);                      // wildcard characters are not treated as patterns
    expect((await listEmails(w.control, { status: "'; DROP TABLE email_outbox;--" })).total).toBeGreaterThan(0);   // an unknown filter value is ignored, not executed
  });
  it("reports queue health and provider status without any secret", async () => {
    await q(); const h = await queueHealth(w.control, clock);
    expect(h.counts.queued).toBeGreaterThan(0); expect(h.oldestQueuedMinutes).not.toBeNull();
    const st = providerStatus({ EMAIL_PROVIDER: "resend", RESEND_API_KEY: "re_SecretValue1234567", RESEND_WEBHOOK_SECRET: "whsec_SECRETSECRETSECRET", SMTP_HOST: undefined, SMTP_PORT: 587, SMTP_SECURE: false, SMTP_USERNAME: undefined, SMTP_PASSWORD: undefined, EMAIL_FROM_ADDRESS: "no-reply@mail.shopprobd.com", EMAIL_FROM_NAME: "AVERIX TECHNOLOGIES", APP_ENV: "production", PUBLIC_BASE_URL: "https://admin.shopprobd.com", EMAIL_ALLOW_DEV_SEND: false });
    expect(st).toMatchObject({ enabled: true, apiKeySet: true, webhookSecretSet: true }); expect(JSON.stringify(st)).not.toMatch(/SecretValue|SECRETSECRET/);
  });
  it("retries only permanently failed, non-security emails, reusing the same row and changing the provider key; it is audited", async () => {
    const r = await q(); provider.plan = [{ ok: false, kind: "permanent", reason: "rejected", httpStatus: 422 }]; await run();
    expect((await listEmails(w.control, { q: r.id })).rows[0]!.canRetry).toBe(true);
    expect(await retryEmail(w.control, r.id, "admin@x.test")).toEqual({ ok: true });
    expect(await retryEmail(w.control, r.id, "admin@x.test")).toEqual({ ok: false, error: "not_retryable" });     // already back in the queue: a second click does nothing
    await run();
    expect((await row(r.id)).status).toBe("accepted");
    expect(provider.sent.map((m) => m.idempotencyKey)).toEqual([`${r.id}:0`, `${r.id}:1`]);
    expect((await w.control.query("SELECT 1 FROM email_outbox WHERE event_key = (SELECT event_key FROM email_outbox WHERE id=$1)", [r.id])).rowCount).toBe(1);
    expect((await w.control.query("SELECT 1 FROM audit_log WHERE action='email.retry' AND actor='admin@x.test'")).rowCount).toBe(1);
    const acc = await q(); await run();
    expect(await retryEmail(w.control, acc.id, "a")).toEqual({ ok: false, error: "not_retryable" });                // accepted emails are never re-sent
    expect(await retryEmail(w.control, "00000000-0000-0000-0000-000000000000", "a")).toEqual({ ok: false, error: "not_found" });
    const bounced = await q(); await run(); const b = await row(bounced.id);
    await applyWebhookEvent(w.control, { eventId: "rb-1", type: "email.bounced", messageId: b.provider_message_id });
    expect(await retryEmail(w.control, bounced.id, "a")).toEqual({ ok: false, error: "not_retryable" });            // a bounced address is not retried
  });
  it("clears stored message data from old emails, and from security emails as soon as they are sent", async () => {
    const reset = await q({ template: "password_reset", payload: { url: "https://admin.test/admin/reset-password/SECRETTOKEN", expiresMinutes: 30 } });
    await run();
    expect((await row(reset.id)).payload).toBeNull();                                      // the reset link is not kept after sending
    expect(provider.sent.at(-1)!.html).toContain("SECRETTOKEN");                            // but it was in the email that went out
    const old = await q(); await run();
    await w.control.query("UPDATE email_outbox SET created_at = now() - interval '45 days' WHERE id=$1", [old.id]);
    expect(await scrubOldPayloads(w.control, 30)).toBeGreaterThanOrEqual(1);
    expect((await row(old.id)).payload).toBeNull();
    const fresh = await q(); expect((await scrubOldPayloads(w.control, 30)) >= 0 && (await row(fresh.id)).payload !== null).toBe(true);   // queued emails keep their data
  });
  it("no credential ever reaches the queue tables", async () => {
    const dump = JSON.stringify((await w.control.query("SELECT * FROM email_outbox")).rows) + JSON.stringify((await w.control.query("SELECT * FROM email_attempts")).rows);
    expect(dump).not.toMatch(/re_[A-Za-z0-9]{12,}|whsec_|Bearer /);
  });
});
