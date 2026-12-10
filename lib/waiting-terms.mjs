// A few paid gifts and collected kits issued before the waiting flag was
// recorded still carry enough provenance to identify their Personal Unlimited
// bundle. Their length must come from the sale snapshot, never today's offer.
export function isWaitingVoucher(v) {
  if (v?.status !== "available") return false;
  if (v.startsOnFirstConnection === true) return true;
  if (v.startsOnFirstConnection != null || v.accessType !== "personal_unlimited") return false;
  return Boolean((v.giftedBy && v.paymentId) ||
    (v.kit?.orderId && v.customTerms?.id === v.planId && v.customTerms.accessType === v.accessType));
}

// A start asked for inside the window keeps it open while the router prepares
// the bundle (#747): the customer acted in time.
export function waitingWindowOpen(v, now) {
  const asked = Date.parse(v?.startPending?.requestedAt), at = Number.isFinite(asked) ? Math.min(asked, +new Date(now)) : +new Date(now);
  return [v?.startBy, v?.useBy].every((deadline) => !deadline || Date.parse(deadline) > at);
}

export function waitingValidityHours(s, v) {
  if (!isWaitingVoucher(v)) return null;
  let hours = v.validityHours;
  if (hours == null && v.kit?.orderId && v.customTerms?.id === v.planId && v.customTerms.accessType === v.accessType) {
    hours = v.customTerms.validityHours;
  }
  if (hours == null && v.giftedBy && v.paymentId) {
    const payment = (s.payments || []).find((p) => p.id === v.paymentId && p.customerId === v.giftedBy && p.planId === v.planId &&
      p.status === "paid" && p.gift?.voucherId === v.id);
    if (payment?.planSnapshot?.id === v.planId && payment.planSnapshot.accessType === v.accessType) hours = payment.planSnapshot.validityHours;
  }
  return Number.isFinite(hours) && hours > 0 ? hours : null;
}
