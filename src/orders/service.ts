import type { Pool } from "pg";
import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { normalizeHostname } from "../tenancy/hostname";
import { TEMPLATES } from "../config/templates";
import { CLOSED, EXPECTED_PRODUCTS, FEATURE_WISHES, ORDER_STATUSES, PREFERRED_CONTACT, STATUS_GROUPS, STATUS_LABEL, STATUS_PUBLIC_TEXT, isGroup, isStatus, type OrderStatus, type StatusGroup } from "./statuses";

export const PAYMENT_METHODS = ["bkash", "nagad", "rocket", "bank", "cash"] as const;
export const PAYMENT_LABELS: Record<(typeof PAYMENT_METHODS)[number], string> = { bkash: "bKash", nagad: "Nagad", rocket: "Rocket", bank: "Bank transfer", cash: "Cash (in person)" };
export { ORDER_STATUSES, type OrderStatus } from "./statuses";
export type OrderError = "invalid_package" | "invalid_business" | "invalid_name" | "invalid_phone" | "invalid_whatsapp" | "invalid_email" | "invalid_domain" | "invalid_message" | "invalid_payment" | "invalid_category" | "invalid_template" | "invalid_features" | "invalid_products" | "invalid_contact_pref" | "rate_limited";

const MAX_PER_CONTACT_PER_DAY = 3;
const MAX_PER_HOUR = 60;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const clean = (v: unknown) => String(v ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim();

export interface PurchaseInput {
  packageTier: unknown; businessName: unknown; contactName: unknown; phone: unknown; whatsapp?: unknown; email?: unknown; desiredHostname?: unknown; message?: unknown; paymentMethod?: unknown;
  businessCategory?: unknown; templateKey?: unknown; expectedProducts?: unknown; requiredFeatures?: unknown; needsCustomDomain?: unknown; preferredContact?: unknown;
  /** Hidden trap field: real visitors leave it empty. */ website?: unknown; customerId?: unknown;
}
export interface PurchaseRow {
  id: string; order_number: number; package_tier: number; business_name: string; contact_name: string; phone: string; whatsapp: string | null; email: string | null; desired_hostname: string | null;
  message: string; payment_method: string; status: OrderStatus; tenant_id: string | null; handled_by: string | null; handled_at: Date | null; created_at: Date; updated_at: Date;
  business_category: string; template_key: string | null; expected_products: string; required_features: string[]; needs_custom_domain: boolean; preferred_contact: string;
}
/** The order number customers and the admin both use, for example ORD-1001. */
export const publicOrderId = (n: number) => `ORD-${n}`;
export const parseOrderId = (v: unknown): number | null => { const m = /^(?:ORD-?)?(\d{3,9})$/i.exec(clean(v)); return m ? Number(m[1]) : null; };
/** Kept for older callers: the short form of the same number. */
export const orderRef = (idOrNumber: string | number) => (typeof idOrNumber === "number" ? publicOrderId(idOrNumber) : idOrNumber.slice(0, 8).toUpperCase());

const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const newCode = () => Array.from({ length: 8 }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join("");
const hashCode = (secret: string, orderNumber: number, code: string) => createHmac("sha256", secret).update(`order:${orderNumber}:${code.toUpperCase().replace(/[^A-Z0-9]/g, "")}`).digest("hex");
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const log = (control: Pool, actor: string, action: string, detail: object) => control.query("INSERT INTO audit_log (actor, action, detail) VALUES ($1,$2,$3)", [actor, action, JSON.stringify(detail)]);

export async function createPurchaseRequest(control: Pool, input: PurchaseInput, secret = ""): Promise<{ ok: true; id: string | null; orderNumber?: number; code?: string } | { ok: false; error: OrderError }> {
  if (clean(input.website) !== "") return { ok: true, id: null }; // a robot filled the trap field: pretend success, store nothing
  const tier = Number(input.packageTier);
  if (!Number.isInteger(tier) || tier < 1 || tier > 5) return { ok: false, error: "invalid_package" };
  const business = clean(input.businessName), name = clean(input.contactName);
  if (business.length < 2 || business.length > 80 || /[<>]/.test(business)) return { ok: false, error: "invalid_business" };
  if (name.length < 2 || name.length > 80 || /[<>]/.test(name)) return { ok: false, error: "invalid_name" };
  const phone = clean(input.phone).replace(/[\s-]/g, "");
  if (!/^\+?[0-9]{7,15}$/.test(phone)) return { ok: false, error: "invalid_phone" };
  const waRaw = clean(input.whatsapp).replace(/[\s+-]/g, "");
  if (waRaw && !/^[0-9]{6,15}$/.test(waRaw)) return { ok: false, error: "invalid_whatsapp" };
  const email = clean(input.email).toLowerCase();
  if (email && (email.length > 254 || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/.test(email))) return { ok: false, error: "invalid_email" };
  const hostRaw = clean(input.desiredHostname).replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  const host = hostRaw ? normalizeHostname(hostRaw) : null;
  if (hostRaw && !host) return { ok: false, error: "invalid_domain" };
  const message = clean(input.message);
  if (message.length > 1500) return { ok: false, error: "invalid_message" };
  const payment = clean(input.paymentMethod) || "bkash";
  if (!(PAYMENT_METHODS as readonly string[]).includes(payment)) return { ok: false, error: "invalid_payment" };
  const category = clean(input.businessCategory);
  if (category.length > 60 || /[<>]/.test(category)) return { ok: false, error: "invalid_category" };
  const tpl = clean(input.templateKey);
  if (tpl && !Object.prototype.hasOwnProperty.call(TEMPLATES, tpl)) return { ok: false, error: "invalid_template" };
  const products = clean(input.expectedProducts);
  if (!(EXPECTED_PRODUCTS as readonly string[]).includes(products)) return { ok: false, error: "invalid_products" };
  const wishes = (Array.isArray(input.requiredFeatures) ? input.requiredFeatures : []).map(clean);
  if (wishes.some((f) => !Object.prototype.hasOwnProperty.call(FEATURE_WISHES, f)) || wishes.length > 12) return { ok: false, error: "invalid_features" };
  const pref = clean(input.preferredContact) || "whatsapp";
  if (!(PREFERRED_CONTACT as readonly string[]).includes(pref)) return { ok: false, error: "invalid_contact_pref" };
  if (!(await control.query("SELECT 1 FROM packages WHERE tier = $1", [tier])).rowCount) return { ok: false, error: "invalid_package" };

  const sameContact = (await control.query(
    `SELECT count(*)::int AS n FROM purchase_requests WHERE created_at > now() - interval '1 day' AND (phone = $1 OR ($2::text <> '' AND lower(email) = $2))`, [phone, email])).rows[0].n as number;
  const hour = (await control.query("SELECT count(*)::int AS n FROM purchase_requests WHERE created_at > now() - interval '1 hour'")).rows[0].n as number;
  if (sameContact >= MAX_PER_CONTACT_PER_DAY || hour >= MAX_PER_HOUR) return { ok: false, error: "rate_limited" };

  const code = newCode();
  const client = await control.connect();
  try {
    await client.query("BEGIN");
    const r = await client.query(
      `INSERT INTO purchase_requests (package_tier, business_name, contact_name, phone, whatsapp, email, desired_hostname, message, payment_method, business_category, template_key, expected_products, required_features, needs_custom_domain, preferred_contact, customer_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id, order_number`,
      [tier, business, name, phone, waRaw || null, email || null, host, message, payment, category, tpl || null, products, [...new Set(wishes)], input.needsCustomDomain === true || input.needsCustomDomain === "on" || Boolean(host), pref, input.customerId ?? null]);
    const { id, order_number } = r.rows[0];
    await client.query("UPDATE purchase_requests SET verify_hash = $2 WHERE id = $1", [id, hashCode(secret, order_number, code)]);
    await client.query("INSERT INTO order_status_history (order_id, from_status, to_status, note, actor) VALUES ($1, NULL, 'new', 'Order request submitted', 'customer')", [id]);
    await client.query("INSERT INTO audit_log (actor, action, detail) VALUES ('public','purchase.requested',$1)", [JSON.stringify({ id, orderNumber: order_number, tier })]);
    await client.query("COMMIT");
    return { ok: true, id, orderNumber: order_number, code };
  } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
}

const COLS = "p.*";
export async function getPurchaseRequest(control: Pool, id: string): Promise<PurchaseRow | null> {
  if (!UUID.test(id)) return null;
  return (await control.query(`SELECT ${COLS} FROM purchase_requests p WHERE p.id = $1`, [id])).rows[0] ?? null;
}
export async function countNewPurchases(control: Pool): Promise<number> {
  return (await control.query("SELECT count(*)::int AS n FROM purchase_requests WHERE status = 'new'")).rows[0].n as number;
}

// ---------- the admin's list, filters and numbers ----------
export const SORTS = { newest: "p.created_at DESC", oldest: "p.created_at ASC", updated: "p.updated_at DESC", name: "lower(p.business_name) ASC", status: "p.status ASC, p.created_at DESC" } as const;
export type OrderSort = keyof typeof SORTS;
export async function listOrders(control: Pool, o: { status?: unknown; group?: unknown; q?: unknown; sort?: unknown; page?: unknown } = {}): Promise<{ rows: PurchaseRow[]; total: number; page: number; pages: number }> {
  const where: string[] = [], params: unknown[] = [];
  if (isStatus(o.status)) { params.push(o.status); where.push(`p.status = $${params.length}`); }
  else if (isGroup(o.group)) { params.push(STATUS_GROUPS[o.group as StatusGroup]); where.push(`p.status = ANY($${params.length}::text[])`); }
  const q = clean(o.q).slice(0, 60);
  if (q) {
    const num = parseOrderId(q);
    params.push(`%${q.replace(/[\\%_]/g, (m) => "\\" + m)}%`);
    const like = `$${params.length}`;
    where.push(`(${num ? `p.order_number = ${num} OR ` : ""}p.business_name ILIKE ${like} OR p.contact_name ILIKE ${like} OR p.phone ILIKE ${like} OR p.email ILIKE ${like} OR p.business_category ILIKE ${like})`);
  }
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = (await control.query(`SELECT count(*)::int AS n FROM purchase_requests p ${w}`, params)).rows[0].n as number;
  const pages = Math.max(1, Math.ceil(total / 25)), page = Math.min(pages, Math.max(1, Number(o.page) || 1));
  const order = Object.prototype.hasOwnProperty.call(SORTS, String(o.sort)) ? SORTS[o.sort as OrderSort] : SORTS.newest;
  const rows = await control.query(`SELECT ${COLS} FROM purchase_requests p ${w} ORDER BY ${order} LIMIT 25 OFFSET ${(page - 1) * 25}`, params);
  return { rows: rows.rows, total, page, pages };
}
export async function orderStats(control: Pool): Promise<Record<StatusGroup | "total", number>> {
  const r = (await control.query("SELECT status, count(*)::int AS n FROM purchase_requests GROUP BY status")).rows as { status: OrderStatus; n: number }[];
  const out = { total: 0, new: 0, pending: 0, approved: 0, development: 0, completed: 0, cancelled: 0 } as Record<StatusGroup | "total", number>;
  for (const row of r) { out.total += row.n; for (const [g, list] of Object.entries(STATUS_GROUPS)) if (list.includes(row.status)) out[g as StatusGroup] += row.n; }
  return out;
}

// ---------- status changes, history and private notes ----------
export type ChangeError = "not_found" | "invalid_status" | "same_status" | "invalid_note";
/** The admin moves an order to any status. Every change is written to the history with who made it and an optional note. */
export async function changeStatus(control: Pool, id: string, status: unknown, actor: string, noteRaw: unknown = ""): Promise<{ ok: true } | { ok: false; error: ChangeError }> {
  if (!UUID.test(id)) return { ok: false, error: "not_found" };
  if (!isStatus(status)) return { ok: false, error: "invalid_status" };
  const note = clean(noteRaw);
  if (note.length > 500) return { ok: false, error: "invalid_note" };
  const client = await control.connect();
  try {
    await client.query("BEGIN");
    const cur = (await client.query("SELECT status FROM purchase_requests WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!cur) { await client.query("ROLLBACK"); return { ok: false, error: "not_found" }; }
    if (cur.status === status) { await client.query("ROLLBACK"); return { ok: false, error: "same_status" }; }
    await client.query("UPDATE purchase_requests SET status = $2, handled_by = $3, handled_at = now(), updated_at = now() WHERE id = $1", [id, status, actor]);
    await client.query("INSERT INTO order_status_history (order_id, from_status, to_status, note, actor) VALUES ($1,$2,$3,$4,$5)", [id, cur.status, status, note, actor]);
    await client.query("INSERT INTO audit_log (actor, action, detail) VALUES ($1,'purchase.status',$2)", [actor, JSON.stringify({ id, from: cur.status, to: status })]);
    await client.query("COMMIT");
    return { ok: true };
  } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
}
/** Older callers: returns true when the status changed. */
export async function setPurchaseStatus(control: Pool, id: string, status: unknown, actor: string, note?: unknown): Promise<boolean> {
  return (await changeStatus(control, id, status, actor, note)).ok;
}
export async function addOrderNote(control: Pool, id: string, bodyRaw: unknown, actor: string): Promise<{ ok: true } | { ok: false; error: "not_found" | "invalid_note" }> {
  const body = clean(bodyRaw);
  if (body.length < 1 || body.length > 1500) return { ok: false, error: "invalid_note" };
  if (!UUID.test(id) || !(await control.query("SELECT 1 FROM purchase_requests WHERE id = $1", [id])).rowCount) return { ok: false, error: "not_found" };
  await control.query("INSERT INTO order_notes (order_id, body, actor) VALUES ($1,$2,$3)", [id, body, actor]);
  await control.query("UPDATE purchase_requests SET updated_at = now() WHERE id = $1", [id]);
  return { ok: true };
}
export async function getOrderDetail(control: Pool, id: string) {
  const order = await getPurchaseRequest(control, id);
  if (!order) return null;
  const history = (await control.query("SELECT from_status, to_status, note, actor, created_at FROM order_status_history WHERE order_id = $1 ORDER BY created_at, id", [id])).rows as { from_status: OrderStatus | null; to_status: OrderStatus; note: string; actor: string; created_at: Date }[];
  const notes = (await control.query("SELECT body, actor, created_at FROM order_notes WHERE order_id = $1 ORDER BY created_at DESC", [id])).rows as { body: string; actor: string; created_at: Date }[];
  return { order, history, notes };
}
/** Makes a new tracking code (the old one stops working) for a customer who lost theirs. The code is shown to the admin once. */
export async function resetTrackingCode(control: Pool, secret: string, id: string, actor: string): Promise<{ ok: true; code: string } | { ok: false }> {
  const o = await getPurchaseRequest(control, id);
  if (!o) return { ok: false };
  const code = newCode();
  await control.query("UPDATE purchase_requests SET verify_hash = $2, updated_at = now() WHERE id = $1", [id, hashCode(secret, o.order_number, code)]);
  await log(control, actor, "purchase.code_reset", { id, orderNumber: o.order_number });
  return { ok: true, code };
}
/** A store linked to an order moves the order to "In development" unless it is already further along or closed. */
export async function linkPurchaseToClient(control: Pool, id: string, tenantId: string, actor: string): Promise<boolean> {
  const o = await getPurchaseRequest(control, id);
  if (!o || o.tenant_id) return false;
  await control.query("UPDATE purchase_requests SET tenant_id = $2, updated_at = now() WHERE id = $1", [id, tenantId]);
  await control.query("UPDATE tenants SET owner_customer_id = (SELECT customer_id FROM purchase_requests WHERE id=$1) WHERE id=$2 AND owner_customer_id IS NULL AND EXISTS (SELECT 1 FROM purchase_requests WHERE id=$1 AND customer_id IS NOT NULL)", [id, tenantId]);
  await log(control, actor, "purchase.client_created", { id, tenantId });
  if (!CLOSED.includes(o.status) && !["in_development", "testing", "ready_for_handover"].includes(o.status)) await changeStatus(control, id, "in_development", actor, "Store created from this order");
  return true;
}

// ---------- public tracking ----------
export interface TrackView { publicId: string; status: OrderStatus; statusLabel: string; statusText: string; createdAt: Date; updatedAt: Date; packageTier: number; templateKey: string | null; history: { label: string; at: Date }[] }
const MAX_FAILS_PER_IP = 8, MAX_FAILS_PER_ORDER = 6;
/**
 * The customer proves they own the order with the order number AND the secret code shown when they ordered.
 * Wrong guesses are counted per address and per order. The reply never says which of the two was wrong, and never includes notes, phone numbers or emails.
 */
export async function trackOrder(control: Pool, secret: string, input: { orderId: unknown; code: unknown; ip: unknown }): Promise<{ ok: true; view: TrackView } | { ok: false; error: "not_found" | "rate_limited" }> {
  const number = parseOrderId(input.orderId), ip = clean(input.ip).slice(0, 64) || "unknown";
  const code = clean(input.code).toUpperCase().replace(/[^A-Z0-9]/g, "");
  const fails = async (sql: string, v: unknown[]) => (await control.query(sql, v)).rows[0].n as number;
  if ((await fails("SELECT count(*)::int AS n FROM order_track_log WHERE ip = $1 AND NOT ok AND at > now() - interval '1 hour'", [ip])) >= MAX_FAILS_PER_IP) return { ok: false, error: "rate_limited" };
  if (number !== null && (await fails("SELECT count(*)::int AS n FROM order_track_log WHERE order_number = $1 AND NOT ok AND at > now() - interval '1 hour'", [number])) >= MAX_FAILS_PER_ORDER) return { ok: false, error: "rate_limited" };
  const row = number !== null && code.length === 8 ? (await control.query("SELECT id, status, verify_hash, created_at, updated_at, package_tier, template_key FROM purchase_requests WHERE order_number = $1", [number])).rows[0] : undefined;
  const good = Boolean(row?.verify_hash && same(row.verify_hash, hashCode(secret, number!, code)));
  await control.query("INSERT INTO order_track_log (order_number, ip, ok) VALUES ($1,$2,$3)", [number, ip, good]);
  if (!good || !row) return { ok: false, error: "not_found" };
  const hist = (await control.query("SELECT to_status, created_at FROM order_status_history WHERE order_id = $1 ORDER BY created_at, id", [row.id])).rows as { to_status: OrderStatus; created_at: Date }[];
  return { ok: true, view: { publicId: publicOrderId(number!), status: row.status, statusLabel: STATUS_LABEL[row.status as OrderStatus], statusText: STATUS_PUBLIC_TEXT[row.status as OrderStatus], createdAt: row.created_at, updatedAt: row.updated_at, packageTier: row.package_tier, templateKey: row.template_key, history: hist.map((h) => ({ label: STATUS_LABEL[h.to_status], at: h.created_at })) } };
}

// ---------- contacting the customer ----------
export const DEFAULT_WHATSAPP_TEMPLATE = "Hello {name}, this is about your order {order_id} ({package}) for {business}.";
/** A WhatsApp link to the customer's own number. The message comes from the admin's template; {name}, {business}, {order_id} and {package} are filled in. */
export function whatsappLink(o: Pick<PurchaseRow, "whatsapp" | "phone" | "contact_name" | "business_name" | "order_number">, packageName: string, template?: string | null): string {
  let n = (o.whatsapp ?? o.phone).replace(/\D/g, "");
  if (n.startsWith("0")) n = "880" + n.slice(1);
  const text = (template || DEFAULT_WHATSAPP_TEMPLATE).replace("{name}", o.contact_name).replace("{business}", o.business_name).replace("{order_id}", publicOrderId(o.order_number)).replace("{package}", packageName);
  return `https://wa.me/${n}?text=${encodeURIComponent(text)}`;
}

/** A short internal name suggested from the business name (lowercase letters, digits, hyphens). */
export function suggestSlug(businessName: string): string {
  const s = businessName.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 38).replace(/-+$/g, "");
  return s.length >= 2 ? s : "";
}
