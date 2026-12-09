import { afterAll,beforeAll,describe,expect,it } from "vitest";
import { createTestWorld } from "./helpers";
import { registerCustomer,customerLogin,getCustomerSession,revokeCustomerSession,verifyCustomerEmail,issueCustomerVerification } from "../src/auth/customerAccounts";
import { renderEmail } from "../src/email/templates";

const PASSWORD="correct horse battery staple";
describe("global customer accounts",()=>{
  let w:Awaited<ReturnType<typeof createTestWorld>>;
  beforeAll(async()=>{w=await createTestWorld()},180_000);
  afterAll(async()=>{await w.cleanup()},180_000);
  it("registers one normalized global profile and refuses duplicate emails",async()=>{
    const r=await registerCustomer(w.control,{name:"Test Customer",email:"  Customer@Example.com ",password:PASSWORD,ip:"198.51.100.2"});
    expect(r.ok).toBe(true); if(!r.ok)return;
    expect(r.customer.email).toBe("customer@example.com");
    expect(r.customer.emailVerifiedAt).toBeNull();
    const row=(await w.control.query("SELECT password_hash FROM platform_customers WHERE id=$1",[r.customer.id])).rows[0];
    expect(row.password_hash).toMatch(/^scrypt\$/); expect(row.password_hash).not.toContain(PASSWORD);
    expect(await registerCustomer(w.control,{name:"Other Name",email:"customer@example.com",password:PASSWORD})).toEqual({ok:false,error:"exists"});
  });
  it("requires verification before login and creates hashed sessions after verification",async()=>{
    const r=await registerCustomer(w.control,{name:"Verified Customer",email:"verified@example.com",password:PASSWORD});
    if(!r.ok)throw new Error("registration failed");
    const link=await issueCustomerVerification(w.control,r.customer,"https://averix.example");
    expect(link?.url).toContain("/account/verify?token=");
    expect(renderEmail("platform_customer_email_verification","en",{url:link!.url,expiresMinutes:1440},"AVERIX TECHNOLOGIES").subject).toMatch(/confirm/i);
    expect((await customerLogin(w.control,{email:r.customer.email,password:PASSWORD,ip:"198.51.100.3"})).ok).toBe(false);
    const token=new URL(link!.url).searchParams.get("token")!;
    expect(await verifyCustomerEmail(w.control,token)).toBe(true);
    expect(await verifyCustomerEmail(w.control,token)).toBe(false);
    const login=await customerLogin(w.control,{email:r.customer.email,password:PASSWORD,ip:"198.51.100.4"});
    expect(login.ok).toBe(true); if(!login.ok)return;
    const stored=(await w.control.query("SELECT token_hash FROM platform_customer_sessions WHERE customer_id=$1",[r.customer.id])).rows[0].token_hash;
    expect(stored).not.toBe(login.token); expect(await getCustomerSession(w.control,login.token)).not.toBeNull();
    await revokeCustomerSession(w.control,login.token); expect(await getCustomerSession(w.control,login.token)).toBeNull();
  });
});
