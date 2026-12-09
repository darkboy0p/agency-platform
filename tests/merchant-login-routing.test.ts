import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

describe("merchant login entry routing", () => {
  it("only redirects after exact verified-domain and active-tenant lookup", () => {
    const action = readFileSync(new URL("../app/merchant-login/actions.ts", import.meta.url), "utf8");
    expect(action).toContain("normalizeHostname(raw)");
    expect(action).toContain("d.status='verified'");
    expect(action).toContain("t.status='active'");
    expect(action).toContain("https://${hostname}/dashboard/login");
    expect(action).not.toContain("redirect(raw)");
  });
  it("routes public merchant login links through the platform resolver", () => {
    for (const file of ["../app/page.tsx", "../app/pricing/page.tsx"]) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      expect(source).toContain('href="/merchant-login"');
      expect(source).toContain('href="/account/login"');
      expect(source).not.toContain('href="/dashboard/login"');
    }
  });
  it("keeps admin login separate and redirects the legacy platform dashboard login", () => {
    const login = readFileSync(new URL("../app/dashboard/login/page.tsx", import.meta.url), "utf8");
    expect(login).toContain('redirect("/merchant-login")');
    const admin = readFileSync(new URL("../app/admin/login/page.tsx", import.meta.url), "utf8");
    expect(admin).toContain('"/admin"');
  });
});
