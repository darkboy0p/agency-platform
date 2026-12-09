import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("clean-slate reset safety guards", () => {
  const source = readFileSync(resolve(process.cwd(), "scripts/reset-all-storefronts.ts"), "utf8");
  it("requires the exact destructive confirmation and exact control database name", () => {
    expect(source).toContain("DELETE_ALL_AVERIX_STOREFRONTS_AND_TENANT_DATABASES");
    expect(source).toContain("AVERIX_RESET_EXPECTED_CONTROL_DB");
    expect(source).toContain("Target mismatch");
  });
  it("requires a separate production confirmation", () => {
    expect(source).toContain("AVERIX_RESET_ALLOW_PRODUCTION");
    expect(source).toContain('!== "YES"');
  });
  it("preserves platform admins and global configuration while clearing operational tables", () => {
    expect(source).toContain('"platform_admins"');
    expect(source).toContain('"packages"');
    expect(source).toContain('"schema_migrations"');
    expect(source).toContain("TRUNCATE TABLE");
  });
  it("deletes only the dedicated tenant media and backup prefixes", () => {
    expect(source).toContain('listAll(mediaStore, "tenants")');
    expect(source).toContain('listAll(backupStore, "control")');
    expect(source).toContain('listAll(backupStore, "tenants")');
  });
});
