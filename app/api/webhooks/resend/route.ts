import { runtime } from "../../../../src/web/server";
import { handleResendWebhook } from "../../../../src/email/webhookHandler";

export const dynamic = "force-dynamic";

/** Resend delivery reports. Verified with the Svix signature before anything is read from the body. See docs/10-email.md. */
export async function POST(req: Request): Promise<Response> {
  const { control, env } = runtime();
  const raw = await req.text();
  const r = await handleResendWebhook(control, env.RESEND_WEBHOOK_SECRET, {
    rawBody: raw, headers: { id: req.headers.get("svix-id"), timestamp: req.headers.get("svix-timestamp"), signature: req.headers.get("svix-signature") },
  });
  return Response.json(r.body, { status: r.status, headers: { "Cache-Control": "no-store" } });
}
