// What confirming a payment reads (#679, part of #617).
//
// A payment is confirmed in two places, by one function (settlePayment in
// lib/api/services.mjs): the check of a payment's status with its provider
// (lib/billing.mjs: the customer's own poll, the background recheck and a late
// confirmation after the checkout closed) and an authenticated webhook
// (lib/payment-webhooks.mjs). Both used to hold the whole state. They now load
// what settlement reads:
//
// - the payment, and any other payment that holds the provider's reference
//   (the duplicate check; the database also refuses a second one);
// - the buyer, with their bundles (is one still running?), payments, points,
//   saved devices and Home router rows;
// - a gift's recipient, by number;
// - the referral this first payment may settle, its referrer, the referrer's
//   other referrals (the monthly cap, the daily burst, a payer seen before),
//   payments (numbers they have paid from) and devices;
// - the bundle already issued for this payment, if any (a repeat is answered
//   with it), and vouchers reserved for the payer's number;
// - the bundles on sale and the settings for receipts and rewards.
//
// What settlement adds is placed without the rest of its collection: the new
// bundle first, points and router commands last (lib/store-selection.mjs).
// A purchase with Home router access queues a Home operation, which needs the
// whole state: that rare path reruns there, as any unloaded read does.
import { normalizeCameroonPhone } from "../shared-app/cameroon-phone.js";
import { cardPassCommandId } from "./card-pass-state.mjs";

const present = (values) => [...new Set(values.filter((value) => value !== undefined && value !== null && value !== ""))];
const OWN = Object.freeze(["vouchers", "payments", "pointsLedger", "wifiDeviceGrants", "homeConnections", "homeOperations"]);
const paymentOf = (s, id) => s.payments.find((p) => p?.id === id);

// The steps that find who a payment's confirmation touches: the buyer, a
// gift's recipient, and the referrer of the buyer's pending referral.
const people = (id, references) => [
  () => (references.length ? { rows: { payments: { providerReference: references } } } : null),
  (s) => ({ rows: { customers: { id: present([paymentOf(s, id)?.customerId]) }, referrals: { friendId: present([paymentOf(s, id)?.customerId]) } } }),
  (s) => { const number = paymentOf(s, id)?.gift?.recipientPhone; return number ? { rows: { customers: { phone: [number] } } } : null; },
  (s) => ({ rows: { customers: { id: present(s.referrals.map((r) => r.referrerId)) }, referrals: { referrerId: present(s.referrals.map((r) => r.referrerId)) } } }),
];

export function settlementLoad(id, { references = [], eventId } = {}) {
  const refs = present(references.map((value) => (value == null ? value : String(value))));
  return [
    { rows: { payments: { id: [id] }, ...(eventId ? { providerEvents: { id: [eventId] } } : {}), bundles: true,
      events: { id: [] }, auditLogs: { id: [] }, securityEvents: { id: [] }, securityAlerts: { id: [] } },
    settings: ["catalogue", "bundleOverrides", "receiptNumbers", "rewardsSettings", "networkSetup"] },
    ...people(id, refs),
    (s) => { const customerId = s.customers.map((c) => c.id); return { rows: Object.fromEntries(OWN.map((key) => [key, { customerId }])) }; },
    (s) => ({ rows: { vouchers: { paymentId: [id] } } }),
    // Vouchers reserved for the number that paid (claimReservationsByPayment).
    (s) => { const payer = normalizeCameroonPhone(paymentOf(s, id)?.payerPhone); return payer ? { rows: { vouchers: { "reservation.phone": [payer] } } } : null; },
    // Points for this payment are earned once (rewards.mjs looks for this key).
    () => ({ rows: { pointsLedger: { key: [`earn:${id}`] } } }),
    // The devices on those bundles (the answer shows a bundle as its page does).
    (s) => ({ rows: { sessions: { voucherId: s.vouchers.map((v) => v.id) } } }),
    // The router command the new bundle queues, should an earlier one hold its id.
    // and the one that ends the payment's card pass (lib/card-pass-state.mjs).
    (s) => ({ rows: { routerCommands: { id: [...s.vouchers.filter((v) => v.paymentId === id).flatMap((v) => [`router:sync_voucher:${v.id}`]), cardPassCommandId(id)] } } }),
  ];
}

// Locks. A transaction that loads only some rows runs beside others unless it
// names a scope (lib/postgres-store.mjs). Confirmation takes the lock of the
// payment (two confirmations of one payment run one after the other: the
// second finds the bundle and answers with it), of the provider's reference,
// and of everyone it touches: the buyer (the key every customer route uses),
// a gift's recipient and the referrer.
export function settlementLock(id, { references = [] } = {}) {
  const refs = present(references.map((value) => (value == null ? value : String(value))));
  return {
    scopeFrom: [{ rows: { payments: { id: [id] } } }, ...people(id, refs)],
    scope: (s) => [...new Set([`payment:${id}`, ...refs.map((ref) => `provider-reference:${ref}`),
      ...s.customers.map((c) => (c.phone ? `customer:${normalizeCameroonPhone(c.phone)}` : `customer-id:${c.id}`))])],
  };
}
