import "../db/pgTypes";
import type { Pool } from "pg";
import { maskEmail } from "./sender";
import type { EmailStatus } from "./types";
import type { Env } from "../config/env";

export const ALL_STATUSES: EmailStatus[] = ["queued", "sending", "accepted", "delivered", "bounced", "complained", "failed_permanent", "skipped"];
export interface EmailFilters { status?: string; category?: string; template?: string; tenant?: string; q?: string; page?: number }
export interface EmailRow { id: string; createdAt: string; lastAttemptAt: string | null; template: string; category: string; tenant: string | null; recipient: string; status: string; reason: string | null; attempts: number; maxAttempts: number; providerMessageId: string | null; lastError: string | null; canRetry: boolean }
const PAGE = 50;

/** What the Super Admin sees: delivery facts only. No message content, no data payload, recipient addresses masked. */
export async function listEmails(control: Pool, f: EmailFilters): Promise<{ rows: EmailRow[]; total: number; page: number; pages: number }> {
  const where: string[] = [], args: unknown[] = [];
  const add = (sql: string, v: unknown) => { args.push(v); where.push(sql.replace("$#", `$${args.length}`)); };
  if (f.status && ALL_STATUSES.includes(f.status as EmailStatus)) add("o.status = $#", f.status);
  if (f.category && ["subscription", "merchant", "customer", "security"].includes(f.category)) add("o.category = $#", f.category);
  if (f.template && /^[a-z_]{3,40}$/.test(f.template)) add("o.template = $#", f.template);
  if (f.tenant && /^[a-z0-9-]{2,41}$/.test(f.tenant)) add("t.slug = $#", f.tenant);
  const q = (f.q ?? "").trim().slice(0, 100);
  if (q) { args.push(`%${q.replace(/[%_\\]/g, "\\$&")}%`); where.push(`(o.recipient_email ILIKE $${args.length} OR o.provider_message_id ILIKE $${args.length} OR o.id::text ILIKE $${args.length})`); }
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = (await control.query(`SELECT count(*)::int AS n FROM email_outbox o LEFT JOIN tenants t ON t.id = o.tenant_id ${w}`, args)).rows[0].n as number;
  const page = Math.max(1, Math.floor(f.page ?? 1));
  const rows = (await control.query(
    `SELECT o.id, o.created_at, o.last_attempt_at, o.template, o.category, t.slug, o.recipient_email, o.status, o.status_reason, o.attempts, o.max_attempts, o.provider_message_id, o.last_error, (o.payload IS NOT NULL) AS has_payload
       FROM email_outbox o LEFT JOIN tenants t ON t.id = o.tenant_id ${w} ORDER BY o.created_at DESC LIMIT ${PAGE} OFFSET ${(page - 1) * PAGE}`, args)).rows;
  return {
    total, page, pages: Math.max(1, Math.ceil(total / PAGE)),
    rows: rows.map((r) => ({ id: r.id, createdAt: new Date(r.created_at).toISOString(), lastAttemptAt: r.last_attempt_at ? new Date(r.last_attempt_at).toISOString() : null, template: r.template, category: r.category, tenant: r.slug, recipient: maskEmail(r.recipient_email) || "(store owner)",
      status: r.status, reason: r.status_reason, attempts: r.attempts, maxAttempts: r.max_attempts, providerMessageId: r.provider_message_id, lastError: r.last_error, canRetry: r.status === "failed_permanent" && r.category !== "security" && r.has_payload })),
  };
}

export interface QueueHealth { counts: Record<string, number>; oldestQueuedMinutes: number | null; stuckSending: number; failed24h: number; bounced24h: number; complained24h: number; unmatchedWebhooks: number }
export async function queueHealth(control: Pool, now = new Date()): Promise<QueueHealth> {
  const counts: Record<string, number> = Object.fromEntries(ALL_STATUSES.map((s) => [s, 0]));
  for (const r of (await control.query("SELECT status, count(*)::int AS n FROM email_outbox GROUP BY status")).rows) counts[r.status] = r.n;
  const h = (await control.query(
    `SELECT (SELECT FLOOR(EXTRACT(EPOCH FROM ($1::timestamptz - min(created_at)))/60)::int FROM email_outbox WHERE status='queued' AND next_attempt_at <= $1) AS oldest,
            (SELECT count(*)::int FROM email_outbox WHERE status='sending' AND locked_until < $1) AS stuck,
            (SELECT count(*)::int FROM email_outbox WHERE status='failed_permanent' AND last_attempt_at > $1::timestamptz - interval '24 hours') AS failed,
            (SELECT count(*)::int FROM email_outbox WHERE status='bounced' AND bounced_at > $1::timestamptz - interval '24 hours') AS bounced,
            (SELECT count(*)::int FROM email_outbox WHERE status='complained' AND complained_at > $1::timestamptz - interval '24 hours') AS complained,
            (SELECT count(*)::int FROM email_webhook_events WHERE result='unknown_message') AS unmatched`, [now])).rows[0];
  return { counts, oldestQueuedMinutes: h.oldest === null ? null : Math.round(Number(h.oldest)), stuckSending: h.stuck, failed24h: h.failed, bounced24h: h.bounced, complained24h: h.complained, unmatchedWebhooks: h.unmatched };
}

/** Configuration facts only: never a key, a secret or part of one. */
export function providerStatus(env: Pick<Env, "EMAIL_PROVIDER" | "RESEND_API_KEY" | "RESEND_WEBHOOK_SECRET" | "SMTP_HOST" | "SMTP_PORT" | "SMTP_SECURE" | "SMTP_USERNAME" | "SMTP_PASSWORD" | "EMAIL_FROM_ADDRESS" | "EMAIL_FROM_NAME" | "APP_ENV" | "PUBLIC_BASE_URL" | "EMAIL_ALLOW_DEV_SEND">) {
  return { provider: env.EMAIL_PROVIDER, enabled: env.EMAIL_PROVIDER !== "none", apiKeySet: !!env.RESEND_API_KEY, webhookSecretSet: !!env.RESEND_WEBHOOK_SECRET, smtpHost: env.SMTP_HOST ?? null, smtpPort: env.SMTP_PORT, smtpSecure: env.SMTP_SECURE, smtpUsernameSet: !!env.SMTP_USERNAME, smtpPasswordSet: !!env.SMTP_PASSWORD, fromAddress: env.EMAIL_FROM_ADDRESS ?? null, fromName: env.EMAIL_FROM_NAME, baseUrl: env.PUBLIC_BASE_URL ?? null, environment: env.APP_ENV, devSendApproved: env.EMAIL_ALLOW_DEV_SEND };
}

/**
 * Puts a permanently failed email back in the queue. Safe against duplicates: only an email the provider never accepted is eligible
 * (failed_permanent), the same row and queue id are reused (never a second row), and the provider key changes only here.
 * Bounced and complained emails are never retried (the address is the problem), and neither are security emails (their link would be stale).
 */
export async function retryEmail(control: Pool, id: string, actor: string): Promise<{ ok: true } | { ok: false; error: "not_found" | "not_retryable" }> {
  const r = await control.query(
    `UPDATE email_outbox SET status='queued', attempts=0, send_nonce = send_nonce + 1, next_attempt_at = now(), locked_by=NULL, locked_until=NULL, status_reason = $2
      WHERE id = $1 AND status = 'failed_permanent' AND category <> 'security' AND payload IS NOT NULL RETURNING tenant_id`, [id, `manual retry by ${actor}`]);
  if (!r.rowCount) {
    const e = await control.query("SELECT 1 FROM email_outbox WHERE id=$1", [id]);
    return { ok: false, error: e.rowCount ? "not_retryable" : "not_found" };
  }
  await control.query("INSERT INTO audit_log (actor, action, tenant_id, detail) VALUES ($1,'email.retry',$2,$3)", [actor, r.rows[0].tenant_id, JSON.stringify({ emailId: id })]);
  return { ok: true };
}
