/** Pure helpers for subscription dates and prices. No database, no clock: everything takes its inputs explicitly. */
export type BillingPeriod = "monthly" | "annual";
export const periodMonths = (p: BillingPeriod): 1 | 12 => (p === "annual" ? 12 : 1);

/** Today's calendar date in Bangladesh (UTC+6, no daylight saving), as YYYY-MM-DD. */
export function todayDhaka(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}
const toUtc = (d: string) => { const [y, m, day] = d.split("-").map(Number); return Date.UTC(y!, m! - 1, day!); };
const fromUtc = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const addDaysTo = (d: string, n: number) => fromUtc(toUtc(d) + n * 86_400_000);
export const daysBetween = (from: string, to: string) => Math.round((toUtc(to) - toUtc(from)) / 86_400_000);

/** Adds whole months but keeps the ORIGINAL day of month where it exists (31 Jan -> 28 Feb -> 31 Mar), never drifting. */
export function addMonthsAnchored(date: string, months: number, anchorDay: number): string {
  const [y, m] = date.split("-").map(Number);
  const idx = (y! * 12 + (m! - 1)) + months;
  const ny = Math.floor(idx / 12), nm = idx % 12;
  const dim = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  return fromUtc(Date.UTC(ny, nm, Math.min(anchorDay, dim)));
}

/** Price of ONE billing period. Annual = monthly price x months charged (10 by default) for 12 months of service. */
export function periodPrice(monthlyBdt: number, period: BillingPeriod, annualMonthsCharged: number): number {
  return period === "annual" ? monthlyBdt * annualMonthsCharged : monthlyBdt;
}
/** What one billing period is worth per month (for revenue figures). */
export function monthlyEquivalent(priceBdt: number, months: number): number { return Math.round(priceBdt / months); }

/**
 * Upgrade in the middle of a period: the customer is credited for the unused part of the old price and charged for the
 * same unused part at the new price. Whole taka, rounded to the nearest taka. Never negative.
 */
export function prorate(oldPrice: number, newPrice: number, periodStart: string, periodEnd: string, today: string): { credit: number; charge: number; amount: number; daysLeft: number; daysTotal: number } {
  const daysTotal = Math.max(1, daysBetween(periodStart, periodEnd));
  const daysLeft = Math.min(daysTotal, Math.max(0, daysBetween(today, periodEnd)));
  const credit = Math.round((oldPrice * daysLeft) / daysTotal);
  const charge = Math.round((newPrice * daysLeft) / daysTotal);
  return { credit, charge, amount: Math.max(0, charge - credit), daysLeft, daysTotal };
}
export const parseIsoDate = (s: unknown): string | null => {
  const v = String(s ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const d = new Date(`${v}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v ? null : v;
};
