import { NextRequest, NextResponse } from "next/server";
import { normalizeHostname } from "./src/tenancy/hostname";
export function middleware(req: NextRequest) {
 const path=req.nextUrl.pathname;
 if(path.startsWith("/_next/") || path==="/favicon.ico") return NextResponse.next();
 const raw=req.headers.get("host") ?? "";
 const localDev=process.env.APP_ENV!=="production" && /^(localhost|admin\.localhost|127\.0\.0\.1)(:\d+)?$/.test(raw.toLowerCase());
 const host=normalizeHostname(raw) ?? (localDev ? raw.replace(/:\d+$/, "") : null);
 if(!host) return new NextResponse("Invalid Host header",{status:400});
 const forwardedProto=req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
 const secure=forwardedProto ? forwardedProto==="https" : req.nextUrl.protocol==="https:";
 // Health remains reachable over plain HTTP for process/load-balancer checks, but still rejects hostile Host headers.
 if(path==="/api/health") { const health=NextResponse.next(); if(secure)health.headers.set("Strict-Transport-Security","max-age=31536000; includeSubDomains"); return health; }
 const res=!secure && process.env.APP_ENV==="production"
   ? NextResponse.redirect(new URL(`https://${host}${req.nextUrl.pathname}${req.nextUrl.search}`),308)
   : NextResponse.next();
 if(secure) res.headers.set("Strict-Transport-Security","max-age=31536000; includeSubDomains");
 res.headers.set("X-Content-Type-Options","nosniff");
 res.headers.set("Referrer-Policy","strict-origin-when-cross-origin");
 res.headers.set("X-Frame-Options","DENY");
 res.headers.set("Permissions-Policy","camera=(), microphone=(), geolocation=()");
 if(path.startsWith("/admin") || path.startsWith("/dashboard")) { res.headers.set("Cache-Control","no-store, max-age=0"); res.headers.set("X-Robots-Tag","noindex, nofollow"); }
 return res;
}
export const config={matcher:["/((?!_next/static|_next/image).*)"]};
