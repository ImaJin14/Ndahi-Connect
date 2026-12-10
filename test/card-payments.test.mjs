// Card payments through Flutterwave's hosted card page, beside MeSomb Mobile
// Money (decisions.md, "Card payments through Flutterwave", owner 6 Dec).
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHmac, randomUUID } from "node:crypto";
import { createHandler, createStore } from "../server.mjs";
import { silentLogger } from "../lib/logger.mjs";
import { FlutterwavePaymentAdapter } from "../lib/payments.mjs";
import { paymentFeeRules, paymentQuotes } from "../lib/payment-fees.mjs";
import { cardPaymentsEnabled, providerForNetwork, cardReturnUrl, cardDetails, acceptedNetworks } from "../lib/card-payments.mjs";
import { enabledPaymentProviders, productionConfigErrors } from "../lib/config.mjs";
import { verificationVerdict } from "../lib/payment-verification.mjs";
import { paymentMethodLabel } from "../lib/receipt.mjs";
import { reserveOrder, settleOrder, storeState, orderView } from "../lib/device-store.mjs";

const cardEnv = { CARD_PAYMENTS: "on", PAYMENT_FEE_CARD: "percent=4,round=up", FLW_SECRET_KEY: "FLWSECK_TEST-x", FLW_SECRET_HASH: "hash-secret" };

test("card is offered only when switched on, with a valid fee rule and Flutterwave keys", () => {
  assert.equal(cardPaymentsEnabled({}), false);
  assert.equal(cardPaymentsEnabled({ ...cardEnv, CARD_PAYMENTS: "off" }), false);
  assert.equal(cardPaymentsEnabled({ ...cardEnv, PAYMENT_FEE_CARD: "" }), false, "never with an unknown fee");
  assert.equal(cardPaymentsEnabled({ ...cardEnv, PAYMENT_FEE_CARD: "percent=nope" }), false);
  assert.equal(cardPaymentsEnabled({ ...cardEnv, PAYMENT_MODE: "mesomb", FLW_SECRET_KEY: "" }), false);
  assert.equal(cardPaymentsEnabled({ ...cardEnv, PAYMENT_MODE: "mesomb" }), true);
  // Local mock mode needs no Flutterwave keys.
  assert.equal(cardPaymentsEnabled({ CARD_PAYMENTS: "on", PAYMENT_FEE_CARD: "percent=4", PAYMENT_MODE: "mock" }), true);
  assert.deepEqual(acceptedNetworks({ ...cardEnv, PAYMENT_MODE: "mesomb" }), ["mtn", "orange", "card"]);
  assert.deepEqual(acceptedNetworks({ PAYMENT_MODE: "mesomb" }), ["mtn", "orange"]);
});

test("a card goes to Flutterwave while Mobile Money keeps MeSomb", () => {
  const env = { ...cardEnv, PAYMENT_MODE: "mesomb" };
  assert.equal(providerForNetwork("card", env), "flutterwave");
  assert.equal(providerForNetwork("mtn", env), "mesomb");
  assert.equal(providerForNetwork("card", { PAYMENT_MODE: "mock" }), "mock");
  assert.deepEqual(enabledPaymentProviders(env), ["mesomb", "flutterwave"]);
  assert.deepEqual(enabledPaymentProviders({ PAYMENT_MODE: "mesomb" }), ["mesomb"]);
});

test("production refuses card payments without their keys, fee rule and customer address", () => {
  const errors = productionConfigErrors({ NODE_ENV: "production", PAYMENT_MODE: "mesomb", CARD_PAYMENTS: "on" });
  for (const name of ["FLW_SECRET_KEY", "FLW_SECRET_HASH", "PAYMENT_FEE_CARD", "CUSTOMER_APP_URL"])
    assert.ok(errors.some((e) => e.includes(name)), name);
  assert.ok(productionConfigErrors({ NODE_ENV: "production", PAYMENT_MODE: "mesomb", CARD_PAYMENTS: "maybe" }).some((e) => e.includes("CARD_PAYMENTS")));
  assert.ok(!productionConfigErrors({ NODE_ENV: "production", PAYMENT_MODE: "mesomb" }).some((e) => /CARD|FEE_CARD/.test(e)));
});

test("the card fee is quoted only while card is on, and Mobile Money quotes are unchanged", () => {
  const off = paymentFeeRules({ PAYMENT_MODE: "mesomb", PAYMENT_FEE_MTN: "percent=2" });
  assert.equal(off.card, undefined);
  assert.equal(paymentQuotes(4000, off).card, undefined, "no card quote while card is off");
  const on = paymentFeeRules({ ...cardEnv, PAYMENT_MODE: "mesomb", PAYMENT_FEE_MTN: "percent=2" });
  assert.deepEqual(paymentQuotes(4000, on).card, { price: 4000, fee: 160, total: 4160, network: "card", percent: 4 });
  assert.deepEqual(paymentQuotes(4000, on).mtn, { price: 4000, fee: 80, total: 4080, network: "mtn" });
  // A Flutterwave Mobile Money setup still has no Mobile Money quote, but card has its own.
  const flw = paymentFeeRules({ ...cardEnv, PAYMENT_MODE: "flutterwave" });
  assert.equal(flw.mtn, undefined);
  assert.ok(flw.card);
});

test("the card page returns only to one of our own sites", () => {
  const env = { NODE_ENV: "production", CUSTOMER_APP_URL: "https://portal.example.cm", STORE_APP_URL: "https://store.example.cm" };
  assert.equal(cardReturnUrl("https://portal.example.cm/onboarding.html?card=1", env), "https://portal.example.cm/onboarding.html?card=1");
  assert.equal(cardReturnUrl("https://store.example.cm/#order/1", env), "https://store.example.cm/#order/1");
  assert.equal(cardReturnUrl("https://evil.example/steal", env), "https://portal.example.cm/");
  assert.equal(cardReturnUrl("http://localhost:8080/x", env), "https://portal.example.cm/", "no localhost in production");
  assert.equal(cardReturnUrl("http://localhost:8080/x", { ...env, NODE_ENV: "test" }), "http://localhost:8080/x");
});

test("only the card's brand, last four and expiry are kept", () => {
  assert.deepEqual(cardDetails({ card: { first_6digits: "418742", last_4digits: "4242", type: "VISA", expiry: "09/31", issuer: "BANK" } }),
    { brand: "Visa", last4: "4242", expiry: "09/31" });
  assert.deepEqual(cardDetails({ card: { last_4digits: "5555", type: "MASTERCARD" } }), { brand: "Mastercard", last4: "5555" });
  assert.equal(cardDetails({ card: { last_4digits: "12" } }), null);
  assert.equal(paymentMethodLabel({ provider: "flutterwave", network: "card", card: { brand: "Visa", last4: "4242" } }), "Visa •••• 4242");
  assert.equal(paymentMethodLabel({ provider: "flutterwave", network: "card" }), "Card");
});

const realFetch = globalThis.fetch;
function flutterwave(t, reply) {
  const original = realFetch, calls = [];
  globalThis.fetch = async (url, options = {}) => { calls.push({ url: String(url), method: options.method || "GET", body: options.body && JSON.parse(options.body) }); return Response.json(reply(String(url))); };
  t.after(() => { globalThis.fetch = original; });
  return { adapter: new FlutterwavePaymentAdapter({ secretKey: "FLWSECK_TEST-x", secretHash: "hash-secret" }), calls };
}
const cardPayment = { id: "pay-1", planId: "weekly", amount: 4000, fee: 160, total: 4160, chargeAmount: 4160, currency: "XAF", network: "card",
  payerPhone: "670000001", email: "amina@example.com", customerName: "Amina N.", returnUrl: "https://portal.example.cm/onboarding.html" };

test("a card payment opens Flutterwave's card page for the total, card only", async (t) => {
  const { adapter, calls } = flutterwave(t, () => ({ status: "success", data: { link: "https://checkout.flutterwave.com/v3/hosted/pay/abc" } }));
  const made = await adapter.createPayment(cardPayment);
  assert.deepEqual(made, { providerReference: "pay-1", status: "pending", authorizationMode: "redirect", checkoutUrl: "https://checkout.flutterwave.com/v3/hosted/pay/abc" });
  assert.equal(calls[0].url, "https://api.flutterwave.com/v3/payments");
  assert.equal(calls[0].body.amount, 4160, "price plus card fee");
  assert.equal(calls[0].body.payment_options, "card");
  assert.equal(calls[0].body.tx_ref, "pay-1");
  assert.equal(calls[0].body.redirect_url, cardPayment.returnUrl);
  assert.equal(calls[0].body.customer.email, "amina@example.com");
  assert.ok(!JSON.stringify(calls[0].body).includes("card_number"), "no card data ever leaves NDAHI");
  await assert.rejects(adapter.createPayment({ ...cardPayment, returnUrl: "javascript:alert(1)" }), /return address/);
});

test("a verified card payment carries the card and the fee charged; a declined one says so", async (t) => {
  const { adapter } = flutterwave(t, () => ({ status: "success", data: { id: 9001, tx_ref: "pay-1", amount: 4160, currency: "XAF", status: "successful",
    payment_type: "card", card: { last_4digits: "4242", type: "VISA", first_6digits: "418742" } } }));
  const verified = await adapter.verifyPayment(cardPayment);
  assert.equal(verified.status, "paid");
  assert.deepEqual(verified.card, { brand: "Visa", last4: "4242" });
  assert.equal(verified.providerFee, 160);
  assert.equal(verified.providerTotal, 4160);
  // The verdict compares Flutterwave's amount with the total charged, not the price.
  assert.deepEqual(verificationVerdict({ payments: [] }, cardPayment, verified), { ok: true });
  assert.equal(verificationVerdict({ payments: [] }, { ...cardPayment, chargeAmount: undefined }, verified).issue, "amount_mismatch");

  const declined = flutterwave(t, () => ({ status: "success", data: { id: 9002, tx_ref: "pay-1", amount: 4160, currency: "XAF", status: "failed", payment_type: "card" } }));
  const failed = await declined.adapter.verifyPayment(cardPayment);
  assert.equal(failed.status, "failed");
  assert.equal(failed.failureCode, "card_declined");
  assert.equal(failed.card, undefined, "no card reported, none kept");
  // The card the bank declined is named on Card declined (PhonePaymentFailed reason=cardDeclined).
  const named = flutterwave(t, () => ({ status: "success", data: { id: 9004, tx_ref: "pay-1", amount: 4160, currency: "XAF", status: "failed", payment_type: "card",
    card: { last_4digits: "4242", type: "VISA", first_6digits: "418742" } } }));
  assert.deepEqual((await named.adapter.verifyPayment(cardPayment)).card, { brand: "Visa", last4: "4242" });
  // A "card" payment paid any other way is never confirmed.
  const other = flutterwave(t, () => ({ status: "success", data: { id: 9003, tx_ref: "pay-1", amount: 4160, currency: "XAF", status: "successful", payment_type: "mobilemoneyfranco" } }));
  assert.equal((await other.adapter.verifyPayment(cardPayment)).status, "unconfirmed");
});

test("Flutterwave webhooks are accepted with either signature style, and nothing else", async () => {
  const adapter = new FlutterwavePaymentAdapter({ secretKey: "FLWSECK_TEST-x", secretHash: "hash-secret" });
  const raw = JSON.stringify({ event: "charge.completed", data: { id: 9001, tx_ref: "pay-1" } });
  const signed = createHmac("sha256", "hash-secret").update(raw).digest("base64");
  assert.deepEqual(await adapter.handleWebhook(raw, signed), { eventId: undefined, type: "charge.completed", paymentId: "pay-1", transactionId: 9001 });
  assert.equal((await adapter.handleWebhook(raw, undefined, "hash-secret")).paymentId, "pay-1");
  await assert.rejects(adapter.handleWebhook(raw, undefined, "wrong"), /signature/);
  await assert.rejects(adapter.handleWebhook(raw, "bad", undefined), /signature/);
  await assert.rejects(adapter.handleWebhook(raw), /signature/);
});

async function api(t, { env = {}, verify } = {}) {
  const made = [];
  const flw = { configured: () => true,
    async createPayment(p) { made.push(structuredClone(p)); return { providerReference: p.id, status: "pending", authorizationMode: "redirect", checkoutUrl: `https://checkout.flutterwave.test/pay/${p.id}` }; },
    async verifyPayment(p) { return verify ? verify(p) : { status: "pending", providerReference: p.id, transactionReference: p.id, amount: p.chargeAmount, currency: "XAF" }; } };
  const mesomb = { configured: () => true, async createPayment(p) { return { providerReference: `ms-${p.id}`, status: "pending" }; }, async verifyPayment() { return { status: "pending" }; } };
  const handler = createHandler({ store: createStore({ persistent: false }), validateConfig: false, logger: silentLogger,
    payments: { mesomb, flutterwave: flw },
    env: { NODE_ENV: "test", PAYMENT_MODE: "mesomb", PAYMENT_FEE_MTN: "percent=2", CUSTOMER_APP_URL: "http://customer.test", SECRET_PEPPER: "card-tests",
      CUSTOMER_SESSION_SECRET: "card-tests", BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent",
      ...cardEnv, ...env } });
  const server = await new Promise((resolve) => { const s = http.createServer(handler); s.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, body, headers = {}) => fetch(base + path, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", origin: "http://customer.test", ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}) }).then(async (r) => ({ status: r.status, body: await r.json() }));
  return { call, made };
}
const buy = (fields = {}) => ({ phone: "670000777", name: "Guest", planId: "weekly", network: "card", email: "guest@example.com",
  returnUrl: "http://localhost:8080/onboarding.html", requestKey: randomUUID().replaceAll("-", ""), ...fields });

test("a guest buys a bundle by card: total charged, card page, then confirmed with the card on the receipt", async (t) => {
  let paidCard = false;
  const { call, made } = await api(t, { verify: (p) => paidCard
    ? { status: "paid", providerReference: "9001", transactionReference: p.id, amount: p.chargeAmount, currency: "XAF", card: { brand: "Visa", last4: "4242" }, providerFee: p.fee, providerTotal: p.chargeAmount }
    : { status: "pending", providerReference: p.id, transactionReference: p.id, amount: p.chargeAmount, currency: "XAF" } });
  const plansReply = await call("/api/plans");
  assert.ok(plansReply.body.plans, JSON.stringify(plansReply));
  const plans = plansReply.body.plans, weekly = plans.find((plan) => plan.id === "weekly");
  assert.ok(weekly.paymentQuotes.card, "plans carry the card quote while card is on");
  const input = buy();
  const started = await call("/api/purchase", input);
  assert.equal(started.status, 201, JSON.stringify(started.body));
  assert.equal(started.body.checkout.provider, "flutterwave");
  assert.equal(started.body.checkout.url, `https://checkout.flutterwave.test/pay/${started.body.payment.id}`);
  assert.equal(made[0].chargeAmount, weekly.paymentQuotes.card.total);
  assert.equal(made[0].amount, weekly.price, "amount stays the price");
  assert.equal(made[0].returnUrl, input.returnUrl);
  assert.equal(started.body.payment.total, weekly.paymentQuotes.card.total);
  paidCard = true;
  const status = await call(`/api/payments/${started.body.payment.id}/status`, null, { "x-checkout-key": input.requestKey });
  assert.equal(status.body.payment.status, "paid", JSON.stringify(status.body));
  assert.equal(status.body.payment.methodLabel, "Visa •••• 4242");
});

test("card needs an email and a valid choice; Mobile Money is untouched", async (t) => {
  const { call } = await api(t);
  const noEmail = await call("/api/purchase", buy({ email: "" }));
  assert.equal(noEmail.status, 400);
  assert.equal(noEmail.body.code, "PAYMENT_EMAIL_REQUIRED");
  const momo = await call("/api/purchase", buy({ network: "mtn", email: "", phone: "670000778" }));
  assert.equal(momo.status, 201, JSON.stringify(momo.body));
  assert.equal(momo.body.checkout.provider, "mesomb");
  const off = await api(t, { env: { CARD_PAYMENTS: "off" } });
  const refused = await off.call("/api/purchase", buy({ phone: "670000779" }));
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "CARD_PAYMENTS_UNAVAILABLE");
  assert.equal((await off.call("/api/plans")).body.plans.find((plan) => plan.id === "weekly").paymentQuotes.card, undefined);
});

test("closing the card page closes the checkout, so the customer can retry straight away", async (t) => {
  // Flutterwave has no transaction for a card page closed before paying (#745;
  // an unknown answer keeps it "still checking", test/card-return-checking.test.mjs).
  const { call } = await api(t, { verify: () => { throw Object.assign(Error("Flutterwave has no transaction for this card payment"), { code: "PAYMENT_NOT_FOUND" }); } });
  const input = buy({ phone: "670000780" });
  const started = await call("/api/purchase", input);
  assert.equal(started.status, 201);
  const blocked = await call("/api/purchase", { ...input, requestKey: randomUUID().replaceAll("-", "") });
  assert.equal(blocked.body.code, "PAYMENT_IN_PROGRESS");
  assert.equal((await call("/api/payments/card-return", { paymentId: started.body.payment.id, status: "cancelled" })).status, 404, "needs the checkout key");
  const back = await call("/api/payments/card-return", { paymentId: started.body.payment.id, status: "cancelled" }, { "x-checkout-key": input.requestKey });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal(back.body.payment.status, "cancelled");
  assert.equal(back.body.payment.failureCode, "card_cancelled");
  assert.equal(back.body.payment.moneyTaken, false);
  const again = await call("/api/purchase", { ...input, requestKey: randomUUID().replaceAll("-", "") });
  assert.equal(again.status, 201, JSON.stringify(again.body));
});

test("a declined card keeps the card the bank refused, so Card declined can name it", async (t) => {
  const { call } = await api(t, { verify: (p) => ({ status: "failed", failureCode: "card_declined", providerReference: "9002", transactionReference: p.id,
    amount: p.chargeAmount, currency: "XAF", card: { brand: "Visa", last4: "4242" } }) });
  const input = buy({ phone: "670000781" });
  const started = await call("/api/purchase", input);
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const status = await call(`/api/payments/${started.body.payment.id}/status`, null, { "x-checkout-key": input.requestKey });
  assert.equal(status.body.payment.status, "failed", JSON.stringify(status.body));
  assert.equal(status.body.payment.failureCode, "card_declined");
  assert.deepEqual(status.body.payment.card, { brand: "Visa", last4: "4242" });
  assert.equal(status.body.payment.moneyTaken, false);
});

test("a store order by card is charged the total and keeps its card page and card", () => {
  const s = storeState({ customers: [], payments: [], vouchers: [], events: [] });
  s.storeSettings.open = true;
  s.storeSettings.pickup = "Shop";
  s.storeProducts.push({ id: "router", sku: "R1", name: { en: "Router", fr: "Routeur" }, price: 10000, stock: 5, status: "published", images: [], version: 1 });
  const rules = paymentFeeRules({ ...cardEnv, PAYMENT_MODE: "mesomb" });
  const input = { productId: "router", quantity: 1, name: "Paul", phone: "670000001", payerPhone: "670000001", network: "card",
    email: "paul@example.com", checkoutKey: "k".repeat(30), expectedPrice: 10000 };
  assert.throws(() => reserveOrder(s, { ...input, email: "" }, { now: new Date(), secret: "s", provider: "flutterwave", feeRules: rules, returnUrl: "https://store.example.cm/" }), /email/);
  assert.throws(() => reserveOrder(s, { ...input, checkoutKey: "j".repeat(30) }, { now: new Date(), secret: "s", provider: "flutterwave", feeRules: {}, returnUrl: "https://store.example.cm/" }), /Choose MTN or Orange/);
  const { order } = reserveOrder(s, input, { now: new Date(), secret: "s", provider: "flutterwave", feeRules: rules, returnUrl: "https://store.example.cm/" });
  assert.equal(order.payment.amount, 10000);
  assert.equal(order.payment.chargeAmount, 10400);
  order.payment.creationState = "created";
  order.payment.checkoutUrl = "https://checkout.flutterwave.test/pay/x";
  assert.equal(orderView(order).cardCheckoutUrl, "https://checkout.flutterwave.test/pay/x");
  // The card checkout recorded our own id (tx_ref); Flutterwave confirms with its transaction id.
  order.payment.providerReference = order.payment.id;
  assert.throws(() => settleOrder(s, order, { status: "paid", transactionReference: order.payment.id, amount: 10000, currency: "XAF", providerReference: "77" }, new Date()), /do not match/);
  settleOrder(s, order, { status: "paid", transactionReference: order.payment.id, amount: 10400, currency: "XAF", providerReference: "77", card: { brand: "Visa", last4: "4242" } }, new Date());
  assert.equal(order.payment.status, "paid");
  assert.deepEqual(orderView(order).card, { brand: "Visa", last4: "4242" });
  assert.equal(orderView(order).cardCheckoutUrl, undefined);
});

test("cash collected: card money is its own row (Flutterwave), never counted as MTN or Orange", async () => {
  const { cashCollected } = await import("../lib/cash-collected.mjs");
  const at = new Date("2026-12-06T12:00:00Z");
  const paid = (id, fields) => ({ id, provider: "mesomb", currency: "XAF", status: "paid", providerReference: `ref-${id}`, confirmedAt: "2026-12-06T10:00:00Z", payerPhone: "670001245", ...fields });
  const report = cashCollected({ payments: [
    paid("m1", { network: "mtn", amount: 4000, fee: 80, total: 4080 }),
    // A card payer's number is an MTN number: the money is still the card's.
    paid("c1", { provider: "flutterwave", network: "card", amount: 4000, fee: 140, total: 4140, chargeAmount: 4140, providerFee: 140, providerTotal: 4140 }),
  ] }, at, { since: "2026-12-06T00:00:00Z" });
  assert.equal(report.networks.mtn.payments, 1);
  assert.deepEqual(report.networks.card, { payments: 1, cashBeforeFees: 4140, fees: 140, refunded: 0, net: 4000 });
  assert.equal(cashCollected({ payments: [paid("m2", { network: "mtn", amount: 1000 })] }, at).networks.card, undefined, "no card row without card payments");
});
