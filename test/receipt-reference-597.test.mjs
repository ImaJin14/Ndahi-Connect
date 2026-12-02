// The receipt's reference (#597, canvas PhoneReceipt): when the provider gave
// no reference, what was recorded is NDAHI's own payment id. The screen then
// shows "NDAHI payment ID" with the short id, never "Provider reference" with
// the raw one.
import test from "node:test";
import assert from "node:assert/strict";
import { receiptView } from "../lib/receipt.mjs";

const base = { number: "NC-2611-0457", paymentId: "70f5977b-90ec-4b1e-9d8e-0d5d1c2b3a4f", paidAt: "2026-11-24T13:30:00.000Z", provider: "mesomb", network: "mtn",
  payerPhone: "670001245", amount: 4000, currency: "XAF", plan: { id: "unlimited-7d-2", name: "Personal Unlimited", accessType: "personal_unlimited", deviceSlots: 2, validityHours: 168 } };

test("a provider's own reference shows as the provider reference", () => {
  const view = receiptView({ ...base, paymentNumber: "NC-PAY-2611-0457", providerReference: "MP241124.1432.A7731" });
  assert.deepEqual([view.providerRef, view.paymentNumber], ["MP241124.1432.A7731", "NC-PAY-2611-0457"]);
});

test("NDAHI's payment id recorded as the reference is not a provider reference: the short id shows", () => {
  const view = receiptView({ ...base, paymentNumber: "NC-PAY-2611-0457", providerReference: base.paymentId });
  assert.deepEqual([view.providerRef, view.paymentNumber], [null, "NC-PAY-2611-0457"]);
  // No reference at all reads the same.
  assert.equal(receiptView({ ...base, paymentNumber: "NC-PAY-2611-0457", providerReference: null }).providerRef, null);
});

test("a short-numbered receipt without a stored payment number still gets its short id; a long-numbered one keeps the payment id", () => {
  assert.equal(receiptView({ ...base, providerReference: base.paymentId }).paymentNumber, "NC-PAY-2611-0457");
  const old = receiptView({ ...base, number: "NC-" + base.paymentId, providerReference: null });
  assert.deepEqual([old.paymentNumber, old.paymentId], [null, base.paymentId]);
});
