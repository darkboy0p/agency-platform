import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/**
 * Resend signs webhooks with Svix. A request is accepted only if ALL of these hold:
 *  - it carries svix-id, svix-timestamp and svix-signature headers;
 *  - the timestamp is within 5 minutes (stops replay of old captured requests);
 *  - one of the signatures equals HMAC-SHA256(secret, "<id>.<timestamp>.<raw body>") (base64) using the secret we hold.
 * The comparison is constant-time, and the HMAC covers the raw body bytes, so nothing in the JSON can be altered.
 */
export const WEBHOOK_TOLERANCE_S = 300;
export type SignatureResult = { ok: true; eventId: string } | { ok: false; reason: "missing_headers" | "bad_timestamp" | "stale" | "bad_signature" | "bad_secret" };

export function verifyWebhookSignature(secret: string, headers: { id?: string | null; timestamp?: string | null; signature?: string | null }, rawBody: string, now = new Date()): SignatureResult {
  if (!headers.id || !headers.timestamp || !headers.signature) return { ok: false, reason: "missing_headers" };
  if (!/^whsec_[A-Za-z0-9+/=]+$/.test(secret)) return { ok: false, reason: "bad_secret" };
  const ts = Number(headers.timestamp);
  if (!Number.isInteger(ts)) return { ok: false, reason: "bad_timestamp" };
  if (Math.abs(now.getTime() / 1000 - ts) > WEBHOOK_TOLERANCE_S) return { ok: false, reason: "stale" };
  const key = Buffer.from(secret.slice(6), "base64");
  const expected = createHmac("sha256", key).update(`${headers.id}.${headers.timestamp}.${rawBody}`).digest();
  for (const part of headers.signature.split(" ")) {
    const [version, sig] = part.split(",");
    if (version !== "v1" || !sig) continue;
    const given = Buffer.from(sig, "base64");
    if (given.length === expected.length && timingSafeEqual(given, expected)) return { ok: true, eventId: headers.id };
  }
  return { ok: false, reason: "bad_signature" };
}

/** Signs a payload the way Resend does. Used by the tests (and nothing else). */
export function signForTest(secret: string, id: string, timestamp: number, rawBody: string): string {
  return "v1," + createHmac("sha256", Buffer.from(secret.slice(6), "base64")).update(`${id}.${timestamp}.${rawBody}`).digest("base64");
}

export const webhookPayload = z.object({
  type: z.string().min(1).max(60),
  created_at: z.string().max(60).optional(),
  data: z.object({
    email_id: z.string().min(8).max(100),
    to: z.array(z.string().max(320)).max(50).optional(),
    bounce: z.object({ type: z.string().max(40).optional(), message: z.string().max(500).optional() }).optional(),
  }).passthrough(),
});
export type WebhookPayload = z.infer<typeof webhookPayload>;
