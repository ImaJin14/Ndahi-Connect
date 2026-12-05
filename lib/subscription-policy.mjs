import { isWaitingVoucher, waitingWindowOpen } from "./waiting-terms.mjs";

// Purchase eligibility is independent of Wi-Fi coverage and router availability.
// Evaluate server time/quota even when a caller has not run lifecycle cleanup.
// Malformed active records fail closed until reconciled; they cannot prove expiry.
export function activeSubscription(state, customerId, now) {
  const running = (voucher) => {
    if (voucher.customerId !== customerId || voucher.status !== "active") return false;
    const expiresAt = Date.parse(voucher.expiresAt);
    if (Number.isFinite(expiresAt) && expiresAt <= +now) return false;
    if (voucher.quotaBytes !== null && Number.isFinite(voucher.quotaBytes) &&
        Number.isFinite(voucher.usedBytes ?? 0) && (voucher.usedBytes ?? 0) >= voucher.quotaBytes) return false;
    return true;
  };
  // A running bundle comes first, wherever it sits among the rows (owner, 3 Dec):
  // a gift waiting beside it must never hide it from Home.
  return state.vouchers.find(running) || waitingSubscription(state, customerId, now);
}

// A Personal Unlimited bundle bought or given and waiting for its first
// connection (#334) is the customer's bundle: no second one meanwhile.
export function waitingSubscription(state, customerId, now = new Date()) {
  return state.vouchers.find((voucher) => voucher.customerId === customerId && isWaitingVoucher(voucher) && waitingWindowOpen(voucher, now));
}

export function subscriptionPurchaseAccess(state, customer, now) {
  if (customer?.suspended || customer?.status === "suspended") {
    return { allowed: false, code: "ACCOUNT_SUSPENDED", message: "This account is suspended. Contact support before making a payment." };
  }
  const current = customer && activeSubscription(state, customer.id, now);
  // Not started yet (owner, 3 Dec): never "still active" for a bundle that hasn't begun.
  if (current && current.status === "available") {
    return { allowed: false, code: "ACTIVE_BUNDLE_EXISTS", waiting: true,
      message: "You have a bundle waiting to start. It starts when you first connect a device, and you can buy your next bundle once it ends." };
  }
  if (current) {
    return { allowed: false, code: "ACTIVE_BUNDLE_EXISTS",
      message: "Your current bundle is still active. Bundles cannot be stacked, renewed or switched until expiry or data exhaustion. Sign in to connect and continue using your existing bundle." };
  }
  return { allowed: true };
}
