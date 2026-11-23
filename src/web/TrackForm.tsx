"use client";
import { useActionState } from "react";
import { trackOrderAction, type TrackState } from "../../app/track/actions";

const MSG: Record<string, string> = { not_found: "We could not find an order with that ID and code. Please check both and try again.", rate_limited: "Too many attempts. Please wait an hour or contact us.", unavailable: "Tracking is not available here." };
const day = (iso: string) => iso.slice(0, 10);

export function TrackForm() {
  const [state, action, pending] = useActionState<TrackState, FormData>(trackOrderAction, {});
  const v = state.view;
  return (
    <div>
      <form action={action} className="buy-box">
        {state.error && <p className="buy-error" role="alert">{MSG[state.error] ?? "Something went wrong."}</p>}
        <label>Order ID<input name="orderId" required maxLength={20} placeholder="ORD-1001" defaultValue={state.orderId ?? ""} autoCapitalize="characters" spellCheck={false} /></label>
        <label>Tracking code<input name="code" required maxLength={20} placeholder="8 letters and numbers" autoCapitalize="characters" spellCheck={false} autoComplete="off" /></label>
        <button className="btn buy-submit" type="submit" disabled={pending}>{pending ? "Checking..." : "Check my order"}</button>
      </form>
      {v && (
        <section className="buy-box" aria-live="polite">
          <h2 style={{ marginTop: 0 }}>{v.publicId}: {v.statusLabel}</h2>
          <p>{v.statusText}</p>
          <p className="buy-hint">Ordered {day(v.createdAt)}. Last update {day(v.updatedAt)}.</p>
          <ol className="buy-next">{v.history.map((h, i) => <li key={i}><strong>{h.label}</strong> <small>{day(h.at)}</small></li>)}</ol>
        </section>
      )}
    </div>
  );
}
