import type { SubError } from "./service";

export const SUB_ERRORS: Record<SubError, string> = {
  not_found: "Client not found.", invalid_plan: "Choose one of the five plans.", plan_inactive: "That plan is switched off for new subscriptions.",
  invalid_period: "Choose monthly or annual billing.", annual_unavailable: "Annual billing is switched off for that plan.",
  template_tier_mismatch: "The client's current template needs a higher plan. Change the template first (Client page), then try again.",
  legacy_agreement: "This client is on an older agreement. Use \"Move to a new plan\" (it asks for a reason and a confirmation).",
  not_legacy: "This client has no older agreement to migrate. Use \"Start subscription\" instead.",
  already_subscribed: "This client already has a subscription.", no_subscription: "This client has no active subscription.",
  status_not_allowed: "The plan can only be changed while the subscription is in its trial or fully active (settle unpaid invoices first).",
  unchanged: "Nothing to change.", downgrade_needs_confirmation: "A downgrade needs the confirmation box ticked.",
  renewal_invoice_paid: "The next period has already been paid, so it cannot be re-priced. Make the change after the next renewal.",
  reason_required: "Write a reason.", confirmation_required: "Tick the confirmation box.", invalid_date: "The date must be today or up to 62 days ahead.",
  has_payments: "Money has already been received on the new subscription, so the migration cannot be rolled back automatically.",
  not_migrated: "Only a migrated subscription can be rolled back.", invalid_input: "One of the values is not valid.",
};
export const SUB_NOTICES: Record<string, string> = {
  started: "Subscription started.", changed: "Plan change saved.", cancelled: "Cancellation saved. Nothing has been deleted.", resumed: "Cancellation withdrawn.",
  migrated: "The client is now on the new plan. The old agreement and its invoices were kept unchanged.", rolled_back: "Migration rolled back. The client is back on its old agreement.",
  plan: "Plan saved. It applies to new subscriptions only; existing subscriptions keep their agreed price.", settings: "Settings saved.",
};
