"use server";
import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { runtime } from "../../src/web/server";
import { isPlatformHost } from "../../src/web/adminAccess";
import { cookies } from "next/headers";
import { createPurchaseRequest, publicOrderId } from "../../src/orders/service";
import { CUSTOMER_COOKIE, getCustomerSession } from "../../src/auth/customerAccounts";

export interface BuyState { error?: string; values?: Record<string, string> }

const FIELDS = ["packageTier", "businessName", "contactName", "phone", "whatsapp", "email", "desiredHostname", "paymentMethod", "message", "businessCategory", "templateKey", "expectedProducts", "preferredContact"] as const;

/** Public order form. It never takes payment; it records the request so the agency can contact the customer. */
export async function submitPurchaseAction(_prev: BuyState, formData: FormData): Promise<BuyState> {
  const { env, control } = runtime();
  if (!isPlatformHost(env, (await headers()).get("host") ?? "")) return { error: "unavailable" };
  const customer = await getCustomerSession(control, (await cookies()).get(CUSTOMER_COOKIE)?.value);
  if (!customer) redirect("/account/login?next=%2Fbuy");
  if (!customer.emailVerifiedAt) redirect("/account/verify-pending");
  const values = Object.fromEntries(FIELDS.map((k) => [k, String(formData.get(k) ?? "").slice(0, 1200)]));
  const v = (k: (typeof FIELDS)[number]) => values[k] ?? "";
  const r = await createPurchaseRequest(control, {
    packageTier: v("packageTier"), businessName: v("businessName"), contactName: customer.fullName, phone: v("phone"), whatsapp: v("whatsapp"),
    email: customer.email, customerId: customer.id, desiredHostname: v("desiredHostname"), paymentMethod: v("paymentMethod"), message: v("message"), businessCategory: v("businessCategory"),
    templateKey: v("templateKey"), expectedProducts: v("expectedProducts"), preferredContact: v("preferredContact"),
    requiredFeatures: formData.getAll("requiredFeatures").map(String).slice(0, 12), needsCustomDomain: formData.get("needsCustomDomain") === "on", website: String(formData.get("website") ?? ""),
  }, env.SECRETS_MASTER_KEY);
  if (!r.ok) return { error: r.error, values };
  if (!r.id || !r.orderNumber || !r.code) redirect("/buy/thanks");
  // The tracking code is shown once. It travels in a short-lived private cookie, never in the address bar or the browser history.
  (await cookies()).set("order_flash", JSON.stringify({ id: publicOrderId(r.orderNumber), code: r.code }), { httpOnly: true, sameSite: "lax", path: "/buy", maxAge: 600, secure: env.APP_ENV !== "development" });
  redirect("/buy/thanks");
}
