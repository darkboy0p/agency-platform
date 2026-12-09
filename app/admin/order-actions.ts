"use server";
import { redirect } from "next/navigation";
import { requirePermission } from "../../src/web/adminSession";
import { runtime } from "../../src/web/server";
import { addOrderNote, changeStatus, resetTrackingCode } from "../../src/orders/service";

const s = (f: FormData, k: string, max: number) => { const v = f.get(k); return typeof v === "string" ? v.slice(0, max) : ""; };
const back = (id: string, q: string) => redirect(`/admin/orders/${id}?${q}`);

export async function changeOrderStatusAction(formData: FormData): Promise<void> {
  const admin = await requirePermission("orders.manage");
  const id = s(formData, "id", 50);
  const r = await changeStatus(runtime().control, id, s(formData, "status", 30), admin.email, s(formData, "note", 700));
  back(id, r.ok ? "notice=status" : `error=${r.error}`);
}
export async function addOrderNoteAction(formData: FormData): Promise<void> {
  const admin = await requirePermission("orders.manage");
  const id = s(formData, "id", 50);
  const r = await addOrderNote(runtime().control, id, s(formData, "body", 2000), admin.email);
  back(id, r.ok ? "notice=note" : `error=${r.error}`);
}
export async function resetTrackingCodeAction(formData: FormData): Promise<void> {
  const admin = await requirePermission("orders.manage");
  const id = s(formData, "id", 50);
  const { control, env } = runtime();
  const r = await resetTrackingCode(control, env.SECRETS_MASTER_KEY, id, admin.email);
  back(id, r.ok ? `notice=code&code=${r.code}` : "error=not_found");
}
