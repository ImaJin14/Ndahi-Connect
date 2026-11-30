import test from "node:test";
import assert from "node:assert/strict";
import { paidConnectionDestination } from "../../customer-app-v2/paid-connection-decision.js";

const paymentId = "payment-1", home = "/dashboard#home", fallback = "/voucher-ready.html?payment=payment-1";
const dashboard = () => ({ payments: [{ id: paymentId, status: "paid", confirmedAt: new Date().toISOString() }],
  vouchers: [{ id: "voucher-1", paymentId, code: "NC-AAAA-1111", status: "available", accessType: "personal_unlimited" }] });
const evidence = () => ({ version: 1, expiresAt: new Date(Date.now() + 45000).toISOString(), network: { state: "confirmed" },
  hotspot: { state: "unauthenticated" }, router: { state: "reachable" } });
const input = () => ({ paymentId, dashboard: dashboard(), evidence: evidence(), hint: { mac: "AA:BB:CC:DD:EE:03", address: "10.20.0.30" },
  hotspotConfigured: true, approvalRequired: true });

test("a verified payment starts a waiting bundle through the protected connection path", () => {
  assert.equal(paidConnectionDestination(input()), "/hotspot?start=paid&next=%2Fdashboard%23home");
  const legacy = input(); legacy.dashboard.vouchers[0].status = "active"; legacy.approvalRequired = false;
  assert.equal(paidConnectionDestination(legacy), "/hotspot?start=paid&next=%2Fdashboard%23home");
});

test("unknown payments and unconfirmed connection evidence retain the saved-voucher recovery", () => {
  const missing = input(); missing.dashboard.payments = [];
  assert.equal(paidConnectionDestination(missing), fallback);
  const review = input(); review.dashboard.payments[0].fulfillmentStatus = "needs_review";
  assert.equal(paidConnectionDestination(review), fallback);
  const stale = input(); stale.evidence.expiresAt = new Date(Date.now() - 1000).toISOString();
  assert.equal(paidConnectionDestination(stale), fallback);
  const unreachable = input(); unreachable.evidence.router.state = "unavailable";
  assert.equal(paidConnectionDestination(unreachable), fallback);
  const legacyWaiting = input(); legacyWaiting.approvalRequired = false;
  assert.equal(paidConnectionDestination(legacyWaiting), fallback);
});

test("outside verified Wi-Fi the paid account opens Home without asserting a connection", () => {
  const absent = input(); absent.hint = null;
  assert.equal(paidConnectionDestination(absent), home);
  const outside = input(); outside.evidence.network.state = "unconfirmed";
  assert.equal(paidConnectionDestination(outside), home);
  const connected = input(); connected.evidence.hotspot.state = "authenticated";
  assert.equal(paidConnectionDestination(connected), home);
  const homeWisp = input(); homeWisp.dashboard.vouchers[0].accessType = "home_wisp_unlimited";
  assert.equal(paidConnectionDestination(homeWisp), home);
});
