/** Provider-independent email interface. The application only ever talks to this; Resend is one implementation. */
export interface EmailAddress { name: string; address: string }
export interface EmailMessage {
  from: EmailAddress; to: string; replyTo?: string; subject: string; html: string; text: string;
  /** Provider-side de-duplication key: sending the same key twice never produces two emails. */
  idempotencyKey: string;
  /** Our own queue id, so a delivery report can be matched back to the queue row. */
  tags?: Record<string, string>;
}
export type SendOutcome =
  | { ok: true; messageId: string }
  | { ok: false; kind: "temporary" | "rate_limited" | "permanent" | "config"; reason: string; httpStatus?: number; retryAfterMs?: number };

export interface EmailProvider {
  readonly name: string;
  send(msg: EmailMessage): Promise<SendOutcome>;
}

/** Delivery states. Only a verified provider event can move an email to delivered, bounced or complained. */
export type EmailStatus = "queued" | "sending" | "accepted" | "delivered" | "bounced" | "complained" | "failed_permanent" | "skipped";
export type Locale = "en" | "bn";
export type Brand = "platform" | "store";
export type Category = "subscription" | "merchant" | "customer" | "security";
