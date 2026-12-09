"use server";

import { redirect } from "next/navigation";
import { requireStaff, storeContext } from "../../src/web/storeSession";
import { runtime, kickEmails } from "../../src/web/server";
import { saveNotificationSettings } from "../../src/email/orderMail";
import { requestStaffPasswordReset, completeStaffPasswordReset } from "../../src/email/passwordReset";

const str = (f: FormData, k: string, max: number) => { const v = f.get(k); return typeof v === "string" ? v.slice(0, max) : ""; };

/** Store owner's own notification choices. Customer order confirmations and security emails cannot be switched off from here. */
export async function saveNotificationSettingsAction(formData: FormData): Promise<void> {
  const { pool, staff } = await requireStaff();
  const r = await saveNotificationSettings(pool, {
    newOrderEmail: formData.get("newOrderEmail") === "on", statusEmails: formData.get("statusEmails") === "on", shipmentEmails: formData.get("shipmentEmails") === "on",
    notifyAddress: str(formData, "notifyAddress", 254), replyToAddress: str(formData, "replyToAddress", 254), contactPhone: str(formData, "contactPhone", 30), language: str(formData, "language", 4),
  }, staff.email);
  redirect(r.ok ? "/dashboard/notifications?notice=saved" : `/dashboard/notifications?error=${r.error}`);
}

/** Always answers the same way, whether or not the address has an account. */
export async function storeForgotPasswordAction(formData: FormData): Promise<void> {
  const ctx = await storeContext();
  await requestStaffPasswordReset(runtime().control, ctx.pool, ctx.tenant.tenantId, str(formData, "email", 254));
  kickEmails();
  redirect("/dashboard/forgot-password?sent=1");
}
export async function storeResetPasswordAction(formData: FormData): Promise<void> {
  const ctx = await storeContext();
  const token = str(formData, "token", 80);
  const pw = str(formData, "password", 1000), again = str(formData, "again", 1000);
  if (pw !== again) redirect(`/dashboard/reset-password/${encodeURIComponent(token)}?error=mismatch`);
  const r = await completeStaffPasswordReset(runtime().control, ctx.pool, ctx.tenant.tenantId, token, pw);
  if (!r.ok) redirect(r.error === "weak_password" ? `/dashboard/reset-password/${encodeURIComponent(token)}?error=weak` : "/dashboard/forgot-password?invalid=1");
  kickEmails();
  redirect("/dashboard/login?reset=1");
}
