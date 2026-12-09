import { describe, it, expect } from "vitest";
import { ResendProvider, scrubSecrets, type FetchFn } from "../src/email/resend";
import { verifyWebhookSignature, signForTest, webhookPayload } from "../src/email/webhook";
import { cleanDisplayName, isValidEmail, maskEmail, senderFor } from "../src/email/sender";
import { setupEmail, createEmailProvider } from "../src/email/runtime";
import { loadEnv, ConfigError } from "../src/config/env";
import { emailConfig } from "../src/email/config";

const KEY = "re_TestKey_1234567890abcdef";
const msg = { from: { name: "Shop via AVERIX TECHNOLOGIES", address: "no-reply@mail.shopprobd.com" }, to: "buyer@example.com", subject: "Hello", html: "<p>hi</p>", text: "hi", idempotencyKey: "abc:0", tags: { outbox_id: "11111111-2222-3333-4444-555555555555", template: "order_confirmation" } };
const reply = (status: number, body: unknown, headers: Record<string, string> = {}): ReturnType<FetchFn> =>
  Promise.resolve({ status, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });
const provider = (f: FetchFn, timeoutMs = 2000) => new ResendProvider({ apiKey: KEY, fetch: f, timeoutMs });

describe("Resend adapter (mocked HTTP: nothing is sent)", () => {
  it("sends the right request and reports acceptance (not delivery)", async () => {
    let seen: { url: string; init: Parameters<FetchFn>[1] } | null = null;
    const r = await provider(async (url, init) => { seen = { url, init }; return reply(200, { id: "re-msg-0123456789" }); }).send({ ...msg, replyTo: "owner@shop.test" });
    expect(r).toEqual({ ok: true, messageId: "re-msg-0123456789" });
    expect(seen!.url).toBe("https://api.resend.com/emails");
    expect(seen!.init.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(seen!.init.headers["Idempotency-Key"]).toBe("abc:0");
    const body = JSON.parse(seen!.init.body);
    expect(body).toMatchObject({ from: '"Shop via AVERIX TECHNOLOGIES" <no-reply@mail.shopprobd.com>', to: ["buyer@example.com"], subject: "Hello", reply_to: "owner@shop.test", html: "<p>hi</p>", text: "hi" });
    expect(body.tags).toEqual([{ name: "outbox_id", value: "11111111-2222-3333-4444-555555555555" }, { name: "template", value: "order_confirmation" }]);
    expect(seen!.init.body).not.toContain(KEY);                                        // the key travels only in the header
  });
  it("cannot be tricked into extra headers or recipients through subject or names", async () => {
    let body: any;
    await provider(async (_u, init) => { body = JSON.parse(init.body); return reply(200, { id: "re-msg-0123456789" }); }).send({ ...msg, subject: "Hi\r\nBcc: spy@evil.test", from: { name: 'Evil" <x@evil.test>\r\nBcc: y@evil.test', address: "no-reply@mail.shopprobd.com" } });
    expect(body.subject).not.toMatch(/[\r\n]/);
    expect(body.from).not.toMatch(/[\r\n]/);
    expect(body.from.endsWith("<no-reply@mail.shopprobd.com>")).toBe(true);
    expect(body.to).toEqual(["buyer@example.com"]);
  });
  it("maps provider answers to the right kind of failure", async () => {
    const run = (status: number, body: unknown, h: Record<string, string> = {}) => provider(async () => reply(status, body, h)).send(msg);
    expect(await run(422, { name: "validation_error", message: "Invalid `to` field" })).toMatchObject({ ok: false, kind: "permanent", httpStatus: 422 });
    expect(await run(400, { message: "bad" })).toMatchObject({ ok: false, kind: "permanent" });
    expect(await run(401, { name: "missing_api_key", message: "API key is invalid" })).toMatchObject({ ok: false, kind: "config" });
    expect(await run(403, { message: "The domain is not verified" })).toMatchObject({ ok: false, kind: "config" });
    expect(await run(429, { message: "slow down" }, { "retry-after": "12" })).toEqual({ ok: false, kind: "rate_limited", reason: "provider rate limit", httpStatus: 429, retryAfterMs: 12_000 });
    expect(await run(429, {})).toMatchObject({ kind: "rate_limited", retryAfterMs: undefined });
    expect(await run(500, { message: "oops" })).toMatchObject({ ok: false, kind: "temporary" });
    expect(await run(503, "<html>gateway</html>")).toMatchObject({ ok: false, kind: "temporary" });
    expect(await run(409, { name: "concurrent_idempotent_requests", message: "concurrent" })).toMatchObject({ kind: "temporary" });
  });
  it("handles malformed success replies as temporary (retrying with the same idempotency key is safe)", async () => {
    for (const body of ["not json at all", "{}", { id: 12345 }, { id: "x" }, "", { id: "a".repeat(500) }]) expect(await provider(async () => reply(200, body)).send(msg), JSON.stringify(body).slice(0, 30)).toMatchObject({ ok: false, kind: "temporary" });
  });
  it("times out instead of hanging, and reports network errors", async () => {
    const t0 = Date.now();
    const r = await provider((_u, init) => new Promise((_res, rej) => { init.signal!.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" }))); }), 80).send(msg);
    expect(r).toMatchObject({ ok: false, kind: "temporary", reason: expect.stringMatching(/timed out/) });
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(await provider(async () => { throw new Error("ECONNRESET"); }).send(msg)).toMatchObject({ ok: false, kind: "temporary", reason: expect.stringMatching(/network error/) });
  });
  it("never lets the API key into a failure reason", async () => {
    const leak = { name: "error", message: `Invalid key ${KEY} Bearer ${KEY} re_AnotherKey_abcdefghij whsec_ABCDEFGH12345678` };
    for (const [status, body] of [[401, leak], [422, leak], [500, leak]] as const) {
      const r = await provider(async () => reply(status, body)).send(msg);
      expect(JSON.stringify(r)).not.toContain(KEY); expect(JSON.stringify(r)).not.toContain("re_AnotherKey"); expect(JSON.stringify(r)).not.toContain("whsec_");
    }
    const r = await provider(async () => { throw new Error(`connect failed for ${KEY}`); }).send(msg);
    expect(JSON.stringify(r)).not.toContain(KEY);
    expect(scrubSecrets(`x ${KEY} y`, [KEY])).not.toContain(KEY);
  });
});

describe("webhook signatures (Svix scheme used by Resend)", () => {
  const secret = "whsec_" + Buffer.from("super-secret-signing-key-0123456789").toString("base64");
  const body = JSON.stringify({ type: "email.delivered", data: { email_id: "re-msg-0123456789", to: ["buyer@example.com"] } });
  const now = new Date("2026-11-22T10:00:00Z"); const ts = Math.floor(now.getTime() / 1000);
  const sign = (id = "msg_1", t = ts, b = body) => signForTest(secret, id, t, b);
  it("accepts a correct signature", () => { expect(verifyWebhookSignature(secret, { id: "msg_1", timestamp: String(ts), signature: sign() }, body, now)).toEqual({ ok: true, eventId: "msg_1" }); });
  it("accepts when one of several signatures (key rotation) matches", () => {
    expect(verifyWebhookSignature(secret, { id: "msg_1", timestamp: String(ts), signature: `v1,${Buffer.from("wrong").toString("base64")} ${sign()}` }, body, now).ok).toBe(true);
  });
  it("rejects a changed body, id, timestamp, secret, or missing parts", () => {
    const h = { id: "msg_1", timestamp: String(ts), signature: sign() };
    expect(verifyWebhookSignature(secret, h, body.replace("delivered", "bounced"), now)).toEqual({ ok: false, reason: "bad_signature" });
    expect(verifyWebhookSignature(secret, { ...h, id: "msg_2" }, body, now).ok).toBe(false);
    expect(verifyWebhookSignature(secret, { ...h, timestamp: String(ts + 1) }, body, now).ok).toBe(false);
    expect(verifyWebhookSignature("whsec_" + Buffer.from("another-key-entirely").toString("base64"), h, body, now).ok).toBe(false);
    expect(verifyWebhookSignature(secret, { ...h, signature: "v1," }, body, now).ok).toBe(false);
    expect(verifyWebhookSignature(secret, { ...h, signature: "v2," + sign().slice(3) }, body, now).ok).toBe(false);
    expect(verifyWebhookSignature(secret, { id: null, timestamp: h.timestamp, signature: h.signature }, body, now)).toEqual({ ok: false, reason: "missing_headers" });
    expect(verifyWebhookSignature(secret, { ...h, timestamp: "abc" }, body, now)).toEqual({ ok: false, reason: "bad_timestamp" });
    expect(verifyWebhookSignature("not-a-secret", h, body, now)).toEqual({ ok: false, reason: "bad_secret" });
  });
  it("rejects old and future timestamps (replay protection)", () => {
    const old = ts - 3600; expect(verifyWebhookSignature(secret, { id: "m", timestamp: String(old), signature: sign("m", old) }, body, now)).toEqual({ ok: false, reason: "stale" });
    const fut = ts + 3600; expect(verifyWebhookSignature(secret, { id: "m", timestamp: String(fut), signature: sign("m", fut) }, body, now)).toEqual({ ok: false, reason: "stale" });
    const edge = ts - 299; expect(verifyWebhookSignature(secret, { id: "m", timestamp: String(edge), signature: sign("m", edge) }, body, now).ok).toBe(true);
  });
  it("validates the event shape", () => {
    expect(webhookPayload.safeParse(JSON.parse(body)).success).toBe(true);
    for (const bad of [{}, { type: "x" }, { type: "email.delivered", data: {} }, { type: "email.delivered", data: { email_id: "short" } }, { type: 5, data: { email_id: "re-msg-0123456789" } }, { type: "email.delivered", data: { email_id: "re-msg-0123456789", to: "not-an-array" } }])
      expect(webhookPayload.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
});

describe("sender identity", () => {
  const cfg = { enabled: true, fromAddress: "no-reply@mail.shopprobd.com", fromName: "AVERIX TECHNOLOGIES", supportAddress: "support@shopprobd.com", defaultLocale: "en" as const, maxAttempts: 6 };
  it("always uses the verified address; a store only changes the display name", () => {
    expect(senderFor(cfg, "platform")).toEqual({ from: { name: "AVERIX TECHNOLOGIES", address: "no-reply@mail.shopprobd.com" }, replyTo: "support@shopprobd.com" });
    expect(senderFor(cfg, "store", "Rahim Fashion", "rahim@gmail.com")).toEqual({ from: { name: "Rahim Fashion via AVERIX TECHNOLOGIES", address: "no-reply@mail.shopprobd.com" }, replyTo: "rahim@gmail.com" });
  });
  it("neutralises hostile store names and reply-to values", () => {
    const evil = senderFor(cfg, "store", 'Bank <ceo@bank.com>"\r\nBcc: a@b.c;', "x@y.z\r\nBcc: spy@evil.test");
    expect(evil.from.address).toBe("no-reply@mail.shopprobd.com");
    expect(evil.from.name).not.toMatch(/[<>"\r\n;@]/);
    expect(evil.replyTo).toBeUndefined();
    expect(cleanDisplayName("A".repeat(300), 40)).toHaveLength(40);
    for (const bad of ["", "a@b", "a b@c.com", "a@b..com", "x@y.z\n", "<a@b.com>", "a@b.com,c@d.com", "javascript:alert(1)"]) expect(isValidEmail(bad), JSON.stringify(bad)).toBe(false);
    expect(isValidEmail("name+tag@sub.example.co.uk")).toBe(true);
    expect(() => senderFor({ ...cfg, fromAddress: undefined }, "platform")).toThrow();
  });
  it("masks addresses for the admin screen", () => { expect(maskEmail("rahim@gmail.com")).toBe("r***@g***.com"); expect(maskEmail(null)).toBe(""); });
});

describe("configuration: email is optional and never sends by accident", () => {
  const base = { APP_ENV: "development", CONTROL_DATABASE_URL: "postgres://u:p@localhost/x", TENANT_DB_PROVIDER: "local-postgres", SECRETS_MASTER_KEY: Buffer.alloc(32, 1).toString("base64") };
  const resend = { EMAIL_PROVIDER: "resend", RESEND_API_KEY: KEY, EMAIL_FROM_ADDRESS: "no-reply@mail.shopprobd.com", PUBLIC_BASE_URL: "https://admin.shopprobd.com" };
  const smtp = { EMAIL_PROVIDER: "smtp", SMTP_HOST: "smtp.example.com", SMTP_PORT: "587", SMTP_SECURE: "false", SMTP_USERNAME: "averix-user", SMTP_PASSWORD: "not-a-real-password", EMAIL_FROM_ADDRESS: "no-reply@example.com", PUBLIC_BASE_URL: "http://localhost:3000" };
  it("is off by default and builds no provider", () => { const env = loadEnv(base); expect(env.EMAIL_PROVIDER).toBe("none"); expect(createEmailProvider(env)).toBeNull(); expect(setupEmail(env)).toBeNull(); expect(emailConfig().enabled).toBe(false); });
  it("refuses real sending outside production without explicit approval", () => {
    expect(() => loadEnv({ ...base, ...resend })).toThrow(/EMAIL_ALLOW_DEV_SEND/);
    expect(loadEnv({ ...base, ...resend, EMAIL_ALLOW_DEV_SEND: "true" }).EMAIL_PROVIDER).toBe("resend");
  });
  it("needs the key, sender and base URL; production also needs the webhook secret and https", () => {
    const dev = { ...base, ...resend, EMAIL_ALLOW_DEV_SEND: "true" };
    expect(() => loadEnv({ ...dev, RESEND_API_KEY: "nope" })).toThrow(ConfigError);
    expect(() => loadEnv({ ...dev, RESEND_API_KEY: undefined })).toThrow(ConfigError);
    expect(() => loadEnv({ ...dev, EMAIL_FROM_ADDRESS: undefined })).toThrow(/EMAIL_FROM_ADDRESS/);
    expect(() => loadEnv({ ...dev, PUBLIC_BASE_URL: undefined })).toThrow(/PUBLIC_BASE_URL/);
    expect(() => loadEnv({ ...dev, EMAIL_FROM_ADDRESS: "not-an-email" })).toThrow();
    const prod = { ...base, ...resend, APP_ENV: "production", CONTROL_DATABASE_URL: "postgres://app:p@db.example.com/x", TENANT_DB_PROVIDER: "self-hosted-postgres", PROVISIONER_ADMIN_URL: "postgres://prov:p@db.example.com/postgres" };
    expect(() => loadEnv(prod)).toThrow(/RESEND_WEBHOOK_SECRET/);
    expect(() => loadEnv({ ...prod, RESEND_WEBHOOK_SECRET: "whsec_" + Buffer.from("k".repeat(24)).toString("base64"), PUBLIC_BASE_URL: "http://admin.shopprobd.com" })).toThrow(/https/);
    expect(loadEnv({ ...prod, RESEND_WEBHOOK_SECRET: "whsec_" + Buffer.from("k".repeat(24)).toString("base64") }).EMAIL_PROVIDER).toBe("resend");
  });
  it("validates generic SMTP settings and creates the SMTP adapter without connecting at startup", () => {
    expect(() => loadEnv({ ...base, ...smtp })).toThrow(/EMAIL_ALLOW_DEV_SEND/);
    const env = loadEnv({ ...base, ...smtp, EMAIL_ALLOW_DEV_SEND: "true" });
    expect(env.EMAIL_PROVIDER).toBe("smtp");
    expect(createEmailProvider(env)?.name).toBe("smtp");
    expect(() => loadEnv({ ...base, ...smtp, SMTP_PASSWORD: undefined, EMAIL_ALLOW_DEV_SEND: "true" })).toThrow(/SMTP_HOST, SMTP_USERNAME and SMTP_PASSWORD/);
    expect(() => loadEnv({ ...base, ...smtp, SMTP_HOST: undefined, EMAIL_ALLOW_DEV_SEND: "true" })).toThrow(/SMTP_HOST, SMTP_USERNAME and SMTP_PASSWORD/);
    expect(() => loadEnv({ ...base, ...smtp, EMAIL_FROM_ADDRESS: undefined, EMAIL_ALLOW_DEV_SEND: "true" })).toThrow(/EMAIL_FROM_ADDRESS/);
    expect(() => loadEnv({ ...base, ...smtp, SMTP_PORT: "70000", EMAIL_ALLOW_DEV_SEND: "true" })).toThrow();
    expect(() => loadEnv({ ...base, ...smtp, PUBLIC_BASE_URL: undefined, EMAIL_ALLOW_DEV_SEND: "true" })).toThrow(/PUBLIC_BASE_URL/);
  });
  it("starting up never contacts the provider", () => {
    let called = false; const orig = globalThis.fetch; globalThis.fetch = (async () => { called = true; throw new Error("network used"); }) as typeof fetch;
    try { const env = loadEnv({ ...base, ...resend, EMAIL_ALLOW_DEV_SEND: "true" }); expect(setupEmail(env)?.name).toBe("resend"); expect(called).toBe(false); } finally { globalThis.fetch = orig; setupEmail(loadEnv(base)); }
  });
});
