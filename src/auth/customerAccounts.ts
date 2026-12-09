import { createHash, randomBytes } from "node:crypto";
import type { Pool } from "pg";
import { hashPassword, verifyPassword, passwordPolicyError, dummyHash } from "./password";
import { createToken, consumeToken } from "../email/tokens";

export const CUSTOMER_COOKIE = "averix_customer";
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const clean = (v: unknown, max: number) => String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const emailOk = (v: string) => v.length <= 254 && /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(v);

export type Customer = { id: string; email: string; fullName: string; emailVerifiedAt: Date | null };
export type CustomerAuthError = "invalid_name" | "invalid_email" | "invalid_password" | "exists" | "not_found" | "invalid_credentials" | "rate_limited" | "unverified";

export async function registerCustomer(control: Pool, input: { name: unknown; email: unknown; password: unknown; ip?: string }): Promise<{ ok: true; customer: Customer } | { ok: false; error: CustomerAuthError }> {
  const name = clean(input.name, 80), email = clean(input.email, 254).toLowerCase(), password = String(input.password ?? "");
  if (name.length < 2) return { ok: false, error: "invalid_name" };
  if (!emailOk(email)) return { ok: false, error: "invalid_email" };
  const pwError = passwordPolicyError(password, email);
  if (pwError) return { ok: false, error: "invalid_password" };
  if (input.ip) {
    const ip = input.ip.slice(0,64);
    const n = (await control.query("SELECT count(*)::int n FROM platform_customer_registration_attempts WHERE ip=$1 AND created_at > now() - interval '1 hour'",[ip])).rows[0].n as number;
    if (n >= 8) return { ok:false, error:"rate_limited" };
    await control.query("INSERT INTO platform_customer_registration_attempts(email_normalized,ip) VALUES($1,$2)",[email,ip]);
  }
  const exists = await control.query("SELECT 1 FROM platform_customers WHERE email_normalized=$1", [email]);
  if (exists.rowCount) return { ok: false, error: "exists" };
  const passwordHash = await hashPassword(password);
  try {
    const r = await control.query("INSERT INTO platform_customers(email,email_normalized,full_name,password_hash) VALUES($1,$1,$2,$3) RETURNING id,email,full_name,email_verified_at", [email,name,passwordHash]);
    const row = r.rows[0];
    return { ok: true, customer: { id: row.id, email: row.email, fullName: row.full_name, emailVerifiedAt: row.email_verified_at } };
  } catch (e) {
    if ((e as { code?: string }).code === "23505") return { ok: false, error: "exists" };
    throw e;
  }
}

export async function customerLogin(control: Pool, input: { email: unknown; password: unknown; ip: string; userAgent?: string; now?: Date }): Promise<{ ok: true; token: string; expiresAt: Date; customer: Customer } | { ok: false; error: CustomerAuthError }> {
  const email = clean(input.email, 254).toLowerCase(), password = String(input.password ?? ""), now = input.now ?? new Date();
  if (!emailOk(email) || password.length > 128) { await verifyPassword(password.slice(0,128), await dummyHash()); return { ok: false, error: "invalid_credentials" }; }
  const attempts = (await control.query("SELECT count(*)::int n FROM platform_customer_login_attempts WHERE created_at > $1::timestamptz - interval '15 minutes' AND (email_normalized=$2 OR ip=$3)", [now,email,input.ip])).rows[0].n as number;
  if (attempts >= 12) return { ok: false, error: "rate_limited" };
  const row = (await control.query("SELECT id,email,full_name,password_hash,email_verified_at,is_active FROM platform_customers WHERE email_normalized=$1", [email])).rows[0];
  const valid = await verifyPassword(password.slice(0,128), row?.password_hash ?? await dummyHash());
  const good = Boolean(row && row.is_active && valid);
  await control.query("INSERT INTO platform_customer_login_attempts(email_normalized,ip,ok,created_at) VALUES($1,$2,$3,$4)", [email,input.ip.slice(0,64),good,now]);
  if (!good) return { ok: false, error: "invalid_credentials" };
  if (!row.email_verified_at) return { ok: false, error: "unverified" };
  const token = randomBytes(32).toString("base64url"), expiresAt = new Date(now.getTime()+SESSION_MS);
  await control.query("INSERT INTO platform_customer_sessions(customer_id,token_hash,expires_at,ip,user_agent,created_at,last_seen_at) VALUES($1,$2,$3,$4,$5,$6,$6)", [row.id,sha(token),expiresAt,input.ip.slice(0,64),(input.userAgent ?? "").slice(0,200),now]);
  return { ok: true, token, expiresAt, customer: { id:row.id,email:row.email,fullName:row.full_name,emailVerifiedAt:row.email_verified_at } };
}

export async function getCustomerSession(control: Pool, token: string | undefined, now = new Date()): Promise<Customer | null> {
  if (!token || !TOKEN_RE.test(token)) return null;
  const r = await control.query(`SELECT c.id,c.email,c.full_name,c.email_verified_at,s.id session_id,s.last_seen_at FROM platform_customer_sessions s JOIN platform_customers c ON c.id=s.customer_id WHERE s.token_hash=$1 AND s.expires_at>$2 AND c.is_active`, [sha(token),now]);
  const row = r.rows[0]; if (!row) return null;
  if (now.getTime()-new Date(row.last_seen_at).getTime()>300_000) await control.query("UPDATE platform_customer_sessions SET last_seen_at=$2 WHERE id=$1",[row.session_id,now]);
  return { id:row.id,email:row.email,fullName:row.full_name,emailVerifiedAt:row.email_verified_at };
}
export async function revokeCustomerSession(control: Pool, token: string | undefined): Promise<void> { if (token && TOKEN_RE.test(token)) await control.query("DELETE FROM platform_customer_sessions WHERE token_hash=$1",[sha(token)]); }
export async function verifyCustomerEmail(control: Pool, rawToken: string): Promise<boolean> {
  const t = await consumeToken(control, rawToken, "customer_email_verify"); if (!t) return false;
  const r = await control.query("UPDATE platform_customers SET email_verified_at=now(),updated_at=now() WHERE id=$1 AND email_normalized=$2 AND email_verified_at IS NULL",[t.subjectId,t.subjectEmail]);
  return Boolean(r.rowCount);
}
export async function issueCustomerVerification(control: Pool, customer: Customer, baseUrl: string, next = "/account") {
  const t = await createToken(control,{purpose:"customer_email_verify",subjectId:customer.id,subjectEmail:customer.email});
  if (!t) return null;
  return { url: `${baseUrl.replace(/\/$/,"")}/account/verify?token=${encodeURIComponent(t.token)}&next=${encodeURIComponent(next)}`, expiresMinutes:t.expiresMinutes };
}
export async function updateCustomerProfile(control: Pool, customerId: string, name: unknown): Promise<boolean> {
  const fullName = clean(name,80); if (fullName.length<2) return false;
  const r = await control.query("UPDATE platform_customers SET full_name=$2,updated_at=now() WHERE id=$1 AND is_active",[customerId,fullName]); return Boolean(r.rowCount);
}
