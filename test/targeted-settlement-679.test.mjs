// Confirming a payment reads only its own rows (#679, part of #617), and every
// way of confirming one gives what it gave before: a webhook, the status
// check, a repeat, two at once, a callback out of order, a reference another
// payment holds, a confirmation after the checkout closed, a gift and a
// friend's first payment. In memory and on PostgreSQL, with no rerun on the
// whole state. The provider here answers from a script.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import { createHandler, createStore, blank } from "../server.mjs";
import { createPostgresStore } from "../lib/postgres-store.mjs";
import { enqueuePaymentWebhook } from "../lib/payment-webhooks.mjs";
import { hashSecret } from "../lib/security.mjs";
import { silentLogger } from "../lib/logger.mjs";

const url = process.env.TEST_DATABASE_URL, schema = `ndahi_settlement_679_${process.pid}`, secret = "settlement-679-secret-value-32-chars";
let admin, pool;
test.before(async () => {
  if (!url) return;
  admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`);
  pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 10 });
  const directory = new URL("../migrations/", import.meta.url);
  for (const file of (await readdir(directory)).filter((name) => /^\d+_.+\.sql$/.test(name)).sort()) await pool.query(await readFile(new URL(file, directory), "utf8"));
});
test.after(async () => {
  if (!url) return;
  await pool.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

async function settlement(t, store) {
  let time = Date.parse("2026-12-02T12:00:00Z");
  const now = () => new Date(time), ago = (days) => new Date(time - days * 864e5).toISOString();
  // What the provider says about each payment; a test sets it before asking.
  const answers = new Map();
  const handler = createHandler({ store, now, validateConfig: false, logger: silentLogger,
    env: { NODE_ENV: "test", PAYMENT_MODE: "mesomb", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "not-configured", SECRET_PEPPER: secret, CUSTOMER_SESSION_SECRET: secret,
      ADMIN_SESSION_SECRET: secret, SESSION_COOKIE_SECURE: "false", CUSTOMER_APP_URL: "http://customer.test", BILLING_WORKER_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false",
      PAYMENT_WEBHOOK_REPLAY_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", LOG_LEVEL: "silent" },
    payments: { mesomb: {
      async createPayment(p) { return { providerReference: `ref-${p.id}` }; },
      async verifyPayment(p) { return { status: "paid", providerReference: `ref-${p.id}`, transactionReference: p.id, amount: p.amount, currency: p.currency, ...(answers.get(p.id) || {}) }; },
    } } });
  await store.transaction((s) => {
    s.rewardsSettings = { points: { enabled: true, enabledAt: ago(30) }, referrals: { enabled: true, enabledAt: ago(30) } };
    s.customers.push({ id: "amina", phone: "670000801", name: "Amina Friend", pinHash: "x", referralCode: "AMINA-7K2" }, { id: "giver", phone: "670000802", name: "Giver", pinHash: "x" },
      { id: "aunt", phone: "670000803", name: "Aunt" });
    s.dashboardSessions.push({ id: "giver-s", customerId: "giver", tokenHash: hashSecret("giver-token", secret), csrfToken: "csrf", expiresAt: new Date(time + 864e5).toISOString() });
    // Other customers' rows, which a confirmation must not need.
    for (let i = 0; i < 50; i++) {
      s.customers.push({ id: `n${i}`, phone: `6750${String(i).padStart(5, "0")}`, name: "Noise" });
      s.payments.push({ id: `pn${i}`, customerId: `n${i}`, planId: "weekly", amount: 1000, currency: "XAF", status: "paid", provider: "mesomb", providerReference: `noise-${i}`, confirmedAt: ago(2), createdAt: ago(2) });
      s.vouchers.push({ id: `vn${i}`, customerId: `n${i}`, paymentId: `pn${i}`, planId: "weekly", code: `NC-NOIS-${1000 + i}`, status: "expired", expiresAt: ago(1), quotaBytes: 5e9, usedBytes: 0, deviceLimit: 1 });
    }
  });
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const post = async (path, body, signedIn) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: "POST",
      headers: { "content-type": "application/json", origin: "http://customer.test", ...(signedIn ? { cookie: "customer_session=giver-token", "x-csrf-token": "csrf" } : {}) }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const buy = async (phone, key, extra = {}) => { const r = await post("/api/purchase", { phone, name: "Buyer", planId: "weekly", network: "mtn", requestKey: key, ...extra }); assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body.payment.id; };
  const webhook = async (paymentId, eventId, transactionId = `ref-${paymentId}`) => {
    const event = await enqueuePaymentWebhook(store, "mesomb", { paymentId, transactionId, eventId }, "{}", now);
    return handler.webhookProcessor.process(event.id);
  };
  const bundlesOf = async (paymentId) => (await store.snapshot()).vouchers.filter((v) => v.paymentId === paymentId);
  const payment = async (id) => (await store.snapshot()).payments.find((p) => p.id === id);
  const fallbacks = store.stats.fullFallbacks, targeted = store.stats.targeted;

  // 1. A webhook confirms a payment: one bundle, points earned, the router told.
  const first = await buy("670000810", "k1");
  assert.equal((await webhook(first, "e1")).status, 200);
  assert.equal((await bundlesOf(first)).length, 1);
  let s = await store.snapshot();
  assert.equal(s.vouchers[0].paymentId, first, "the new bundle goes first");
  assert.equal(s.pointsLedger.filter((r) => r.key === `earn:${first}`).length, 1);
  assert.ok(s.routerCommands.some((c) => c.targetId === s.vouchers[0].id && c.action === "sync_voucher") || s.vouchers[0].status === "available");
  // 2. The same confirmation again (another event), then the status check: still one bundle, points once.
  assert.equal((await webhook(first, "e1-again")).status, 200);
  await handler.billing.recheckPayment(first, { support: true });
  assert.equal((await bundlesOf(first)).length, 1);
  assert.equal((await store.snapshot()).pointsLedger.filter((r) => r.key === `earn:${first}`).length, 1);
  // 3. The status check confirms a payment no webhook arrived for.
  const polled = await buy("670000811", "k2");
  await handler.billing.recheckPayment(polled, { support: true });
  assert.equal((await payment(polled)).status, "paid"); assert.equal((await bundlesOf(polled)).length, 1);
  // 4. A webhook and the status check at the same moment: one bundle.
  const raced = await buy("670000812", "k3");
  await Promise.all([webhook(raced, "e3"), handler.billing.recheckPayment(raced, { support: true }), webhook(raced, "e3-b")]);
  assert.equal((await bundlesOf(raced)).length, 1, "two confirmations at once issue one bundle");
  assert.equal((await store.snapshot()).pointsLedger.filter((r) => r.key === `earn:${raced}`).length, 1);
  // 5. Out of order: "failed" arrives after "paid". The payment stays paid and keeps its bundle.
  answers.set(first, { status: "failed" });
  await webhook(first, "e1-late-failure");
  assert.equal((await payment(first)).status, "paid"); assert.equal((await bundlesOf(first)).length, 1);
  answers.delete(first);
  // 6. A reference another payment already holds: held for review, never activated.
  const copy = await buy("670000813", "k4");
  answers.set(copy, { providerReference: `ref-${first}` });
  await webhook(copy, "e4", `ref-${first}`);
  const held = await payment(copy);
  assert.notEqual(held.status, "paid"); assert.equal((await bundlesOf(copy)).length, 0);
  assert.equal(held.reconciliation?.status, "needs_review");
  // 7. The wrong amount: the same.
  const short = await buy("670000814", "k5");
  answers.set(short, { amount: 1 });
  await webhook(short, "e5");
  assert.equal((await bundlesOf(short)).length, 0); assert.equal((await payment(short)).reconciliation?.status, "needs_review");
  // 8. Confirmed after the checkout closed: the bundle is issued then.
  const late = await buy("670000815", "k6");
  time += 20 * 60000;
  await handler.billing.recheckPayment(late, { support: true });
  assert.equal((await payment(late)).status, "paid"); assert.equal((await bundlesOf(late)).length, 1);
  // 9. A friend's first payment: both are paid their points, once.
  const friend = await buy("670000816", "k7", { referralCode: "AMINA-7K2" });
  assert.equal((await webhook(friend, "e7")).status, 200);
  await webhook(friend, "e7-again");
  s = await store.snapshot();
  const referral = s.referrals.find((r) => r.referrerId === "amina");
  assert.equal(referral.status, "paid");
  assert.equal(s.pointsLedger.filter((r) => r.key === `referral:${referral.id}`).length, 1);
  assert.equal(s.pointsLedger.filter((r) => r.key === `welcome:${referral.id}`).length, 1);
  assert.equal(s.pointsLedger.filter((r) => r.customerId === "amina" && r.kind === "referral").length, 1);
  // 10. A gift: the bundle is saved for the recipient, not started, and the buyer gets none.
  const gift = await post("/api/account/plan/purchase", { action: "gift", planId: "weekly", network: "mtn", recipientPhone: "670000803", recipientName: "Aunt", requestKey: "k8" }, true);
  assert.equal(gift.status, 201, JSON.stringify(gift.body));
  assert.equal((await webhook(gift.body.payment.id, "e8")).status, 200);
  const given = await bundlesOf(gift.body.payment.id);
  assert.equal(given.length, 1); assert.equal(given[0].customerId, "aunt"); assert.equal(given[0].status, "available");

  assert.equal(store.stats.fullFallbacks, fallbacks, "no rerun on the whole state");
  assert.ok(store.stats.targeted - targeted >= 20);
  // Nobody else's money or bundles moved, and everything is where the whole state would put it.
  s = await store.snapshot();
  assert.equal(s.payments.filter((p) => /^pn/.test(p.id)).every((p) => p.status === "paid" && p.providerReference.startsWith("noise-")), true);
  assert.equal(s.vouchers.filter((v) => /^vn/.test(v.id)).every((v) => v.status === "expired"), true);
  assert.deepEqual(s.vouchers.slice(-50).map((v) => v.id), Array.from({ length: 50 }, (_, i) => `vn${i}`), "the earlier bundles keep their order, after the new ones");
  assert.equal(new Set(s.vouchers.map((v) => v.code)).size, s.vouchers.length, "every bundle's code is its own");
  assert.equal(new Set(s.payments.filter((p) => p.providerReference).map((p) => p.providerReference)).size, s.payments.filter((p) => p.providerReference).length);
}

test("in memory: every way of confirming a payment, on its own rows", async (t) => {
  await settlement(t, createStore({ persistent: false, verifyTargeted: false }));
});
test("on PostgreSQL: the same", { skip: url ? false : "TEST_DATABASE_URL is not set" }, async (t) => {
  await settlement(t, createPostgresStore({ pool, initialState: blank }));
});
