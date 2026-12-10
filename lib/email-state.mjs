export const normalizeEmail = (value) => String(value || "").trim().toLowerCase();
export const validEmail = (value) => typeof value === "string" && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
// Existing linked addresses remain usable. New signup addresses need confirmation.
export const linkedEmail = (customer) => validEmail(customer?.email) &&
  (customer.emailVerificationRequired !== true || Boolean(customer.emailVerifiedAt)) ? customer.email : "";
// The address a signed-out buyer typed for this purchase, while it is still the
// account's own (owner, 10 Dec, #748): that purchase's receipt goes to it even
// before it is confirmed. Never a sign-in or recovery address: those take
// linkedEmail, which needs confirmation.
export function purchaseEmail(customer, payment) {
  const typed = normalizeEmail(payment?.guestCheckoutDetails?.email);
  return payment?.checkoutAudience === "guest" && validEmail(typed) && normalizeEmail(customer?.email) === typed ? customer.email : "";
}
