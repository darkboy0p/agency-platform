import { describe, it, expect } from "vitest";
import { renderEmail, esc, money, dateText, TEMPLATE_CATEGORY, type TemplateName, type SubscriptionPayload, type OrderPayload, type AccountPayload } from "../src/email/templates";

const sub: SubscriptionPayload = {
  business: "Rahim Fashion", plan: "Store", period: "monthly", priceBdt: 1599, periodStart: "2026-12-01", periodEnd: "2027-01-01", trialEndsOn: "2026-12-01", manageUrl: "https://rahim.shopprobd.com/dashboard/package",
  invoice: { number: "INV-2026-00042", amountBdt: 1599, dueDate: "2027-01-01", status: "unpaid", description: "Store plan (monthly)", remainingBdt: 1599 }, graceEndsOn: "2027-01-08", overdueDays: 3, endsOn: "2027-01-01",
  payment: { amountBdt: 1599, method: "bkash", receivedOn: "2026-12-30", invoiceNumber: "INV-2026-00042", remainingBdt: 0 },
};
const order: OrderPayload = {
  store: { name: "Rahim Fashion", url: "https://rahim.shopprobd.com", contactEmail: "rahim@gmail.com", contactPhone: "01711000000" },
  order: { number: 1042, items: [{ name: "Cotton Panjabi", variant: "L", qty: 2, lineTotalBdt: 2400 }, { name: "Scarf", qty: 1, lineTotalBdt: 450 }], subtotalBdt: 2850, deliveryBdt: 80, discountBdt: 100, totalBdt: 2830, paymentMethod: "cod", paymentStatus: "unpaid", status: "confirmed", address: "House 5, Road 3, Dhanmondi, Dhaka", customerName: "Karim", phone: "01710000000", itemCount: 3 },
  trackUrl: "https://rahim.shopprobd.com/order/abc123", dashboardUrl: "https://rahim.shopprobd.com/dashboard/orders/xyz", courier: { name: "Steadfast", consignmentId: "12345678", trackingCode: "TRK-998" },
};
const account: AccountPayload = { url: "https://admin.shopprobd.com/admin/reset-password/TOKEN", expiresMinutes: 30, store: { name: "Rahim Fashion" }, at: "2026-11-22T10:00:00Z" };
const payloadFor = (t: TemplateName) => (TEMPLATE_CATEGORY[t].category === "subscription" ? sub : ["password_reset", "security_notice", "email_verification", "customer_password_reset", "customer_email_verification", "platform_customer_email_verification"].includes(t) ? account : order);
const ALL = Object.keys(TEMPLATE_CATEGORY) as TemplateName[];

describe("every template renders in English and Bangla", () => {
  for (const t of ALL) for (const l of ["en", "bn"] as const) it(`${t} (${l})`, () => {
    const r = renderEmail(t, l, payloadFor(t), "AVERIX TECHNOLOGIES");
    expect(r.subject.length).toBeGreaterThan(5); expect(r.subject).not.toMatch(/[\r\n]/);
    expect(r.html).toContain(`<html lang="${l}"`); expect(r.html).toContain("viewport"); expect(r.html).toContain("max-width:600px");
    expect(r.text.length).toBeGreaterThan(30);
    expect(r.html).not.toMatch(/undefined|NaN|\[object/); expect(r.text).not.toMatch(/undefined|NaN|\[object/); expect(r.subject).not.toMatch(/undefined|NaN/);
    if (l === "bn") expect(r.html).toMatch(/[\u0980-\u09FF]/);
    expect(r.html).toContain("Noto Sans Bengali");
  });
});

describe("content is correct, escaped and honest", () => {
  it("uses the real price, billing period and invoice figures (Bangla digits in Bangla)", () => {
    const en = renderEmail("invoice_generated", "en", sub, "AVERIX TECHNOLOGIES");
    expect(en.html).toContain("INV-2026-00042"); expect(en.html).toContain("৳1,599"); expect(en.html).toContain("1 January 2027"); expect(en.html).toContain("Unpaid"); expect(en.text).toContain("Amount: ৳1,599");
    const annual = renderEmail("renewal_upcoming", "en", { ...sub, period: "annual", priceBdt: 15990, invoice: { ...sub.invoice!, amountBdt: 15990 } }, "AVERIX TECHNOLOGIES");
    expect(annual.html).toContain("(annual)"); expect(annual.html).toContain("৳15,990");
    const bn = renderEmail("invoice_generated", "bn", sub, "AVERIX TECHNOLOGIES");
    expect(bn.html).toContain("৳১,৫৯৯"); expect(bn.html).toContain("অপরিশোধিত");
    expect(money(2299, "en")).toBe("৳2,299"); expect(money(2299, "bn")).toBe("৳২,২৯৯");
    expect(dateText("2026-12-31", "en")).toBe("31 December 2026");
  });
  it("distinguishes unpaid, part-paid, paid and overdue; never claims payment without a confirmed payment record", () => {
    expect(renderEmail("payment_received", "en", sub, "S").html).toContain("invoice is now paid");
    const part = renderEmail("payment_received", "en", { ...sub, payment: { ...sub.payment!, amountBdt: 600, remainingBdt: 999 } }, "S");
    expect(part.html).toContain("Part payment recorded"); expect(part.html).toContain("৳999"); expect(part.html).not.toContain("invoice is now paid");
    expect(() => renderEmail("payment_received", "en", { ...sub, payment: undefined }, "S")).toThrow(/confirmed payment/);
    expect(renderEmail("payment_overdue", "en", sub, "S").html).toContain("3 day(s) past its due date");
    expect(renderEmail("payment_overdue", "en", sub, "S").html).not.toContain("Paid");
    for (const t of ["invoice_generated", "renewal_upcoming", "payment_due", "payment_overdue", "subscription_suspended"] as const) expect(() => renderEmail(t, "en", { ...sub, invoice: undefined }, "S"), t).toThrow(/invoice/);
    expect(renderEmail("subscription_suspended", "en", sub, "S").html).toContain("Nothing has been deleted");
    expect(renderEmail("subscription_cancelled", "en", sub, "S").html).toContain("Cancellation scheduled");
    expect(renderEmail("subscription_cancelled", "en", { ...sub, endsOn: undefined }, "S").html).toContain("Subscription cancelled");
  });
  it("escapes everything that comes from data (no HTML or script injection)", () => {
    const evil = '<script>alert(1)</script><img src=x onerror=alert(2)>"\'&';
    const r = renderEmail("order_confirmation", "en", { ...order, store: { ...order.store, name: evil }, order: { ...order.order, items: [{ name: evil, qty: 1, lineTotalBdt: 10 }], address: evil } }, "S");
    expect(r.html).not.toContain("<script>"); expect(r.html).not.toMatch(/<img src=x/); expect(r.html).toContain("&lt;script&gt;");
    expect(esc(`<a href="x">&'`)).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&#39;");
    const sub2 = renderEmail("trial_started", "en", { ...sub, business: evil }, "S"); expect(sub2.html).not.toContain("<script>");
    expect(renderEmail("order_status_update", "en", { ...order, store: { name: "Shop\r\nBcc: x@y.z" } }, "S").subject).not.toMatch(/[\r\n]/);
  });
  it("only links to https addresses (javascript:, data: and plain http are dropped)", () => {
    for (const bad of ["javascript:alert(1)", "data:text/html,<b>x</b>", "http://evil.example/x", "ftp://x", "//evil.example", "not a url"]) {
      const r = renderEmail("order_status_update", "en", { ...order, trackUrl: bad }, "S");
      expect(r.html, bad).not.toContain("<a href"); expect(r.text, bad).not.toContain(bad);
    }
    expect(renderEmail("order_status_update", "en", order, "S").html).toContain('href="https://rahim.shopprobd.com/order/abc123"');
  });
  it("customer emails carry the store's identity and details, and only that store's", () => {
    const r = renderEmail("order_confirmation", "en", order, "AVERIX TECHNOLOGIES");
    expect(r.html).toContain("Rahim Fashion"); expect(r.html).toContain("01711000000"); expect(r.html).toContain("rahim@gmail.com"); expect(r.html).toContain("#1042"); expect(r.html).toContain("Cotton Panjabi (L) × 2");
    expect(r.html).toContain("Cash on delivery"); expect(r.html).toContain("not yet paid"); expect(r.html).toContain("-৳100");
    expect(r.html).toContain("on behalf of the store above"); expect(r.html).not.toContain("advertis".toUpperCase());
    const other = renderEmail("order_confirmation", "en", { ...order, store: { name: "Other Store" } }, "AVERIX TECHNOLOGIES");
    expect(other.html).not.toContain("Rahim Fashion"); expect(other.html).not.toContain("01711000000");
    expect(TEMPLATE_CATEGORY.order_confirmation.brand).toBe("store"); expect(TEMPLATE_CATEGORY.invoice_generated.brand).toBe("platform"); expect(TEMPLATE_CATEGORY.password_reset.brand).toBe("platform");
  });
  it("shipment emails need a real consignment id and never invent a delivery date", () => {
    const r = renderEmail("shipment_update", "en", order, "S");
    expect(r.html).toContain("12345678"); expect(r.html).toContain("TRK-998"); expect(r.html).toContain("Delivery times are decided by the courier");
    expect(r.html).not.toMatch(/estimated|expected delivery|arrives/i);
    expect(() => renderEmail("shipment_update", "en", { ...order, courier: undefined }, "S")).toThrow(/consignment/);
    expect(() => renderEmail("shipment_update", "en", { ...order, courier: { name: "Steadfast", consignmentId: "" } }, "S")).toThrow(/consignment/);
    const noTrack = renderEmail("shipment_update", "en", { ...order, courier: { name: "Steadfast", consignmentId: "999" } }, "S");
    expect(noTrack.html).not.toContain("Tracking code");                 // an empty tracking code is simply not shown
  });
  it("account emails: reset and verification links, expiry, and no passwords", () => {
    const r = renderEmail("password_reset", "en", account, "AVERIX TECHNOLOGIES");
    expect(r.html).toContain("expires in 30 minutes"); expect(r.html).toContain("reset-password/TOKEN"); expect(r.html).toContain("We never ask for your password by email"); expect(r.text).toContain("reset-password/TOKEN");
    expect(renderEmail("email_verification", "bn", { ...account, expiresMinutes: 1440 }, "AVERIX TECHNOLOGIES").html).toContain("১,৪৪০");
    expect(() => renderEmail("password_reset", "en", { expiresMinutes: 30 } as AccountPayload, "S")).toThrow();
    expect(() => renderEmail("customer_password_reset", "en", { ...account, store: undefined }, "S")).toThrow(/store/);
    expect(renderEmail("customer_password_reset", "en", account, "S").html).toContain("Rahim Fashion customer");
    expect(renderEmail("security_notice", "en", account, "S").html).toContain("You were signed out everywhere");
  });
  it("rejects incomplete data instead of sending a broken email", () => {
    expect(() => renderEmail("trial_started", "en", { business: "x" }, "S")).toThrow(/incomplete/);
    expect(() => renderEmail("order_confirmation", "en", { store: { name: "x" } }, "S")).toThrow(/incomplete/);
    expect(() => renderEmail("nope" as TemplateName, "en", {}, "S")).toThrow(/unknown/);
  });
  it("is readable: dark text on white and white on a dark-blue button (WCAG AA contrast)", () => {
    const lum = (hex: string) => { const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!; };
    const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };
    expect(ratio("#1f2933", "#ffffff")).toBeGreaterThan(7); expect(ratio("#ffffff", "#1d4ed8")).toBeGreaterThan(4.5); expect(ratio("#4b5563", "#ffffff")).toBeGreaterThan(4.5);
  });
});
