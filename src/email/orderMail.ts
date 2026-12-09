import "../db/pgTypes";
import type { Pool } from "pg";
import { enqueueEmail } from "./queue";
import { emailConfig } from "./config";
import { isValidEmail } from "./sender";
import { tenantBaseUrl } from "./links";
import type { Locale } from "./types";
import type { OrderPayload } from "./templates";

/**
 * Order emails. Every piece of data is read from the store's OWN database (the pool belongs to that store) and its business name from
 * the control record of the same tenant id, so one store's email can never contain another store's data.
 * A failure here never affects the order: callers wrap these in try/catch, and an email problem leaves the order exactly as it was.
 */
export interface NotificationSettings { newOrderEmail: boolean; statusEmails: boolean; shipmentEmails: boolean; notifyAddress: string | null; replyToAddress: string | null; contactPhone: string | null; language: Locale }
const DEFAULTS: NotificationSettings = { newOrderEmail: true, statusEmails: true, shipmentEmails: true, notifyAddress: null, replyToAddress: null, contactPhone: null, language: "en" };

export async function getNotificationSettings(pool: Pool): Promise<NotificationSettings> {
  const r = (await pool.query("SELECT * FROM notification_settings WHERE id = 1").catch(() => ({ rows: [] }))).rows[0];
  return r ? { newOrderEmail: r.new_order_email, statusEmails: r.status_emails, shipmentEmails: r.shipment_emails, notifyAddress: r.notify_address, replyToAddress: r.reply_to_address, contactPhone: r.contact_phone, language: r.language } : { ...DEFAULTS };
}
export async function saveNotificationSettings(pool: Pool, input: Partial<{ newOrderEmail: boolean; statusEmails: boolean; shipmentEmails: boolean; notifyAddress: string; replyToAddress: string; contactPhone: string; language: string }>, actor: string): Promise<{ ok: true } | { ok: false; error: "invalid_email" | "invalid_phone" | "invalid_language" }> {
  const cur = await getNotificationSettings(pool);
  const addr = (v: string | undefined, d: string | null) => (v === undefined ? d : v.trim() === "" ? null : v.trim().toLowerCase());
  const notify = addr(input.notifyAddress, cur.notifyAddress), reply = addr(input.replyToAddress, cur.replyToAddress);
  if ((notify && !isValidEmail(notify)) || (reply && !isValidEmail(reply))) return { ok: false, error: "invalid_email" };
  const phone = input.contactPhone === undefined ? cur.contactPhone : input.contactPhone.trim() || null;
  if (phone && !/^[0-9+()\-\s]{5,24}$/.test(phone)) return { ok: false, error: "invalid_phone" };
  const lang = input.language ?? cur.language;
  if (lang !== "en" && lang !== "bn") return { ok: false, error: "invalid_language" };
  await pool.query(
    `INSERT INTO notification_settings (id, new_order_email, status_emails, shipment_emails, notify_address, reply_to_address, contact_phone, language, updated_at, updated_by)
     VALUES (1,$1,$2,$3,$4,$5,$6,$7,now(),$8)
     ON CONFLICT (id) DO UPDATE SET new_order_email=$1, status_emails=$2, shipment_emails=$3, notify_address=$4, reply_to_address=$5, contact_phone=$6, language=$7, updated_at=now(), updated_by=$8`,
    [input.newOrderEmail ?? cur.newOrderEmail, input.statusEmails ?? cur.statusEmails, input.shipmentEmails ?? cur.shipmentEmails, notify, reply, phone, lang, actor]);
  return { ok: true };
}

export async function storeOwnerEmail(pool: Pool): Promise<string | null> {
  return (await pool.query("SELECT email FROM staff_users WHERE is_active ORDER BY created_at LIMIT 1")).rows[0]?.email ?? null;
}

async function load(control: Pool, pool: Pool, tenantId: string, orderId: string) {
  const o = (await pool.query("SELECT * FROM shop_orders WHERE id = $1", [orderId])).rows[0];
  if (!o) return null;
  const t = (await control.query("SELECT business_name FROM tenants WHERE id = $1", [tenantId])).rows[0];
  if (!t) return null;
  const base = await tenantBaseUrl(control, tenantId);
  const s = await getNotificationSettings(pool);
  const store: OrderPayload["store"] = { name: t.business_name, url: base, contactEmail: s.replyToAddress, contactPhone: s.contactPhone };
  const trackUrl = base ? `${base}/order/${o.public_token}` : undefined;
  return { o, s, store, trackUrl, base };
}

export async function notifyOrderPlaced(control: Pool, pool: Pool, tenantId: string, orderId: string): Promise<void> {
  const d = await load(control, pool, tenantId, orderId);
  if (!d) return;
  const { o, s, store, trackUrl, base } = d;
  const items = (await pool.query("SELECT name, variant_label, qty, line_total_bdt FROM shop_order_items WHERE order_id = $1 ORDER BY name LIMIT 30", [orderId])).rows;
  const customer = o.email ? String(o.email).trim().toLowerCase() : null;
  const common = { number: o.number, totalBdt: Number(o.total_bdt), paymentMethod: o.payment_method };
  if (customer) {
    const payload: OrderPayload & { replyTo?: string | null } = {
      store, trackUrl, replyTo: s.replyToAddress,
      order: { ...common, items: items.map((i) => ({ name: i.name, variant: i.variant_label || undefined, qty: i.qty, lineTotalBdt: Number(i.line_total_bdt) })),
        subtotalBdt: Number(o.subtotal_bdt), deliveryBdt: Number(o.delivery_fee_bdt), discountBdt: Number(o.discount_bdt), paymentStatus: o.payment_status, status: o.status,
        address: [o.address, o.area, o.upazila, o.district].filter(Boolean).join(", ") },
    };
    // Essential: the customer's confirmation is not controlled by a preference. Throttled so the checkout form cannot be used to spam an address.
    await enqueueEmail(control, { eventKey: `order:${orderId}:confirmation`, tenantId, template: "order_confirmation", locale: s.language, recipient: { email: customer }, payload, throttlePerHour: 5 });
  }
  const owner = s.notifyAddress ?? (await storeOwnerEmail(pool));
  const mpayload: OrderPayload = { store, order: { ...common, customerName: o.customer_name, phone: o.phone, itemCount: items.reduce((n, i) => n + i.qty, 0) }, dashboardUrl: base ? `${base}/dashboard/orders/${orderId}` : undefined };
  const same = !!owner && !!customer && owner.toLowerCase() === customer;
  await enqueueEmail(control, { eventKey: `order:${orderId}:merchant_new_order`, tenantId, template: "merchant_new_order", locale: s.language, recipient: owner ? { email: owner } : { tenantOwner: true }, payload: mpayload,
    skipReason: !s.newOrderEmail ? "store turned off new-order emails" : same ? "same address as the customer's confirmation" : undefined });
}

const STATUS_EMAIL = new Set(["confirmed", "processing", "shipped", "delivered", "cancelled"]);
export async function notifyOrderStatus(control: Pool, pool: Pool, tenantId: string, orderId: string, status: string): Promise<void> {
  if (!STATUS_EMAIL.has(status)) return;
  const d = await load(control, pool, tenantId, orderId);
  if (!d || !d.o.email || !d.s.statusEmails) return;
  const { o, s, store, trackUrl } = d;
  await enqueueEmail(control, { eventKey: `order:${orderId}:status:${status}`, tenantId, template: "order_status_update", locale: s.language, recipient: { email: String(o.email).trim().toLowerCase() },
    payload: { store, trackUrl, replyTo: s.replyToAddress, order: { number: o.number, totalBdt: Number(o.total_bdt), status } } as OrderPayload, throttlePerHour: 8 });
}

/** Only when a real parcel exists: a consignment id AND a courier name. Nothing is guessed. */
export async function notifyShipment(control: Pool, pool: Pool, tenantId: string, orderId: string): Promise<void> {
  const d = await load(control, pool, tenantId, orderId);
  if (!d || !d.o.email || !d.s.shipmentEmails) return;
  const { o, s, store, trackUrl } = d;
  const consignment = String(o.courier_consignment_id ?? "").trim(), courier = String(o.courier ?? "").trim();
  if (!consignment || !courier) return;
  await enqueueEmail(control, { eventKey: `order:${orderId}:shipment:${consignment}`, tenantId, template: "shipment_update", locale: s.language, recipient: { email: String(o.email).trim().toLowerCase() },
    payload: { store, trackUrl, replyTo: s.replyToAddress, order: { number: o.number, totalBdt: Number(o.total_bdt) }, courier: { name: courier, consignmentId: consignment, trackingCode: String(o.tracking_code || "") || undefined } } as OrderPayload, throttlePerHour: 8 });
}

/** Wraps a notification so that, whatever happens, the caller carries on. The reason is kept in the log without any message content. */
export async function safeNotify(fn: () => Promise<void>): Promise<void> {
  try { await fn(); } catch (e) { console.warn("email notification failed (ignored):", (e as Error).message.slice(0, 160)); }
}
void emailConfig;
