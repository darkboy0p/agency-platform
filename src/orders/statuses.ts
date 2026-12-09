/** The order workflow: what each step is called, what the customer is told, and how the dashboard groups them. */
export const ORDER_STATUSES = ["new", "under_review", "contacted", "discussion", "awaiting_payment", "payment_received", "approved", "in_development", "testing", "ready_for_handover", "completed", "rejected", "cancelled"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const STATUS_LABEL: Record<OrderStatus, string> = {
  new: "New", under_review: "Under review", contacted: "Contacted", discussion: "Discussion", awaiting_payment: "Awaiting payment", payment_received: "Payment received", approved: "Approved",
  in_development: "In development", testing: "Testing", ready_for_handover: "Ready for handover", completed: "Completed", rejected: "Rejected", cancelled: "Cancelled",
};
/** Shown to the customer on the tracking page. Never mentions private notes. */
export const STATUS_PUBLIC_TEXT: Record<OrderStatus, string> = {
  new: "We received your order request.", under_review: "We are reading your requirements.", contacted: "We have contacted you or tried to. Please check your phone or messages.",
  discussion: "We are discussing your requirements with you.", awaiting_payment: "We are waiting for your payment to continue.", payment_received: "We received your payment. Thank you.",
  approved: "Your order is approved. We will start work soon.", in_development: "We are building your store.", testing: "We are testing your store.",
  ready_for_handover: "Your store is ready. We will send you your login details.", completed: "Your order is complete.", rejected: "We could not accept this order. Please contact us if you have questions.", cancelled: "This order was cancelled.",
};
export const STATUS_GROUPS = {
  new: ["new"] as OrderStatus[],
  pending: ["under_review", "contacted", "discussion", "awaiting_payment", "payment_received"] as OrderStatus[],
  approved: ["approved"] as OrderStatus[],
  development: ["in_development", "testing", "ready_for_handover"] as OrderStatus[],
  completed: ["completed"] as OrderStatus[],
  cancelled: ["rejected", "cancelled"] as OrderStatus[],
};
export type StatusGroup = keyof typeof STATUS_GROUPS;
export const isStatus = (v: unknown): v is OrderStatus => (ORDER_STATUSES as readonly unknown[]).includes(v);
export const isGroup = (v: unknown): v is StatusGroup => typeof v === "string" && Object.prototype.hasOwnProperty.call(STATUS_GROUPS, v);
/** Statuses a store may still be linked to an order in. A closed order cannot get a new store. */
export const CLOSED: OrderStatus[] = ["rejected", "cancelled", "completed"];

export const PREFERRED_CONTACT = ["whatsapp", "phone", "email"] as const;
export const EXPECTED_PRODUCTS = ["", "1-20", "21-100", "101-500", "500+"] as const;
export const FEATURE_WISHES: Record<string, string> = {
  cart: "Shopping cart and checkout", variants: "Product options (size, colour)", discounts: "Discount codes and campaigns", accounts: "Customer accounts",
  courier: "Courier delivery (Steadfast)", reports: "Sales reports", bilingual: "Bangla and English", import: "Import products from a file",
};
