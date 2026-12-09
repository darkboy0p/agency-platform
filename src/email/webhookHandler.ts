import type { Pool } from "pg";
import { verifyWebhookSignature, webhookPayload } from "./webhook";
import { applyWebhookEvent } from "./queue";

/**
 * The whole webhook, separated from the HTTP route so it can be tested. Order of checks: configured? size? signature (over the raw bytes)?
 * valid JSON of the expected shape? Only then is anything written. Answers never reveal why a request was refused beyond a generic code.
 */
export async function handleResendWebhook(control: Pool, secret: string | undefined, req: { rawBody: string; headers: { id?: string | null; timestamp?: string | null; signature?: string | null } }, now = new Date()): Promise<{ status: number; body: { ok?: true; error?: string } }> {
  if (!secret) return { status: 503, body: { error: "not configured" } };
  if (req.rawBody.length > 100_000) return { status: 413, body: { error: "too large" } };
  const sig = verifyWebhookSignature(secret, req.headers, req.rawBody, now);
  if (!sig.ok) return { status: 401, body: { error: "invalid signature" } };
  let json: unknown;
  try { json = JSON.parse(req.rawBody); } catch { return { status: 400, body: { error: "invalid payload" } }; }
  const parsed = webhookPayload.safeParse(json);
  if (!parsed.success) return { status: 400, body: { error: "invalid payload" } };
  const p = parsed.data;
  await applyWebhookEvent(control, { eventId: sig.eventId, type: p.type, messageId: p.data.email_id, to: p.data.to, bounceType: p.data.bounce?.type }, now);
  return { status: 200, body: { ok: true } };   // 200 for duplicates and unknown messages too: the provider must not retry what we already hold
}
