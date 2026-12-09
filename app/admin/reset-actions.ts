"use server";

import { redirect } from "next/navigation";
import { runtime, kickEmails } from "../../src/web/server";
import { assertAdminHost } from "../../src/web/adminSession";
import { requestAdminPasswordReset, completeAdminPasswordReset } from "../../src/email/passwordReset";

const str = (f: FormData, k: string, max: number) => { const v = f.get(k); return typeof v === "string" ? v.slice(0, max) : ""; };
export async function adminForgotPasswordAction(formData: FormData): Promise<void> {
  await assertAdminHost();
  await requestAdminPasswordReset(runtime().control, str(formData, "email", 254));
  kickEmails();
  redirect("/admin/forgot-password?sent=1");
}
export async function adminResetPasswordAction(formData: FormData): Promise<void> {
  await assertAdminHost();
  const token = str(formData, "token", 80), pw = str(formData, "password", 1000), again = str(formData, "again", 1000);
  if (pw !== again) redirect(`/admin/reset-password/${encodeURIComponent(token)}?error=mismatch`);
  const r = await completeAdminPasswordReset(runtime().control, token, pw);
  if (!r.ok) redirect(r.error === "weak_password" ? `/admin/reset-password/${encodeURIComponent(token)}?error=weak` : "/admin/forgot-password?invalid=1");
  kickEmails();
  redirect("/admin/login?reset=1");
}
