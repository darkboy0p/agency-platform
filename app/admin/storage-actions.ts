"use server";

import { redirect } from "next/navigation";
import { runtime, tenantMediaStorage } from "../../src/web/server";
import { requirePermission } from "../../src/web/adminSession";
import { cutover, rollback } from "../../src/storage/mediaMigration";

const SLUG = /^[a-z0-9][a-z0-9-]{1,40}$/;
/** Admin-only, per client. Copying is done with the command line tool (it can take minutes); these two are instant and reversible. */
async function target(formData: FormData) {
  const admin = await requirePermission("storage.manage");
  const slug = String(formData.get("slug") ?? "");
  if (!SLUG.test(slug)) redirect("/admin/storage");
  const { control, mgr } = runtime();
  const t = (await control.query("SELECT id FROM tenants WHERE slug = $1", [slug])).rows[0];
  if (!t) redirect("/admin/storage?err=not_found");
  return { admin, slug, tenantId: t.id as string, pool: await mgr.getPool(t.id) };
}
export async function cutoverMediaAction(formData: FormData): Promise<void> {
  await requirePermission("storage.manage");
  const { admin, slug, tenantId, pool } = await target(formData);
  const storage = tenantMediaStorage(tenantId);
  if (!storage) redirect("/admin/storage?err=storage_off");
  const r = await cutover(pool, storage!, admin.email);
  redirect(`/admin/storage?${r.ok ? `ok=cutover&slug=${slug}` : `err=${r.error}&slug=${slug}`}`);
}
export async function rollbackMediaAction(formData: FormData): Promise<void> {
  await requirePermission("storage.manage");
  const { admin, slug, pool } = await target(formData);
  await rollback(pool, admin.email);
  redirect(`/admin/storage?ok=rollback&slug=${slug}`);
}
