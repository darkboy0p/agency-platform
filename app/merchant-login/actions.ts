"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { runtime } from "../../src/web/server";
import { isPlatformHost } from "../../src/web/adminAccess";
import { normalizeHostname } from "../../src/tenancy/hostname";

export async function routeMerchantLogin(formData: FormData): Promise<void> {
  const { env, control } = runtime();
  const requestHost = (await headers()).get("host") ?? "";
  if (!isPlatformHost(env, requestHost)) redirect("/");
  const raw = String(formData.get("shopDomain") ?? "").trim();
  const hostname = normalizeHostname(raw);
  if (!hostname || /[:/?#@\\]/.test(raw) || isPlatformHost(env, hostname)) redirect("/merchant-login?error=invalid");
  const result = await control.query(
    `SELECT d.hostname FROM domains d JOIN tenants t ON t.id=d.tenant_id
     WHERE d.hostname=$1 AND d.status='verified' AND t.status='active' AND d.status<>'removed' LIMIT 1`,
    [hostname],
  );
  if (!result.rows[0]) redirect("/merchant-login?error=not_found");
  redirect(`https://${hostname}/dashboard/login`);
}
