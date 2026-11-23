"use server";
import { headers } from "next/headers";
import { runtime } from "../../src/web/server";
import { isPlatformHost } from "../../src/web/adminAccess";
import { trackOrder, type TrackView } from "../../src/orders/service";

export interface TrackState { error?: string; view?: Omit<TrackView, "createdAt" | "updatedAt" | "history"> & { createdAt: string; updatedAt: string; history: { label: string; at: string }[] }; orderId?: string }

/** Checks an order with its ID and secret code. The reply never says which of the two was wrong. */
export async function trackOrderAction(_prev: TrackState, formData: FormData): Promise<TrackState> {
  const { env, control } = runtime();
  const h = await headers();
  if (!isPlatformHost(env, h.get("host") ?? "")) return { error: "unavailable" };
  const orderId = String(formData.get("orderId") ?? "").slice(0, 20);
  const ip = (h.get("x-forwarded-for")?.split(",")[0] ?? h.get("x-real-ip") ?? "unknown").trim();
  const r = await trackOrder(control, env.SECRETS_MASTER_KEY, { orderId, code: String(formData.get("code") ?? "").slice(0, 20), ip });
  if (!r.ok) return { error: r.error, orderId };
  const v = r.view;
  return { view: { ...v, createdAt: v.createdAt.toISOString(), updatedAt: v.updatedAt.toISOString(), history: v.history.map((x) => ({ label: x.label, at: x.at.toISOString() })) } };
}
