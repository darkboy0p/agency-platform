import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { runtime } from "./server";
import { isAdminAllowed } from "./adminAccess";
import { getSessionAdmin, type SessionAdmin } from "../auth/sessions";
import { rolePermissions, isPermission, type Permission } from "../auth/permissions";
export const SESSION_COOKIE = "admin_session";
export async function currentHost(): Promise<string> { return (await headers()).get("host") ?? ""; }
export async function assertAdminHost(): Promise<void> { if (!isAdminAllowed(runtime().env, await currentHost())) notFound(); }
export async function getCurrentAdmin(): Promise<SessionAdmin | null> {
 const token=(await cookies()).get(SESSION_COOKIE)?.value; return getSessionAdmin(runtime().control,token);
}
export async function requireAdmin(): Promise<SessionAdmin> { await assertAdminHost(); const a=await getCurrentAdmin(); if(!a) redirect("/admin/login"); return a; }
export async function adminPermissionSet(admin: SessionAdmin): Promise<Set<string>> {
 const {control}=runtime();
 const row=(await control.query("SELECT role FROM platform_admins WHERE id=$1 AND is_active=true",[admin.adminId])).rows[0];
 if(!row) return new Set();
 const allowed=new Set(rolePermissions(row.role));
 const overrides=(await control.query("SELECT permission,effect FROM admin_permission_overrides WHERE admin_id=$1",[admin.adminId])).rows;
 for(const o of overrides) if(isPermission(o.permission)) { if(o.effect==='grant') allowed.add(o.permission); else allowed.delete(o.permission); }
 return allowed;
}
export async function requirePermission(permission: Permission): Promise<SessionAdmin> {
 const admin=await requireAdmin(); const allowed=await adminPermissionSet(admin);
 if(!allowed.has(permission)) {
  await runtime().control.query("INSERT INTO audit_log(actor,action,detail) VALUES($1,'authorization.denied',$2)",[admin.email,JSON.stringify({permission,path:(await headers()).get('x-pathname')??'admin'})]);
  redirect('/admin/not-allowed');
 }
 return admin;
}
export async function requirePermissionForRoute(permission: Permission): Promise<SessionAdmin | Response> {
 await assertAdminHost(); const admin=await getCurrentAdmin(); if(!admin) return Response.json({error:'unauthorized'}, {status:401});
 const allowed=await adminPermissionSet(admin); if(!allowed.has(permission)) {
  await runtime().control.query("INSERT INTO audit_log(actor,action,detail) VALUES($1,'authorization.denied',$2)",[admin.email,JSON.stringify({permission,route:'admin-api'})]);
  return Response.json({error:'forbidden'}, {status:403});
 }
 return admin;
}
