import { describe, it, expect } from "vitest";
import { buildParcel, mapSteadfastStatus, normalizePhone, courierStatusLabel } from "../src/shop/courier";
import { deliveryFeeFor, enabledPayments } from "../src/shop/orders";
import { walletNumber } from "../src/shop/extras";
import { BANGLADESH_DISTRICTS, validArea, INSIDE_DHAKA_DISTRICT } from "../src/data/bangladesh";
import { entitlementsFor } from "../src/config/entitlements";

// Logic that needs no database or network.
const order = { number: 1007, customer_name: "Rahim Uddin", phone: "01710200935", address: "House 1, Road 2", area: "", district: "Dhaka", upazila: "Gulshan", note: "", total_bdt: 1850, payment_status: "unpaid" };

describe("phone numbers for Steadfast", () => {
  it("accepts every common way of writing a Bangladesh mobile number", () => {
    for (const p of ["01710200935", "+8801710200935", "8801710200935", "1710200935", "017 1020-0935"]) expect(normalizePhone(p)).toBe("01710200935");
  });
  it("refuses numbers Steadfast would reject", () => {
    for (const p of ["", "0171020093", "017102009355", "02-9876543", "01010200935", "abc", "+4412345678"]) expect(normalizePhone(p)).toBeNull();
  });
});

describe("parcel payload", () => {
  it("collects the full total for an unpaid order and nothing for a paid one", () => {
    const a = buildParcel(order); const b = buildParcel({ ...order, payment_status: "paid" });
    expect(a.ok && a.payload.cod_amount).toBe(1850);
    expect(b.ok && b.payload.cod_amount).toBe(0);
  });
  it("uses a stable invoice, a clean phone and the full address", () => {
    const r = buildParcel(order);
    if (!r.ok) throw new Error("expected ok");
    expect(r.payload.invoice).toBe("ORD-1007");
    expect(r.payload.recipient_phone).toBe("01710200935");
    expect(r.payload.recipient_address).toBe("House 1, Road 2, Gulshan, Dhaka");
    expect("note" in r.payload).toBe(false);
  });
  it("keeps the district when the street part is very long (Steadfast allows 250 characters)", () => {
    const r = buildParcel({ ...order, address: "x".repeat(300) });
    if (!r.ok) throw new Error("expected ok");
    expect(r.payload.recipient_address.length).toBeLessThanOrEqual(250);
    expect(r.payload.recipient_address.endsWith("Gulshan, Dhaka")).toBe(true);
  });
  it("refuses a bad phone instead of sending it", () => {
    expect(buildParcel({ ...order, phone: "12345" })).toEqual({ ok: false, error: "invalid_phone" });
  });
  it("passes the customer's note, shortened", () => {
    const r = buildParcel({ ...order, note: "n".repeat(500) });
    if (!r.ok) throw new Error("expected ok");
    expect(r.payload.note?.length).toBe(200);
  });
});

describe("Steadfast statuses", () => {
  it("moves the order only for final results", () => {
    expect(mapSteadfastStatus("delivered")).toMatchObject({ order: "delivered", final: true });
    expect(mapSteadfastStatus("partial_delivered")).toMatchObject({ order: "delivered", final: true });
    expect(mapSteadfastStatus("cancelled")).toMatchObject({ order: "cancelled", final: true });
    for (const s of ["pending", "in_review", "hold", "unknown", "cancelled_approval_pending"]) expect(mapSteadfastStatus(s).order).toBeNull();
  });
  it("treats an unfamiliar status as information only, never as a change to the order", () => {
    const m = mapSteadfastStatus("something_new");
    expect(m.order).toBeNull();
    expect(m.label).toContain("something_new");
    expect(courierStatusLabel("")).toBe("");
  });
});

describe("delivery charge by district", () => {
  const st = { delivery_fee_bdt: 60, delivery_fee_outside_bdt: 120 };
  it("charges inside Dhaka the main charge and everywhere else the outside charge", () => {
    expect(deliveryFeeFor(st, INSIDE_DHAKA_DISTRICT)).toBe(60);
    expect(deliveryFeeFor(st, "Chattogram")).toBe(120);
  });
  it("charges one price everywhere when no outside charge is set, or when no district is known", () => {
    expect(deliveryFeeFor({ delivery_fee_bdt: 60, delivery_fee_outside_bdt: null }, "Chattogram")).toBe(60);
    expect(deliveryFeeFor(st, "")).toBe(60);
  });
});

describe("payment choices and wallet numbers", () => {
  it("offers only what the owner switched on", () => {
    expect(enabledPayments({ cod_enabled: true, bkash_number: "", nagad_number: "", rocket_number: "", bank_details: "" })).toEqual(["cod"]);
    expect(enabledPayments({ cod_enabled: false, bkash_number: "01710200935", nagad_number: "", rocket_number: "", bank_details: "Bank X" })).toEqual(["bkash", "bank"]);
  });
  it("checks wallet numbers", () => {
    expect(walletNumber("+8801710200935")).toBe("01710200935");
    expect(walletNumber("")).toBe("");
    expect(walletNumber("12345")).toBeNull();
  });
});

describe("Bangladesh areas", () => {
  it("has 64 districts and Dhaka is among them", () => {
    expect(BANGLADESH_DISTRICTS.length).toBe(64);
    expect(BANGLADESH_DISTRICTS.some((d) => d.nameEn === INSIDE_DHAKA_DISTRICT)).toBe(true);
  });
  it("accepts a real district and one of its areas, and nothing else", () => {
    expect(validArea("Dhaka", "Gulshan")).toBe(true);
    expect(validArea("Dhaka", "")).toBe(true);
    expect(validArea("Dhaka", "Not a place")).toBe(false);
    expect(validArea("Atlantis", "")).toBe(false);
  });
  it("every district has at least one area", () => { for (const d of BANGLADESH_DISTRICTS) expect(d.upazilas.length).toBeGreaterThan(0); });
});

describe("courier needs the right package", () => {
  it("is off below the e-commerce package and on from it", () => {
    expect(entitlementsFor(1).shop.courier).toBe(false);
    expect(entitlementsFor(2).shop.courier).toBe(false);
    for (const t of [3, 4, 5]) expect(entitlementsFor(t).shop.courier).toBe(true);
  });
});
