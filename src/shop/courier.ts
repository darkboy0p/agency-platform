import "../db/pgTypes";
import { randomBytes } from "node:crypto";
import type { Pool } from "pg";
import type { Entitlements } from "../config/entitlements";
import { decryptSecret, encryptSecret } from "../crypto/secrets";
import { clean, UUID } from "./common";
import { setOrderStatus } from "./orders";

/**
 * Steadfast courier, per store. Each store keeps its OWN Steadfast keys (encrypted with the platform master key, never shown
 * again after saving) and only the server ever talks to Steadfast. Steadfast publishes no sandbox, so "test" mode makes no
 * network call at all and creates a clearly labelled fake parcel; "live" mode creates real consignments.
 */
export const STEADFAST_BASE = "https://portal.packzy.com/api/v1";
export type CourierMode = "test" | "live";
export type CourierError = "not_in_package" | "not_found" | "not_configured" | "already_sent" | "not_sendable" | "invalid_phone" | "invalid_keys" | "invalid_mode"
  | "courier_failed" | "not_sent";

export interface FetchResponse { status: number; json(): Promise<unknown> }
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<FetchResponse>;
export interface CourierDeps { fetch?: FetchLike; timeoutMs?: number }

// ---------- pure helpers (no database, no network) ----------

/** Steadfast wants an 11 digit Bangladesh mobile number such as 01712345678. Accepts +880 / 880 forms. Anything else is null. */
export function normalizePhone(raw: string): string | null {
  let d = raw.replace(/[\s()-]/g, "");
  if (d.startsWith("+")) d = d.slice(1);
  if (d.startsWith("880")) d = d.slice(2);
  else if (/^1[3-9]\d{8}$/.test(d)) d = "0" + d;
  return /^01[3-9]\d{8}$/.test(d) ? d : null;
}

export interface ParcelOrder { number: number; customer_name: string; phone: string; address: string; area: string; district: string; upazila: string; note: string; total_bdt: number | string; payment_status: string }
export interface SteadfastPayload { invoice: string; recipient_name: string; recipient_phone: string; recipient_address: string; cod_amount: number; note?: string }

/** What to send to Steadfast for an order. Cash to collect is the total, or 0 when the customer already paid. */
export function buildParcel(o: ParcelOrder): { ok: true; payload: SteadfastPayload } | { ok: false; error: "invalid_phone" } {
  const phone = normalizePhone(o.phone);
  if (!phone) return { ok: false, error: "invalid_phone" };
  const where = [o.address, o.area, o.upazila, o.district].map((x) => x.trim()).filter(Boolean);
  // Steadfast limits the address to 250 characters; the street part is shortened first, never the district.
  const tail = [o.area, o.upazila, o.district].map((x) => x.trim()).filter(Boolean).join(", ");
  let address = where.join(", ");
  if (address.length > 250) address = `${o.address.trim().slice(0, Math.max(10, 245 - tail.length - 2))}, ${tail}`.slice(0, 250);
  const payload: SteadfastPayload = {
    invoice: `ORD-${o.number}`, recipient_name: o.customer_name.trim().slice(0, 100), recipient_phone: phone, recipient_address: address,
    cod_amount: o.payment_status === "paid" ? 0 : Math.max(0, Number(o.total_bdt)),
  };
  const note = o.note.trim().slice(0, 200);
  if (note) payload.note = note;
  return { ok: true, payload };
}

export interface MappedStatus { label: string; /** Order status to move to, or null to leave the order as it is. */ order: "delivered" | "cancelled" | null; final: boolean }
const STATUS_MAP: Record<string, MappedStatus> = {
  pending: { label: "Waiting for pickup", order: null, final: false },
  in_review: { label: "In review by Steadfast", order: null, final: false },
  hold: { label: "On hold", order: null, final: false },
  unknown: { label: "Unknown", order: null, final: false },
  unknown_approval_pending: { label: "Unknown (awaiting approval)", order: null, final: false },
  delivered_approval_pending: { label: "Delivered (awaiting approval)", order: "delivered", final: false },
  partial_delivered_approval_pending: { label: "Partly delivered (awaiting approval)", order: "delivered", final: false },
  delivered: { label: "Delivered", order: "delivered", final: true },
  partial_delivered: { label: "Partly delivered", order: "delivered", final: true },
  // A cancelled parcel comes back to the shop: the order is cancelled, which also puts the stock back.
  cancelled_approval_pending: { label: "Cancelled (awaiting approval)", order: null, final: false },
  cancelled: { label: "Cancelled / returned", order: "cancelled", final: true },
};
export function mapSteadfastStatus(raw: unknown): MappedStatus {
  const key = clean(raw).toLowerCase();
  return STATUS_MAP[key] ?? { label: key ? `Steadfast: ${key.slice(0, 40)}` : "Unknown", order: null, final: false };
}
export const courierStatusLabel = (raw: string): string => (raw ? mapSteadfastStatus(raw).label : "");
/** Steadfast's public tracking page. The customer pastes the tracking code there (a deep link per code is not documented, so none is guessed). */
export const STEADFAST_TRACK_PAGE = "https://steadfast.com.bd/track/consignment";

// ---------- settings ----------
export interface CourierSettings { enabled: boolean; mode: CourierMode; hasKeys: boolean; keyHint: string }
export async function getCourierSettings(pool: Pool): Promise<CourierSettings> {
  const r = (await pool.query("SELECT steadfast_enabled, mode, api_key_enc, secret_key_enc FROM shop_courier_config WHERE id = 1")).rows[0];
  if (!r) return { enabled: false, mode: "test", hasKeys: false, keyHint: "" };
  return { enabled: r.steadfast_enabled, mode: r.mode, hasKeys: r.api_key_enc !== "" && r.secret_key_enc !== "", keyHint: r.api_key_enc ? "saved" : "" };
}

const KEY_RE = /^[A-Za-z0-9_-]{8,200}$/;
/** Keys left blank keep what is stored. Keys are encrypted before they touch the database and are never returned by any function here. */
export async function saveCourierSettings(pool: Pool, ent: Entitlements, masterKey: string, i: { enabled: unknown; mode: unknown; apiKey?: unknown; secretKey?: unknown }): Promise<{ ok: true } | { ok: false; error: CourierError }> {
  if (!ent.shop.courier) return { ok: false, error: "not_in_package" };
  const mode = clean(i.mode);
  if (mode !== "test" && mode !== "live") return { ok: false, error: "invalid_mode" };
  const apiKey = clean(i.apiKey), secretKey = clean(i.secretKey);
  if ((apiKey && !KEY_RE.test(apiKey)) || (secretKey && !KEY_RE.test(secretKey))) return { ok: false, error: "invalid_keys" };
  const cur = (await pool.query("SELECT api_key_enc, secret_key_enc FROM shop_courier_config WHERE id = 1")).rows[0] ?? { api_key_enc: "", secret_key_enc: "" };
  const apiEnc = apiKey ? encryptSecret(apiKey, masterKey) : cur.api_key_enc, secEnc = secretKey ? encryptSecret(secretKey, masterKey) : cur.secret_key_enc;
  const enabled = i.enabled === true || i.enabled === "on" || i.enabled === "1";
  if (enabled && mode === "live" && (!apiEnc || !secEnc)) return { ok: false, error: "not_configured" };
  await pool.query(
    `INSERT INTO shop_courier_config (id, steadfast_enabled, mode, api_key_enc, secret_key_enc) VALUES (1,$1,$2,$3,$4)
     ON CONFLICT (id) DO UPDATE SET steadfast_enabled = $1, mode = $2, api_key_enc = $3, secret_key_enc = $4, updated_at = now()`, [enabled, mode, apiEnc, secEnc]);
  return { ok: true };
}

interface Creds { apiKey: string; secretKey: string }
async function loadCreds(pool: Pool, masterKey: string): Promise<Creds | null> {
  const r = (await pool.query("SELECT api_key_enc, secret_key_enc FROM shop_courier_config WHERE id = 1")).rows[0];
  if (!r || !r.api_key_enc || !r.secret_key_enc) return null;
  try { return { apiKey: decryptSecret(r.api_key_enc, masterKey), secretKey: decryptSecret(r.secret_key_enc, masterKey) }; } catch { return null; }
}

// ---------- talking to Steadfast (server only) ----------
class CourierFailure extends Error {}
async function call(deps: CourierDeps, creds: Creds, method: "GET" | "POST", path: string, body?: unknown): Promise<Record<string, unknown>> {
  const f: FetchLike = deps.fetch ?? ((url, init) => fetch(url, init) as Promise<FetchResponse>);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), deps.timeoutMs ?? 15_000);
  try {
    const res = await f(`${STEADFAST_BASE}${path}`, { method, headers: { "Api-Key": creds.apiKey, "Secret-Key": creds.secretKey, "Content-Type": "application/json", Accept: "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: ctl.signal });
    let data: unknown = null;
    try { data = await res.json(); } catch { /* not JSON */ }
    const obj = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
    if (res.status === 401 || res.status === 403) throw new CourierFailure("Steadfast refused the keys. Check the API key and secret key.");
    if (res.status < 200 || res.status >= 300) {
      // Steadfast explains errors in "message" (a short text) or "errors"; only a short, plain message is kept.
      const m = typeof obj.message === "string" ? obj.message : `Steadfast answered with error ${res.status}.`;
      throw new CourierFailure(m.slice(0, 200));
    }
    return obj;
  } catch (e) {
    if (e instanceof CourierFailure) throw e;
    throw new CourierFailure((e as { name?: string }).name === "AbortError" ? "Steadfast did not answer in time. Try again in a minute." : "Could not reach Steadfast. Try again in a minute.");
  } finally { clearTimeout(timer); }
}

const failMsg = (e: unknown) => (e instanceof CourierFailure ? e.message : "Courier request failed.");

/** Creates the parcel at Steadfast and records the consignment on the order. Safe against double clicks: only one request can claim an order. */
export async function sendToCourier(pool: Pool, ent: Entitlements, masterKey: string, orderId: string, actor: string, deps: CourierDeps = {}): Promise<{ ok: true; message: string } | { ok: false; error: CourierError; message?: string }> {
  if (!ent.shop.courier) return { ok: false, error: "not_in_package" };
  if (!UUID.test(orderId)) return { ok: false, error: "not_found" };
  const cfg = await getCourierSettings(pool);
  if (!cfg.enabled) return { ok: false, error: "not_configured" };
  const creds = cfg.mode === "live" ? await loadCreds(pool, masterKey) : null;
  if (cfg.mode === "live" && !creds) return { ok: false, error: "not_configured" };

  // Claim the order. Only a parcel not yet sent, on an open order, can be claimed; a second click finds nothing to claim.
  const claimed = (await pool.query(
    `UPDATE shop_orders SET courier_sent_at = now(), courier_message = 'Sending...' WHERE id = $1 AND courier_sent_at IS NULL AND courier_consignment_id = '' AND status IN ('new','confirmed','processing') RETURNING *`, [orderId])).rows[0];
  if (!claimed) {
    const ex = (await pool.query("SELECT courier_consignment_id, status FROM shop_orders WHERE id = $1", [orderId])).rows[0];
    if (!ex) return { ok: false, error: "not_found" };
    return { ok: false, error: ex.courier_consignment_id || ex.status === "shipped" ? "already_sent" : "not_sendable" };
  }
  const release = async (msg: string) => { await pool.query("UPDATE shop_orders SET courier_sent_at = NULL, courier_message = $2 WHERE id = $1", [orderId, msg.slice(0, 200)]); };

  const parcel = buildParcel(claimed);
  if (!parcel.ok) { await release("The phone number is not a valid Bangladesh mobile number."); return { ok: false, error: "invalid_phone" }; }

  let consignmentId: string, code: string, status: string, message: string;
  if (cfg.mode === "test") {
    consignmentId = `TEST-${randomBytes(4).toString("hex").toUpperCase()}`; code = `TEST${randomBytes(4).toString("hex").toUpperCase()}`; status = "in_review";
    message = "Test mode: nothing was sent to Steadfast.";
  } else {
    try {
      const res = await call(deps, creds!, "POST", "/create_order", parcel.payload);
      const c = res.consignment && typeof res.consignment === "object" ? (res.consignment as Record<string, unknown>) : null;
      const cid = c?.consignment_id;
      if (!c || (typeof cid !== "number" && typeof cid !== "string") || String(cid) === "") throw new CourierFailure(typeof res.message === "string" ? res.message.slice(0, 200) : "Steadfast did not create the parcel.");
      consignmentId = String(cid).slice(0, 40); code = clean(c.tracking_code).slice(0, 60); status = clean(c.status).toLowerCase().slice(0, 60) || "in_review";
      message = "Sent to Steadfast.";
    } catch (e) { await release(failMsg(e)); return { ok: false, error: "courier_failed", message: failMsg(e) }; }
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `UPDATE shop_orders SET courier = 'Steadfast', tracking_code = $2, courier_consignment_id = $3, courier_status = $4, courier_message = $5, courier_checked_at = now(), updated_at = now() WHERE id = $1`,
      [orderId, code, consignmentId, status, message]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    // The parcel exists at Steadfast but could not be recorded: keep the claim so nobody sends it twice, and say what happened.
    await pool.query("UPDATE shop_orders SET courier_message = $2 WHERE id = $1", [orderId, `Sent to Steadfast (consignment ${consignmentId}) but not saved. Note this number.`]);
    throw e;
  } finally { client.release(); }
  // Moving the order to "shipped" is a normal status change, so it appears in the history with who did it.
  await setOrderStatus(pool, ent, orderId, "shipped", actor);
  return { ok: true, message };
}

/** Asks Steadfast where the parcel is and updates the order (delivered, or cancelled which puts the stock back). */
export async function refreshCourierStatus(pool: Pool, ent: Entitlements, masterKey: string, orderId: string, actor: string, deps: CourierDeps = {}): Promise<{ ok: true; status: string; label: string } | { ok: false; error: CourierError; message?: string }> {
  if (!ent.shop.courier) return { ok: false, error: "not_in_package" };
  if (!UUID.test(orderId)) return { ok: false, error: "not_found" };
  const o = (await pool.query("SELECT courier_consignment_id, courier_status, status FROM shop_orders WHERE id = $1", [orderId])).rows[0];
  if (!o) return { ok: false, error: "not_found" };
  if (!o.courier_consignment_id) return { ok: false, error: "not_sent" };
  const cfg = await getCourierSettings(pool);
  let status: string = o.courier_status;
  if (cfg.mode === "live" && !o.courier_consignment_id.startsWith("TEST-")) {
    const creds = await loadCreds(pool, masterKey);
    if (!creds) return { ok: false, error: "not_configured" };
    try {
      const res = await call(deps, creds, "GET", `/status_by_cid/${encodeURIComponent(o.courier_consignment_id)}`);
      const s = clean(res.delivery_status).toLowerCase();
      if (!s) throw new CourierFailure("Steadfast did not return a status.");
      status = s.slice(0, 60);
    } catch (e) { return { ok: false, error: "courier_failed", message: failMsg(e) }; }
  }
  await pool.query("UPDATE shop_orders SET courier_status = $2, courier_checked_at = now(), courier_message = '' WHERE id = $1", [orderId, status]);
  const m = mapSteadfastStatus(status);
  if (m.order && o.status !== "cancelled" && o.status !== m.order) await setOrderStatus(pool, ent, orderId, m.order, `${actor} (Steadfast)`);
  return { ok: true, status, label: m.label };
}

/** Checks every parcel that is still on its way, up to `limit`. Returns how many changed or failed. */
export async function refreshOpenParcels(pool: Pool, ent: Entitlements, masterKey: string, actor: string, deps: CourierDeps = {}, limit = 40): Promise<{ checked: number; failed: number }> {
  if (!ent.shop.courier) return { checked: 0, failed: 0 };
  const rows = (await pool.query(
    "SELECT id FROM shop_orders WHERE courier_consignment_id <> '' AND status IN ('shipped','processing','confirmed') ORDER BY courier_checked_at NULLS FIRST LIMIT $1", [Math.min(limit, 100)])).rows;
  let failed = 0;
  for (const r of rows) { const x = await refreshCourierStatus(pool, ent, masterKey, r.id, actor, deps); if (!x.ok) failed++; }
  return { checked: rows.length, failed };
}

/** The money Steadfast owes the store. Live mode only. */
export async function courierBalance(pool: Pool, ent: Entitlements, masterKey: string, deps: CourierDeps = {}): Promise<{ ok: true; balance: number } | { ok: false; error: CourierError; message?: string }> {
  if (!ent.shop.courier) return { ok: false, error: "not_in_package" };
  const creds = await loadCreds(pool, masterKey);
  if (!creds) return { ok: false, error: "not_configured" };
  try {
    const res = await call(deps, creds, "GET", "/get_balance");
    const b = Number(res.current_balance);
    if (!Number.isFinite(b)) throw new CourierFailure("Steadfast did not return a balance.");
    return { ok: true, balance: b };
  } catch (e) { return { ok: false, error: "courier_failed", message: failMsg(e) }; }
}
