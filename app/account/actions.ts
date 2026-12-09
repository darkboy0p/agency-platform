"use server";
import { cookies, headers } from "next/headers";
import { randomUUID } from "node:crypto";
import { redirect } from "next/navigation";
import { runtime, kickEmails } from "../../src/web/server";
import { isPlatformHost } from "../../src/web/adminAccess";
import { CUSTOMER_COOKIE, customerLogin, registerCustomer, getCustomerSession, revokeCustomerSession, updateCustomerProfile, issueCustomerVerification } from "../../src/auth/customerAccounts";
import { enqueueEmail } from "../../src/email/queue";
import { requestCustomerPasswordReset, completeCustomerPasswordReset } from "../../src/email/passwordReset";

const ipOf = (h: Headers) => (h.get("x-forwarded-for")?.split(",")[0] ?? h.get("x-real-ip") ?? "unknown").trim().slice(0,64);
const safeNext = (v: unknown) => { const s=String(v??""); return s.startsWith("/") && !s.startsWith("//") && !s.includes("\\") && s.length<300 ? s : "/account"; };
async function assertPlatform() { const {env}=runtime(); if(!isPlatformHost(env,(await headers()).get("host")??"")) redirect("/"); }

export async function registerAction(formData: FormData): Promise<void> {
  await assertPlatform(); const {env,control,emailProvider}=runtime();
  if (!emailProvider || !env.PUBLIC_BASE_URL) redirect("/account/register?error=email_unavailable");
  const h=await headers();
  const r=await registerCustomer(control,{name:formData.get("name"),email:formData.get("email"),password:formData.get("password"),ip:ipOf(h)});
  if(!r.ok) redirect(`/account/register?error=${r.error}`);
  const next=safeNext(formData.get("next"));
  const link=await issueCustomerVerification(control,r.customer,env.PUBLIC_BASE_URL,next);
  if(!link) redirect("/account/register?error=try_later");
  const queued = await enqueueEmail(control,{eventKey:`platform.customer.verify.${r.customer.id}.${randomUUID()}`,template:"platform_customer_email_verification",recipient:{email:r.customer.email},payload:{url:link.url,expiresMinutes:link.expiresMinutes},throttlePerHour:3});
  await kickEmails();
  const delivery = (await control.query("SELECT status FROM email_outbox WHERE id=$1",[queued.id])).rows[0]?.status ?? queued.status;
  redirect(`/account/verify-pending?sent=1&delivery=${encodeURIComponent(delivery)}&next=${encodeURIComponent(next)}`);
}
export async function loginAction(formData: FormData): Promise<void> {
  await assertPlatform(); const {control,env}=runtime(), h=await headers();
  const r=await customerLogin(control,{email:formData.get("email"),password:formData.get("password"),ip:ipOf(h),userAgent:h.get("user-agent")??undefined});
  if(!r.ok) redirect(`/account/login?error=${r.error}&next=${encodeURIComponent(safeNext(formData.get("next")))}`);
  (await cookies()).set(CUSTOMER_COOKIE,r.token,{httpOnly:true,sameSite:"lax",secure:env.APP_ENV!=="development",path:"/",expires:r.expiresAt});
  redirect(safeNext(formData.get("next")));
}
export async function logoutAction(): Promise<void> {
  await assertPlatform(); const jar=await cookies(), {control}=runtime();
  await revokeCustomerSession(control,jar.get(CUSTOMER_COOKIE)?.value); jar.delete({name:CUSTOMER_COOKIE,path:"/"}); redirect("/account/login");
}
export async function resendVerificationByEmailAction(formData: FormData): Promise<void> {
  await assertPlatform(); const {control,env,emailProvider}=runtime();
  const email=String(formData.get("email")??"").trim().toLowerCase();
  const next=safeNext(formData.get("next"));
  if(emailProvider && env.PUBLIC_BASE_URL && email.length<=254) {
    const row=(await control.query("SELECT id,email,full_name,email_verified_at FROM platform_customers WHERE email_normalized=$1 AND is_active",[email])).rows[0];
    if(row && !row.email_verified_at) {
      const link=await issueCustomerVerification(control,{id:row.id,email:row.email,fullName:row.full_name,emailVerifiedAt:null},env.PUBLIC_BASE_URL,next);
      if(!link) redirect(`/account/verify-pending?error=1&next=${encodeURIComponent(next)}`);
      const queued = await enqueueEmail(control,{eventKey:`platform.customer.verify.resend.${row.id}.${randomUUID()}`,template:"platform_customer_email_verification",recipient:{email:row.email},payload:{url:link.url,expiresMinutes:link.expiresMinutes},throttlePerHour:3});
      await kickEmails();
      const delivery = (await control.query("SELECT status FROM email_outbox WHERE id=$1",[queued.id])).rows[0]?.status ?? queued.status;
      redirect(`/account/verify-pending?sent=1&delivery=${encodeURIComponent(delivery)}&next=${encodeURIComponent(next)}`);
    }
  }
  redirect(`/account/verify-pending?sent=1&next=${encodeURIComponent(next)}`);
}

export async function forgotCustomerPasswordAction(formData: FormData): Promise<void> {
  await assertPlatform();
  const { control } = runtime();
  await requestCustomerPasswordReset(control, String(formData.get("email") ?? "").slice(0, 254));
  await kickEmails();
  redirect("/account/forgot-password?sent=1");
}

export async function resetCustomerPasswordAction(formData: FormData): Promise<void> {
  await assertPlatform();
  const { control } = runtime();
  const token = String(formData.get("token") ?? "").slice(0, 80);
  const password = String(formData.get("password") ?? "").slice(0, 1000);
  const again = String(formData.get("again") ?? "").slice(0, 1000);
  if (password !== again) redirect(`/account/reset-password/${encodeURIComponent(token)}?error=mismatch`);
  const result = await completeCustomerPasswordReset(control, token, password);
  if (!result.ok) redirect(result.error === "weak_password"
    ? `/account/reset-password/${encodeURIComponent(token)}?error=weak`
    : "/account/forgot-password?invalid=1");
  await kickEmails();
  redirect("/account/login?reset=1");
}

export async function updateProfileAction(formData: FormData): Promise<void> {
  await assertPlatform(); const {control}=runtime(),jar=await cookies();
  const c=await getCustomerSession(control,jar.get(CUSTOMER_COOKIE)?.value); if(!c) redirect("/account/login");
  const ok=await updateCustomerProfile(control,c.id,formData.get("name")); redirect(ok?"/account?updated=1":"/account?error=name");
}
