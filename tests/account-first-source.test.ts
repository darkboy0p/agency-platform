import { describe,it,expect } from "vitest";
import { readFileSync } from "node:fs";
const read=(p:string)=>readFileSync(new URL(p,import.meta.url),"utf8");
describe("account-first website purchase flow",()=>{
  it("requires a verified global customer session in both the buy page and server action",()=>{
    const page=read("../app/buy/page.tsx"), action=read("../app/buy/actions.ts");
    expect(page).toContain("getCustomerSession"); expect(page).toContain("customer.emailVerifiedAt");
    expect(action).toContain("getCustomerSession"); expect(action).toContain("customer.emailVerifiedAt");
    expect(action).toContain("customerId: customer.id"); expect(action).toContain("email: customer.email");
  });
  it("supports multiple sites and scopes both lists to the signed-in account",()=>{
    const migration=read("../migrations/control/0014_customer_accounts.sql"), sites=read("../app/account/sites/page.tsx"), orders=read("../app/account/orders/page.tsx");
    expect(migration).toContain("purchase_requests ADD COLUMN IF NOT EXISTS customer_id");
    expect(migration).toContain("tenants ADD COLUMN IF NOT EXISTS owner_customer_id");
    expect(sites).toContain("WHERE t.owner_customer_id=$1"); expect(orders).toContain("WHERE customer_id=$1");
    expect(sites).not.toContain("LIMIT 1");
  });
  it("uses a distinct platform-branded email verification template",()=>{
    const templates=read("../src/email/templates.ts");
    expect(templates).toContain("platform_customer_email_verification");
    expect(templates).toContain('brand: "platform"');
  });

  it("provides a complete platform customer password recovery flow",()=>{
    const reset=read("../src/email/passwordReset.ts");
    const actions=read("../app/account/actions.ts");
    const forgot=read("../app/account/forgot-password/page.tsx");
    const finish=read("../app/account/reset-password/[token]/page.tsx");
    const login=read("../app/account/login/page.tsx");
    expect(reset).toContain('purpose: "customer_password_reset"');
    expect(reset).toContain('template: "password_reset"');
    expect(reset).toContain('DELETE FROM platform_customer_sessions WHERE customer_id = $1');
    expect(actions).toContain("forgotCustomerPasswordAction");
    expect(actions).toContain("resetCustomerPasswordAction");
    expect(forgot).toContain("forgotCustomerPasswordAction");
    expect(finish).toContain("customerResetTokenValid");
    expect(login).toContain("/account/forgot-password");
  });
  it("waits for an immediate email queue pass and does not claim delivery before the webhook",()=>{
    const actions=read("../app/account/actions.ts");
    const pending=read("../app/account/verify-pending/page.tsx");
    const runtime=read("../src/email/runtime.ts");
    expect(actions).toContain("await kickEmails()");
    expect(pending).toContain("Resend accepted the verification email");
    expect(pending).toContain("has not yet been accepted by Resend");
    expect(runtime).toContain("running.then(() => kickWorker");
  });
});
