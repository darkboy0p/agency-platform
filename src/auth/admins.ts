import type { Pool } from "pg";
import { hashPassword, passwordPolicyError } from "./password";
import { isPermission, rolePermissions } from "./permissions";
export const normalizeEmail = (e: string) => e.trim().toLowerCase();
const EMAIL_RE = /^[^\s@<>"']{1,64}@[^\s@<>"']{1,255}\.[^\s@<>"']{2,}$/;
export class AdminError extends Error {}
export async function createPlatformAdmin(control: Pool, emailRaw: string, password: string): Promise<{ id: string; email: string }> {
 const email=normalizeEmail(emailRaw);if(!EMAIL_RE.test(email)||email.length>254)throw new AdminError("Enter a valid email address.");const problem=passwordPolicyError(password,email);if(problem)throw new AdminError(problem);
 try{const r=await control.query("INSERT INTO platform_admins (email,password_hash) VALUES ($1,$2) RETURNING id",[email,await hashPassword(password)]);await control.query("INSERT INTO audit_log (actor,action,detail) VALUES ($1,'admin.created',$2)",["system",JSON.stringify({email})]);return{id:r.rows[0].id,email};}
 catch(err){if((err as {code?:string}).code==="23505")throw new AdminError("An administrator with that email already exists.");throw err;}
}
/** Deactivation is an admin-management operation: caller identity and effective permissions are mandatory. */
export async function deactivateAdmin(control:Pool,emailRaw:string,actorId:string):Promise<boolean>{
 if(!actorId)throw new AdminError("An authorized administrator is required.");const email=normalizeEmail(emailRaw);
 const actor=(await control.query("SELECT id,email,role FROM platform_admins WHERE id=$1 AND is_active=true",[actorId])).rows[0];
 const target=(await control.query("SELECT id,email,role,is_active FROM platform_admins WHERE email=$1",[email])).rows[0];
 if(!actor||!target) return false;if(actor.id===target.id)throw new AdminError("You cannot change your own access.");
 const getSet=async(id:string,role:string)=>{const set=new Set<string>(rolePermissions(role as any));for(const o of (await control.query("SELECT permission,effect FROM admin_permission_overrides WHERE admin_id=$1",[id])).rows){if(!isPermission(o.permission))continue;if(o.effect==='grant')set.add(o.permission);else set.delete(o.permission);}return set;};
 const actorSet=await getSet(actor.id,actor.role),targetSet=await getSet(target.id,target.role);
 if(!actorSet.has("admins.manage")||[...targetSet].some(p=>!actorSet.has(p)))throw new AdminError("You do not have sufficient permission to change this administrator.");
 const db=await control.connect();try{await db.query("BEGIN");const updated=await db.query("UPDATE platform_admins SET is_active=false WHERE id=$1 AND is_active=true",[target.id]);if(!updated.rowCount){await db.query("ROLLBACK");return false;}await db.query("DELETE FROM admin_sessions WHERE admin_id=$1",[target.id]);await db.query("INSERT INTO audit_log(actor,action,detail) VALUES($1,'admin.deactivated',$2)",[actor.email,JSON.stringify({email:target.email})]);await db.query("COMMIT");return true;}catch(e){await db.query("ROLLBACK");if((e as {message?:string}).message?.includes("last active platform owner"))throw new AdminError("The last active owner cannot be deactivated.");throw e;}finally{db.release();}
}
