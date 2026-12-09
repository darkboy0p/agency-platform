"use server";

import { redirect } from "next/navigation";
import { runtime } from "../../src/web/server";
import { requirePermission } from "../../src/web/adminSession";
import { retryEmail } from "../../src/email/admin";
import { processOutbox } from "../../src/email/queue";
import { dispatchReminders } from "../../src/email/reminders";
import { workerDeps } from "../../src/email/runtime";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export async function retryEmailAction(formData: FormData): Promise<void> {
  const admin = await requirePermission("email.manage");
  const id = String(formData.get("id") ?? "");
  if (!UUID.test(id)) redirect("/admin/email");
  const r = await retryEmail(runtime().control, id, admin.email);
  redirect(`/admin/email?${r.ok ? "ok=retried" : `err=${r.error}`}`);
}
export async function processEmailQueueAction(): Promise<void> {
  const admin = await requirePermission("email.manage");
  const { control, mgr, emailProvider } = runtime();
  if (!emailProvider) redirect("/admin/email?err=email_off");
  await dispatchReminders(control);
  const r = await processOutbox(workerDeps(control, mgr, emailProvider!), { limit: 50 });
  await control.query("INSERT INTO audit_log (actor, action, detail) VALUES ($1,'email.queue_run',$2)", [admin.email, JSON.stringify(r)]);
  redirect(`/admin/email?ran=${r.claimed}-${r.accepted}-${r.retried}-${r.failed}`);
}
