"use client";
import { useActionState, useState } from "react";
import { placeOrderAction, type OrderState } from "../../../app/shop-actions";
import { BANGLADESH_DISTRICTS } from "../../data/bangladesh";
import { orderErrorText, PAYMENT_LABELS } from "./messages";

/** The store's payment choices as the checkout needs them. `methods` is only the ones switched on. */
export interface PayInfo { methods: string[]; bkash: string; nagad: string; rocket: string; bank: string }

/** Customer details for an order. Used for a single product request and for the cart checkout (which adds district, area and payment). */
export function OrderForm({ channel, itemsJson, discountCode, submitLabel, note, disabled, pay, district, onDistrict }: {
  channel: "request" | "checkout"; itemsJson: string; discountCode?: string; submitLabel: string; note?: string; disabled?: boolean;
  pay?: PayInfo; district?: string; onDistrict?: (d: string) => void;
}) {
  const [state, action, pending] = useActionState<OrderState, FormData>(placeOrderAction, {});
  const v = state.values ?? {};
  const checkout = channel === "checkout";
  const [upazila, setUpazila] = useState(v.upazila ?? "");
  const [method, setMethod] = useState(v.paymentMethod || pay?.methods[0] || "cod");
  const dist = district ?? v.district ?? "";
  const upazilas = BANGLADESH_DISTRICTS.find((d) => d.nameEn === dist)?.upazilas ?? [];
  const detail = (m: string) => (m === "bkash" ? pay?.bkash : m === "nagad" ? pay?.nagad : m === "rocket" ? pay?.rocket : m === "bank" ? pay?.bank : "");
  return (
    <form action={action}>
      {state.error && <p className="formerr" role="alert">{orderErrorText(state.error, state.item)}</p>}
      <input type="hidden" name="channel" value={channel} />
      <input type="hidden" name="items" value={itemsJson} />
      <input type="hidden" name="discountCode" value={discountCode ?? v.discountCode ?? ""} />
      <label className="field"><span>Your name *</span><input name="name" required minLength={2} maxLength={80} defaultValue={v.name ?? ""} autoComplete="name" /></label>
      <label className="field"><span>Phone number *</span><input name="phone" type="tel" inputMode="tel" required maxLength={20} placeholder="01710000000" defaultValue={v.phone ?? ""} autoComplete="tel" /></label>
      {checkout && (
        <>
          <label className="field"><span>District *</span>
            <select name="district" required value={dist} onChange={(e) => { setUpazila(""); onDistrict?.(e.target.value); }}>
              <option value="">Choose your district</option>
              {BANGLADESH_DISTRICTS.map((d) => <option key={d.id} value={d.nameEn}>{d.nameEn}</option>)}
            </select></label>
          <label className="field"><span>Area / upazila *</span>
            <select name="upazila" required value={upazila} onChange={(e) => setUpazila(e.target.value)} disabled={!dist}>
              <option value="">{dist ? "Choose your area" : "Choose a district first"}</option>
              {upazilas.map((u) => <option key={u.nameEn} value={u.nameEn}>{u.nameEn}</option>)}
            </select></label>
        </>
      )}
      <label className="field"><span>Full delivery address *</span><textarea name="address" required minLength={5} maxLength={300} rows={3} defaultValue={v.address ?? ""} autoComplete="street-address" placeholder={checkout ? "House, road, landmark" : undefined} /></label>
      {!checkout && <label className="field"><span>Area / district (optional)</span><input name="area" maxLength={60} defaultValue={v.area ?? ""} /></label>}
      <label className="field"><span>Email (optional)</span><input name="email" type="email" maxLength={254} defaultValue={v.email ?? ""} autoComplete="email" /></label>
      <label className="field"><span>Note (optional)</span><textarea name="note" maxLength={500} rows={2} defaultValue={v.note ?? ""} /></label>
      {checkout && pay && pay.methods.length > 0 && (
        <fieldset className="field" style={{ border: 0, padding: 0, margin: "0 0 12px" }}>
          <legend style={{ fontWeight: 600, marginBottom: 6 }}>How will you pay? *</legend>
          {pay.methods.map((m) => (
            <label key={m} style={{ display: "block", padding: "4px 0" }}>
              <input type="radio" name="paymentMethod" value={m} checked={method === m} onChange={() => setMethod(m)} /> {PAYMENT_LABELS[m] ?? m}
            </label>
          ))}
          {method !== "cod" && (
            <div style={{ marginTop: 8 }}>
              <p style={{ margin: "0 0 6px", whiteSpace: "pre-wrap" }}>Send the total to <strong>{detail(method)}</strong>, then type the transaction ID below. We confirm your order once the payment arrives.</p>
              <label className="field"><span>Transaction ID *</span><input name="paymentReference" required minLength={6} maxLength={40} defaultValue={v.paymentReference ?? ""} autoComplete="off" /></label>
            </div>
          )}
        </fieldset>
      )}
      <div aria-hidden="true" style={{ position: "absolute", left: "-9999px", height: 0, overflow: "hidden" }}><label>Leave empty<input name="website" tabIndex={-1} autoComplete="off" /></label></div>
      {note && <p style={{ fontSize: ".9rem", opacity: .85 }}>{note}</p>}
      <button className="btn pro" type="submit" disabled={pending || disabled} style={{ border: 0, cursor: "pointer" }}>{pending ? "Sending..." : submitLabel}</button>
    </form>
  );
}
