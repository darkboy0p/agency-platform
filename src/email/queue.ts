import "../db/pgTypes";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { emailConfig } from "./config";
import { renderEmail, TEMPLATE_CATEGORY, type TemplateName } from "./templates";
import { isValidEmail, senderFor } from "./sender";
import { scrubSecrets } from "./resend";
import type { EmailProvider, EmailStatus, Locale } from "./types";

type Q = Pool | PoolClient;

export interface EnqueueInput {
  /** One real-world event = one key. Queuing the same key again changes nothing. */
  eventKey: string;
  tenantId?: string | null;
  template: TemplateName;
  locale?: Locale;
  recipient: { email: string } | { tenantOwner: true };
  payload: object;
  /** Customer emails: at most this many per recipient per hour (stops the form being used to spam someone). */
  throttlePerHour?: number;
  /** Record the email as not sent, with this reason (e.g. the recipient already gets the customer copy). */
  skipReason?: string;
}
export interface EnqueueResult { id: string; created: boolean; status: EmailStatus }

export async function enqueueEmail(q: Q, input: EnqueueInput): Promise<EnqueueResult> {
  const cfg = emailConfig();
  const info = TEMPLATE_CATEGORY[input.template];
  if (!info) throw new Error(`unknown template ${input.template}`);
  if (!input.eventKey || input.eventKey.length > 200) throw new Error("invalid event key");
  const email = "email" in input.recipient ? input.recipient.email.trim().toLowerCase() : null;
  let status: EmailStatus = "queued", reason: string | null = null, keepPayload = true;
  if (email !== null && !isValidEmail(email)) { status = "failed_permanent"; reason = "invalid recipient address"; keepPayload = false; }
  else if (input.skipReason) { status = "skipped"; reason = input.skipReason; keepPayload = false; }
  else if (!cfg.enabled) { status = "skipped"; reason = "email is switched off"; keepPayload = false; }
  else if (email && input.throttlePerHour) {
    const n = (await q.query("SELECT count(*)::int AS n FROM email_outbox WHERE recipient_email = $1 AND category = $2 AND status <> 'skipped' AND created_at > now() - interval '1 hour'", [email, info.category])).rows[0].n;
    if (n >= input.throttlePerHour) { status = "skipped"; reason = "too many emails to this address in the last hour"; keepPayload = false; }
  }
  const r = await q.query(
    `INSERT INTO email_outbox (event_key, tenant_id, category, template, brand, locale, recipient_email, recipient_kind, payload, status, status_reason, max_attempts)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (event_key) DO NOTHING RETURNING id, status`,
    [input.eventKey, input.tenantId ?? null, info.category, input.template, info.brand, input.locale ?? cfg.defaultLocale, email, email ? "address" : "tenant_owner",
      keepPayload ? JSON.stringify(input.payload) : null, status, reason, cfg.maxAttempts]);
  if (r.rows[0]) return { id: r.rows[0].id, created: true, status: r.rows[0].status };
  const ex = (await q.query("SELECT id, status FROM email_outbox WHERE event_key = $1", [input.eventKey])).rows[0];
  return { id: ex.id, created: false, status: ex.status };
}

// ---------- processing ----------
export interface WorkerDeps {
  control: Pool; provider: EmailProvider;
  /** Finds the store owner's login email inside that store's own database. */
  resolveOwner: (tenantId: string) => Promise<string | null>;
  workerId?: string; now?: () => Date; rng?: () => number;
}
export interface RunSummary { claimed: number; accepted: number; retried: number; failed: number; recovered: number; paused: boolean }

/** 1 min, 2, 4, ... capped at 6 hours, with +-20% jitter so a recovered provider is not hit by everything at once. */
export function backoffMs(attempt: number, rng: () => number = Math.random): number {
  const base = Math.min(6 * 3_600_000, 60_000 * 2 ** Math.max(0, attempt - 1));
  return Math.round(base * (0.8 + 0.4 * rng()));
}
const LOCK_MS = 5 * 60_000, PAUSE_MS = 15 * 60_000;
const TERMINAL_REMINDER: Partial<Record<EmailStatus, string>> = { delivered: "delivered", bounced: "failed", complained: "failed", failed_permanent: "failed" };
const SECURITY_TEMPLATES = new Set<TemplateName>(["password_reset", "email_verification", "customer_password_reset", "customer_email_verification", "platform_customer_email_verification"]);

async function syncReminder(q: Q, emailId: string, status: EmailStatus, note?: string): Promise<void> {
  const target = TERMINAL_REMINDER[status];
  if (!target) return;
  await q.query("UPDATE subscription_reminders SET status = $2, delivered_at = CASE WHEN $2 = 'delivered' THEN now() ELSE delivered_at END, error = CASE WHEN $2 = 'failed' THEN $3 ELSE error END WHERE email_id = $1 AND status = 'pending'", [emailId, target, (note ?? status).slice(0, 200)]);
}

export async function processOutbox(d: WorkerDeps, opts: { limit?: number } = {}): Promise<RunSummary> {
  const now = d.now ?? (() => new Date());
  const cfg = emailConfig();
  const worker = d.workerId ?? `w-${randomUUID().slice(0, 8)}`;
  const sum: RunSummary = { claimed: 0, accepted: 0, retried: 0, failed: 0, recovered: 0, paused: false };

  // 1. Recover work left 'sending' by a process that died: back to the queue (or failed if it has used every attempt).
  const rec = await d.control.query(
    `UPDATE email_outbox SET status = CASE WHEN attempts >= max_attempts THEN 'failed_permanent' ELSE 'queued' END,
        status_reason = CASE WHEN attempts >= max_attempts THEN 'retries used up (worker interrupted)' ELSE 'recovered after an interrupted attempt' END,
        locked_by = NULL, locked_until = NULL, next_attempt_at = $1
      WHERE status = 'sending' AND locked_until < $1 RETURNING id, status`, [now()]);
  sum.recovered = rec.rowCount ?? 0;
  for (const r of rec.rows) if (r.status === "failed_permanent") await syncReminder(d.control, r.id, "failed_permanent", "retries used up");

  // 2. Claim a batch. SKIP LOCKED means two workers never take the same email; the claim and the attempt counter are one statement.
  const rows = (await d.control.query(
    `UPDATE email_outbox SET status = 'sending', attempts = attempts + 1, locked_by = $1, locked_until = $2, last_attempt_at = $3
      WHERE id IN (SELECT id FROM email_outbox WHERE status = 'queued' AND next_attempt_at <= $3 ORDER BY next_attempt_at, created_at LIMIT $4 FOR UPDATE SKIP LOCKED)
      RETURNING *`, [worker, new Date(now().getTime() + LOCK_MS), now(), opts.limit ?? 20])).rows;
  sum.claimed = rows.length;
  const release = async (id: string) => d.control.query("UPDATE email_outbox SET status='queued', attempts = GREATEST(attempts - 1, 0), locked_by=NULL, locked_until=NULL WHERE id=$1 AND status='sending'", [id]);

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const attemptNo = row.attempts as number;
    const attemptId = (await d.control.query("INSERT INTO email_attempts (email_id, attempt_no, started_at) VALUES ($1,$2,$3) RETURNING id", [row.id, attemptNo, now()])).rows[0].id;
    const finishAttempt = (outcome: string, extra: { http?: number; error?: string; messageId?: string } = {}) =>
      d.control.query("UPDATE email_attempts SET finished_at=$2, outcome=$3, http_status=$4, error=$5, provider_message_id=$6 WHERE id=$1", [attemptId, now(), outcome, extra.http ?? null, extra.error ? scrubSecrets(extra.error, []).slice(0, 240) : null, extra.messageId ?? null]);
    const fail = async (outcome: string, reason: string) => {
      await d.control.query("UPDATE email_outbox SET status='failed_permanent', status_reason=$2, last_error=$2, locked_by=NULL, locked_until=NULL, payload = CASE WHEN template = ANY($3) THEN NULL ELSE payload END WHERE id=$1", [row.id, reason.slice(0, 240), [...SECURITY_TEMPLATES]]);
      await finishAttempt(outcome, { error: reason }); await syncReminder(d.control, row.id, "failed_permanent", reason); sum.failed++;
    };
    // Recipient
    let to: string | null = row.recipient_email;
    if (!to && row.recipient_kind === "tenant_owner" && row.tenant_id) { try { to = await d.resolveOwner(row.tenant_id); } catch { to = null; } if (to) await d.control.query("UPDATE email_outbox SET recipient_email=$2 WHERE id=$1", [row.id, to]); }
    if (!to || !isValidEmail(to)) { await fail("no_recipient", "no valid recipient address"); continue; }
    // Content
    let rendered, sender;
    try {
      const payload = row.payload ?? null;
      if (!payload) throw new Error("no message data (already cleared)");
      rendered = renderEmail(row.template, row.locale, payload, cfg.fromName);
      const store = (payload as { store?: { name?: string; replyTo?: string | null } }).store;
      sender = senderFor(cfg, row.brand, store?.name, (payload as { replyTo?: string | null }).replyTo ?? store?.replyTo);
    } catch (e) { await fail("render_error", `cannot build the email: ${(e as Error).message}`); continue; }
    // Send. Resend honours the queue idempotency key. SMTP receives it as a tracing header only; a disconnect
    // after remote acceptance but before our DB update can still cause a duplicate on retry.
    const out = await d.provider.send({ from: sender.from, to, replyTo: sender.replyTo, subject: rendered.subject, html: rendered.html, text: rendered.text, idempotencyKey: `${row.id}:${row.send_nonce}`, tags: { outbox_id: row.id, template: row.template } });
    if (out.ok) {
      await d.control.query("UPDATE email_outbox SET status='accepted', provider=$2, provider_message_id=$3, accepted_at=$4, locked_by=NULL, locked_until=NULL, status_reason=NULL, last_error=NULL, payload = CASE WHEN template = ANY($5) THEN NULL ELSE payload END, payload_scrubbed_at = CASE WHEN template = ANY($5) THEN $4 ELSE payload_scrubbed_at END WHERE id=$1",
        [row.id, d.provider.name, out.messageId, now(), [...SECURITY_TEMPLATES]]);
      await finishAttempt("accepted", { messageId: out.messageId }); sum.accepted++;
      await replayEventsFor(d.control, out.messageId, now());
      continue;
    }
    const err = scrubSecrets(out.reason, []);
    if (out.kind === "config") {
      // A provider-wide problem (bad key, unverified domain). Do not burn this email's attempts and do not hammer the provider: pause.
      await d.control.query("UPDATE email_outbox SET status='queued', attempts = GREATEST(attempts - 1, 0), locked_by=NULL, locked_until=NULL, next_attempt_at=$2, last_error=$3, status_reason='waiting: provider configuration problem' WHERE id=$1", [row.id, new Date(now().getTime() + PAUSE_MS), err]);
      await finishAttempt("config", { http: out.httpStatus, error: err });
      for (const rest of rows.slice(i + 1)) await release(rest.id);
      sum.paused = true; sum.retried++;
      break;
    }
    if (out.kind === "permanent") { await d.control.query("UPDATE email_attempts SET http_status=$2 WHERE id=$1", [attemptId, out.httpStatus ?? null]); await fail("permanent", err); continue; }
    if (attemptNo >= row.max_attempts) { await fail(out.kind, `gave up after ${attemptNo} attempts: ${err}`); continue; }
    const wait = out.kind === "rate_limited" && out.retryAfterMs ? out.retryAfterMs : backoffMs(attemptNo, d.rng);
    await d.control.query("UPDATE email_outbox SET status='queued', locked_by=NULL, locked_until=NULL, next_attempt_at=$2, last_error=$3, status_reason=$4 WHERE id=$1", [row.id, new Date(now().getTime() + wait), err, `will retry (attempt ${attemptNo} of ${row.max_attempts})`]);
    await finishAttempt(out.kind === "rate_limited" ? "rate_limited" : "temporary", { http: out.httpStatus, error: err }); sum.retried++;
  }
  return sum;
}

// ---------- delivery reports (from verified webhooks) ----------
const ALLOWED: Record<string, EmailStatus[]> = { delivered: ["accepted", "sending"], bounced: ["accepted", "sending", "delivered"], complained: ["accepted", "sending", "delivered", "bounced"] };
const TYPE_TO_STATUS: Record<string, "delivered" | "bounced" | "complained"> = { "email.delivered": "delivered", "email.bounced": "bounced", "email.complained": "complained" };

export interface WebhookEvent { eventId: string; type: string; messageId: string; to?: string[]; bounceType?: string }
export type WebhookResult = "applied" | "duplicate" | "ignored" | "unknown_message" | "recipient_mismatch" | "stale";

export async function applyWebhookEvent(control: Pool, ev: WebhookEvent, now = new Date()): Promise<WebhookResult> {
  const ins = await control.query("INSERT INTO email_webhook_events (event_id, type, provider_message_id, to_addresses, bounce_type, received_at, result) VALUES ($1,$2,$3,$4,$5,$6,'pending') ON CONFLICT (event_id) DO NOTHING RETURNING event_id", [ev.eventId, ev.type, ev.messageId, ev.to?.map((t) => t.toLowerCase()) ?? null, ev.bounceType ?? null, now]);
  if (!ins.rowCount) return "duplicate";
  const result = await applyStored(control, ev, now);
  await control.query("UPDATE email_webhook_events SET result=$2, applied_at = CASE WHEN $2::text = 'applied' THEN $3::timestamptz ELSE NULL END WHERE event_id=$1", [ev.eventId, result, now]);
  return result;
}
async function applyStored(control: Pool, ev: WebhookEvent, now: Date): Promise<WebhookResult> {
  const target = TYPE_TO_STATUS[ev.type];
  if (!target) return "ignored";                                         // sent, delivery_delayed, opened, clicked, ...: never change our states
  const row = (await control.query("SELECT id, status, recipient_email FROM email_outbox WHERE provider_message_id = $1", [ev.messageId])).rows[0];
  if (!row) return "unknown_message";
  if (ev.to && ev.to.length && row.recipient_email && !ev.to.map((t) => t.toLowerCase()).includes(row.recipient_email)) return "recipient_mismatch";
  if (!ALLOWED[target]!.includes(row.status)) return "stale";
  const col = target === "delivered" ? "delivered_at" : target === "bounced" ? "bounced_at" : "complained_at";
  const reason = target === "bounced" ? `bounced${ev.bounceType ? ` (${ev.bounceType.slice(0, 30)})` : ""}` : target === "complained" ? "recipient marked it as spam" : null;
  await control.query(`UPDATE email_outbox SET status=$2, ${col}=$3, status_reason=$4 WHERE id=$1`, [row.id, target, now, reason]);
  await syncReminder(control, row.id, target, reason ?? target);
  return "applied";
}
/** A report can arrive before we have recorded the provider's acceptance. It is kept, and applied as soon as the message id is known. */
async function replayEventsFor(control: Pool, messageId: string, now: Date): Promise<void> {
  const evs = (await control.query("SELECT event_id, type, to_addresses, bounce_type FROM email_webhook_events WHERE provider_message_id=$1 AND result='unknown_message' ORDER BY received_at, event_id", [messageId])).rows;
  for (const e of evs) {
    const r = await applyStored(control, { eventId: e.event_id, type: e.type, messageId, to: e.to_addresses ?? undefined, bounceType: e.bounce_type ?? undefined }, now);
    await control.query("UPDATE email_webhook_events SET result=$2, applied_at = CASE WHEN $2::text = 'applied' THEN $3::timestamptz ELSE NULL END WHERE event_id=$1", [e.event_id, r, now]);
  }
}

/** Removes the stored message data from old emails (it is only needed to send them). */
export async function scrubOldPayloads(control: Pool, olderThanDays = 30): Promise<number> {
  const r = await control.query("UPDATE email_outbox SET payload = NULL, payload_scrubbed_at = now() WHERE payload IS NOT NULL AND status NOT IN ('queued','sending') AND created_at < now() - ($1 || ' days')::interval", [String(olderThanDays)]);
  return r.rowCount ?? 0;
}
