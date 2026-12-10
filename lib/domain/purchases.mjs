import { homePaymentFields } from "../home.mjs";
import { attributeReferral } from "../referrals.mjs";
import { randomUUID } from "node:crypto";
import { phone, phoneOk, purchasablePlan, findPlan, log } from "../api/state.mjs";
import { isUnlimitedBundle, catalogueMode } from "../catalogue.mjs";
import { paymentView, blocksNewCheckout, checkoutDeadline, billingPolicyVersion, closeExpiredCheckout, cardStillChecking, cardCheckingMessage } from "../billing.mjs";
import { normalizeEmail, validEmail } from "../email-state.mjs";
import { subscriptionPurchaseAccess } from "../subscription-policy.mjs";
import { establishedCustomer } from "../authentication-migration.mjs";
import { giftRequest } from "../gift-purchase.mjs";
import { quotePayment } from "../payment-fees.mjs";
import { CARD } from "../card-payments.mjs";

// Checkout reservation business rules (ARCH-002). Runs inside a store
// transaction, performs no I/O and returns either a rejection, an idempotent
// replay of an earlier checkout, or the newly reserved payment. Provider
// submission happens after commit.
export function reservePurchase(s, input, {
  clock,
  provider,
  paymentMode = "mock",
  pendingSeconds = 300,
  graceSeconds = 0,
  lateCheckHours = 24,
  requester,
  accountCustomerId,
  correlationId,
  homeEnabled = false,
  // Bought away from NDAHI Wi-Fi because the account has a registered home
  // router (lib/api/payments.mjs): only Home WISP Unlimited, the one bundle that
  // runs on it, may be bought that way (owner, 2 Dec).
  remoteHomeRenewal = false,
  feeRules = {},
  // Card payments (lib/card-payments.mjs): where Flutterwave's card page returns.
  returnUrl,
}) {
  const accountPurchase = accountCustomerId !== undefined,
    // Bought for someone else's number (#255): the buyer's own bundle does not matter.
    giftPurchase = accountPurchase && input.action === "gift",
    plan = purchasablePlan(s, input.planId);
  let c = accountPurchase
    ? s.customers.find((x) => x.id === accountCustomerId)
    : s.customers.find((x) => x.phone === phone(input.phone));
  // Public checkouts may refer to an existing number. Their contact information
  // must come from this request, never from that customer's private profile.
  const guestDetails = !accountPurchase ? {
    name: String(input.name || "").trim().slice(0, 100), phone: phone(input.phone),
    email: normalizeEmail(input.email), network: input.network || null,
  } : null;
  const contactEmail = accountPurchase ? normalizeEmail(c?.email || input.email) : guestDetails.email;
  const card = input.network === CARD;
  if ((provider === "flutterwave" || card) && !validEmail(contactEmail)) {
    return { status: 400, body: { code: "PAYMENT_EMAIL_REQUIRED", error: card
      ? "Enter an email for your card receipt. Email remains optional with Mobile Money."
      : "This payment provider requires a contact email. Email remains optional with MeSomb Mobile Money." } };
  }
  if (!c && !accountPurchase) {
    c = {
      id: randomUUID(),
      phone: phone(input.phone),
      name: String(input.name || "Customer").slice(0, 100),
      email: String(input.email || "").trim().toLowerCase().slice(0, 254),
      emailVerificationRequired: true,
      createdAt: clock().toISOString(),
    };
    s.customers.push(c);
  }
  if (!c) return { status: 401, body: { error: "Customer account not found." } };
  if (!accountPurchase && (input.accessMode === "home" || c.accessModeIntent === "home"))
    return { status: 401, body: { code: "HOME_AUTH_REQUIRED", error: "Sign in to the linked account before purchasing Home access." } };
  const payerPhone = accountPurchase && input.payerPhone !== undefined ? phone(input.payerPhone) : c.phone;
  if (!phoneOk(payerPhone)) return { status: 400, body: { error: "Enter a valid Cameroon Mobile Money number." } };
  if (c.suspended || c.status === "suspended") {
    return { status: 403, body: { error: "This account is suspended. Contact support before making a payment." } };
  }
  const requestKey = String(input.requestKey || "").slice(0, 100),
    duplicate = requestKey && s.payments.find((x) => x.customerId === c.id && x.requestKey === requestKey);
  if (duplicate) {
    if (input.accessMode !== undefined && input.accessMode !== (duplicate.accessMode || "direct")) return { status: 409, body: { error: "Resume the original payment before changing access mode." } };
    if (duplicate.planId !== input.planId || (accountPurchase && duplicate.action !== input.action)) {
      return { status: 409, body: { error: "This request belongs to another checkout. Resume that payment first." } };
    }
    if (accountPurchase && ((input.payerPhone !== undefined && duplicate.payerPhone !== payerPhone) ||
        (input.network !== undefined && duplicate.network !== input.network))) {
      return { status: 409, body: { error: "This payment already uses another number or network. Resume it before starting a new payment." } };
    }
    // A same-key retry past the approval window and grace sees the checkout closed, not still pending.
    if (closeExpiredCheckout(duplicate, clock(), { pendingSeconds, graceSeconds, lateCheckHours })) {
      log(s, "payment.checkout_expired", { paymentId: duplicate.id, provider: duplicate.provider });
    }
    return {
      status: 200,
      body: {
        idempotent: true,
        payment: paymentView(duplicate, { timing: { pendingSeconds, graceSeconds }, now: clock() }),
        checkout: {
          mode: paymentMode,
          provider: duplicate.provider,
          url: duplicate.checkoutUrl,
          authorizationMode: duplicate.authorizationMode,
        },
      },
    };
  }
  // Close this customer's checkouts whose approval window has passed, so a payment that was
  // abandoned or never resolved by the provider cannot block a new one indefinitely.
  for (const p of s.payments.filter((p) => p.customerId === c.id)) {
    if (closeExpiredCheckout(p, clock(), { pendingSeconds, graceSeconds, lateCheckHours })) {
      log(s, "payment.checkout_expired", { paymentId: p.id, provider: p.provider });
    }
  }
  const blocking = s.payments.find((p) => p.customerId === c.id && blocksNewCheckout(p, clock(), { pendingSeconds }));
  if (blocking?.verificationHold) {
    return { status: 409, body: { code: "PAYMENT_UNDER_REVIEW",
      error: "Your last payment is being checked before your bundle starts. Do not pay again: support will activate it or refund it." } };
  }
  // A card payment whose result Flutterwave hasn't given yet (#745): no second
  // card payment until it is known. Signed in, the reply carries that payment so
  // the screen opens it; signed out it names none (anyone can type a number).
  const checking = card && s.payments.find((p) => p.customerId === c.id && cardStillChecking(p, clock()));
  if (checking) {
    return { status: 409, body: { code: "PAYMENT_STILL_CHECKING", error: cardCheckingMessage,
      ...(accountPurchase ? { payment: paymentView(checking, { timing: { pendingSeconds }, now: clock() }) } : {}) } };
  }
  if (blocking) {
    return { status: 409, body: {
      code: "PAYMENT_IN_PROGRESS",
      error: "An existing payment request is still awaiting confirmation. Check or resume it. Its expiry releases checkout automatically.",
      retryAfterSeconds: Math.max(1, Math.ceil((checkoutDeadline(blocking, { pendingSeconds }) - +clock()) / 1000)),
      ...(accountPurchase ? { payment: paymentView(blocking, { timing: { pendingSeconds }, now: clock() }) } : {}),
    } };
  }
  // An Unlimited bundle that was on sale (a quote still on screen, an old
  // link) but no longer is, or any plan taken off sale by the catalogue
  // switch (#333). Everything else answers as before.
  const known = !plan && findPlan(s, input.planId);
  if (!plan) return known && (isUnlimitedBundle(known) || catalogueMode(s) === "unlimited")
    ? { status: 409, body: { code: "BUNDLE_NOT_ON_SALE", error: "This bundle is no longer on sale. Choose another bundle." } }
    : { status: 400, body: { error: "This package is unavailable or discontinued." } };
  // Home WISP runs on the NDAHI Home router path (#336): not sold while it is off.
  if (plan.accessType === "home_wisp_unlimited" && !homeEnabled)
    return { status: 409, body: { code: "HOME_WISP_UNAVAILABLE", error: "Home WISP Unlimited isn't available yet. Choose another bundle." } };
  if (remoteHomeRenewal && plan.accessType !== "home_wisp_unlimited")
    return { status: 403, body: { code: "WIFI_REQUIRED", error: "Connect to NDAHI Wi-Fi to buy this bundle. Away from it, your home router lets you renew Home WISP Unlimited only." } };
  const eligibility = subscriptionPurchaseAccess(s, c, clock());
  if (!giftPurchase && !eligibility.allowed) {
    // Public callers get actionable guidance, never another account's bundle data.
    return { status: eligibility.code === "ACCOUNT_SUSPENDED" ? 403 : 409,
      body: { code: eligibility.code, error: eligibility.message } };
  }
  // A phone identifies the account; new checkout contact details do not prove
  // ownership. Keep paid purchases and credentials on the original account and
  // require its existing sign-in flow before accepting another payment.
  // Original-key retries above still recover their original checkout.
  if (!accountPurchase && (establishedCustomer(c) ||
      s.payments.some((p) => p.customerId === c.id && p.status === "paid") ||
      s.vouchers.some((v) => v.customerId === c.id))) {
    return { status: 409, body: {
      code: "ACCOUNT_SIGN_IN_REQUIRED",
      error: "Sign in to the existing account for this phone number to use your bundle or buy another. Your saved account details will be used. If you cannot sign in, recover your account or contact support before paying again.",
    } };
  }
  const latestVoucher = s.vouchers.find((v) => v.customerId === c.id),
    action = accountPurchase ? String(input.action || "") : input.upgrade ? "switch" : "purchase";
  if (accountPurchase && !["renew", "switch", "gift"].includes(action)) {
    return { status: 400, body: { error: "Choose renew or switch plan." } };
  }
  let gift;
  if (giftPurchase) {
    const request = giftRequest(s, c, input, phone, phoneOk);
    if (request.error) return request.error;
    gift = request.gift;
  }
  if (action === "renew" && (!latestVoucher || latestVoucher.planId !== plan.id)) {
    return { status: 409, body: { error: "You can only renew your current purchasable plan." } };
  }
  if (action === "switch" && latestVoucher?.planId === plan.id) {
    return { status: 409, body: { error: "Choose a different package or renew your current one." } };
  }
  let homeFields;
  // Home router access is for earlier plans; an Unlimited bundle follows its own access type.
  try { homeFields = giftPurchase || plan.accessType ? {} : homePaymentFields(s, c, input.accessMode, homeEnabled); } catch (error) { return { status: error.status, body: { code: error.code, error: error.message } }; }
  // The fee and total the customer was shown (#297). `amount` stays the price sent
  // to the provider, which adds its fee on top.
  // A card payment is charged the total (price + card fee): Flutterwave adds nothing.
  const quote = quotePayment(plan.price, input.network, provider === "flutterwave" && !card ? {} : feeRules);
  if (card && !Number.isSafeInteger(quote.total))
    return { status: 409, body: { code: "CARD_PAYMENTS_UNAVAILABLE", error: "Card payments aren't available right now. Pay with MTN MoMo or Orange Money." } };
  const payment = {
    ...homeFields,
    id: randomUUID(),
    customerId: c.id,
    planId: plan.id,
    amount: plan.price,
    fee: quote.fee,
    total: quote.total,
    ...(card ? { chargeAmount: quote.total, ...(returnUrl ? { returnUrl } : {}) } : {}),
    currency: "XAF",
    payerPhone,
    email: contactEmail,
    customerName: accountPurchase ? c.name : guestDetails.name || "Customer",
    checkoutAudience: accountPurchase ? "account" : "guest",
    ...(!accountPurchase ? { guestCheckoutDetails: guestDetails } : {}),
    network: input.network,
    clientIp: requester.ip,
    provider,
    status: "pending",
    creationState: "reserved",
    planSnapshot: structuredClone(plan),
    policyVersion: billingPolicyVersion,
    createdAt: clock().toISOString(),
    action,
    ...(gift ? { gift } : {}),
    ...(requestKey ? { requestKey } : {}),
    // Lets later verification, fulfillment and refunds log under the originating operation.
    ...(correlationId ? { correlationId } : {}),
    // Every provider gets an approval window; after it (plus grace) the checkout closes.
    paymentExpiresAt: new Date(clock().getTime() + pendingSeconds * 1000).toISOString(),
    paymentClosesAt: new Date(clock().getTime() + pendingSeconds * 1000).toISOString(),
  };
  s.payments.unshift(payment);
  log(s, "payment.reserved", { paymentId: payment.id, amount: payment.amount, fee: payment.fee, provider });
  // A new number arriving with a friend's referral code keeps it until its
  // first bundle payment (#527); an existing account or the referrer's own number can't.
  if (!accountPurchase && !gift && input.referralCode) {
    const referral = attributeReferral(s, c, input.referralCode, clock(), { paymentId: payment.id });
    if (referral.status === "attributed") log(s, "referral.attributed", { referralId: referral.referral.id, customerId: c.id, paymentId: payment.id });
    // Told to the payer only once this payment is confirmed (#633): nothing
    // before payment says whether a number has an account.
    if (referral.status === "not_new") payment.referralOutcome = { status: "not_new", code: String(input.referralCode).trim().toUpperCase().slice(0, 20) };
  }
  return { status: 201, payment };
}
