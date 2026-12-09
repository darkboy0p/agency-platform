import {describe,it,expect} from "vitest";
import pg from "pg";
import {mkdtempSync,copyFileSync,readdirSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";import {join} from "node:path";
import {ADMIN_URL,createTestWorld} from "./helpers";
import {runMigrations} from "../src/db/migrate";
const CONTROL_DIR=join(process.cwd(),"migrations/control");
describe("Phase 2.7 database migration",()=>{
 it("fresh database includes RBAC, domain holder index and immutable audit triggers",async()=>{
  const w=await createTestWorld();try{
   const a=await w.control.query("INSERT INTO platform_admins(email,password_hash) VALUES('new@example.com','test') RETURNING role");expect(a.rows[0].role).toBe("read_only");
   await w.control.query("INSERT INTO platform_admins(email,password_hash,role) VALUES('owner-one@example.com','test','owner')");
   await expect(w.control.query("UPDATE platform_admins SET role='read_only' WHERE email='owner-one@example.com'")).rejects.toThrow(/last active platform owner/);
   await expect(w.control.query("UPDATE platform_admins SET is_active=false WHERE email='owner-one@example.com'")).rejects.toThrow(/last active platform owner/);
   await w.control.query("INSERT INTO platform_admins(email,password_hash,role) VALUES('owner-two@example.com','test','owner')");
   await w.control.query("UPDATE platform_admins SET role='read_only' WHERE email='owner-one@example.com'");
   const triggers=(await w.control.query("SELECT tgname FROM pg_trigger WHERE tgrelid='audit_log'::regclass AND NOT tgisinternal")).rows.map(r=>r.tgname);
   expect(triggers).toContain("audit_log_no_update_delete");expect(triggers).toContain("audit_log_no_truncate");
   const adminTriggers=(await w.control.query("SELECT tgname FROM pg_trigger WHERE tgrelid='platform_admins'::regclass AND NOT tgisinternal")).rows.map(r=>r.tgname);expect(adminTriggers).toContain("platform_admin_last_owner_guard");
   await w.control.query("INSERT INTO audit_log(actor,action) VALUES('test','immutable')");
   await expect(w.control.query("UPDATE audit_log SET action='changed'")).rejects.toThrow(/append-only/);
   await expect(w.control.query("DELETE FROM audit_log")).rejects.toThrow(/append-only/);
   await expect(w.control.query("TRUNCATE audit_log")).rejects.toThrow(/append-only/);
  }finally{await w.cleanup()}
 },180_000);
 it("upgrade promotes existing admins, allows pending claims, and permits one verified www/apex holder",async()=>{
  const admin=new pg.Client({connectionString:ADMIN_URL});await admin.connect();const name=`agency_phase27_${Date.now()}`;await admin.query(`CREATE DATABASE "${name}"`);await admin.end();
  const u=new URL(ADMIN_URL);u.pathname=`/${name}`;const pool=new pg.Pool({connectionString:u.toString(),max:2});const tmp=mkdtempSync(join(tmpdir(),"phase27-mig-"));
  try{
   for(const f of readdirSync(CONTROL_DIR).filter(f=>f<"0013_admin_roles_domains_security.sql"))copyFileSync(join(CONTROL_DIR,f),join(tmp,f));
   await runMigrations(pool,tmp);
   await pool.query("INSERT INTO platform_admins(email,password_hash) VALUES('old@example.com','test')");
   const t=(await pool.query("INSERT INTO tenants(slug,business_name,status) VALUES('tenant-one','Tenant One','active') RETURNING id")).rows[0].id;
   await pool.query("INSERT INTO domains(tenant_id,hostname,status,verify_token) VALUES($1,'claim.example.com','pending','a'),($1,'www.claim.example.com','pending','b')",[t]);
   await runMigrations(pool,CONTROL_DIR);
   expect((await pool.query("SELECT role FROM platform_admins WHERE email='old@example.com'")).rows[0].role).toBe("owner");
   await pool.query("UPDATE domains SET status='verified' WHERE hostname='claim.example.com'");
   await expect(pool.query("UPDATE domains SET status='verified' WHERE hostname='www.claim.example.com'")).rejects.toMatchObject({code:"23505"});
  }finally{await pool.end();const c=new pg.Client({connectionString:ADMIN_URL});await c.connect();await c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);await c.end();rmSync(tmp,{recursive:true,force:true})}
 },180_000);
});
