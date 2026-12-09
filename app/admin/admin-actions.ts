"use server";
import { redirect } from "next/navigation";
import { requirePermission, adminPermissionSet } from "../../src/web/adminSession";
import { runtime } from "../../src/web/server";
import { createPlatformAdmin } from "../../src/auth/admins";
import { rolePermissions, isPermission, type AdminRole } from "../../src/auth/permissions";
async function tx(control:any, fn:(db:any)=>Promise<void>){const db=await control.connect();try{await db.query("BEGIN");await fn(db);await db.query("COMMIT")}catch(e){await db.query("ROLLBACK");throw e}finally{db.release()}}
const roles: AdminRole[]=["owner","operations_manager","billing_manager","support","technical","read_only"];
export async function adminManageAction(formData:FormData):Promise<void>{
 const actor=await requirePermission("admins.manage"); const {control}=runtime();
 const targetId=String(formData.get("adminId")??"").slice(0,40); const intent=String(formData.get("intent")??"");
 if(intent==="create"){
  const actorRole=(await control.query("SELECT role FROM platform_admins WHERE id=$1",[actor.adminId])).rows[0]?.role;
  if(actorRole!=="owner") redirect("/admin/administrators?error=owner");
  const email=String(formData.get("email")??"").slice(0,254), password=String(formData.get("password")??"");
  try { const created=await createPlatformAdmin(control,email,password); await control.query("INSERT INTO audit_log(actor,action,detail) VALUES($1,'admin.created',$2)",[actor.email,JSON.stringify({email:created.email,role:"read_only"})]); }
  catch { redirect("/admin/administrators?error=create"); }
  redirect("/admin/administrators?notice=created");
 }
 if(!targetId || targetId===actor.adminId) redirect("/admin/administrators?error=self");
 const target=(await control.query("SELECT id,email,role,is_active FROM platform_admins WHERE id=$1",[targetId])).rows[0];
 if(!target) redirect("/admin/administrators?error=missing");
 const actorPerms=await adminPermissionSet(actor);
 const currentOverrides=(await control.query("SELECT permission,effect FROM admin_permission_overrides WHERE admin_id=$1",[targetId])).rows;
 const current=new Set(rolePermissions(target.role)); for(const o of currentOverrides){if(o.effect==='grant')current.add(o.permission);else current.delete(o.permission);}
 if([...current].some(p=>!actorPerms.has(p))) redirect("/admin/administrators?error=scope");
 if(intent==="role"){
  const role=String(formData.get("role")??"") as AdminRole; if(!roles.includes(role)) redirect("/admin/administrators?error=role");
  if(role==="owner" && (await control.query("SELECT role FROM platform_admins WHERE id=$1",[actor.adminId])).rows[0]?.role!=="owner") redirect("/admin/administrators?error=owner");
  const next=new Set(rolePermissions(role)); if([...next].some(p=>!actorPerms.has(p))) redirect("/admin/administrators?error=scope");
  if(target.role==="owner" && role!=="owner" && Number((await control.query("SELECT count(*)::int n FROM platform_admins WHERE role='owner' AND is_active=true")).rows[0].n)<=1) redirect("/admin/administrators?error=last_owner");
  try { await tx(control,async db=>{
   const updated=await db.query("UPDATE platform_admins SET role=$2 WHERE id=$1 AND role=$3 AND is_active=$4",[targetId,role,target.role,target.is_active]);if(!updated.rowCount)throw new Error("stale");
   await db.query("DELETE FROM admin_sessions WHERE admin_id=$1",[targetId]);
   await db.query("INSERT INTO audit_log(actor,action,detail) VALUES($1,'admin.role.changed',$2)",[actor.email,JSON.stringify({target:target.email,from:target.role,to:role})]);
  }); } catch { redirect("/admin/administrators?error=concurrent"); }
 } else if(intent==="deactivate" || intent==="activate"){
  if(intent==="deactivate" && target.role==="owner" && Number((await control.query("SELECT count(*)::int n FROM platform_admins WHERE role='owner' AND is_active=true")).rows[0].n)<=1) redirect("/admin/administrators?error=last_owner");
  try { await tx(control,async db=>{
   const updated=await db.query("UPDATE platform_admins SET is_active=$2 WHERE id=$1 AND role=$3 AND is_active=$4",[targetId,intent==="activate",target.role,target.is_active]);if(!updated.rowCount)throw new Error("stale");
   if(intent==="deactivate")await db.query("DELETE FROM admin_sessions WHERE admin_id=$1",[targetId]);
   await db.query("INSERT INTO audit_log(actor,action,detail) VALUES($1,$2,$3)",[actor.email,`admin.${intent}d`,JSON.stringify({target:target.email})]);
  }); } catch { redirect("/admin/administrators?error=concurrent"); }
 } else if(intent==="override"){
  const permission=String(formData.get("permission")??""), effect=String(formData.get("effect")??"");
  if(!isPermission(permission)||!['grant','deny'].includes(effect)) redirect("/admin/administrators?error=override");
  if(target.role==='owner' && target.is_active && effect==='deny' && Number((await control.query("SELECT count(*)::int n FROM platform_admins WHERE role='owner' AND is_active=true")).rows[0].n)<=1) redirect("/admin/administrators?error=last_owner");
  if(effect==='grant'&&!actorPerms.has(permission)) redirect("/admin/administrators?error=scope");
  await tx(control,async db=>{
   await db.query("INSERT INTO admin_permission_overrides(admin_id,permission,effect,updated_by) VALUES($1,$2,$3,$4) ON CONFLICT(admin_id,permission) DO UPDATE SET effect=EXCLUDED.effect,updated_by=EXCLUDED.updated_by,updated_at=now()",[targetId,permission,effect,actor.adminId]);
   await db.query("DELETE FROM admin_sessions WHERE admin_id=$1",[targetId]);
   await db.query("INSERT INTO audit_log(actor,action,detail) VALUES($1,'admin.permission.override',$2)",[actor.email,JSON.stringify({target:target.email,permission,effect})]);
  });
 } else redirect("/admin/administrators?error=action");
 redirect("/admin/administrators?notice=updated");
}
