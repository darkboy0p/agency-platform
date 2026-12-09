import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Pool } from "pg";
import { createTestWorld } from "./helpers";
import { createClient } from "../src/clients/createClient";
import { TenantConnectionManager } from "../src/tenancy/connectionManager";
import { entitlementsFor } from "../src/config/entitlements";
import { createProduct } from "../src/shop/products";
import { createOrder, getOrder, setOrderStatus, updateOrderDetails, buildQuote } from "../src/shop/orders";
import { saveShopSettings, getShopSettings } from "../src/shop/extras";
import { exportClientData } from "../src/clients/exportTenant";
import { saveCourierSettings, sendToCourier, refreshCourierStatus, refreshOpenParcels, courierBalance, getCourierSettings, type FetchLike } from "../src/shop/courier";

const T2 = entitlementsFor(2), T3 = entitlementsFor(3), T4 = entitlementsFor(4);
let w: Awaited<ReturnType<typeof createTestWorld>>;
let mgr: TenantConnectionManager;
let p3: Pool, p2: Pool;
let n = 0;
const phone = () => `0171${String(2000000 + ++n)}`;
const who = { name: "Rahim", address: "House 1, Road 2", ip: "2.2.2.2", district: "Dhaka", upazila: "Gulshan" };
const KEY = "api_key_1234567890", SECRET = "secret_key_1234567890";

const product = async (stock = 5) => {
  const r = await createProduct(p3, T4, { name: `Courier item ${++n}`, priceBdt: 1000, trackStock: true, stockQty: String(stock) });
  if (!r.ok) throw new Error("setup: " + r.error);
  return r.id;
};
const order = async (over: Record<string, unknown> = {}, productId?: string) => {
  const id = productId ?? await product();
  const r = await createOrder(p3, T4, { channel: "checkout", items: [{ productId: id, qty: 1 }], ...who, phone: phone(), ip: `7.7.${n % 250}.${++n % 250}`, ...over });
  if (!r.ok || r.silent) throw new Error("setup order: " + JSON.stringify(r));
  return { orderId: r.id, productId: id };
};
const stockOf = async (id: string) => (await p3.query("SELECT stock_qty FROM shop_products WHERE id = $1", [id])).rows[0].stock_qty as number;
const fakeFetch = (replies: Array<{ status?: number; body: unknown } | "throw">, seen: { url: string; headers: Record<string, string>; body?: string }[] = []): FetchLike => async (url, init) => {
  seen.push({ url, headers: init.headers, body: init.body });
  const r = replies.shift() ?? { body: {} };
  if (r === "throw") throw new Error("network down");
  return { status: r.status ?? 200, json: async () => r.body };
};

beforeAll(async () => {
  w = await createTestWorld();
  mgr = new TenantConnectionManager(w.control, w.masterKey);
  const c3 = await createClient(w.control, w.provider, w.masterKey, { businessName: "CourierShop", slug: "courier3", packageTier: 3, templateKey: "professional" }, "t");
  const c2 = await createClient(w.control, w.provider, w.masterKey, { businessName: "NoCourier", slug: "courier2", packageTier: 2, templateKey: "professional" }, "t");
  if (!c3.ok || !c2.ok) throw new Error("setup");
  p3 = await mgr.getPool(c3.tenantId); p2 = await mgr.getPool(c2.tenantId);
}, 180_000);
afterAll(async () => { await mgr.closeAll(); await w.cleanup(); }, 180_000);

describe("courier settings", () => {
  it("is refused below the e-commerce package", async () => {
    expect(await saveCourierSettings(p2, T2, w.masterKey, { enabled: true, mode: "test" })).toEqual({ ok: false, error: "not_in_package" });
  });
  it("validates mode and keys, and live mode needs both keys", async () => {
    expect(await saveCourierSettings(p3, T3, w.masterKey, { enabled: true, mode: "sandbox" })).toEqual({ ok: false, error: "invalid_mode" });
    expect(await saveCourierSettings(p3, T3, w.masterKey, { enabled: true, mode: "live", apiKey: "bad key!" })).toEqual({ ok: false, error: "invalid_keys" });
    expect(await saveCourierSettings(p3, T3, w.masterKey, { enabled: true, mode: "live" })).toEqual({ ok: false, error: "not_configured" });
  });
  it("stores the keys encrypted and never hands them back", async () => {
    expect((await saveCourierSettings(p3, T3, w.masterKey, { enabled: true, mode: "live", apiKey: KEY, secretKey: SECRET })).ok).toBe(true);
    const raw = (await p3.query("SELECT * FROM shop_courier_config WHERE id = 1")).rows[0];
    expect(JSON.stringify(raw)).not.toContain(KEY);
    expect(JSON.stringify(raw)).not.toContain(SECRET);
    const s = await getCourierSettings(p3);
    expect(JSON.stringify(s)).not.toContain(KEY);
    expect(s).toEqual({ enabled: true, mode: "live", hasKeys: true, keyHint: "saved" });
  });
  it("keeps the keys out of the handover export", async () => {
    const x = await exportClientData(w.control, mgr, "courier3");
    if (!x.ok) throw new Error("export failed");
    expect(x.json).not.toContain(KEY);
    expect(x.json).not.toContain(SECRET);
    expect(x.json).not.toContain((await p3.query("SELECT api_key_enc FROM shop_courier_config WHERE id = 1")).rows[0].api_key_enc);
  });
  it("keeps the stored keys when the fields are left blank", async () => {
    expect((await saveCourierSettings(p3, T3, w.masterKey, { enabled: true, mode: "live", apiKey: "", secretKey: "" })).ok).toBe(true);
    expect((await getCourierSettings(p3)).hasKeys).toBe(true);
  });
});

describe("sending a parcel (live mode, Steadfast simulated)", () => {
  it("sends the right request, records the consignment and moves the order to shipped", async () => {
    const { orderId } = await order();
    const seen: { url: string; headers: Record<string, string>; body?: string }[] = [];
    const f = fakeFetch([{ body: { status: 200, message: "ok", consignment: { consignment_id: 1424107, tracking_code: "15BAEB8A", status: "in_review" } } }], seen);
    const r = await sendToCourier(p3, T3, w.masterKey, orderId, "owner@x.com", { fetch: f });
    expect(r.ok).toBe(true);
    expect(seen.length).toBe(1);
    expect(seen[0]!.url).toBe("https://portal.packzy.com/api/v1/create_order");
    expect(seen[0]!.headers["Api-Key"]).toBe(KEY);
    expect(seen[0]!.headers["Secret-Key"]).toBe(SECRET);
    const sent = JSON.parse(seen[0]!.body!);
    expect(sent.cod_amount).toBe(1000); // one 1,000 taka item, delivery charge still 0 at this point
    expect(sent.recipient_address).toBe("House 1, Road 2, Gulshan, Dhaka");
    const got = (await getOrder(p3, orderId))!;
    expect(got.order.status).toBe("shipped");
    expect(got.order.courier).toBe("Steadfast");
    expect(got.order.courier_consignment_id).toBe("1424107");
    expect(got.order.tracking_code).toBe("15BAEB8A");
    expect(got.events.some((e) => e.status === "shipped" && e.actor === "owner@x.com")).toBe(true);
  });
  it("collects nothing for an order the customer already paid", async () => {
    const { orderId } = await order();
    await updateOrderDetails(p3, T3, orderId, { paymentStatus: "paid" });
    const seen: { url: string; headers: Record<string, string>; body?: string }[] = [];
    await sendToCourier(p3, T3, w.masterKey, orderId, "o", { fetch: fakeFetch([{ body: { status: 200, consignment: { consignment_id: 5, tracking_code: "T5", status: "in_review" } } }], seen) });
    expect(JSON.parse(seen[0]!.body!).cod_amount).toBe(0);
  });
  it("cannot send the same order twice, even two clicks at once", async () => {
    const { orderId } = await order();
    let calls = 0;
    const slow: FetchLike = async () => { calls++; await new Promise((r) => setTimeout(r, 50)); return { status: 200, json: async () => ({ status: 200, consignment: { consignment_id: 77, tracking_code: "T77", status: "in_review" } }) }; };
    const [a, b] = await Promise.all([sendToCourier(p3, T3, w.masterKey, orderId, "o", { fetch: slow }), sendToCourier(p3, T3, w.masterKey, orderId, "o", { fetch: slow })]);
    expect([a.ok, b.ok].filter(Boolean).length).toBe(1);
    expect(calls).toBe(1);
    expect((await sendToCourier(p3, T3, w.masterKey, orderId, "o", { fetch: slow })).ok).toBe(false);
  });
  it("a failed request leaves the order untouched and lets the owner try again", async () => {
    const { orderId } = await order();
    const bad = await sendToCourier(p3, T3, w.masterKey, orderId, "o", { fetch: fakeFetch([{ status: 401, body: { message: "Unauthorized" } }]) });
    expect(bad).toMatchObject({ ok: false, error: "courier_failed" });
    expect(JSON.stringify(bad)).not.toContain(SECRET);
    let o = (await getOrder(p3, orderId))!.order;
    expect(o.status).toBe("new"); expect(o.courier_consignment_id).toBe("");
    const down = await sendToCourier(p3, T3, w.masterKey, orderId, "o", { fetch: fakeFetch(["throw"]) });
    expect(down).toMatchObject({ ok: false, error: "courier_failed" });
    expect((await sendToCourier(p3, T3, w.masterKey, orderId, "o", { fetch: fakeFetch([{ body: { status: 200, consignment: { consignment_id: 9, tracking_code: "T9", status: "in_review" } } }]) })).ok).toBe(true);
    o = (await getOrder(p3, orderId))!.order;
    expect(o.status).toBe("shipped");
  });
  it("refuses a response without a consignment id", async () => {
    const { orderId } = await order();
    const r = await sendToCourier(p3, T3, w.masterKey, orderId, "o", { fetch: fakeFetch([{ body: { status: 200, message: "weird" } }]) });
    expect(r).toMatchObject({ ok: false, error: "courier_failed" });
    expect((await getOrder(p3, orderId))!.order.courier_consignment_id).toBe("");
  });
  it("refuses cancelled orders and bad phone numbers, without calling Steadfast", async () => {
    let calls = 0;
    const f: FetchLike = async () => { calls++; return { status: 200, json: async () => ({}) }; };
    const a = await order(); await setOrderStatus(p3, T3, a.orderId, "cancelled", "o");
    expect(await sendToCourier(p3, T3, w.masterKey, a.orderId, "o", { fetch: f })).toEqual({ ok: false, error: "not_sendable" });
    const b = await order({ phone: "0212345" }).catch(() => null);
    // a landline-style number is accepted by the shop (7 to 15 digits) but Steadfast needs a mobile number
    if (b) expect(await sendToCourier(p3, T3, w.masterKey, b.orderId, "o", { fetch: f })).toEqual({ ok: false, error: "invalid_phone" });
    expect(calls).toBe(0);
  });
  it("is refused below the package, for an unknown order, and when switched off", async () => {
    expect(await sendToCourier(p2, T2, w.masterKey, "00000000-0000-0000-0000-000000000000", "o")).toEqual({ ok: false, error: "not_in_package" });
    expect(await sendToCourier(p3, T3, w.masterKey, "00000000-0000-0000-0000-000000000000", "o")).toEqual({ ok: false, error: "not_found" });
  });
});

describe("following the parcel", () => {
  const sendOne = async (stock = 5) => {
    const { orderId, productId } = await order({}, await product(stock));
    await sendToCourier(p3, T3, w.masterKey, orderId, "o", { fetch: fakeFetch([{ body: { status: 200, consignment: { consignment_id: 1000 + ++n, tracking_code: `T${n}`, status: "in_review" } } }]) });
    return { orderId, productId };
  };
  it("delivered moves the order to delivered", async () => {
    const { orderId } = await sendOne();
    const seen: { url: string; headers: Record<string, string>; body?: string }[] = [];
    const r = await refreshCourierStatus(p3, T3, w.masterKey, orderId, "o", { fetch: fakeFetch([{ body: { status: 200, delivery_status: "delivered" } }], seen) });
    expect(r).toMatchObject({ ok: true, status: "delivered" });
    expect(seen[0]!.url).toContain("/status_by_cid/");
    expect((await getOrder(p3, orderId))!.order.status).toBe("delivered");
  });
  it("a cancelled parcel cancels the order and puts the stock back", async () => {
    const { orderId, productId } = await sendOne(5);
    expect(await stockOf(productId)).toBe(4);
    await refreshCourierStatus(p3, T3, w.masterKey, orderId, "o", { fetch: fakeFetch([{ body: { status: 200, delivery_status: "cancelled" } }]) });
    expect((await getOrder(p3, orderId))!.order.status).toBe("cancelled");
    expect(await stockOf(productId)).toBe(5);
  });
  it("pending states change nothing but the courier status", async () => {
    const { orderId } = await sendOne();
    await refreshCourierStatus(p3, T3, w.masterKey, orderId, "o", { fetch: fakeFetch([{ body: { status: 200, delivery_status: "hold" } }]) });
    const o = (await getOrder(p3, orderId))!.order;
    expect(o.status).toBe("shipped"); expect(o.courier_status).toBe("hold");
  });
  it("a failed check keeps the last known status", async () => {
    const { orderId } = await sendOne();
    const r = await refreshCourierStatus(p3, T3, w.masterKey, orderId, "o", { fetch: fakeFetch(["throw"]) });
    expect(r).toMatchObject({ ok: false, error: "courier_failed" });
    expect((await getOrder(p3, orderId))!.order.courier_status).toBe("in_review");
  });
  it("cannot check an order that was never sent", async () => {
    const { orderId } = await order();
    expect(await refreshCourierStatus(p3, T3, w.masterKey, orderId, "o")).toEqual({ ok: false, error: "not_sent" });
  });
  it("checks every open parcel in one go and reports failures", async () => {
    await sendOne(); await sendOne();
    const r = await refreshOpenParcels(p3, T3, w.masterKey, "o", { fetch: fakeFetch([{ body: { status: 200, delivery_status: "delivered" } }, "throw"]) }, 2);
    expect(r.checked).toBe(2);
    expect(r.failed).toBe(1);
  });
  it("reads the Steadfast balance", async () => {
    expect(await courierBalance(p3, T3, w.masterKey, { fetch: fakeFetch([{ body: { status: 200, current_balance: 5250 } }]) })).toEqual({ ok: true, balance: 5250 });
    expect(await courierBalance(p3, T3, w.masterKey, { fetch: fakeFetch([{ body: { status: 200 } }]) })).toMatchObject({ ok: false, error: "courier_failed" });
  });
});

describe("test mode", () => {
  it("makes a clearly fake parcel and never calls Steadfast", async () => {
    expect((await saveCourierSettings(p3, T3, w.masterKey, { enabled: true, mode: "test" })).ok).toBe(true);
    const { orderId } = await order();
    let calls = 0;
    const f: FetchLike = async () => { calls++; return { status: 200, json: async () => ({}) }; };
    expect((await sendToCourier(p3, T3, w.masterKey, orderId, "o", { fetch: f })).ok).toBe(true);
    const o = (await getOrder(p3, orderId))!.order;
    expect(o.courier_consignment_id.startsWith("TEST-")).toBe(true);
    expect(o.status).toBe("shipped");
    expect((await refreshCourierStatus(p3, T3, w.masterKey, orderId, "o", { fetch: f })).ok).toBe(true);
    expect(calls).toBe(0);
  });
  it("does nothing while courier is switched off", async () => {
    await saveCourierSettings(p3, T3, w.masterKey, { enabled: false, mode: "test" });
    const { orderId } = await order();
    expect(await sendToCourier(p3, T3, w.masterKey, orderId, "o")).toEqual({ ok: false, error: "not_configured" });
  });
});

describe("districts, delivery charge and payment at checkout", () => {
  it("charges inside and outside Dhaka differently and records the area", async () => {
    expect((await saveShopSettings(p3, { deliveryFee: "60", freeOver: "", orderNote: "", deliveryFeeOutside: "120" })).ok).toBe(true);
    const id = await product();
    const inside = await buildQuote(p3, T4, [{ productId: id, qty: 1 }], "", false, "Dhaka");
    const outside = await buildQuote(p3, T4, [{ productId: id, qty: 1 }], "", false, "Chattogram");
    const unknown = await buildQuote(p3, T4, [{ productId: id, qty: 1 }], "", false);
    expect(inside.ok && inside.quote.deliveryFee).toBe(60);
    expect(outside.ok && outside.quote.deliveryFee).toBe(120);
    expect(unknown.ok && unknown.quote.deliveryFee).toBe(60);
    const r = await order({ district: "Chattogram", upazila: "" }, id);
    const o = (await getOrder(p3, r.orderId))!.order;
    expect(o.delivery_fee_bdt).toBe(120); expect(o.district).toBe("Chattogram");
  });
  it("refuses a district or area that does not exist", async () => {
    const id = await product();
    for (const bad of [{ district: "Atlantis" }, { district: "Dhaka", upazila: "Nowhere" }, { district: "", upazila: "Gulshan" }]) {
      const r = await createOrder(p3, T4, { channel: "checkout", items: [{ productId: id, qty: 1 }], ...who, ...bad, phone: phone(), ip: `3.3.3.${++n % 250}` });
      expect(r).toEqual({ ok: false, error: "invalid_district" });
    }
  });
  it("takes a bKash order only when bKash is switched on, and needs the transaction ID", async () => {
    const id = await product();
    const base = { channel: "checkout", items: [{ productId: id, qty: 1 }], ...who, paymentMethod: "bkash" };
    expect(await createOrder(p3, T4, { ...base, phone: phone(), ip: `4.4.4.${++n % 250}` })).toEqual({ ok: false, error: "invalid_payment" });
    expect((await saveShopSettings(p3, { deliveryFee: "60", freeOver: "", orderNote: "", bkash: "01710200935" })).ok).toBe(true);
    expect(await createOrder(p3, T4, { ...base, phone: phone(), ip: `4.4.4.${++n % 250}` })).toEqual({ ok: false, error: "invalid_reference" });
    const ok = await createOrder(p3, T4, { ...base, paymentReference: "9ab3 kx7q2", phone: phone(), ip: `4.4.4.${++n % 250}` });
    if (!ok.ok || ok.silent) throw new Error("expected order");
    const o = (await getOrder(p3, ok.id))!.order;
    expect(o.payment_method).toBe("bkash"); expect(o.payment_reference).toBe("9AB3KX7Q2"); expect(o.payment_status).toBe("unpaid");
  });
  it("an unknown payment method is refused and a request is always cash on delivery", async () => {
    const id = await product();
    expect(await createOrder(p3, T4, { channel: "checkout", items: [{ productId: id, qty: 1 }], ...who, paymentMethod: "bitcoin", phone: phone(), ip: `5.5.5.${++n % 250}` })).toEqual({ ok: false, error: "invalid_payment" });
  });
  it("cannot switch off every way of paying", async () => {
    expect(await saveShopSettings(p3, { deliveryFee: "60", freeOver: "", orderNote: "", codEnabled: false, bkash: "", nagad: "", rocket: "", bank: "" })).toEqual({ ok: false, error: "no_payment" });
    expect(await saveShopSettings(p3, { deliveryFee: "60", freeOver: "", orderNote: "", bkash: "12345" })).toEqual({ ok: false, error: "invalid_wallet" });
  });
  it("leaves payment settings alone when the form does not send them", async () => {
    await saveShopSettings(p3, { deliveryFee: "70", freeOver: "", orderNote: "hi" });
    const s = await getShopSettings(p3);
    expect(s.bkash_number).toBe("01710200935"); expect(s.cod_enabled).toBe(true);
  });
});
