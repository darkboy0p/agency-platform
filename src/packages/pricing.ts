import type { Pool } from "pg";
import { COMPARISON_ROWS, FEATURES, FEATURE_BY_KEY, type FeatureValues } from "./features";
import { getFeatureValues } from "./resolve";
import { listPackages } from "./admin";
import { getSettings } from "./requests";

export interface PricingPackage {
  tier: number; name: string; description: string; setup: number; monthly: number; annual: number | null; annualMonths: number; values: FeatureValues;
  summary: { label: string; value: string; planned: boolean }[];
  features: { key: string; label: string; group: string; kind: "flag" | "limit"; included: boolean; value: boolean | number; planned: boolean; unit?: string }[];
}
export interface PricingData { packages: PricingPackage[]; settings: Record<string, string> }

/** Everything the pricing page needs, read from the database so a price or feature change shows up immediately. */
export async function getPricingData(control: Pool): Promise<PricingData> {
  const pkgs = await listPackages(control);
  // New customers see the subscription plans (name, monthly price, annual price, no setup fee). The older package prices stay
  // in `packages` for the agreements already made; they are never shown to new customers once a plan exists for the tier.
  const plans = new Map((await control.query("SELECT tier, name, monthly_bdt, annual_months_charged, annual_enabled, active FROM subscription_plans")).rows.map((r) => [r.tier as number, r]));
  const packages: PricingPackage[] = [];
  for (const base of pkgs) {
    const plan = plans.get(base.tier);
    if (plan && !plan.active) continue; // switched off for new subscriptions
    const p = plan ? { ...base, name: plan.name as string, setup: 0, monthly: Number(plan.monthly_bdt), annual: plan.annual_enabled ? Number(plan.monthly_bdt) * plan.annual_months_charged : null, annualMonths: plan.annual_months_charged as number }
                   : { ...base, annual: null, annualMonths: 0 };
    const values = await getFeatureValues(control, p.tier);
    packages.push({
      ...p, values,
      summary: COMPARISON_ROWS.map((r) => ({ label: r.label, value: r.show(values), planned: !FEATURE_BY_KEY[r.feature]!.implemented })),
      features: FEATURES.map((f) => ({ key: f.key, label: f.label, group: f.group, kind: f.kind, included: f.kind === "flag" ? Boolean(values[f.key]) : (values[f.key] as number) > 0,
        value: values[f.key]!, planned: !f.implemented, unit: f.unit })),
    });
  }
  return { packages, settings: await getSettings(control) };
}
