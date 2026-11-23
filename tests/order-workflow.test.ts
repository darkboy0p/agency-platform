import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createTestWorld } from "./helpers";
import { createPurchaseRequest, changeStatus, addOrderNote, getOrderDetail, listOrders, orderStats, trackOrder, resetTrackingCode, linkPurchaseToClient, whatsappLink, publicOrderId, parseOrderId, getPurchaseRequest } from "../src/orders/service";
import { ORDER_STATUSES, STATUS_GROUPS } from "../src/orders/statuses";
import { createClient } from "../src/clients/createClient";

let w: Awaited<ReturnType<typeof createTestWorld>>;
const SECRET = "test-secret-for-tracking-codes";
let n = 0;
const phone = () => `0171${String(2000000 + ++n)}`;
const base = (o: Record<string, unknown> = {}) => ({ packageTier: 2, businessName: `Biz ${n}`, contactName: "Rahim", phone: phone(), email: `r${n}@example.com`, whatsapp: "", businessCategory: "clothing", templateKey: "ecommerce", expectedProducts: "21-100", requiredFeatures: ["cart", "courier"], needsCustomDomain: true, preferredContact: "phone", message: "Please call after 5pm", paymentMethod: "bkash", ...o });
const make = async (o: Record<string, unknown> = {}) => { const r = await createPurchaseRequest(w.control, base(o), SECRET); if (!r.ok || !r.id) throw new Error("setup " + JSON.stringify(r)); return r as { ok: true; id: string; orderNumber: number; code: string }; };

beforeAll(async () => { w = await createTestWorld(); }, 120_000);
afterAll(async () => { await w.cleanup(); }, 120_000);

describe("order requests", () => {
  it("records the requirements, a numbered order ID, a secret code, and the first history entry", async () => {
    const r = await make();
    expect(publicOrderId(r.orderNumber)).toMatch(/^ORD-\d{4,}$/);
    expect(r.code).toMatch(/^[A-HJKMNP-Z2-9]{8}$/);
    const d = (await getOrderDetail(w.control, r.id))!;
    expect(d.order).toMatchObject({ status: "new", business_category: "clothing", template_key: "ecommerce", expected_products: "21-100", required_features: ["cart", "courier"], needs_custom_domain: true, preferred_contact: "phone" });
    expect(d.history.map((h) => [h.from_status, h.to_status, h.actor])).toEqual([[null, "new", "customer"]]);
    expect((await getPurchaseRequest(w.control, r.id))!.tenant_id).toBeNull(); // an order never creates a store by itself
  });
  it("never stores the tracking code itself", async () => {
    const r = await make();
    const row = (await w.control.query("SELECT verify_hash FROM purchase_requests WHERE id = $1", [r.id])).rows[0];
    expect(row.verify_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify((await w.control.query("SELECT * FROM purchase_requests WHERE id = $1", [r.id])).rows[0])).not.toContain(r.code);
  });
  it("checks the new fields", async () => {
    const err = async (o: Record<string, unknown>) => { const r = await createPurchaseRequest(w.control, base(o), SECRET); return r.ok ? "ok" : r.error; };
    expect(await err({ templateKey: "__proto__" })).toBe("invalid_template");
    expect(await err({ templateKey: "nope" })).toBe("invalid_template");
    expect(await err({ expectedProducts: "a million" })).toBe("invalid_products");
    expect(await err({ requiredFeatures: ["teleport"] })).toBe("invalid_features");
    expect(await err({ preferredContact: "pigeon" })).toBe("invalid_contact_pref");
    expect(await err({ businessCategory: "<b>x</b>" })).toBe("invalid_category");
    expect(await err({ message: "x".repeat(1501) })).toBe("invalid_message");
    expect(await err({ templateKey: "", expectedProducts: "", requiredFeatures: [] })).toBe("ok");
  });
});

describe("status workflow, history and private notes", () => {
  it("has the 13 statuses in order and groups for the dashboard", () => {
    expect(ORDER_STATUSES).toEqual(["new", "under_review", "contacted", "discussion", "awaiting_payment", "payment_received", "approved", "in_development", "testing", "ready_for_handover", "completed", "rejected", "cancelled"]);
    expect(Object.values(STATUS_GROUPS).flat().sort()).toEqual([...ORDER_STATUSES].sort()); // every status is in exactly one group
  });
  it("lets the admin move an order to any status, records who and why, and refuses nonsense", async () => {
    const r = await make();
    expect(await changeStatus(w.control, r.id, "under_review", "boss@x")).toEqual({ ok: true });
    expect(await changeStatus(w.control, r.id, "awaiting_payment", "boss@x", "Agreed 17,000 by bKash")).toEqual({ ok: true });
    expect(await changeStatus(w.control, r.id, "awaiting_payment", "boss@x")).toEqual({ ok: false, error: "same_status" });
    expect(await changeStatus(w.control, r.id, "teleported", "boss@x")).toEqual({ ok: false, error: "invalid_status" });
    expect(await changeStatus(w.control, r.id, "approved", "boss@x", "x".repeat(501))).toEqual({ ok: false, error: "invalid_note" });
    expect(await changeStatus(w.control, "11111111-1111-4111-8111-111111111111", "approved", "boss@x")).toEqual({ ok: false, error: "not_found" });
    const d = (await getOrderDetail(w.control, r.id))!;
    expect(d.order.status).toBe("awaiting_payment");
    expect(d.history.map((h) => h.to_status)).toEqual(["new", "under_review", "awaiting_payment"]);
    expect(d.history[2]).toMatchObject({ from_status: "under_review", actor: "boss@x", note: "Agreed 17,000 by bKash" });
    expect((await w.control.query("SELECT 1 FROM audit_log WHERE action = 'purchase.status' AND detail->>'id' = $1", [r.id])).rowCount).toBe(2);
  });
  it("keeps private notes private", async () => {
    const r = await make();
    expect(await addOrderNote(w.control, r.id, "Customer is slow to pay. Be firm.", "boss@x")).toEqual({ ok: true });
    expect(await addOrderNote(w.control, r.id, "   ", "boss@x")).toEqual({ ok: false, error: "invalid_note" });
    expect(await addOrderNote(w.control, "11111111-1111-4111-8111-111111111111", "x", "boss@x")).toEqual({ ok: false, error: "not_found" });
    expect((await getOrderDetail(w.control, r.id))!.notes.map((x) => x.body)).toEqual(["Customer is slow to pay. Be firm."]);
    const t = await trackOrder(w.control, SECRET, { orderId: publicOrderId(r.orderNumber), code: r.code, ip: "9.9.9.1" });
    expect(JSON.stringify(t)).not.toContain("slow to pay");
  });
});

describe("secure public tracking", () => {
  it("shows the customer only the status, dates and steps, and none of the private data", async () => {
    const r = await make({ message: "SECRET-MESSAGE-TEXT", contactName: "Secret Person" });
    await changeStatus(w.control, r.id, "contacted", "boss@x", "PRIVATE-HISTORY-NOTE");
    await addOrderNote(w.control, r.id, "PRIVATE-NOTE", "boss@x");
    const t = await trackOrder(w.control, SECRET, { orderId: publicOrderId(r.orderNumber), code: r.code.toLowerCase(), ip: "9.9.9.2" });
    expect(t.ok && t.view).toMatchObject({ publicId: publicOrderId(r.orderNumber), status: "contacted", statusLabel: "Contacted" });
    const text = JSON.stringify(t);
    for (const secret of ["PRIVATE-NOTE", "PRIVATE-HISTORY-NOTE", "SECRET-MESSAGE-TEXT", "Secret Person", "boss@x", "0171", "@example.com", "verify_hash"]) expect(text, secret).not.toContain(secret);
    expect(t.ok && t.view.history.map((h) => h.label)).toEqual(["New", "Contacted"]);
  });
  it("accepts the ID in common forms, and gives one answer for any wrong ID or code", async () => {
    const r = await make();
    for (const id of [publicOrderId(r.orderNumber), String(r.orderNumber), `ord-${r.orderNumber}`]) expect((await trackOrder(w.control, SECRET, { orderId: id, code: r.code, ip: "9.9.9.3" })).ok, id).toBe(true);
    const wrongCode = await trackOrder(w.control, SECRET, { orderId: publicOrderId(r.orderNumber), code: "AAAAAAAA", ip: "9.9.9.4" });
    const wrongId = await trackOrder(w.control, SECRET, { orderId: "ORD-999999", code: r.code, ip: "9.9.9.4" });
    const junk = await trackOrder(w.control, SECRET, { orderId: "'; DROP TABLE purchase_requests; --", code: "x", ip: "9.9.9.4" });
    expect(wrongCode).toEqual({ ok: false, error: "not_found" });
    expect(wrongId).toEqual(wrongCode); expect(junk).toEqual(wrongCode);
    expect(parseOrderId("ORD-1001")).toBe(1001); expect(parseOrderId("1e5")).toBeNull();
  });
  it("slows down guessing, per address and per order, and other orders are unaffected", async () => {
    const r = await make();
    for (let i = 0; i < 8; i++) await trackOrder(w.control, SECRET, { orderId: publicOrderId(r.orderNumber), code: "ZZZZZZZZ", ip: "7.7.7.7" });
    expect(await trackOrder(w.control, SECRET, { orderId: publicOrderId(r.orderNumber), code: r.code, ip: "7.7.7.7" })).toEqual({ ok: false, error: "rate_limited" }); // that address is blocked, even with the right code
    const o2 = await make();
    for (let i = 0; i < 6; i++) await trackOrder(w.control, SECRET, { orderId: publicOrderId(o2.orderNumber), code: "ZZZZZZZZ", ip: `6.6.6.${i}` });
    expect(await trackOrder(w.control, SECRET, { orderId: publicOrderId(o2.orderNumber), code: o2.code, ip: "6.6.6.99" })).toEqual({ ok: false, error: "rate_limited" }); // many addresses guessing one order
    expect(await trackOrder(w.control, SECRET, { orderId: publicOrderId(r.orderNumber), code: r.code, ip: "5.5.5.5" })).toEqual({ ok: false, error: "rate_limited" }); // a heavily guessed order is locked for an hour; the admin can issue a new code
    const calm = await make();
    expect((await trackOrder(w.control, SECRET, { orderId: publicOrderId(calm.orderNumber), code: calm.code, ip: "5.5.5.5" })).ok).toBe(true); // other orders and other addresses are unaffected
  });
  it("a codes made with another secret never works, and a reset replaces the old code", async () => {
    const r = await make();
    expect((await trackOrder(w.control, "another-secret", { orderId: publicOrderId(r.orderNumber), code: r.code, ip: "4.4.4.1" })).ok).toBe(false);
    const reset = await resetTrackingCode(w.control, SECRET, r.id, "boss@x");
    expect(reset.ok).toBe(true);
    if (!reset.ok) return;
    expect((await trackOrder(w.control, SECRET, { orderId: publicOrderId(r.orderNumber), code: r.code, ip: "4.4.4.2" })).ok).toBe(false);
    expect((await trackOrder(w.control, SECRET, { orderId: publicOrderId(r.orderNumber), code: reset.code, ip: "4.4.4.3" })).ok).toBe(true);
    expect(await resetTrackingCode(w.control, SECRET, "11111111-1111-4111-8111-111111111111", "boss@x")).toEqual({ ok: false });
  });
});

describe("the admin's order list", () => {
  it("searches by ID, name, phone, email and category, and filters by status and group", async () => {
    const a = await make({ businessName: "Zebra Fashion House", businessCategory: "boutique" });
    const b = await make({ businessName: "Alpha Electronics" });
    await changeStatus(w.control, b.id, "in_development", "boss@x");
    const find = async (o: Record<string, unknown>) => (await listOrders(w.control, o)).rows.map((x) => x.id);
    expect(await find({ q: "zebra" })).toEqual([a.id]);
    expect(await find({ q: publicOrderId(a.orderNumber) })).toEqual([a.id]);
    expect(await find({ q: "boutique" })).toEqual([a.id]);
    expect(await find({ q: "%" })).toEqual([]); // search text is not a pattern
    expect(await find({ q: "'; DROP TABLE purchase_requests; --" })).toEqual([]);
    expect(await find({ group: "development", q: "alpha" })).toEqual([b.id]);
    expect(await find({ status: "in_development", q: "zebra" })).toEqual([]);
    expect(await find({ status: "not-a-status", q: "zebra" })).toEqual([a.id]); // an unknown filter is ignored
  });
  it("sorts and pages", async () => {
    for (let i = 0; i < 27; i++) await make({ businessName: `Page Test ${String(i).padStart(2, "0")}` });
    const p1 = await listOrders(w.control, { q: "Page Test", sort: "name", page: 1 }), p2 = await listOrders(w.control, { q: "Page Test", sort: "name", page: 2 });
    expect(p1.total).toBe(27); expect(p1.pages).toBe(2); expect(p1.rows).toHaveLength(25); expect(p2.rows).toHaveLength(2);
    expect(p1.rows[0]!.business_name).toBe("Page Test 00");
    const newest = await listOrders(w.control, { q: "Page Test", sort: "newest" }), oldest = await listOrders(w.control, { q: "Page Test", sort: "oldest" });
    expect(newest.rows[0]!.order_number).toBeGreaterThan(oldest.rows[0]!.order_number);
    expect((await listOrders(w.control, { sort: "bogus; DROP", page: 9999 })).page).toBeGreaterThanOrEqual(1);
  });
  it("counts orders for the dashboard", async () => {
    const before = await orderStats(w.control);
    const r = await make();
    await changeStatus(w.control, r.id, "testing", "boss@x");
    const after = await orderStats(w.control);
    expect(after.total - before.total).toBe(1);
    expect(after.development - before.development).toBe(1);
    expect(after.new).toBe(before.new);
    expect(after.total).toBe(after.new + after.pending + after.approved + after.development + after.completed + after.cancelled);
  });
});

describe("manual control stays with the owner", () => {
  it("linking a store moves the order to In development and logs it; a finished order is left alone", async () => {
    const c = await createClient(w.control, w.provider, w.masterKey, { businessName: "Linked", slug: "linked-shop", packageTier: 2, templateKey: "professional" }, "boss@x");
    if (!c.ok) throw new Error("setup");
    const r = await make();
    expect(await linkPurchaseToClient(w.control, r.id, c.tenantId, "boss@x")).toBe(true);
    const d = (await getOrderDetail(w.control, r.id))!;
    expect(d.order).toMatchObject({ status: "in_development", tenant_id: c.tenantId });
    expect(d.history.at(-1)).toMatchObject({ to_status: "in_development", note: "Store created from this order" });
    expect(await linkPurchaseToClient(w.control, r.id, c.tenantId, "boss@x")).toBe(false); // one store per order
    const done = await make();
    await changeStatus(w.control, done.id, "completed", "boss@x");
    await linkPurchaseToClient(w.control, done.id, c.tenantId, "boss@x");
    expect((await getPurchaseRequest(w.control, done.id))!.status).toBe("completed");
  });
  it("creating an order never creates a client, a store or a database", async () => {
    const before = (await w.control.query("SELECT (SELECT count(*) FROM tenants)::int AS t, (SELECT count(*) FROM tenant_databases)::int AS d")).rows[0];
    await make();
    expect((await w.control.query("SELECT (SELECT count(*) FROM tenants)::int AS t, (SELECT count(*) FROM tenant_databases)::int AS d")).rows[0]).toEqual(before);
  });
  it("builds a WhatsApp link to the customer's number from the admin's message template", () => {
    const o = { whatsapp: null, phone: "01710200935", contact_name: "Rahim", business_name: "Rahim & Sons", order_number: 1001 };
    expect(whatsappLink(o, "Standard", null)).toBe(`https://wa.me/8801710200935?text=${encodeURIComponent("Hello Rahim, this is about your order ORD-1001 (Standard) for Rahim & Sons.")}`);
    expect(whatsappLink({ ...o, whatsapp: "+8801999000111" }, "Standard", "Hi {name}: {order_id}")).toBe(`https://wa.me/8801999000111?text=${encodeURIComponent("Hi Rahim: ORD-1001")}`);
  });
});
