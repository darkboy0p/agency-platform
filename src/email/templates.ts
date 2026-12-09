import type { Brand, Locale } from "./types";

/**
 * Transactional email templates (English and Bangla). Every value that comes from data is HTML-escaped; links must be https.
 * Layout is table-based with inline styles (works in Gmail, Outlook, Apple Mail and phones). Text colour #1f2933 on white and white on
 * #1d4ed8 both pass WCAG AA contrast. Each email also has a plain-text version.
 */
export interface Money { bdt: number }
export interface StoreInfo { name: string; url?: string | null; contactEmail?: string | null; contactPhone?: string | null }
export interface InvoiceInfo { number: string; amountBdt: number; dueDate: string; status: "unpaid" | "partial" | "paid" | "void"; description: string; remainingBdt?: number }
export interface SubscriptionPayload {
  business: string; plan: string; period: "monthly" | "annual"; priceBdt: number; periodStart?: string; periodEnd?: string; trialEndsOn?: string;
  invoice?: InvoiceInfo; payment?: { amountBdt: number; method: string; receivedOn: string; invoiceNumber: string; remainingBdt: number };
  graceEndsOn?: string; daysBefore?: number; overdueDays?: number; endsOn?: string; reason?: string; manageUrl: string;
}
export interface OrderLine { name: string; variant?: string; qty: number; lineTotalBdt: number }
export interface OrderPayload {
  store: StoreInfo;
  order: { number: number; items?: OrderLine[]; subtotalBdt?: number; deliveryBdt?: number; discountBdt?: number; totalBdt: number; paymentMethod?: string; paymentStatus?: string; status?: string; placedAt?: string; address?: string; customerName?: string; phone?: string; itemCount?: number };
  trackUrl?: string; dashboardUrl?: string;
  courier?: { name: string; consignmentId: string; trackingCode?: string };
}
export interface AccountPayload { url: string; expiresMinutes: number; business?: string; store?: StoreInfo; accountKind?: "platform admin" | "store owner"; at?: string; event?: string }

export type TemplateName =
  | "trial_started" | "trial_ending" | "renewal_upcoming" | "payment_due" | "invoice_generated" | "payment_received" | "payment_overdue"
  | "subscription_suspended" | "subscription_reactivated" | "subscription_cancelled" | "subscription_expired"
  | "merchant_new_order" | "password_reset" | "security_notice" | "email_verification"
  | "order_confirmation" | "order_status_update" | "shipment_update" | "customer_password_reset" | "customer_email_verification" | "platform_customer_email_verification";

export const TEMPLATE_CATEGORY: Record<TemplateName, { category: "subscription" | "merchant" | "customer" | "security"; brand: Brand }> = {
  trial_started: { category: "subscription", brand: "platform" }, trial_ending: { category: "subscription", brand: "platform" }, renewal_upcoming: { category: "subscription", brand: "platform" },
  payment_due: { category: "subscription", brand: "platform" }, invoice_generated: { category: "subscription", brand: "platform" }, payment_received: { category: "subscription", brand: "platform" },
  payment_overdue: { category: "subscription", brand: "platform" }, subscription_suspended: { category: "subscription", brand: "platform" }, subscription_reactivated: { category: "subscription", brand: "platform" },
  subscription_cancelled: { category: "subscription", brand: "platform" }, subscription_expired: { category: "subscription", brand: "platform" },
  merchant_new_order: { category: "merchant", brand: "store" }, password_reset: { category: "security", brand: "platform" }, security_notice: { category: "security", brand: "platform" }, email_verification: { category: "security", brand: "platform" },
  order_confirmation: { category: "customer", brand: "store" }, order_status_update: { category: "customer", brand: "store" }, shipment_update: { category: "customer", brand: "store" },
  customer_password_reset: { category: "security", brand: "store" }, customer_email_verification: { category: "security", brand: "store" }, platform_customer_email_verification: { category: "security", brand: "platform" },
};

// ---------- formatting ----------
export const esc = (v: unknown): string => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const oneLine = (v: unknown, max = 200) => String(v ?? "").replace(/[\r\n\t\u0000-\u001f]+/g, " ").trim().slice(0, max);
const nf = (l: Locale) => new Intl.NumberFormat(l === "bn" ? "bn-BD" : "en-BD", { maximumFractionDigits: 0 });
export const money = (bdt: number, l: Locale) => `৳${nf(l).format(Math.round(bdt))}`;
export function dateText(iso: string | undefined, l: Locale): string {
  if (!iso) return "";
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso}T06:00:00Z` : iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat(l === "bn" ? "bn-BD" : "en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Dhaka" }).format(d);
}
const num = (n: number, l: Locale) => nf(l).format(n);
const safeUrl = (u: string | undefined | null): string | null => { try { const x = new URL(String(u)); return x.protocol === "https:" || (x.protocol === "http:" && /^(localhost|127\.0\.0\.1)$/.test(x.hostname)) ? x.toString() : null; } catch { return null; } };
type L2 = { en: string; bn: string };
const pick = (l: Locale, s: L2) => s[l];

const PERIOD: Record<string, L2> = { monthly: { en: "monthly", bn: "মাসিক" }, annual: { en: "annual", bn: "বার্ষিক" } };
const STATUS: Record<string, L2> = {
  new: { en: "Received", bn: "গ্রহণ করা হয়েছে" }, confirmed: { en: "Confirmed", bn: "নিশ্চিত করা হয়েছে" }, processing: { en: "Being prepared", bn: "প্রস্তুত করা হচ্ছে" },
  shipped: { en: "Shipped", bn: "পাঠানো হয়েছে" }, delivered: { en: "Delivered", bn: "ডেলিভারি সম্পন্ন" }, cancelled: { en: "Cancelled", bn: "বাতিল করা হয়েছে" },
};
const PAY: Record<string, L2> = { cod: { en: "Cash on delivery", bn: "ক্যাশ অন ডেলিভারি" }, bkash: { en: "bKash", bn: "বিকাশ" }, nagad: { en: "Nagad", bn: "নগদ" }, rocket: { en: "Rocket", bn: "রকেট" }, bank: { en: "Bank transfer", bn: "ব্যাংক ট্রান্সফার" } };
const INV: Record<string, L2> = { unpaid: { en: "Unpaid", bn: "অপরিশোধিত" }, partial: { en: "Partly paid", bn: "আংশিক পরিশোধিত" }, paid: { en: "Paid", bn: "পরিশোধিত" }, void: { en: "Cancelled", bn: "বাতিল" } };
const label = (m: Record<string, L2>, k: string | undefined, l: Locale) => (k && m[k] ? m[k]![l] : oneLine(k));

// ---------- layout ----------
interface Doc { subject: string; preheader: string; heading: string; paragraphs: string[]; facts?: [string, string][]; items?: { head: string[]; rows: string[][] }; cta?: { label: string; url: string | null }; note?: string; footerStore?: StoreInfo }
const FONT = `'Noto Sans Bengali','Nirmala UI','Kalpurush',Segoe UI,Roboto,Helvetica,Arial,sans-serif`;

function layout(d: Doc, l: Locale, brand: Brand, brandName: string): { html: string; text: string } {
  const cta = d.cta && d.cta.url ? d.cta : null;
  const facts = (d.facts ?? []).filter(([, v]) => v !== "");
  const html = `<!doctype html><html lang="${l}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(d.subject)}</title></head>
<body style="margin:0;padding:0;background:#f3f4f6;font-family:${FONT};color:#1f2933;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${esc(d.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6;"><tr><td align="center" style="padding:16px 8px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:8px;border:1px solid #e5e7eb;">
<tr><td style="padding:18px 24px;border-bottom:3px solid ${brand === "platform" ? "#1d4ed8" : "#111827"};font-size:18px;font-weight:700;color:#111827;">${esc(brandName)}</td></tr>
<tr><td style="padding:24px;font-size:16px;line-height:1.6;">
<h1 style="margin:0 0 16px;font-size:22px;line-height:1.3;color:#111827;">${esc(d.heading)}</h1>
${d.paragraphs.map((p) => `<p style="margin:0 0 14px;">${esc(p)}</p>`).join("\n")}
${facts.length ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 18px;border:1px solid #e5e7eb;border-radius:6px;">${facts.map(([k, v]) => `<tr><td style="padding:8px 12px;color:#4b5563;font-size:14px;border-bottom:1px solid #f3f4f6;width:42%;">${esc(k)}</td><td style="padding:8px 12px;font-size:15px;border-bottom:1px solid #f3f4f6;"><strong>${esc(v)}</strong></td></tr>`).join("")}</table>` : ""}
${d.items ? `<div style="overflow-x:auto;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 18px;font-size:14px;"><tr>${d.items.head.map((h, i) => `<th align="${i === 0 ? "left" : "right"}" style="padding:6px 8px;border-bottom:2px solid #e5e7eb;color:#4b5563;">${esc(h)}</th>`).join("")}</tr>${d.items.rows.map((r) => `<tr>${r.map((c, i) => `<td align="${i === 0 ? "left" : "right"}" style="padding:6px 8px;border-bottom:1px solid #f3f4f6;">${esc(c)}</td>`).join("")}</tr>`).join("")}</table></div>` : ""}
${cta ? `<p style="margin:22px 0;"><a href="${esc(cta.url)}" style="display:inline-block;background:#1d4ed8;color:#ffffff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:6px;">${esc(cta.label)}</a></p><p style="margin:0 0 14px;font-size:13px;color:#4b5563;word-break:break-all;">${esc(cta.url)}</p>` : ""}
${d.note ? `<p style="margin:14px 0 0;font-size:14px;color:#4b5563;">${esc(d.note)}</p>` : ""}
</td></tr>
<tr><td style="padding:16px 24px;border-top:1px solid #e5e7eb;font-size:12px;line-height:1.5;color:#4b5563;">
${d.footerStore ? `${esc(d.footerStore.name)}${d.footerStore.contactPhone ? ` · ${esc(d.footerStore.contactPhone)}` : ""}${d.footerStore.contactEmail ? ` · ${esc(d.footerStore.contactEmail)}` : ""}<br>` : ""}
${esc(brand === "platform" ? pick(l, { en: "AVERIX TECHNOLOGIES · Bangladesh · This is an automated service message about your account.", bn: "অ্যাভেরিক্স টেকনোলজিস · বাংলাদেশ · এটি আপনার অ্যাকাউন্ট সম্পর্কিত একটি স্বয়ংক্রিয় সেবা বার্তা।" }) : pick(l, { en: "This message was sent on behalf of the store above by AVERIX TECHNOLOGIES. It is about your order or account, not an advertisement.", bn: "এই বার্তাটি উপরের দোকানের পক্ষে অ্যাভেরিক্স টেকনোলজিস পাঠিয়েছে। এটি আপনার অর্ডার বা অ্যাকাউন্ট সম্পর্কিত, কোনো বিজ্ঞাপন নয়।" }))}
</td></tr></table></td></tr></table></body></html>`;
  const lines: string[] = [d.heading, "", ...d.paragraphs.flatMap((p) => [p, ""])];
  if (facts.length) { lines.push(...facts.map(([k, v]) => `${k}: ${v}`), ""); }
  if (d.items) { lines.push(d.items.head.join(" | ")); lines.push(...d.items.rows.map((r) => r.join(" | ")), ""); }
  if (cta) lines.push(`${cta.label}: ${cta.url}`, "");
  if (d.note) lines.push(d.note, "");
  lines.push("--", brandName);
  if (d.footerStore) lines.push([d.footerStore.contactPhone, d.footerStore.contactEmail].filter(Boolean).join(" · "));
  return { html, text: lines.filter((x, i, a) => !(x === "" && a[i - 1] === "")).join("\n").trim() + "\n" };
}

// ---------- content ----------
export interface Rendered { subject: string; html: string; text: string }

function subscriptionDoc(t: TemplateName, p: SubscriptionPayload, l: Locale): Doc {
  const plan = `${oneLine(p.plan, 40)} (${pick(l, PERIOD[p.period]!)})`;
  const priceFact: [string, string] = [pick(l, { en: "Plan", bn: "প্ল্যান" }), `${plan} · ${money(p.priceBdt, l)}`];
  const inv = p.invoice;
  const invFacts: [string, string][] = inv ? [
    [pick(l, { en: "Invoice", bn: "ইনভয়েস" }), oneLine(inv.number, 40)], [pick(l, { en: "Amount", bn: "পরিমাণ" }), money(inv.amountBdt, l)],
    [pick(l, { en: "Due date", bn: "পরিশোধের তারিখ" }), dateText(inv.dueDate, l)], [pick(l, { en: "Status", bn: "অবস্থা" }), pick(l, INV[inv.status]!)],
  ] : [];
  const biz = oneLine(p.business, 80);
  const manage = { label: pick(l, { en: "View invoices and subscription", bn: "ইনভয়েস ও সাবস্ক্রিপশন দেখুন" }), url: safeUrl(p.manageUrl) };
  const hello = pick(l, { en: `Hello, ${biz}.`, bn: `আসসালামু আলাইকুম, ${biz}।` });
  switch (t) {
    case "trial_started": return { subject: pick(l, { en: "Your AVERIX TECHNOLOGIES free trial has started", bn: "আপনার অ্যাভেরিক্স টেকনোলজিস ফ্রি ট্রায়াল শুরু হয়েছে" }), preheader: pick(l, { en: `Your trial runs until ${dateText(p.trialEndsOn, l)}`, bn: `ট্রায়াল চলবে ${dateText(p.trialEndsOn, l)} পর্যন্ত` }),
      heading: pick(l, { en: "Your free trial has started", bn: "আপনার ফ্রি ট্রায়াল শুরু হয়েছে" }), paragraphs: [hello, pick(l, { en: "You can use all features of your plan during the trial. No invoice is issued during the trial.", bn: "ট্রায়ালের সময় আপনার প্ল্যানের সব সুবিধা ব্যবহার করতে পারবেন। ট্রায়ালে কোনো ইনভয়েস দেওয়া হয় না।" })],
      facts: [priceFact, [pick(l, { en: "Trial ends", bn: "ট্রায়াল শেষ" }), dateText(p.trialEndsOn, l)]], cta: manage, note: pick(l, { en: "After the trial, the first invoice is issued for the plan above.", bn: "ট্রায়ালের পর উপরের প্ল্যানের জন্য প্রথম ইনভয়েস দেওয়া হবে।" }) };
    case "trial_ending": return { subject: pick(l, { en: "Your AVERIX TECHNOLOGIES trial is ending soon", bn: "আপনার অ্যাভেরিক্স টেকনোলজিস ট্রায়াল শীঘ্রই শেষ হচ্ছে" }), preheader: pick(l, { en: `Trial ends ${dateText(p.trialEndsOn, l)}`, bn: `ট্রায়াল শেষ ${dateText(p.trialEndsOn, l)}` }),
      heading: pick(l, { en: "Your trial ends soon", bn: "আপনার ট্রায়াল শীঘ্রই শেষ হচ্ছে" }), paragraphs: [hello, pick(l, { en: `Your free trial ends on ${dateText(p.trialEndsOn, l)}. The first invoice will then be issued for the plan below.`, bn: `আপনার ফ্রি ট্রায়াল ${dateText(p.trialEndsOn, l)} তারিখে শেষ হবে। এরপর নিচের প্ল্যানের জন্য প্রথম ইনভয়েস দেওয়া হবে।` })], facts: [priceFact], cta: manage };
    case "renewal_upcoming": case "payment_due": return { subject: pick(l, { en: `Your AVERIX TECHNOLOGIES renewal is due ${dateText(inv?.dueDate ?? p.periodEnd, l)}`, bn: `আপনার অ্যাভেরিক্স টেকনোলজিস নবায়ন ${dateText(inv?.dueDate ?? p.periodEnd, l)} তারিখে` }),
      preheader: pick(l, { en: "Please pay the invoice before the due date to keep your store running.", bn: "দোকান চালু রাখতে নির্ধারিত তারিখের আগে ইনভয়েস পরিশোধ করুন।" }), heading: pick(l, { en: "Your renewal is coming up", bn: "আপনার নবায়ন আসছে" }),
      paragraphs: [hello, pick(l, { en: "An invoice for your next billing period is ready. It is unpaid until we record your payment.", bn: "আপনার পরবর্তী বিলিং সময়ের ইনভয়েস প্রস্তুত। আপনার পেমেন্ট রেকর্ড না হওয়া পর্যন্ত এটি অপরিশোধিত থাকবে।" })], facts: [priceFact, ...invFacts], cta: manage };
    case "invoice_generated": return { subject: pick(l, { en: `New invoice ${oneLine(inv?.number, 30)} from AVERIX TECHNOLOGIES`, bn: `অ্যাভেরিক্স টেকনোলজিস থেকে নতুন ইনভয়েস ${oneLine(inv?.number, 30)}` }), preheader: pick(l, { en: `Amount ${money(inv?.amountBdt ?? 0, l)}, due ${dateText(inv?.dueDate, l)}`, bn: `পরিমাণ ${money(inv?.amountBdt ?? 0, l)}, পরিশোধের তারিখ ${dateText(inv?.dueDate, l)}` }),
      heading: pick(l, { en: "A new invoice has been issued", bn: "একটি নতুন ইনভয়েস দেওয়া হয়েছে" }), paragraphs: [hello, oneLine(inv?.description, 200), pick(l, { en: "This invoice is unpaid until your payment is recorded by AVERIX TECHNOLOGIES.", bn: "অ্যাভেরিক্স টেকনোলজিস আপনার পেমেন্ট রেকর্ড না করা পর্যন্ত এই ইনভয়েস অপরিশোধিত।" })], facts: invFacts, cta: manage };
    case "payment_received": { const pay = p.payment!; const full = pay.remainingBdt <= 0;
      return { subject: pick(l, { en: `Payment recorded for invoice ${oneLine(pay.invoiceNumber, 30)}`, bn: `ইনভয়েস ${oneLine(pay.invoiceNumber, 30)} এর পেমেন্ট রেকর্ড করা হয়েছে` }), preheader: pick(l, { en: `We recorded ${money(pay.amountBdt, l)}`, bn: `আমরা ${money(pay.amountBdt, l)} রেকর্ড করেছি` }),
        heading: full ? pick(l, { en: "Payment recorded: invoice paid", bn: "পেমেন্ট রেকর্ড হয়েছে: ইনভয়েস পরিশোধিত" }) : pick(l, { en: "Part payment recorded", bn: "আংশিক পেমেন্ট রেকর্ড হয়েছে" }),
        paragraphs: [hello, full ? pick(l, { en: "Thank you. Your payment has been recorded and the invoice is now paid.", bn: "ধন্যবাদ। আপনার পেমেন্ট রেকর্ড হয়েছে এবং ইনভয়েসটি এখন পরিশোধিত।" }) : pick(l, { en: "Thank you. Your payment has been recorded, but part of the invoice is still unpaid.", bn: "ধন্যবাদ। আপনার পেমেন্ট রেকর্ড হয়েছে, তবে ইনভয়েসের একটি অংশ এখনও অপরিশোধিত।" })],
        facts: [[pick(l, { en: "Invoice", bn: "ইনভয়েস" }), oneLine(pay.invoiceNumber, 40)], [pick(l, { en: "Amount recorded", bn: "রেকর্ড করা পরিমাণ" }), money(pay.amountBdt, l)], [pick(l, { en: "Method", bn: "মাধ্যম" }), oneLine(pay.method, 30)], [pick(l, { en: "Received on", bn: "গ্রহণের তারিখ" }), dateText(pay.receivedOn, l)],
          ...(full ? [] : [[pick(l, { en: "Still unpaid", bn: "এখনও বাকি" }), money(pay.remainingBdt, l)] as [string, string]])], cta: manage }; }
    case "payment_overdue": return { subject: pick(l, { en: "Your AVERIX TECHNOLOGIES payment is overdue", bn: "আপনার অ্যাভেরিক্স টেকনোলজিস পেমেন্ট বকেয়া" }), preheader: pick(l, { en: `Please pay by ${dateText(p.graceEndsOn, l)} to avoid suspension`, bn: `স্থগিত এড়াতে ${dateText(p.graceEndsOn, l)} এর মধ্যে পরিশোধ করুন` }),
      heading: pick(l, { en: "Your payment is overdue", bn: "আপনার পেমেন্ট বকেয়া" }), paragraphs: [hello, pick(l, { en: `The invoice below is ${num(p.overdueDays ?? 0, l)} day(s) past its due date. Your store keeps running until ${dateText(p.graceEndsOn, l)}; after that it will be suspended until the invoice is paid. Your data is kept.`, bn: `নিচের ইনভয়েসের নির্ধারিত তারিখ ${num(p.overdueDays ?? 0, l)} দিন আগে পেরিয়ে গেছে। ${dateText(p.graceEndsOn, l)} পর্যন্ত আপনার দোকান চালু থাকবে; এরপর ইনভয়েস পরিশোধ না হওয়া পর্যন্ত তা স্থগিত থাকবে। আপনার ডেটা সংরক্ষিত থাকবে।` })], facts: invFacts, cta: manage };
    case "subscription_suspended": return { subject: pick(l, { en: "Your AVERIX TECHNOLOGIES store has been suspended", bn: "আপনার অ্যাভেরিক্স টেকনোলজিস দোকান স্থগিত করা হয়েছে" }), preheader: pick(l, { en: "Pay the unpaid invoice to bring it back. Your data is safe.", bn: "অপরিশোধিত ইনভয়েস পরিশোধ করলে আবার চালু হবে। আপনার ডেটা নিরাপদ।" }),
      heading: pick(l, { en: "Your store is suspended", bn: "আপনার দোকান স্থগিত" }), paragraphs: [hello, pick(l, { en: "The invoice below was not paid within the grace period, so your store is suspended. Nothing has been deleted. It returns as soon as the payment is recorded.", bn: "নিচের ইনভয়েস গ্রেস পিরিয়ডের মধ্যে পরিশোধ হয়নি, তাই দোকান স্থগিত করা হয়েছে। কিছুই মুছে ফেলা হয়নি। পেমেন্ট রেকর্ড হওয়ার সাথে সাথেই তা আবার চালু হবে।" })], facts: invFacts, cta: manage };
    case "subscription_reactivated": return { subject: pick(l, { en: "Your AVERIX TECHNOLOGIES store is active again", bn: "আপনার অ্যাভেরিক্স টেকনোলজিস দোকান আবার চালু হয়েছে" }), preheader: pick(l, { en: "Your payment was recorded", bn: "আপনার পেমেন্ট রেকর্ড হয়েছে" }),
      heading: pick(l, { en: "Your subscription is active again", bn: "আপনার সাবস্ক্রিপশন আবার সক্রিয়" }), paragraphs: [hello, pick(l, { en: "Your payment has been recorded and your subscription is active again.", bn: "আপনার পেমেন্ট রেকর্ড হয়েছে এবং সাবস্ক্রিপশন আবার সক্রিয় হয়েছে।" })], facts: [priceFact, [pick(l, { en: "Current period", bn: "বর্তমান সময়কাল" }), `${dateText(p.periodStart, l)} – ${dateText(p.periodEnd, l)}`]], cta: manage };
    case "subscription_cancelled": return { subject: pick(l, { en: "Your AVERIX TECHNOLOGIES subscription cancellation", bn: "আপনার অ্যাভেরিক্স টেকনোলজিস সাবস্ক্রিপশন বাতিল" }), preheader: p.endsOn ? pick(l, { en: `Your plan stays active until ${dateText(p.endsOn, l)}`, bn: `আপনার প্ল্যান ${dateText(p.endsOn, l)} পর্যন্ত সক্রিয় থাকবে` }) : pick(l, { en: "Your subscription is cancelled", bn: "আপনার সাবস্ক্রিপশন বাতিল হয়েছে" }),
      heading: p.endsOn ? pick(l, { en: "Cancellation scheduled", bn: "বাতিলকরণ নির্ধারিত হয়েছে" }) : pick(l, { en: "Subscription cancelled", bn: "সাবস্ক্রিপশন বাতিল হয়েছে" }),
      paragraphs: [hello, p.endsOn ? pick(l, { en: `Your subscription will end on ${dateText(p.endsOn, l)}. Until then everything keeps working. No further invoices will be issued.`, bn: `আপনার সাবস্ক্রিপশন ${dateText(p.endsOn, l)} তারিখে শেষ হবে। ততদিন সবকিছু আগের মতোই চলবে। আর কোনো ইনভয়েস দেওয়া হবে না।` }) : pick(l, { en: "Your subscription has been cancelled and your store is switched off. Your data is kept and nothing has been deleted.", bn: "আপনার সাবস্ক্রিপশন বাতিল করা হয়েছে এবং দোকান বন্ধ রাখা হয়েছে। আপনার ডেটা সংরক্ষিত আছে, কিছুই মুছে ফেলা হয়নি।" }), ...(p.reason ? [] : [])], facts: [priceFact], cta: manage };
    case "subscription_expired": return { subject: pick(l, { en: "Your AVERIX TECHNOLOGIES subscription has ended", bn: "আপনার অ্যাভেরিক্স টেকনোলজিস সাবস্ক্রিপশন শেষ হয়েছে" }), preheader: pick(l, { en: "Your data is kept. You can subscribe again at any time.", bn: "আপনার ডেটা সংরক্ষিত। যেকোনো সময় আবার সাবস্ক্রাইব করতে পারেন।" }),
      heading: pick(l, { en: "Your subscription has ended", bn: "আপনার সাবস্ক্রিপশন শেষ হয়েছে" }), paragraphs: [hello, pick(l, { en: "Your subscription period has ended and your store is switched off. Your data is kept and nothing has been deleted. To start again, contact us or subscribe again.", bn: "আপনার সাবস্ক্রিপশনের সময় শেষ হয়েছে এবং দোকান বন্ধ রাখা হয়েছে। আপনার ডেটা সংরক্ষিত আছে, কিছুই মুছে ফেলা হয়নি। আবার শুরু করতে আমাদের সাথে যোগাযোগ করুন বা নতুন করে সাবস্ক্রাইব করুন।" })], facts: [priceFact], cta: manage };
    default: throw new Error(`not a subscription template: ${t}`);
  }
}

function orderDoc(t: TemplateName, p: OrderPayload, l: Locale): Doc {
  const s = p.store, o = p.order, store = oneLine(s.name, 80);
  const track = { label: pick(l, { en: "View your order", bn: "আপনার অর্ডার দেখুন" }), url: safeUrl(p.trackUrl) };
  const no = `#${o.number}`;
  if (t === "order_confirmation") {
    const rows = (o.items ?? []).slice(0, 30).map((i) => [`${oneLine(i.name, 80)}${i.variant ? ` (${oneLine(i.variant, 40)})` : ""} × ${num(i.qty, l)}`, money(i.lineTotalBdt, l)]);
    const facts: [string, string][] = [[pick(l, { en: "Order", bn: "অর্ডার" }), no]];
    if (o.subtotalBdt !== undefined) facts.push([pick(l, { en: "Subtotal", bn: "মোট পণ্য মূল্য" }), money(o.subtotalBdt, l)]);
    if (o.discountBdt) facts.push([pick(l, { en: "Discount", bn: "ছাড়" }), `-${money(o.discountBdt, l)}`]);
    if (o.deliveryBdt !== undefined) facts.push([pick(l, { en: "Delivery", bn: "ডেলিভারি চার্জ" }), money(o.deliveryBdt, l)]);
    facts.push([pick(l, { en: "Total", bn: "সর্বমোট" }), money(o.totalBdt, l)]);
    facts.push([pick(l, { en: "Payment", bn: "পেমেন্ট" }), `${label(PAY, o.paymentMethod, l)}${o.paymentStatus === "paid" ? ` · ${pick(l, { en: "paid", bn: "পরিশোধিত" })}` : ` · ${pick(l, { en: "not yet paid", bn: "এখনও পরিশোধ হয়নি" })}`}`]);
    if (o.address) facts.push([pick(l, { en: "Delivery address", bn: "ডেলিভারি ঠিকানা" }), oneLine(o.address, 240)]);
    return { subject: pick(l, { en: `Your order ${no} from ${store}`, bn: `${store} থেকে আপনার অর্ডার ${no}` }), preheader: pick(l, { en: `We received your order ${no}`, bn: `আমরা আপনার অর্ডার ${no} পেয়েছি` }), heading: pick(l, { en: `Thank you for your order ${no}`, bn: `আপনার অর্ডার ${no} এর জন্য ধন্যবাদ` }),
      paragraphs: [pick(l, { en: `${store} has received your order. The store will contact you if anything needs checking. You can follow the order status with the link below.`, bn: `${store} আপনার অর্ডার পেয়েছে। কিছু যাচাই করার প্রয়োজন হলে দোকান আপনার সাথে যোগাযোগ করবে। নিচের লিংকে অর্ডারের অবস্থা দেখতে পারবেন।` })],
      facts, items: rows.length ? { head: [pick(l, { en: "Item", bn: "পণ্য" }), pick(l, { en: "Price", bn: "মূল্য" })], rows } : undefined, cta: track, footerStore: s };
  }
  if (t === "order_status_update") return { subject: pick(l, { en: `Order ${no} update: ${label(STATUS, o.status, l)}`, bn: `অর্ডার ${no} আপডেট: ${label(STATUS, o.status, l)}` }), preheader: pick(l, { en: `${store}: your order is now "${label(STATUS, o.status, l)}"`, bn: `${store}: আপনার অর্ডারের অবস্থা এখন "${label(STATUS, o.status, l)}"` }),
    heading: pick(l, { en: `Your order ${no} is now: ${label(STATUS, o.status, l)}`, bn: `আপনার অর্ডার ${no} এখন: ${label(STATUS, o.status, l)}` }), paragraphs: [pick(l, { en: `${store} updated the status of your order.`, bn: `${store} আপনার অর্ডারের অবস্থা হালনাগাদ করেছে।` })],
    facts: [[pick(l, { en: "Order", bn: "অর্ডার" }), no], [pick(l, { en: "Status", bn: "অবস্থা" }), label(STATUS, o.status, l)], [pick(l, { en: "Total", bn: "সর্বমোট" }), money(o.totalBdt, l)]], cta: track, footerStore: s };
  if (t === "shipment_update") { const c = p.courier!; return { subject: pick(l, { en: `Your order ${no} has been handed to the courier`, bn: `আপনার অর্ডার ${no} কুরিয়ারে দেওয়া হয়েছে` }), preheader: pick(l, { en: `Courier ${oneLine(c.name, 40)}, reference ${oneLine(c.consignmentId, 40)}`, bn: `কুরিয়ার ${oneLine(c.name, 40)}, রেফারেন্স ${oneLine(c.consignmentId, 40)}` }),
    heading: pick(l, { en: "Your parcel is on its way to the courier network", bn: "আপনার পার্সেল কুরিয়ারে দেওয়া হয়েছে" }), paragraphs: [pick(l, { en: `${store} created a shipment for your order. Use the numbers below when you contact the courier. Delivery times are decided by the courier.`, bn: `${store} আপনার অর্ডারের জন্য শিপমেন্ট তৈরি করেছে। কুরিয়ারের সাথে যোগাযোগের সময় নিচের নম্বর ব্যবহার করুন। ডেলিভারির সময় কুরিয়ার নির্ধারণ করে।` })],
    facts: [[pick(l, { en: "Order", bn: "অর্ডার" }), no], [pick(l, { en: "Courier", bn: "কুরিয়ার" }), oneLine(c.name, 40)], [pick(l, { en: "Consignment ID", bn: "কনসাইনমেন্ট আইডি" }), oneLine(c.consignmentId, 60)], [pick(l, { en: "Tracking code", bn: "ট্র্যাকিং কোড" }), oneLine(c.trackingCode, 60)]], cta: track, footerStore: s }; }
  if (t === "merchant_new_order") return { subject: pick(l, { en: `New order ${no} on ${store}`, bn: `${store} এ নতুন অর্ডার ${no}` }), preheader: pick(l, { en: `${oneLine(o.customerName, 60)} · ${money(o.totalBdt, l)}`, bn: `${oneLine(o.customerName, 60)} · ${money(o.totalBdt, l)}` }),
    heading: pick(l, { en: `New order ${no}`, bn: `নতুন অর্ডার ${no}` }), paragraphs: [pick(l, { en: "A customer has placed an order in your store.", bn: "আপনার দোকানে একজন গ্রাহক অর্ডার করেছেন।" })],
    facts: [[pick(l, { en: "Customer", bn: "গ্রাহক" }), oneLine(o.customerName, 80)], [pick(l, { en: "Phone", bn: "ফোন" }), oneLine(o.phone, 30)], [pick(l, { en: "Items", bn: "পণ্য সংখ্যা" }), num(o.itemCount ?? 0, l)], [pick(l, { en: "Total", bn: "সর্বমোট" }), money(o.totalBdt, l)], [pick(l, { en: "Payment", bn: "পেমেন্ট" }), label(PAY, o.paymentMethod, l)]],
    cta: { label: pick(l, { en: "Open the order", bn: "অর্ডার খুলুন" }), url: safeUrl(p.dashboardUrl) } };
  throw new Error(`not an order template: ${t}`);
}

function accountDoc(t: TemplateName, p: AccountPayload, l: Locale): Doc {
  const mins = num(p.expiresMinutes, l);
  const store = p.store ? oneLine(p.store.name, 80) : "";
  if (t === "password_reset" || t === "customer_password_reset") return { subject: pick(l, { en: "Reset your password", bn: "আপনার পাসওয়ার্ড রিসেট করুন" }), preheader: pick(l, { en: `This link works once and expires in ${p.expiresMinutes} minutes`, bn: `লিংকটি একবারই কাজ করবে এবং ${mins} মিনিটে মেয়াদ শেষ হবে` }),
    heading: pick(l, { en: "Reset your password", bn: "পাসওয়ার্ড রিসেট করুন" }), paragraphs: [pick(l, { en: `We received a request to reset the password of your ${t === "customer_password_reset" ? `${store} customer` : "AVERIX TECHNOLOGIES"} account. Use the button below to choose a new password. The link can be used once and expires in ${p.expiresMinutes} minutes.`, bn: `আপনার ${t === "customer_password_reset" ? `${store} গ্রাহক` : "অ্যাভেরিক্স টেকনোলজিস"} অ্যাকাউন্টের পাসওয়ার্ড রিসেটের অনুরোধ পেয়েছি। নতুন পাসওয়ার্ড বেছে নিতে নিচের বাটন ব্যবহার করুন। লিংকটি একবারই ব্যবহার করা যাবে এবং ${mins} মিনিট পরে মেয়াদ শেষ হবে।` }), pick(l, { en: "If you did not ask for this, ignore this email: your password stays the same. We never ask for your password by email.", bn: "আপনি অনুরোধ না করলে এই ইমেইল উপেক্ষা করুন: আপনার পাসওয়ার্ড অপরিবর্তিত থাকবে। আমরা কখনো ইমেইলে পাসওয়ার্ড চাই না।" })],
    cta: { label: pick(l, { en: "Choose a new password", bn: "নতুন পাসওয়ার্ড বেছে নিন" }), url: safeUrl(p.url) }, footerStore: t === "customer_password_reset" ? p.store : undefined };
  if (t === "email_verification" || t === "customer_email_verification" || t === "platform_customer_email_verification") return { subject: pick(l, { en: "Confirm your email address", bn: "আপনার ইমেইল ঠিকানা নিশ্চিত করুন" }), preheader: pick(l, { en: `This link expires in ${p.expiresMinutes} minutes`, bn: `লিংকটির মেয়াদ ${mins} মিনিট` }),
    heading: pick(l, { en: "Confirm your email address", bn: "ইমেইল ঠিকানা নিশ্চিত করুন" }), paragraphs: [pick(l, { en: `Please confirm that this email address belongs to you. The link can be used once and expires in ${p.expiresMinutes} minutes. If you did not create an account, ignore this email.`, bn: `অনুগ্রহ করে নিশ্চিত করুন যে এই ইমেইল ঠিকানাটি আপনার। লিংকটি একবারই ব্যবহার করা যাবে এবং ${mins} মিনিট পরে মেয়াদ শেষ হবে। আপনি অ্যাকাউন্ট না খুলে থাকলে এই ইমেইল উপেক্ষা করুন।` })],
    cta: { label: pick(l, { en: "Confirm email", bn: "ইমেইল নিশ্চিত করুন" }), url: safeUrl(p.url) }, footerStore: t === "customer_email_verification" ? p.store : undefined };
  if (t === "security_notice") return { subject: pick(l, { en: "Your AVERIX TECHNOLOGIES password was changed", bn: "আপনার অ্যাভেরিক্স টেকনোলজিস পাসওয়ার্ড পরিবর্তন হয়েছে" }), preheader: pick(l, { en: "If this was not you, contact us at once", bn: "এটি আপনি না হলে এখনই আমাদের জানান" }),
    heading: pick(l, { en: "Your password was changed", bn: "আপনার পাসওয়ার্ড পরিবর্তন হয়েছে" }), paragraphs: [pick(l, { en: `The password of your AVERIX TECHNOLOGIES account was changed on ${dateText(p.at, l)}. You were signed out everywhere. If this was not you, contact AVERIX TECHNOLOGIES support immediately.`, bn: `${dateText(p.at, l)} তারিখে আপনার অ্যাভেরিক্স টেকনোলজিস অ্যাকাউন্টের পাসওয়ার্ড পরিবর্তন হয়েছে। সব জায়গা থেকে আপনাকে লগ আউট করা হয়েছে। এটি আপনি না করে থাকলে এখনই অ্যাভেরিক্স টেকনোলজিস সাপোর্টকে জানান।` })] };
  throw new Error(`not an account template: ${t}`);
}

/** Builds the subject, HTML and plain text for one email. Throws if the data is incomplete, so a broken email is never sent. */
export function renderEmail(template: TemplateName, locale: Locale, payload: unknown, brandName: string): Rendered {
  const info = TEMPLATE_CATEGORY[template];
  if (!info) throw new Error(`unknown template ${template}`);
  const l: Locale = locale === "bn" ? "bn" : "en";
  let doc: Doc;
  if (info.category === "subscription") {
    const p = payload as SubscriptionPayload;
    if (!p || !p.business || !p.plan || typeof p.priceBdt !== "number" || !p.manageUrl) throw new Error("incomplete subscription data");
    if ((template === "invoice_generated" || template === "renewal_upcoming" || template === "payment_due" || template === "payment_overdue" || template === "subscription_suspended") && !p.invoice) throw new Error("this email needs an invoice");
    if (template === "payment_received" && !p.payment) throw new Error("payment email needs a confirmed payment");
    doc = subscriptionDoc(template, p, l);
  } else if (template === "password_reset" || template === "security_notice" || template === "email_verification" || template === "customer_password_reset" || template === "customer_email_verification" || template === "platform_customer_email_verification") {
    const p = payload as AccountPayload;
    if ((template !== "security_notice") && (!p || !p.url || !p.expiresMinutes)) throw new Error("incomplete account data");
    if ((template === "customer_password_reset" || template === "customer_email_verification") && !p.store?.name) throw new Error("customer email needs the store");
    doc = accountDoc(template, p ?? ({} as AccountPayload), l);
  } else {
    const p = payload as OrderPayload;
    if (!p?.store?.name || !p.order || typeof p.order.number !== "number" || typeof p.order.totalBdt !== "number") throw new Error("incomplete order data");
    if (template === "shipment_update" && (!p.courier?.consignmentId || !p.courier?.name)) throw new Error("shipment email needs a real consignment id");
    doc = orderDoc(template, p, l);
  }
  const shownBrand = info.brand === "store" && (payload as OrderPayload)?.store?.name ? oneLine((payload as OrderPayload).store.name, 80) : brandName;
  const { html, text } = layout(doc, l, info.brand, shownBrand);
  return { subject: oneLine(doc.subject, 200), html, text };
}
