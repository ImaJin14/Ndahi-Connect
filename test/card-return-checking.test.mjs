// Back from Flutterwave's card page (#745): "not charged" only when Flutterwave
// confirms it; an unknown answer keeps the payment "still checking", refuses a
// second card payment, and a late answer settles it once.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { createHandler, createStore } from "../server.mjs";
import { silentLogger } from "../lib/logger.mjs";
import { FlutterwavePaymentAdapter } from "../lib/payments.mjs";
import { hashSecret } from "../lib/security.mjs";

const realFetch = globalThis.fetch;
const SECRET = "card-return-tests";

// The API with a Flutterwave stand-in whose answer the test sets: "outage"
// (throws), "pending", "paid", "failed", or "not_found" (no transaction: the
// adapter's PAYMENT_NOT_FOUND).
async function api(t) {
  let now = new Date("2026-12-10T10:00:00.000Z");
  const answer = { value: "outage" }, made = [], store = createStore({ persistent: false });
  const flutterwave = { configured: () => true,
    async createPayment(p) { made.push(structuredClone(p)); return { providerReference: p.id, status: "pending", authorizationMode: "redirect", checkoutUrl: `https://checkout.flutterwave.test/pay/${p.id}` }; },
    async verifyPayment(p) {
      const base = { transactionReference: p.id, amount: p.chargeAmount, currency: "XAF" };
      if (answer.value === "outage") throw Error("Payment provider request failed (503): unavailable");
      if (answer.value === "not_found") throw Object.assign(Error("Flutterwave has no transaction for this card payment"), { code: "PAYMENT_NOT_FOUND" });
      if (answer.value === "paid") return { ...base, status: "paid", providerReference: "9100", card: { brand: "Visa", last4: "4242" } };
      if (answer.value === "failed") return { ...base, status: "failed", failureCode: "card_declined", providerReference: "9101" };
      return { ...base, status: "pending", providerReference: p.id };
    } };
  const mesomb = { configured: () => true, async createPayment(p) { return { providerReference: `ms-${p.id}`, status: "pending" }; }, async verifyPayment() { return { status: "pending" }; } };
  const handler = createHandler({ store, validateConfig: false, logger: silentLogger, now: () => new Date(now),
    payments: { mesomb, flutterwave },
    env: { NODE_ENV: "test", PAYMENT_MODE: "mesomb", PAYMENT_FEE_MTN: "percent=2", CUSTOMER_APP_URL: "http://customer.test", SECRET_PEPPER: SECRET,
      CUSTOMER_SESSION_SECRET: SECRET, BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent",
      CARD_PAYMENTS: "on", PAYMENT_FEE_CARD: "percent=3.5", FLW_SECRET_KEY: "x", FLW_SECRET_HASH: "y" } });
  const server = await new Promise((resolve) => { const s = http.createServer(handler); s.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, body, headers = {}) => fetch(base + path, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", origin: "http://customer.test", ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}) }).then(async (r) => ({ status: r.status, body: await r.json() }));
  return { call, made, store, answer, handler, advance: (ms) => { now = new Date(+now + ms); } };
}
const buy = (fields = {}) => ({ phone: "670000955", name: "Guest", planId: "weekly", network: "card", email: "guest@example.com",
  returnUrl: "http://localhost:8080/onboarding.html", requestKey: randomUUID().replaceAll("-", ""), ...fields });
const newKey = () => randomUUID().replaceAll("-", "");

async function startAndReturn(t, answerOnReturn) {
  const ctx = await api(t);
  const input = buy(), started = await ctx.call("/api/purchase", input);
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const id = started.body.payment.id, key = { "x-checkout-key": input.requestKey };
  ctx.answer.value = answerOnReturn;
  const back = await ctx.call("/api/payments/card-return", { paymentId: id, status: "cancelled" }, key);
  assert.equal(back.status, 200, JSON.stringify(back.body));
  return { ...ctx, input, id, key, back: back.body.payment };
}

test("Flutterwave unreachable on the return: still checking, never 'not charged', and no second card payment", async (t) => {
  const { call, store, back, input, id } = await startAndReturn(t, "outage");
  assert.equal(back.status, "pending", "the payment is not cancelled");
  assert.equal(back.stillChecking, true);
  assert.equal(back.moneyTaken, null, "nothing is said about the card");
  assert.notEqual(back.failureCode, "card_cancelled");
  assert.equal(back.recoveryMessage, "We're still checking your card payment. Don't pay again.");
  assert.equal(back.retryAllowed, false);
  assert.equal(back.cardCheckoutUrl, "https://checkout.flutterwave.test/pay/" + id, "the view still names the page; the screen doesn't offer it");
  const saved = (await store.snapshot()).payments.find((p) => p.id === id);
  assert.ok(saved.cardCheckingSince && saved.checkoutClosedAt && saved.lateCheckUntil && saved.nextVerificationAt);
  assert.equal(Date.parse(saved.lateCheckUntil) - Date.parse(saved.cardCheckingSince), 24 * 3600000, "checked for the late-check window");
  assert.equal(Date.parse(saved.nextVerificationAt) - Date.parse(saved.cardCheckingSince), 60000, "asked again in a minute");
  assert.ok((await store.snapshot()).auditLogs.some((a) => a.action === "payment.card_result_unknown"));
  // A second card payment for the same customer is refused, without naming the payment to a guest.
  const again = await call("/api/purchase", { ...input, requestKey: newKey() });
  assert.equal(again.status, 409, JSON.stringify(again.body));
  assert.equal(again.body.code, "PAYMENT_STILL_CHECKING");
  assert.equal(again.body.payment, undefined);
  // Coming back again (a reload) changes nothing.
  const twice = await call("/api/payments/card-return", { paymentId: id, status: "cancelled" }, { "x-checkout-key": input.requestKey });
  assert.equal(twice.body.payment.stillChecking, true);
  // Mobile Money is not refused (the brief asks for card only; decisions.md, #745).
  const momo = await call("/api/purchase", { ...input, network: "mtn", requestKey: newKey() });
  assert.equal(momo.status, 201, JSON.stringify(momo.body));
});

test("an outage, then Flutterwave confirms the payment late: exactly one bundle", async (t) => {
  const { call, store, answer, advance, id, key } = await startAndReturn(t, "outage");
  // Still unknown a moment later: the status poll doesn't ask again before the minute.
  answer.value = "paid";
  let status = await call(`/api/payments/${id}/status`, null, key);
  assert.equal(status.body.payment.status, "pending");
  advance(61000);
  status = await call(`/api/payments/${id}/status`, null, key);
  assert.equal(status.body.payment.status, "paid", JSON.stringify(status.body.payment));
  assert.equal(status.body.payment.stillChecking, false);
  // Within the checkout's own window, the guest still sets up their PIN from here.
  const setup = await call("/api/account/setup/checkout", { paymentId: id, requestKey: key["x-checkout-key"] });
  assert.equal(setup.status, 200, JSON.stringify(setup.body));
  assert.equal(setup.body.mode, "setup");
  // Further polls and returns add nothing.
  advance(61000);
  await call(`/api/payments/${id}/status`, null, key);
  await call("/api/payments/card-return", { paymentId: id, status: "cancelled" }, key);
  const s = await store.snapshot();
  assert.equal(s.vouchers.filter((v) => v.paymentId === id).length, 1, "one bundle");
  assert.equal(s.payments.filter((p) => p.status === "paid").length, 1);
});

test("past the checkout's own window, a late success never reopens the guest key or the PIN setup", async (t) => {
  const { call, answer, advance, id, key } = await startAndReturn(t, "outage");
  answer.value = "paid";
  advance(6 * 60000);
  const status = await call(`/api/payments/${id}/status`, null, key);
  assert.equal(status.status, 404, "a confirmed payment is never shown to an expired key");
  const setup = await call("/api/account/setup/checkout", { paymentId: id, requestKey: key["x-checkout-key"] });
  assert.equal(setup.status, 404);
  assert.equal(setup.body.code, "SETUP_ACCESS_EXPIRED");
});

test("an outage, then the billing worker learns no card was entered: closed as not charged, retry allowed", async (t) => {
  const { call, store, answer, advance, handler, input, id } = await startAndReturn(t, "outage");
  answer.value = "not_found";
  advance(61000);
  await handler.billing.run();
  const p = (await store.snapshot()).payments.find((x) => x.id === id);
  assert.equal(p.status, "cancelled");
  assert.equal(p.failureCode, "card_cancelled");
  assert.equal(p.cardCheckingSince, undefined);
  const again = await call("/api/purchase", { ...input, requestKey: newKey() });
  assert.equal(again.status, 201, JSON.stringify(again.body));
});

test("Flutterwave still reports the payment pending on the return: still checking", async (t) => {
  const { back } = await startAndReturn(t, "pending");
  assert.equal(back.status, "pending");
  assert.equal(back.stillChecking, true);
  assert.equal(back.state, "pending");
});

test("Flutterwave confirms the card failed: the failure screen, and a new card payment is allowed", async (t) => {
  const { call, back, input } = await startAndReturn(t, "failed");
  assert.equal(back.status, "failed");
  assert.equal(back.failureCode, "card_declined");
  assert.equal(back.moneyTaken, false);
  assert.equal(back.stillChecking, false);
  assert.equal(back.retryAllowed, true);
  const again = await call("/api/purchase", { ...input, requestKey: newKey() });
  assert.equal(again.status, 201, JSON.stringify(again.body));
});

test("Flutterwave has no transaction for the payment: not finished, card not charged, retry at once", async (t) => {
  const { call, back, input, store, id } = await startAndReturn(t, "not_found");
  assert.equal(back.status, "cancelled");
  assert.equal(back.failureCode, "card_cancelled");
  assert.equal(back.moneyTaken, false);
  assert.equal(back.stillChecking, false);
  assert.ok((await store.snapshot()).auditLogs.some((a) => a.action === "payment.card_page_closed" && a.meta?.paymentId === id));
  const again = await call("/api/purchase", { ...input, requestKey: newKey() });
  assert.equal(again.status, 201, JSON.stringify(again.body));
});

test("a card checkout that never reached the customer closes as not charged even while Flutterwave is unreachable", async (t) => {
  const ctx = await api(t);
  const input = buy({ phone: "670000956" }), started = await ctx.call("/api/purchase", input);
  const id = started.body.payment.id;
  await ctx.store.transaction((s) => { const p = s.payments.find((x) => x.id === id); p.creationState = "uncertain"; delete p.checkoutUrl; });
  ctx.answer.value = "outage";
  const back = await ctx.call("/api/payments/card-return", { paymentId: id, status: "cancelled" }, { "x-checkout-key": input.requestKey });
  assert.equal(back.body.payment.status, "cancelled");
  assert.equal(back.body.payment.moneyTaken, false);
});

test("signed in, the refusal carries the payment being checked so the screen opens it", async (t) => {
  const ctx = await api(t);
  await ctx.store.transaction((s) => {
    s.customers.push({ id: "c-card", name: "Card Customer", phone: "670000957", email: "card@example.com", emailVerifiedAt: "2026-12-01T00:00:00.000Z", createdAt: "2026-12-01T00:00:00.000Z" });
    s.dashboardSessions.push({ id: "c-card-session", customerId: "c-card", tokenHash: hashSecret("card-token", SECRET), csrfToken: "card-csrf", expiresAt: "2099-01-01T00:00:00.000Z" });
  });
  const auth = { cookie: "customer_session=card-token", "x-csrf-token": "card-csrf" };
  const order = { action: "switch", planId: "weekly", network: "card", returnUrl: "http://localhost:8080/onboarding.html", requestKey: newKey() };
  const started = await ctx.call("/api/account/plan/purchase", order, auth);
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const id = started.body.payment.id;
  const back = await ctx.call("/api/account/payments/card-return", { paymentId: id, status: "cancelled" }, auth);
  assert.equal(back.body.payment.stillChecking, true, JSON.stringify(back.body));
  const again = await ctx.call("/api/account/plan/purchase", { ...order, requestKey: newKey() }, auth);
  assert.equal(again.status, 409, JSON.stringify(again.body));
  assert.equal(again.body.code, "PAYMENT_STILL_CHECKING");
  assert.equal(again.body.payment.id, id);
  assert.equal(again.body.payment.stillChecking, true);
});

test("the Flutterwave adapter: 'no transaction' for our reference is PAYMENT_NOT_FOUND; an outage is not", async (t) => {
  const adapter = new FlutterwavePaymentAdapter({ secretKey: "FLWSECK_TEST-x", secretHash: "hash-secret" });
  const payment = { id: "pay-9", network: "card", providerReference: "pay-9", chargeAmount: 4140, currency: "XAF" };
  let reply;
  globalThis.fetch = async () => reply();
  t.after(() => { globalThis.fetch = realFetch; });
  reply = () => Response.json({ status: "error", message: "No transaction was found for this id", data: null }, { status: 400 });
  await assert.rejects(adapter.verifyPayment(payment), (error) => error.code === "PAYMENT_NOT_FOUND");
  reply = () => Response.json({ status: "error", message: "Service unavailable" }, { status: 503 });
  await assert.rejects(adapter.verifyPayment(payment), (error) => /503/.test(error.message) && !error.code);
  reply = () => Response.json({ status: "error", message: "Invalid authorization key" }, { status: 401 });
  await assert.rejects(adapter.verifyPayment(payment), (error) => /401/.test(error.message) && !error.code);
  // Mobile Money, or a card looked up by Flutterwave's own id, is never read as "no transaction".
  reply = () => Response.json({ status: "error", message: "No transaction was found for this id", data: null }, { status: 400 });
  await assert.rejects(adapter.verifyPayment({ ...payment, network: "mtn" }), (error) => /400/.test(error.message) && !error.code);
  await assert.rejects(adapter.verifyPayment({ ...payment, providerReference: "9100" }), (error) => /400/.test(error.message) && !error.code);
});
