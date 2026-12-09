"use server";

import { redirect } from "next/navigation";
import { runtime } from "../../src/web/server";
import { requirePermission } from "../../src/web/adminSession";
import {
  updatePlan, updateSettings, startSubscription, changePlan, cancelSubscription, resumeSubscription, migrateLegacyClient, rollbackMigration, processAllSubscriptions, type Res,
} from "../../src/subscriptions/service";

const SLUG = /^[a-z0-9][a-z0-9-]{1,40}$/;
const str = (v: FormDataEntryValue | null, max = 300) => (typeof v === "string" ? v.slice(0, max) : "");
const slugOf = (f: FormData) => { const s = str(f.get("slug"), 50); if (!SLUG.test(s)) redirect("/admin/subscriptions"); return s; };
const done = (slug: string, r: Res<object>, ok: string): never => redirect(`/admin/subscriptions/${slug}?${r.ok ? `ok=${ok}` : `err=${r.error}`}`);
const home = (r: Res<object>, ok: string): never => redirect(`/admin/subscriptions?${r.ok ? `ok=${ok}` : `err=${r.error}`}`);

// Every action re-checks the administrator's login and takes every price and plan from the SERVER, never from the browser.
export async function savePlanAction(formData: FormData): Promise<void> {
  const admin = await requirePermission("subscriptions.manage");
  const tier = Number(str(formData.get("tier"), 2));
  home(await updatePlan(runtime().control, tier, {
    name: str(formData.get("name"), 40), monthlyBdt: str(formData.get("monthlyBdt"), 9), annualMonthsCharged: str(formData.get("annualMonthsCharged"), 2),
    annualEnabled: formData.get("annualEnabled") === "on", active: formData.get("active") === "on",
  }, admin.email), "plan");
}
export async function saveSubscriptionSettingsAction(formData: FormData): Promise<void> {
  const admin = await requirePermission("subscriptions.manage");
  home(await updateSettings(runtime().control, {
    trialEnabled: formData.get("trialEnabled") === "on", trialDays: str(formData.get("trialDays"), 3), graceDays: str(formData.get("graceDays"), 3),
    invoiceLeadDays: str(formData.get("invoiceLeadDays"), 3), reminderDays: str(formData.get("reminderDays"), 40),
  }, admin.email), "settings");
}
export async function runSubscriptionsNowAction(): Promise<void> {
  const admin = await requirePermission("subscriptions.manage");
  const r = await processAllSubscriptions(runtime().control, new Date(), admin.email);
  redirect(`/admin/subscriptions?ran=${r.processed}-${r.invoicesCreated}-${r.renewed}-${r.suspended}-${r.reactivated}-${r.expired}`);
}
export async function startSubscriptionAction(formData: FormData): Promise<void> {
  const admin = await requirePermission("subscriptions.manage"); const slug = slugOf(formData);
  done(slug, await startSubscription(runtime().control, slug, { tier: str(formData.get("tier"), 2), period: str(formData.get("period"), 10), useTrial: formData.get("noTrial") !== "on" }, admin.email), "started");
}
export async function changePlanAction(formData: FormData): Promise<void> {
  const admin = await requirePermission("subscriptions.manage"); const slug = slugOf(formData);
  done(slug, await changePlan(runtime().control, slug, { tier: str(formData.get("tier"), 2), period: str(formData.get("period"), 10), confirmDowngrade: formData.get("confirmDowngrade") === "on" }, admin.email), "changed");
}
export async function cancelSubscriptionAction(formData: FormData): Promise<void> {
  const admin = await requirePermission("subscriptions.manage"); const slug = slugOf(formData);
  done(slug, await cancelSubscription(runtime().control, slug, { atPeriodEnd: str(formData.get("when"), 10) !== "now", reason: str(formData.get("reason")) }, admin.email), "cancelled");
}
export async function resumeSubscriptionAction(formData: FormData): Promise<void> {
  const admin = await requirePermission("subscriptions.manage"); const slug = slugOf(formData);
  done(slug, await resumeSubscription(runtime().control, slug, admin.email), "resumed");
}
export async function migrateLegacyAction(formData: FormData): Promise<void> {
  const admin = await requirePermission("subscriptions.manage"); const slug = slugOf(formData);
  done(slug, await migrateLegacyClient(runtime().control, slug, {
    tier: str(formData.get("tier"), 2), period: str(formData.get("period"), 10), effectiveOn: str(formData.get("effectiveOn"), 10), reason: str(formData.get("reason")), confirm: formData.get("confirm") === "on",
  }, admin.email), "migrated");
}
export async function rollbackMigrationAction(formData: FormData): Promise<void> {
  const admin = await requirePermission("subscriptions.manage"); const slug = slugOf(formData);
  done(slug, await rollbackMigration(runtime().control, slug, str(formData.get("reason")), admin.email), "rolled_back");
}
