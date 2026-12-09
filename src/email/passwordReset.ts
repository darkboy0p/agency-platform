import "../db/pgTypes";
import type { Pool } from "pg";
import { hashPassword, passwordPolicyError } from "../auth/password";
import { createToken, consumeToken, peekToken, TOKEN_MINUTES } from "./tokens";
import { enqueueEmail } from "./queue";
import { emailConfig } from "./config";
import { tenantBaseUrl } from "./links";
import { isValidEmail } from "./sender";
import { randomBytes, createHash } from "node:crypto";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Every request takes about the same time and gives the same answer, whether or not the address belongs to an account. */
async function uniform<T>(started: number, minMs: number, v: T): Promise<T> { const left = minMs - (Date.now() - started); if (left > 0) await sleep(left); return v; }
const MIN_MS = 250;

export type ResetOutcome = { ok: true } | { ok: false; error: "invalid_token" | "weak_password"; message?: string };

// ---------- AVERIX TECHNOLOGIES administrators ----------
export async function requestAdminPasswordReset(control: Pool, emailRaw: string, now = new Date()): Promise<{ ok: true }> {
  const t0 = Date.now();
  const email = String(emailRaw ?? "").trim().toLowerCase();
  try {
    if (isValidEmail(email)) {
      const a = (await control.query("SELECT id FROM platform_admins WHERE email = $1 AND is_active", [email])).rows[0];
      const base = emailConfig().publicBaseUrl?.replace(/\/$/, "");
      if (a && base) {
        const t = await createToken(control, { purpose: "admin_password_reset", subjectId: a.id, subjectEmail: email, now });
        if (t) await enqueueEmail(control, { eventKey: `pwreset:admin:${createHash("sha256").update(t.token).digest("hex").slice(0, 24)}`, template: "password_reset", recipient: { email },
          payload: { url: `${base}/admin/reset-password/${t.token}`, expiresMinutes: t.expiresMinutes, accountKind: "platform admin" } });
      } else randomBytes(32);   // same amount of random work on the "no such account" path
    }
  } catch (e) { console.warn("password reset request failed (ignored):", (e as Error).message.slice(0, 120)); }
  return uniform(t0, MIN_MS, { ok: true as const });
}
export const adminResetTokenValid = async (control: Pool, token: string) => !!(await peekToken(control, token, "admin_password_reset"));
export async function completeAdminPasswordReset(control: Pool, token: string, newPassword: string, now = new Date()): Promise<ResetOutcome> {
  const peek = await peekToken(control, token, "admin_password_reset", now);
  if (!peek) return { ok: false, error: "invalid_token" };
  const weak = passwordPolicyError(newPassword, peek.subjectEmail);
  if (weak) return { ok: false, error: "weak_password", message: weak };            // the token is NOT used up by a weak password
  const used = await consumeToken(control, token, "admin_password_reset", now);
  if (!used) return { ok: false, error: "invalid_token" };
  const hash = await hashPassword(newPassword);
  await control.query("UPDATE platform_admins SET password_hash = $2 WHERE id = $1", [used.subjectId, hash]);
  await control.query("DELETE FROM admin_sessions WHERE admin_id = $1", [used.subjectId]);   // everyone signed in as this admin is signed out
  await control.query("INSERT INTO audit_log (actor, action, detail) VALUES ($1,'admin.password_reset',$2)", [used.subjectEmail, JSON.stringify({ adminId: used.subjectId })]);
  await enqueueEmail(control, { eventKey: `pwchanged:${used.id}`, template: "security_notice", recipient: { email: used.subjectEmail }, payload: { url: "", expiresMinutes: 0, at: now.toISOString() } }).catch(() => {});
  return { ok: true };
}

// ---------- store owners ----------
export async function requestStaffPasswordReset(control: Pool, pool: Pool, tenantId: string, emailRaw: string, now = new Date()): Promise<{ ok: true }> {
  const t0 = Date.now();
  const email = String(emailRaw ?? "").trim().toLowerCase();
  try {
    if (isValidEmail(email)) {
      const u = (await pool.query("SELECT id FROM staff_users WHERE email = $1 AND is_active", [email])).rows[0];
      const base = await tenantBaseUrl(control, tenantId);
      if (u && base) {
        const t = await createToken(control, { purpose: "staff_password_reset", tenantId, subjectId: u.id, subjectEmail: email, now });
        if (t) await enqueueEmail(control, { eventKey: `pwreset:staff:${createHash("sha256").update(t.token).digest("hex").slice(0, 24)}`, tenantId, template: "password_reset", recipient: { email },
          payload: { url: `${base}/dashboard/reset-password/${t.token}`, expiresMinutes: t.expiresMinutes, accountKind: "store owner" } });
      } else randomBytes(32);
    }
  } catch (e) { console.warn("password reset request failed (ignored):", (e as Error).message.slice(0, 120)); }
  return uniform(t0, MIN_MS, { ok: true as const });
}
export async function staffResetTokenValid(control: Pool, tenantId: string, token: string) { const p = await peekToken(control, token, "staff_password_reset"); return !!p && p.tenantId === tenantId; }
export async function completeStaffPasswordReset(control: Pool, pool: Pool, tenantId: string, token: string, newPassword: string, now = new Date()): Promise<ResetOutcome> {
  const peek = await peekToken(control, token, "staff_password_reset", now);
  if (!peek || peek.tenantId !== tenantId) return { ok: false, error: "invalid_token" };      // a token from another store never works here
  const weak = passwordPolicyError(newPassword, peek.subjectEmail);
  if (weak) return { ok: false, error: "weak_password", message: weak };
  const used = await consumeToken(control, token, "staff_password_reset", now);
  if (!used || used.tenantId !== tenantId) return { ok: false, error: "invalid_token" };
  const hash = await hashPassword(newPassword);
  await pool.query("UPDATE staff_users SET password_hash = $2, must_change_password = false WHERE id = $1", [used.subjectId, hash]);
  await pool.query("DELETE FROM staff_sessions WHERE staff_id = $1", [used.subjectId]);
  await control.query("INSERT INTO audit_log (actor, action, tenant_id, detail) VALUES ($1,'staff.password_reset',$2,$3)", [used.subjectEmail, tenantId, JSON.stringify({ staffId: used.subjectId })]);
  await enqueueEmail(control, { eventKey: `pwchanged:${used.id}`, tenantId, template: "security_notice", recipient: { email: used.subjectEmail }, payload: { url: "", expiresMinutes: 0, at: now.toISOString() } }).catch(() => {});
  return { ok: true };
}
void TOKEN_MINUTES;


// ---------- AVERIX platform customer accounts ----------
export async function requestCustomerPasswordReset(control: Pool, emailRaw: string, now = new Date()): Promise<{ ok: true }> {
  const t0 = Date.now();
  const email = String(emailRaw ?? "").trim().toLowerCase();
  try {
    if (isValidEmail(email)) {
      const customer = (await control.query(
        "SELECT id, email FROM platform_customers WHERE email_normalized = $1 AND is_active = true",
        [email],
      )).rows[0];
      const base = emailConfig().publicBaseUrl?.replace(/\/$/, "");
      if (customer && base) {
        const token = await createToken(control, {
          purpose: "customer_password_reset",
          subjectId: customer.id,
          subjectEmail: customer.email,
          now,
        });
        if (token) {
          await enqueueEmail(control, {
            eventKey: `pwreset:customer:${createHash("sha256").update(token.token).digest("hex").slice(0, 24)}`,
            template: "password_reset",
            recipient: { email: customer.email },
            payload: {
              url: `${base}/account/reset-password/${token.token}`,
              expiresMinutes: token.expiresMinutes,
              accountKind: "platform customer",
            },
          });
        }
      } else {
        randomBytes(32);
      }
    }
  } catch (e) {
    console.warn("customer password reset request failed (ignored):", (e as Error).message.slice(0, 120));
  }
  return uniform(t0, MIN_MS, { ok: true as const });
}

export async function customerResetTokenValid(control: Pool, token: string): Promise<boolean> {
  return !!(await peekToken(control, token, "customer_password_reset"));
}

export async function completeCustomerPasswordReset(
  control: Pool,
  token: string,
  newPassword: string,
  now = new Date(),
): Promise<ResetOutcome> {
  const peek = await peekToken(control, token, "customer_password_reset", now);
  if (!peek) return { ok: false, error: "invalid_token" };
  const weak = passwordPolicyError(newPassword, peek.subjectEmail);
  if (weak) return { ok: false, error: "weak_password", message: weak };
  const used = await consumeToken(control, token, "customer_password_reset", now);
  if (!used) return { ok: false, error: "invalid_token" };

  const passwordHash = await hashPassword(newPassword);
  const updated = await control.query(
    "UPDATE platform_customers SET password_hash = $2, updated_at = $3 WHERE id = $1 AND is_active = true RETURNING id",
    [used.subjectId, passwordHash, now],
  );
  if (!updated.rowCount) return { ok: false, error: "invalid_token" };

  // Revoke all active sessions after a credential change.
  await control.query("DELETE FROM platform_customer_sessions WHERE customer_id = $1", [used.subjectId]);
  await enqueueEmail(control, {
    eventKey: `pwchanged:customer:${used.id}`,
    template: "security_notice",
    recipient: { email: used.subjectEmail },
    payload: { url: "", expiresMinutes: 0, at: now.toISOString() },
  }).catch(() => {});
  return { ok: true };
}
