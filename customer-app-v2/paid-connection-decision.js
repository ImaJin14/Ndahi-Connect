import { purchasedVoucher, purchaseVoucherDestination } from "./voucher-delivery.js";

// A payment reference is only a lookup hint. The signed-in dashboard must
// contain its confirmed payment and the corresponding voucher before this
// path can proceed. Missing evidence leaves the saved-voucher recovery intact.
export function paidConnectionDestination({ paymentId, dashboard, evidence, hint, hotspotConfigured, approvalRequired }) {
  const fallback = purchaseVoucherDestination(paymentId);
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(paymentId || "")) return fallback;
  const voucher = purchasedVoucher(dashboard || {}, paymentId);
  if (!voucher) return fallback;
  if (voucher.accessType === "home_wisp_unlimited") return "/dashboard#home";
  if (!hint || !hotspotConfigured) return "/dashboard#home";
  if (!evidence || evidence.version !== 1 || !evidence.network || !evidence.hotspot || !evidence.router || !(Date.parse(evidence.expiresAt) > Date.now())) return fallback;
  if (evidence.network?.state !== "confirmed" || evidence.hotspot?.state === "authenticated") return "/dashboard#home";
  if (evidence.router?.state !== "reachable") return fallback;
  // The protected connection request can start a waiting Personal Unlimited
  // bundle. On the legacy router path it must already be active; do not create
  // a synthetic online session just to start it.
  if (!approvalRequired && voucher.status !== "active") return fallback;
  return "/hotspot?start=paid&next=" + encodeURIComponent("/dashboard#home");
}
