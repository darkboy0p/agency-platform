import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { normalizeHostname } from "../src/tenancy/hostname";
import { rolePermissions } from "../src/auth/permissions";
const root=process.cwd();
function files(dir:string):string[]{return readdirSync(dir).flatMap(n=>{const p=join(dir,n);return statSync(p).isDirectory()?files(p):[p]})}
describe("Phase 2.7 source security guards",()=>{
 it("every protected admin page has a permission guard",()=>{
  const exempt=new Set(["app/admin/login/page.tsx","app/admin/forgot-password/page.tsx","app/admin/reset-password/[token]/page.tsx","app/admin/not-allowed/page.tsx"]);
  const pages=files(join(root,"app/admin")).filter(p=>p.endsWith("page.tsx"));
  for(const p of pages){const rel=relative(root,p).replaceAll("\\","/");if(exempt.has(rel))continue;expect(readFileSync(p,"utf8"),`${rel} lacks requirePermission`).toMatch(/requirePermission\(/)}
 });
 it("every admin server action is guarded (auth-token flows are explicitly exempt)",()=>{
  const exempt=new Set(["loginAction","logoutAction","adminForgotPasswordAction","adminResetPasswordAction"]);
  for(const p of files(join(root,"app/admin")).filter(p=>p.endsWith("actions.ts"))){const src=readFileSync(p,"utf8");const matches=[...src.matchAll(/export async function (\w+)\s*\(/g)];for(let i=0;i<matches.length;i++){const m=matches[i];if(exempt.has(m[1]))continue;const body=src.slice(m.index!,matches[i+1]?.index??src.length);expect(body,`${relative(root,p)}:${m[1]} lacks authorization`).toMatch(/requirePermission\(/)}}
 });
 it("login and password-reset entry points remain restricted to platform hosts",()=>{
  const authFiles=["app/admin/login/page.tsx","app/admin/forgot-password/page.tsx","app/admin/reset-password/[token]/page.tsx","app/admin/actions.ts","app/admin/reset-actions.ts"];
  for(const f of authFiles) expect(readFileSync(join(root,f),"utf8"),f).toContain("assertAdminHost");
 });
 it("every admin route handler has a route-level permission guard",()=>{
  const routes=files(join(root,"app/admin")).filter(p=>p.endsWith("route.ts"));
  for(const p of routes) expect(readFileSync(p,"utf8"),relative(root,p)).toMatch(/requirePermissionForRoute\(/);
 });
 it("client export route explicitly requires clients.export",()=>{const s=readFileSync(join(root,"app/admin/clients/[slug]/export/route.ts"),"utf8");expect(s).toContain('requirePermissionForRoute("clients.export")')});
 it("roles are distinct and read-only does not receive management permissions",()=>{
  expect(rolePermissions("owner")).toContain("admins.manage");
  expect(rolePermissions("read_only")).toContain("clients.view");
  expect(rolePermissions("read_only")).not.toContain("clients.create");
  expect(rolePermissions("read_only")).not.toContain("admins.manage");
 });
 it("tenant identity is derived from the verified Host, never a browser tenant id",()=>{
  const source=files(join(root,"app")).concat(files(join(root,"src"))).filter(p=>/\.(ts|tsx)$/.test(p)).map(p=>readFileSync(p,"utf8")).join("\n");
  expect(source).not.toMatch(/formData\.get\(["']tenant_?id["']\)/i);
  expect(source).not.toMatch(/searchParams\.get\(["']tenant_?id["']\)/i);
  expect(source).not.toMatch(/req(?:uest)?\.json\(\)[\s\S]{0,300}tenant_?id/i);
  expect(readFileSync(join(root,"src/tenancy/resolver.ts"),"utf8")).toMatch(/d\.status = 'verified'/);
 });
 it("rejects malformed hostnames and permits only valid punycode double hyphens",()=>{
  for(const bad of ["foo_bar.com","foo@bar.com","foo/bar.com","foo--bar.com","foo.com/path","foo.com\n.evil","foo..com","xn--ab--cd.de","-foo.com","foo-.com","foo.123"])expect(normalizeHostname(bad)).toBeNull();
  expect(normalizeHostname("WWW.Example.COM.")).toBe("www.example.com");
  expect(normalizeHostname("95.167.57.41")).toBe("95.167.57.41");
  expect(normalizeHostname("95.167.57.999")).toBeNull();
  expect(normalizeHostname("xn--bcher-kva.de")).toBe("xn--bcher-kva.de");
 });
});
