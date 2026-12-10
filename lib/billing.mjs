import { settlementLoad, settlementLock } from "./settlement-load.mjs";
import { endCardPass } from "./card-pass-state.mjs";
import { readRows } from "./store-selection.mjs";
import { randomUUID } from "node:crypto";
import { PAYMENT_STATES, paymentState, retryAllowed, paymentReference } from "./payment-states.mjs";
import { verificationVerdict, routeToReconciliation } from "./payment-verification.mjs";
import { subscriptionPurchaseAccess } from "./subscription-policy.mjs";
import { enqueueRouterCommand } from "./router-queue.mjs";
import { withCorrelation } from "./correlation.mjs";
import { silentLogger, errorFields } from "./logger.mjs";
import { paymentMethodLabel } from "./receipt.mjs";
import { linkedEmail, purchaseEmail } from "./email-state.mjs";
import {notificationPreferences} from "./notifications.mjs";
import {deliverEmail,emailVersion} from "./email-delivery.mjs";
import { normalizeCameroonPhone, suggestedPaymentNetwork } from "../shared-app/cameroon-phone.js";
import { chargedAmounts, recordProviderCharge } from "./payment-fees.mjs";
import { money } from "./brand.mjs";
import { nextReceiptNumber } from "./receipt-number.mjs";
import { takeBackForPayment } from "./rewards.mjs";
import { CARD, recordCardDetails } from "./card-payments.mjs";
import { reverseReferralForPayment } from "./referrals.mjs";

export const billingPolicyVersion = "2026-11-03";
export const unresolvedPayment = (p) => ["pending", "processing"].includes(p.status) ||
  p.fulfillmentStatus === "needs_review" || ["requested", "pending"].includes(p.refund?.status);
// A checkout the customer abandoned, or that the provider never resolved, stops blocking a
// new one once its request window ends. Late provider confirmations are
// still honoured: a closed payment keeps being checked, every 10 minutes, for lateCheckHours.
const positive = (value, fallback) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : fallback);
export const checkoutTiming = (env = {}) => ({
  pendingSeconds: positive(env.PAYMENT_PENDING_SECONDS, 300),
  graceSeconds: 0, // Deprecated: a local grace period must never extend the request block.
  lateCheckHours: positive(env.PAYMENT_LATE_CHECK_HOURS, 24),
});
// Provider evidence can shorten the request window. Legacy grace deadlines
// cannot extend the actual approval deadline or the private recovery credential.
export const checkoutDeadline = (p) => {
  const dates = [p.gatewayExpiresAt, p.paymentExpiresAt, p.paymentClosesAt].map(Date.parse).filter(Number.isFinite);
  const fallback = Date.parse(p.createdAt) + 300000;
  if (!Number.isFinite(Date.parse(p.paymentExpiresAt)) && Number.isFinite(fallback)) dates.push(fallback);
  return dates.length ? Math.min(...dates) : Date.parse(p.createdAt) + 300000;
};
export const blocksNewCheckout = (p, now, timing = {}) =>
  // Held for support review after the provider reported money taken (#432).
  (Boolean(p.verificationHold) && !p.confirmedAt && !p.refund) ||
  !p.confirmedAt && !p.refund && !p.checkoutClosedAt && !p.providerFailedAt &&
  (["pending", "processing"].includes(p.status) || p.provider !== "mock" && ["failed", "expired", "cancelled"].includes(p.status)) &&
  +now < checkoutDeadline(p, timing);
export function recordGatewayDeadline(p, value) {
  const at = typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(at) || at < Date.parse(p.createdAt)) return;
  const prior = Date.parse(p.gatewayExpiresAt);
  if (!Number.isFinite(prior) || at < prior) p.gatewayExpiresAt = new Date(at).toISOString();
}
// What the provider said about the payer's balance: "low_balance" when it says the
// balance is too low, "check_balance" when its answer also covers account limits.
// The balance has to cover the price plus the Mobile Money fee (#297), so the
// sentence names the total that was asked, or says the fee was in the prompt.
const asked = (p) => {
  const { fee, total } = chargedAmounts(p);
  return fee === null ? `the bundle (${money(p.amount)}) plus the Mobile Money fee shown in your prompt`
    : `${money(total)}: the bundle (${money(p.amount)}) plus the Mobile Money fee (${money(fee)})`;
};
const balanceReasons = {
  low_balance: (p) => `Your Mobile Money balance was below ${asked(p)}, so no money was taken. Add money, then try again or choose a smaller bundle.`,
  check_balance: (p) => `Your Mobile Money provider did not approve this payment, which usually means the balance was too low. No money was taken. Check your balance covers ${asked(p)}, then try again.`,
};
export function recordGatewayFailure(p, verified, now, timing = {}) {
  p.providerFailedAt = now.toISOString();
  if (verified.requestExpired) {
    recordGatewayDeadline(p, now.toISOString());
    p.checkoutClosedAt ||= now.toISOString();
    p.lateCheckUntil ||= new Date(+now + (timing.lateCheckHours ?? 24) * 3600000).toISOString();
    p.nextVerificationAt = new Date(+now + 600000).toISOString();
    p.status = "expired";
    p.failureReason = "Your payment provider reports that this request expired. You can start a new payment.";
    p.failureCode = "declined";
    p.failureState = "expired";
  } else {
    p.status = "failed";
    // Without a clear provider reason, a payer number in the other operator's
    // numbering block (ITU plan, shared-app/cameroon-phone.js) explains the failure.
    // A later read that gives no reason keeps the balance reason already recorded.
    const block = suggestedPaymentNetwork(p.payerPhone);
    // A card has no number block and no wallet balance: the bank declined it.
    p.failureCode = p.network === CARD ? (verified.failureCode === "card_cancelled" ? "card_cancelled" : "card_declined")
      : verified.failureCode || (balanceReasons[p.failureCode] && p.failureCode) ||
      (block && p.network && block !== p.network ? "wrong_network" : "declined");
    // Older portals show this sentence; current ones translate the code.
    p.failureReason = p.network === CARD ? "Your bank declined this card payment. Your card wasn't charged."
      : balanceReasons[p.failureCode]?.(p) || "Your provider confirmed that this payment failed.";
    // The normalized state (#433): the provider's own, else from the reason code, else unclear.
    p.failureState = PAYMENT_STATES.includes(verified.failureState) && !["paid", "pending"].includes(verified.failureState) ? verified.failureState
      : ({ low_balance: "insufficient_funds", check_balance: "insufficient_funds", wrong_network: "invalid_subscriber", card_declined: "cancelled_or_pin", card_cancelled: "cancelled_or_pin" })[p.failureCode] || "unclear";
  }
}
// The reason the customer's failure screen shows (redesign PhonePaymentFailed):
// declined, low_balance, check_balance or wrong_network only after the provider
// confirms the failure, so no money was taken. "timeout" is an unresolved request:
// we keep checking, and the customer is told not to pay again yet. A request that
// never reached the provider has no failure screen reason, but took no money either.
export function paymentFailure(p) {
  if (p.confirmedAt || p.refund || ["paid", "refunded", "refund-pending"].includes(p.status)) return { failureCode: null, moneyTaken: null };
  const ended = ["failed", "expired", "cancelled"].includes(p.status);
  if (["reserved", "rejected"].includes(p.creationState)) return { failureCode: null, moneyTaken: ended ? false : null };
  if (ended && p.providerFailedAt) return { failureCode: p.failureCode || "declined", moneyTaken: false };
  if (p.status === "expired" || ["pending", "processing"].includes(p.status) && (p.verificationError || p.creationState === "uncertain"))
    return { failureCode: "timeout", moneyTaken: null };
  return { failureCode: null, moneyTaken: null };
}
const lateCheckIntervalMs = 600000;
// A receipt that cannot be sent until the customer links an email or turns
// transactional email back on is checked hourly, and straight away once they do
// (retryBlockedReceipts), instead of on every billing pass.
const blockedReceipt = ["needs_email", "disabled"];
export const receiptRecheckMs = 3600000;
export function retryBlockedReceipts(s, customerId) {
  for (const p of s.payments || []) if (p.customerId === customerId && blockedReceipt.includes(p.receiptEmail?.status)) delete p.receiptEmail.recheckAt;
}
// Whether the billing worker has receipt work for this payment now.
export function receiptDue(p, at) {
  if (!(p.confirmedAt || ["paid", "refunded", "refund-pending"].includes(p.status))) return false;
  const row = p.receiptEmail;
  if (!row) return true;
  if (["sent", "cancelled"].includes(row.status) || (row.attempts || 0) >= 5) return false;
  // Delivery stopped for good (after 23 hours) or waiting for its next retry.
  if (row.status === "failed" && !row.nextAttemptAt) return false;
  if (Date.parse(row.nextAttemptAt) > at) return false;
  if (row.status === "sending" && Date.parse(row.leaseUntil) > at) return false;
  return !(blockedReceipt.includes(row.status) && Date.parse(row.recheckAt) > at);
}
export const closedCheckoutMessage = "This payment was not confirmed in time, so it was closed. You can start a new payment. If your provider confirms it later, we will activate it or hold it for support review.";
// Closes an open, unconfirmed checkout past its deadline; returns whether it closed it.
// Paid, refunded and review-held payments are never touched.
export function closeExpiredCheckout(p, now, timing = {}) {
  const open = ["pending", "processing"].includes(p.status) ||
    (["failed", "expired", "cancelled"].includes(p.status) && !p.providerFailedAt);
  if (!open || p.confirmedAt || p.refund || p.fulfillmentStatus === "needs_review" || p.verificationHold || p.checkoutClosedAt) return false;
  const deadline = checkoutDeadline(p, timing);
  if (!(+now >= deadline)) return false;
  p.status = "expired";
  p.checkoutClosedAt = now.toISOString();
  p.lateCheckUntil = new Date(+now + (p.creationState === "reserved" ? 0 : timing.lateCheckHours ?? 24) * 3600000).toISOString();
  p.nextVerificationAt = new Date(+now + lateCheckIntervalMs).toISOString();
  p.failureReason = closedCheckoutMessage;
  return true;
}
const lateCheckOver = (p, now) => Boolean(p.checkoutClosedAt) && !(Date.parse(p.lateCheckUntil) > +now);
// A card payment the customer came back from while Flutterwave's answer was
// unknown (#745): its card page is closed, but nothing proves the card wasn't
// charged. It stays "pending" and is checked again by itself until Flutterwave
// answers or the late-check window ends; meanwhile no new card checkout starts.
export const cardStillChecking = (p, now) => p.network === CARD && Boolean(p.cardCheckingSince) && !p.confirmedAt && !p.refund &&
  !p.providerFailedAt && !p.verificationHold && ["pending", "processing"].includes(p.status) && Date.parse(p.lateCheckUntil) > +now;
export const cardCheckingMessage = "We're still checking your card payment. Don't pay again.";
// Checked every minute for the first hour of "still checking", then every 10 minutes.
const cardCheckingIntervalMs = 60000, cardCheckingFastMs = 3600000;
export function markCardChecking(s, p, now, timing = {}) {
  if (p.confirmedAt || p.refund || p.providerFailedAt || p.verificationHold || !["pending", "processing"].includes(p.status)) return false;
  const at = now.toISOString(), first = !p.cardCheckingSince;
  p.cardCheckingSince ||= at;
  p.checkoutClosedAt ||= at;
  if (!(Date.parse(p.lateCheckUntil) > +now)) p.lateCheckUntil = new Date(+now + (timing.lateCheckHours ?? 24) * 3600000).toISOString();
  p.nextVerificationAt = new Date(+now + cardCheckingIntervalMs).toISOString();
  endCardPass(s, p, () => now);
  return first;
}
// Flutterwave confirmed this card payment took no money: it failed or was
// cancelled, it has no transaction (no card was entered), or the checkout
// never reached the customer. The customer can try again at once; a late
// success is still honoured during the late checks.
export function closeCardCheckout(s, p, now, timing = {}) {
  if (p.confirmedAt || p.refund || p.verificationHold || !["pending", "processing"].includes(p.status) || p.creationState === "reserved") return false;
  const at = now.toISOString();
  p.status = "cancelled";
  p.providerFailedAt = at;
  p.checkoutClosedAt ||= at;
  if (!(Date.parse(p.lateCheckUntil) > +now)) p.lateCheckUntil = new Date(+now + (timing.lateCheckHours ?? 24) * 3600000).toISOString();
  p.nextVerificationAt = new Date(+now + lateCheckIntervalMs).toISOString();
  p.failureCode = "card_cancelled";
  p.failureState = "cancelled_or_pin";
  p.failureReason = "The card page was closed before the payment finished. Your card wasn't charged.";
  delete p.cardCheckingSince;
  delete p.verificationError;
  endCardPass(s, p, () => now);
  return true;
}
// Legacy records use fixed fallback timing; later financial/polling settings
// cannot extend a credential. New reservations snapshot their exact deadline.
export function guestCheckoutDeadline(p) {
  return checkoutDeadline(p);
}
// Whether a checkout is closed for its guest key. Back from the card page with
// the answer unknown (#745) the card page is closed, but the key keeps its own
// deadline, so a success within it still hands over as usual (status, PIN
// setup). It never outlives that deadline.
export const closedForCheckoutKey = (p) => Boolean(p.checkoutClosedAt) && !(p.cardCheckingSince && !p.providerFailedAt);
export function checkoutKeyActive(p, customer, now) {
  if (p.checkoutAudience === "account" || p.checkoutKeyRevokedAt || closedForCheckoutKey(p) || p.providerFailedAt ||
      !(+now < guestCheckoutDeadline(p)) || !["pending", "processing", "paid"].includes(p.status)) return false;
  return !(p.confirmedAt && Date.parse(customer?.pinCreatedAt) >= Date.parse(p.confirmedAt));
}
// After a guest checkout fails or closes, its private key may still read that
// payment's outcome while we keep checking it (lateCheckUntil, or a day after the
// failure), so the customer learns why it didn't go through and can check again.
// Never a confirmed payment (that would disclose its code), never after revocation.
export function checkoutOutcomeReadable(p, now) {
  if (p.checkoutAudience === "account" || p.checkoutKeyRevokedAt || p.confirmedAt || p.refund ||
    !["failed", "expired", "cancelled", "pending", "processing"].includes(p.status)) return false;
  // A saved late-check cutoff is final; otherwise a day after the failure.
  const saved = Date.parse(p.lateCheckUntil), ended = Date.parse(p.providerFailedAt || p.checkoutClosedAt);
  const until = Number.isFinite(saved) ? saved : Number.isFinite(ended) ? ended + 86400000 : 0;
  return +now < until;
}
// 670001245 -> "6•• •• 12 45": enough for the customer to recognise the number.
export function maskedPhone(value) {
  const digits = normalizeCameroonPhone(value);
  return /^6\d{8}$/.test(digits) ? `${digits[0]}•• •• ${digits.slice(5, 7)} ${digits.slice(7)}` : null;
}
// What a closed checkout's key may read: the outcome, with the number masked and
// no request key.
export const outcomeView = (view) => ({ ...view, payerPhone: null, requestKey: undefined });
const receiptEligible = (p) => Boolean(p.confirmedAt || ["paid", "refunded", "refund-pending"].includes(p.status));
// `s` gives a new receipt its short number (#369); without it, the long one.
export function ensureReceipt(p, plan, s) {
  if (!receiptEligible(p)) return null;
  // A historical payment with no date keeps the long number.
  const paidAt = p.confirmedAt || p.createdAt, short = !p.receipt && s && Number.isFinite(Date.parse(paidAt)) ? nextReceiptNumber(s, paidAt) : null;
  p.receipt ??= {
    accessMode: p.accessMode || "direct",
    number: short ? short.number : `NC-${p.id}`, ...(short ? { paymentNumber: short.paymentNumber } : {}), paymentId: p.id, paidAt: p.confirmedAt || p.createdAt,
    provider: p.provider, network: p.network || null, payerPhone: p.payerPhone || null, providerReference: p.providerReference || null,
    ...(p.card ? { card: structuredClone(p.card) } : {}),
    amount: p.amount, currency: p.currency, customerName: p.customerName || "Customer",
    plan: structuredClone(p.planSnapshot || plan || { id: p.planId, name: p.planId }),
    policyVersion: p.policyVersion || null,
  };
  // Enrich old snapshots from the recorded payment, preserving all frozen amounts/allowances.
  if (!p.receipt.network && p.network) p.receipt.network = p.network;
  if (!p.receipt.payerPhone && p.payerPhone) p.receipt.payerPhone = p.payerPhone;
  if (!p.receipt.card && p.card) p.receipt.card = structuredClone(p.card);
  // The Mobile Money fee: what the provider reported charging, else the quote (#297).
  // A reported fee replaces a quoted one; a fee already reported stays as recorded.
  const charged = chargedAmounts(p), reported = Number.isFinite(p.providerFee);
  if (charged.fee !== null && (p.receipt.fee == null || (reported && !p.receipt.feeReported)))
    Object.assign(p.receipt, charged, reported ? { feeReported: true } : {});
  return p.receipt;
}
export function expireCustomerCheckouts(s, customerId, now, timing) {
  const closed = [];
  for (const p of s.payments) if ((!customerId || p.customerId === customerId) && closeExpiredCheckout(p, now, timing)) {
    closed.push({ paymentId: p.id, provider: p.provider, correlationId: p.correlationId, state: p.creationState === "reserved" ? "never_submitted" : "window_elapsed" });
    s.events.push({ id: randomUUID(), at: now.toISOString(), type: "payment.checkout_expired", meta: { paymentId: p.id, provider: p.provider } });
  }
  return closed;
}
export function paymentView(p, { timing = checkoutTiming(), now = new Date() } = {}) {
  const refund = p.refund || (p.status === "refunded" ? { status: "completed" }
    : p.status === "refund-pending" ? { status: "pending", message: "Awaiting provider confirmation." } : null);
  return {
    serverTime: now.toISOString(), paymentExpiresAt: Number.isFinite(checkoutDeadline(p, timing)) ? new Date(checkoutDeadline(p, timing)).toISOString() : null,
    guestAccessExpiresAt: p.checkoutAudience !== "account" && Number.isFinite(guestCheckoutDeadline(p)) ? new Date(guestCheckoutDeadline(p)).toISOString() : null,
    paymentClosesAt: Number.isFinite(checkoutDeadline(p, timing)) ? new Date(checkoutDeadline(p, timing)).toISOString() : null,
    checkoutClosedAt: p.checkoutClosedAt || null, lateCheckUntil: p.lateCheckUntil || null,
    attention: p.fulfillmentStatus === "needs_review" ? "activation_review" : refund && ["requested", "pending"].includes(refund.status) &&
      +now >= Date.parse(refund.requestedAt || refund.updatedAt || p.confirmedAt || p.createdAt) + 86400000 ? "refund_overdue" : null,
    blocksNewCheckout: blocksNewCheckout(p, now, timing),
    // amount is the price; fee and total are what the customer approves (null: shown in the prompt).
    id: p.id, planId: p.planId, plan: p.planSnapshot, amount: p.amount, ...chargedAmounts(p), currency: p.currency,
    provider: p.provider, payerPhone: p.payerPhone || null, payerPhoneMasked: maskedPhone(p.payerPhone), network: p.network || null, card: p.card ? { brand: p.card.brand, last4: p.card.last4 } : null,
    // The card page, while a card payment can still be finished there.
    cardCheckoutUrl: p.network === "card" && ["pending", "processing"].includes(p.status) && /^https:\/\//i.test(p.checkoutUrl || "") ? p.checkoutUrl : null, methodLabel: paymentMethodLabel(p.receipt?.network ? p.receipt : p), providerReference: p.providerReference, status: p.status,
    createdAt: p.createdAt, confirmedAt: p.confirmedAt, action: p.action, requestKey: p.requestKey,
    replaceVoucherId: p.replaceVoucherId,
    fulfillmentStatus: p.fulfillmentStatus, failureReason: p.failureReason, ...paymentFailure(p),
    // #433: the normalized state, whether a retry is safe, the reference to quote,
    // and payment confirmation apart from Wi-Fi activation.
    state: paymentState(p), retryAllowed: retryAllowed(p), reference: paymentReference(p), paymentConfirmed: Boolean(p.confirmedAt),
    stillChecking: cardStillChecking(p, now),
    recoveryMessage: p.status === "expired" ? closedCheckoutMessage
      : !["pending", "processing"].includes(p.status) ? undefined
      : cardStillChecking(p, now) ? cardCheckingMessage
      : p.verificationError ? "The provider could not confirm the result. Recheck this payment; do not pay again."
      : p.creationState === "uncertain" ? "The payment request may have reached your provider. Recheck this payment before trying again." : undefined,
    receiptAvailable: receiptEligible(p),
    receiptEmail: p.receiptEmail ? { status: p.receiptEmail.status, sentAt: p.receiptEmail.sentAt, attempts: p.receiptEmail.attempts || 0, nextAttemptAt: p.receiptEmail.nextAttemptAt, message: p.receiptEmail.lastError } : undefined,
    refund: refund && { status: refund.status, requestedAt: refund.requestedAt, updatedAt: refund.updatedAt,
      providerReference: refund.providerReference, message: refund.message, reason: refund.reason },
  };
}
// The branded receipt lives in lib/receipt.mjs; re-exported for existing callers.
export { receiptDocument } from "./receipt.mjs";

// External money operations are sent only after a durable claim. An uncertain
// submission is never automatically resent: recovery only reads provider state.
export function createBillingService({ store, payments, email, settle, now = () => new Date(), planFor,
  timeoutMs = 20000, logger = silentLogger, timing = checkoutTiming(), targeted = false }) {
  const stamp = () => now().toISOString();
  // Claims, leases and checkout closing read and write one payment row only, so
  // with targeted reads they load just that row (and the bundle catalogue for a
  // receipt) instead of the whole state. Settlement keeps the full state.
  const onePayment = (id, rows = {}) => targeted ? { load: [{ rows: { payments: { id: [id] }, ...rows }, settings: ["receiptNumbers"] }] } : undefined;
  // Receipt email also needs its customer and their notification preferences.
  const receiptStore = (id) => targeted ? { transaction: (fn) => store.transaction(fn, { load: [
    { rows: { payments: { id: [id] } }, settings: ["receiptNumbers"] },
    (s) => s.payments[0] && { rows: { customers: { id: [s.payments[0].customerId] },
      notificationStates: { id: ["preferences:customer:" + s.payments[0].customerId] } } },
  ] }) } : store;
  const providerFailed = (operation, p, error) =>
    logger.warn("payment.provider_failed", { operation, paymentId: p.id, provider: p.provider, ...errorFields(error) });
  // The fee the provider reports charging, kept beside the quote. A difference
  // means the PAYMENT_FEE_* rule no longer matches the contract (#297).
  const feeReported = (p, result) => {
    const differs = recordProviderCharge(p, result);
    if (differs) logger.warn("payment.fee_mismatch", { paymentId: p.id, provider: p.provider, ...differs });
  };
  async function bounded(task, budgetMs = timeoutMs) {
    let timer;
    try { return await Promise.race([task(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error("Provider unavailable")), budgetMs);
    })]); } finally { clearTimeout(timer); }
  }
  async function startPayment(id) {
    // The claim reads the payment, its customer and that customer's bundles (eligibility).
    const claim = await store.transaction((s) => {
      const p = s.payments.find((p) => p.id === id);
      if (!p || p.creationState !== "reserved" || p.checkoutClosedAt) return null;
      // A reservation that missed its window never reached the provider: close it without
      // sending a prompt the customer is no longer waiting for, and without late checks.
      if (closeExpiredCheckout(p, now(), { ...timing, graceSeconds: 0, lateCheckHours: 0 })) {
        logger.info("payment.checkout_expired", { paymentId: p.id, provider: p.provider, state: "never_submitted" });
        return null;
      }
      // Reservation and provider submission are separate durable transactions.
      // An admin grant/late settlement may have activated access between them.
      const access = subscriptionPurchaseAccess(s, s.customers.find((c) => c.id === p.customerId), now());
      // A gift (#255) is not the buyer's bundle: only a suspended account stops it.
      if (!access.allowed && (!p.gift || access.code === "ACCOUNT_SUSPENDED")) {
        p.status = "failed";
        p.creationState = "rejected";
        p.checkoutClosedAt = stamp();
        p.providerFailedAt = stamp();
        p.lateCheckUntil = stamp();
        p.failureReason = access.message + " This payment request was not submitted.";
        logger.info("payment.submission_rejected", { paymentId: p.id, code: access.code });
        return null;
      }
      p.creationState = "submitted";
      p.submittedAt = stamp();
      return structuredClone(p);
    }, targeted ? { load: [{ rows: { payments: { id: [id] } } },
      (s) => s.payments[0] && { rows: { customers: { id: [s.payments[0].customerId] }, vouchers: { customerId: [s.payments[0].customerId] } } }] } : undefined);
    if (!claim) return;
    return withCorrelation({ correlationId: claim.correlationId }, async () => {
      let made, refusal;
      try { made = await bounded(() => payments[claim.provider].createPayment(claim)); }
      // The provider may have accepted the charge before the connection failed.
      catch (error) { refusal = error?.refusal; if (!refusal) providerFailed("create_payment", claim, error); }
      await store.transaction((s) => {
        const p = s.payments.find((p) => p.id === id);
        if (!p || p.creationState !== "submitted") return;
        // The operator refused the request because of the payer's balance. It was never
        // created, so nothing can be charged: the customer is told why straight away
        // and can pay again without waiting for the request window to end.
        if (refusal?.failureCode) {
          p.creationState = "refused";
          recordGatewayFailure(p, { failureCode: refusal.failureCode, failureState: refusal.failureState }, now(), timing);
          logger.info("payment.refused", { paymentId: p.id, provider: p.provider, reason: p.failureCode });
          return;
        }
        if (!made?.providerReference || s.payments.some((other) => other.id !== id &&
          other.provider === p.provider && String(other.providerReference) === String(made.providerReference))) {
          p.creationState = "uncertain";
          return;
        }
        recordGatewayDeadline(p, made.requestExpiresAt);
        feeReported(p, made);
        p.creationState = "accepted";
        p.providerReference = String(made.providerReference);
        p.authorizationMode = made.authorizationMode;
        if (/^https:\/\//i.test(made.checkoutUrl || "")) p.checkoutUrl = made.checkoutUrl;
        // Even an immediate success must be verified independently before fulfillment.
      // This payment, and any other the provider gave the same reference (#677).
      }, targeted ? { load: [{ rows: { payments: { id: [id] } } },
        () => (made?.providerReference ? { rows: { payments: { providerReference: [String(made.providerReference)] } } } : null)] } : undefined);
    });
  }
  async function recheckPayment(id, { support = false, checkoutRetry = false } = {}) {
    const claim = await store.transaction((s) => {
      const p = s.payments.find((p) => p.id === id);
      if (!p || p.creationState === "reserved" || p.provider === "mock" || p.refund || p.confirmedAt || (!support && lateCheckOver(p, now())) ||
        !["pending", "failed", "expired", "cancelled", "processing"].includes(p.status) ||
        Date.parse(p.verificationLeaseUntil) > +now() || (support ? Date.parse(p.lastSupportCheckAt) > +now() - 60000 : checkoutRetry ? Date.parse(p.lastCheckoutCheckAt) > +now() - 1000 : Date.parse(p.nextVerificationAt) > +now())) return null;
      if (support) p.lastSupportCheckAt = stamp();
      if (checkoutRetry) p.lastCheckoutCheckAt = stamp();
      p.verificationToken = randomUUID();
      p.verificationLeaseUntil = new Date(+now() + timeoutMs + 5000).toISOString();
      return structuredClone(p);
    }, onePayment(id));
    if (!claim) return { outcome: "busy" };
    return withCorrelation({ correlationId: claim.correlationId }, async () => {
      let verified, outcome = "unavailable";
      try { verified = await bounded(() => payments[claim.provider].verifyPayment(claim), checkoutRetry ? Math.min(4000, timeoutMs) : timeoutMs); }
      catch (error) {
        // Flutterwave has no transaction for this card payment: an answer, not an outage (#745).
        if (error?.code === "PAYMENT_NOT_FOUND" && claim.network === CARD) verified = { status: "not_found" };
        else providerFailed("verify_payment", claim, error); /* retry reads later */
      }
      await store.transaction(async (s) => {
        const p = s.payments.find((p) => p.id === id);
        if (!p || p.verificationToken !== claim.verificationToken) { outcome = "busy"; return; }
        delete p.verificationToken; delete p.verificationLeaseUntil;
        const closed = Boolean(p.checkoutClosedAt);
        // A card payment still being checked (#745) is asked again sooner while the customer may be waiting.
        const checkingFast = p.cardCheckingSince && +now() - Date.parse(p.cardCheckingSince) < cardCheckingFastMs;
        p.nextVerificationAt = new Date(+now() + (closed ? (checkingFast ? cardCheckingIntervalMs : lateCheckIntervalMs) : 5000)).toISOString();
        if (p.confirmedAt || p.refund || s.vouchers.some((v) => v.paymentId === id)) { outcome = "settled"; return; }
        // Flutterwave has no transaction for this card payment: no card was entered (#745).
        // An open card page can still be paid; a closed one that was still being checked took no money.
        if (verified?.status === "not_found" && p.network === CARD) {
          delete p.verificationError;
          p.lastVerificationAt = stamp();
          outcome = "not_found";
          if (p.cardCheckingSince && closeCardCheckout(s, p, now(), timing)) {
            logger.info("payment.card_not_charged", { paymentId: p.id, provider: p.provider });
            return;
          }
          closeExpiredCheckout(p, now(), timing);
          return;
        }
        // The same rules as authenticated webhooks (payment-verification.mjs, #432).
        const verdict = verified && ["paid", "pending", "failed", "unconfirmed"].includes(verified.status)
          ? verificationVerdict(s, p, verified) : { ok: false, reconcile: false };
        if (!verdict.ok) {
          p.verificationError = "verification_unavailable_or_mismatched";
          // Money reported taken for details that don't match: held for support review, never activated.
          if (verdict.reconcile) { routeToReconciliation(s, p, verdict.issue, verified, now()); outcome = "held"; }
          // Local timeouts and missing transactions do not prove that no money moved.
          if (!p.providerFailedAt && !closed) p.status = "pending";
          return;
        }
        delete p.verificationError;
        recordGatewayDeadline(p, verified.requestExpiresAt);
        // Before settling, so the receipt carries the fee actually charged and the card that paid.
        feeReported(p, verified);
        if (["paid", "failed"].includes(verified.status)) recordCardDetails(p, verified);
        p.providerReference = String(verified.providerReference);
        p.lastVerificationAt = stamp();
        outcome = verified.status;
        if (verified.status === "paid") await settle(s, p, p.providerReference);
        // A closed checkout stays closed while the provider still reports it pending.
        else if (!(closed && verified.status === "pending")) {
          p.status = verified.status;
          if (verified.status === "failed") { recordGatewayFailure(p, verified, now(), timing); delete p.cardCheckingSince; endCardPass(s, p, now); }
        }
        closeExpiredCheckout(p, now(), timing);
      // What confirming this payment reads, under the locks of the payment and of everyone it touches (#679).
      }, targeted ? { load: settlementLoad(id, { references: [claim.providerReference, verified?.providerReference] }),
        ...settlementLock(id, { references: [claim.providerReference, verified?.providerReference] }) } : undefined);
      return { outcome };
    });
  }
  async function expireCheckout(id) {
    const closed = await store.transaction((s) => {
      const p = s.payments.find((p) => p.id === id);
      return p && closeExpiredCheckout(p, now(), timing) ? { provider: p.provider, correlationId: p.correlationId } : null;
    }, onePayment(id));
    if (closed) {
      withCorrelation({ correlationId: closed.correlationId }, () =>
        logger.info("payment.checkout_expired", { paymentId: id, provider: closed.provider, state: "window_elapsed" }));
    }
  }
  function requestRefund(p, reason) {
    if (p.refund) return;
    if (["refunded", "refund-pending"].includes(p.status)) {
      p.refund = { id: randomUUID(), status: p.status === "refunded" ? "completed" : "pending",
        submittedAt: stamp(), updatedAt: stamp(), message: "Historical refund: support must verify its provider reference; do not submit another refund." };
      return;
    }
    p.refund = { id: randomUUID(), status: "requested", requestedAt: stamp(), updatedAt: stamp(),
      reason: String(reason || "Full refund requested").slice(0, 500),
      message: "Your refund request is awaiting administrator review." };
  }
  function applyRefund(s, p, result) {
    if (!result || !["pending", "completed", "failed"].includes(result.status)) return;
    p.refund.status = result.status;
    p.refund.updatedAt = stamp();
    p.refund.providerReference = result.providerReference || p.refund.providerReference;
    p.refund.message = result.status === "completed" ? "Your provider confirmed the refund."
      : result.status === "failed" ? "Your provider reports that the refund failed. Contact support for review."
        : "Your provider is processing the refund. A request is not confirmation that funds have arrived.";
    if (result.status === "completed") {
      p.status = "refunded";
      p.fulfillmentStatus = "refunded";
      // Rewards (#526): the points this payment earned are taken back.
      takeBackForPayment(s, p, now());
      // Referrals (#527): a refunded first payment takes both payouts back.
      reverseReferralForPayment(s, p, now());
      for (const v of s.vouchers.filter((v) => v.paymentId === p.id && v.status === "active")) {
        v.status = "refunded";
        v.routerSyncStatus = "pending";
        enqueueRouterCommand(s, { action: "disconnect_voucher", targetId: v.id }, now);
        for (const session of s.sessions.filter((x) => x.voucherId === v.id)) session.status = "disconnected";
      }
    } else p.status = result.status === "pending" ? "refund-pending" : "paid";
  }
  async function submitRefund(id) {
    const claim = await store.transaction((s) => {
      const p = s.payments.find((p) => p.id === id);
      if (!p?.refund || p.refund.status !== "requested" || p.refund.submittedAt) return null;
      p.refund.status = "pending"; p.refund.submittedAt = stamp(); p.refund.updatedAt = stamp();
      p.refund.message = "The refund request is being confirmed with your provider.";
      p.status = "refund-pending";
      return structuredClone(p);
    });
    if (!claim) return;
    return withCorrelation({ correlationId: claim.correlationId }, async () => {
      let result;
      try { result = await bounded(() => payments[claim.provider].refundPayment(claim)); }
      catch (error) { providerFailed("refund_payment", claim, error); /* never resubmit an uncertain refund */ }
      await store.transaction((s) => {
        const p = s.payments.find((p) => p.id === id);
        if (!p || p.refund.id !== claim.refund.id || p.refund.status !== "pending") return;
        if (result) applyRefund(s, p, result);
        else p.refund.message = "Provider confirmation is unavailable. The request may have succeeded; support must verify it before any new refund.";
      });
    });
  }
  async function recheckRefund(id) {
    const claim = await store.transaction((s) => {
      const p = s.payments.find((p) => p.id === id);
      if (!p?.refund || p.refund.status !== "pending" || !p.refund.providerReference ||
        Date.parse(p.refund.nextCheckAt) > +now()) return null;
      p.refund.nextCheckAt = new Date(+now() + timeoutMs + 10000).toISOString();
      return structuredClone(p);
    }, onePayment(id));
    if (!claim) return;
    return withCorrelation({ correlationId: claim.correlationId }, async () => {
      let result;
      try { result = await bounded(() => payments[claim.provider].verifyRefund(claim)); }
      catch (error) { providerFailed("verify_refund", claim, error); /* pending remains pending */ }
      await store.transaction((s) => {
        const p = s.payments.find((p) => p.id === id);
        if (p?.refund?.id === claim.refund.id && p.refund.status === "pending" &&
          result?.providerReference === claim.refund.providerReference) applyRefund(s, p, result);
      });
    });
  }
  async function sendReceipt(id) {
    // Ensure the immutable receipt and outbox commit before asking the provider.
    await store.transaction(s => {const p=s.payments.find(p=>p.id===id);if(p&&ensureReceipt(p,planFor(s,p.planId),s))p.receiptEmail??={status:"pending",attempts:0};}, onePayment(id, { bundles: true }));
    return deliverEmail({store:receiptStore(id),now,key:'payment-receipt/'+id,timeoutMs,
      configured:()=>email.configured?.()!==false,
      changed:(s,row)=>{if(blockedReceipt.includes(row.status))row.recheckAt=new Date(+now()+receiptRecheckMs).toISOString();else delete row.recheckAt;},
      locate:s=>s.payments.find(p=>p.id===id)?.receiptEmail,
      resolve(s){
        // The confirmed address; else, for this purchase only, the one its buyer typed (#748).
        const p=s.payments.find(p=>p.id===id),c=s.customers.find(c=>c.id===p?.customerId),to=linkedEmail(c)||purchaseEmail(c,p);
        if(!p?.receipt||!c||c.status==='suspended'||c.suspended)return{blocked:'cancelled',reason:'Receipt email is unavailable. Use your portal receipt.'};
        if(!notificationPreferences(s,'customer:'+c.id).emailTransactions)return{blocked:'disabled',reason:'Transactional email is disabled in Account notification settings.'};
        if(!to)return{blocked:'needs_email',reason:'Link and confirm an account email in Account.'};
        return{version:emailVersion([to,p.receipt]),message:{to,receipt:structuredClone(p.receipt)}};
      },send:(message,deliveryKey)=>email.sendReceipt({...message,deliveryKey})});
  }
  let running;
  function run() {
    if (running) return running;
    running = (async () => {
      // Only checkouts that can still close, and the log they write to (#283 step 3).
      const closed = await store.transaction((s) => expireCustomerCheckouts(s, null, now(), timing),
        targeted ? { load: [{ rows: { payments: { status: ["pending", "processing", "failed", "expired", "cancelled"] }, events: true } }] } : undefined);
      for (const p of closed) logger.info("payment.checkout_expired", p);
      // Only payments that could be due (#283): open, failed, under review or
      // refund, or a receipt email to send. The filter below picks from them.
      const state = await readRows(store, [{ rows: { payments: { $match: "billingDue" } } }]);
      // Closed checkouts drop out once their late-check window ends, so abandoned payments
      // cannot crowd out new ones.
      for (const p of state.payments.filter((p) => (p.creationState === "reserved" && !p.checkoutClosedAt) ||
        unresolvedPayment(p) || ["failed", "expired", "cancelled"].includes(p.status) && (!p.providerFailedAt || p.checkoutClosedAt) && !lateCheckOver(p, now()) ||
        receiptDue(p, +now()))
        .sort((a, b) => (Date.parse(a.billingCheckedAt) || 0) - (Date.parse(b.billingCheckedAt) || 0)).slice(0, 25)) {
        await store.transaction((s) => { const current = s.payments.find((x) => x.id === p.id); if (current) current.billingCheckedAt = stamp(); }, onePayment(p.id));
        await expireCheckout(p.id); await startPayment(p.id); await recheckPayment(p.id); await recheckRefund(p.id); await sendReceipt(p.id);
      }
    })().finally(() => { running = undefined; });
    return running;
  }
  return { startPayment, recheckPayment, expireCheckout, requestRefund, submitRefund, recheckRefund, sendReceipt, run };
}
