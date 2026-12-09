import "../db/pgTypes";
import { createHash, randomBytes } from "node:crypto";
import type { Pool } from "pg";

export type TokenPurpose = "admin_password_reset" | "staff_password_reset" | "staff_email_verify" | "customer_password_reset" | "customer_email_verify";
export const TOKEN_MINUTES: Record<TokenPurpose, number> = { admin_password_reset: 30, staff_password_reset: 30, customer_password_reset: 30, staff_email_verify: 24 * 60, customer_email_verify: 24 * 60 };
const hash = (raw: string) => createHash("sha256").update(raw).digest("hex");

/**
 * Creates a random single-use token (256 bits). Only its SHA-256 hash is stored, so a copy of the database cannot be used to reset
 * anyone's password. Returns null when too many tokens were already asked for this address in the last hour (mailbox flooding guard).
 * Earlier unused tokens for the same purpose and person are cancelled, so only the newest link works.
 */
export async function createToken(control: Pool, a: { purpose: TokenPurpose; tenantId?: string | null; subjectId: string; subjectEmail: string; now?: Date }): Promise<{ token: string; expiresMinutes: number } | null> {
  const now = a.now ?? new Date();
  const email = a.subjectEmail.trim().toLowerCase();
  const recent = (await control.query("SELECT count(*)::int AS n FROM email_tokens WHERE purpose=$1 AND subject_email=$2 AND created_at > $3::timestamptz - interval '1 hour'", [a.purpose, email, now])).rows[0].n;
  if (recent >= 3) return null;
  await control.query("UPDATE email_tokens SET used_at = $4 WHERE purpose=$1 AND subject_email=$2 AND tenant_id IS NOT DISTINCT FROM $3 AND used_at IS NULL", [a.purpose, email, a.tenantId ?? null, now]);
  const token = randomBytes(32).toString("base64url");
  const minutes = TOKEN_MINUTES[a.purpose];
  await control.query("INSERT INTO email_tokens (token_hash, purpose, tenant_id, subject_id, subject_email, expires_at, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
    [hash(token), a.purpose, a.tenantId ?? null, a.subjectId, email, new Date(now.getTime() + minutes * 60_000), now]);
  return { token, expiresMinutes: minutes };
}
export interface TokenRow { id: string; purpose: TokenPurpose; tenantId: string | null; subjectId: string; subjectEmail: string }
const toRow = (r: Record<string, any>): TokenRow => ({ id: r.id, purpose: r.purpose, tenantId: r.tenant_id, subjectId: r.subject_id, subjectEmail: r.subject_email });

/** Looks at a token without using it (to decide whether to show the "choose a new password" form). */
export async function peekToken(control: Pool, raw: string, purpose: TokenPurpose, now = new Date()): Promise<TokenRow | null> {
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(raw)) return null;
  const r = (await control.query("SELECT * FROM email_tokens WHERE token_hash=$1 AND purpose=$2 AND used_at IS NULL AND expires_at > $3", [hash(raw), purpose, now])).rows[0];
  return r ? toRow(r) : null;
}
/** Uses a token. Atomic: of two simultaneous attempts exactly one succeeds. A used, expired or wrong-purpose token never works. */
export async function consumeToken(control: Pool, raw: string, purpose: TokenPurpose, now = new Date()): Promise<TokenRow | null> {
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(raw)) return null;
  const r = (await control.query("UPDATE email_tokens SET used_at=$3 WHERE token_hash=$1 AND purpose=$2 AND used_at IS NULL AND expires_at > $3 RETURNING *", [hash(raw), purpose, now])).rows[0];
  return r ? toRow(r) : null;
}
