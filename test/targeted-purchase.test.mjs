// Payment start reads only its own rows (#677, part of #617). A guest
// checkout, a signed-in renewal, a gift and a checkout with a friend's code
// each run on their targeted load, without falling back to the whole state,
// in memory and on PostgreSQL, and leave what they left before: the payment
// first among the payments, a referral last, the log entry written.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import { createHandler, createStore, blank } from "../server.mjs";
import { createPostgresStore } from "../lib/postgres-store.mjs";
import { hashSecret } from "../lib/security.mjs";
import { silentLogger } from "../lib/logger.mjs";

const url = process.env.TEST_DATABASE_URL;
const schema = `ndahi_purchase_rows_${process.pid}`, secret = "purchase-rows-secret-value-32-chars", origin = "http://customer.test";
let admin, pool;
test.before(async () => {
  if (!url) return;
  admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`);
  pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 8 });
  const directory = new URL("../migrations/", import.meta.url);
  for (const file of (await readdir(directory)).filter((name) => /^\d+_.+\.sql$/.test(name)).sort()) await pool.query(await readFile(new URL(file, directory), "utf8"));
});
test.after(async () => {
  if (!url) return;
  await pool.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

const env = { NODE_ENV: "test", PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", SECRET_PEPPER: secret,
  CUSTOMER_SESSION_SECRET: secret, ADMIN_SESSION_SECRET: secret, SESSION_COOKIE_SECURE: "false", CUSTOMER_APP_URL: origin,
  BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", PAYMENT_WEBHOOK_REPLAY_ENABLED: "false", LOG_LEVEL: "silent" };

async function purchases(t, store) {
  const now = new Date(), ended = new Date(+now - 864e5).toISOString();
  await store.transaction((s) => {
    s.rewardsSettings = { points: { enabled: true, enabledAt: ended }, referrals: { enabled: true, enabledAt: ended } };
    s.customers.push({ id: "buyer", phone: "670000501", name: "Awa Buyer", pinHash: "x", pinCreatedAt: ended },
      { id: "friend", phone: "670000502", name: "Amina Friend", pinHash: "x", pinCreatedAt: ended, referralCode: "AMINA-7K2" },
      { id: "aunt", phone: "670000503", name: "Aunt" });
    for (const [id, customerId] of [["buyer", "buyer"]]) s.dashboardSessions.push({ id: `${id}-session`, customerId, tokenHash: hashSecret(`${id}-token`, secret), csrfToken: "csrf", expiresAt: new Date(+now + 864e5).toISOString() });
    // The buyer's last bundle has ended, so a renewal is allowed.
    s.vouchers.push({ id: "v-old", customerId: "buyer", planId: "weekly", code: "NC-AAAA-0001", status: "expired", activatedAt: ended, expiresAt: ended, quotaBytes: 5e9, usedBytes: 1, deviceLimit: 1 });
    // Other people's history, which a payment must not need. One old payment marks where a new one must go: before it.
    s.payments.push({ id: "p-old", customerId: "friend", planId: "weekly", amount: 1000, status: "paid", provider: "mock", confirmedAt: ended, createdAt: ended });
    for (let i = 0; i < 60; i++) {
      s.customers.push({ id: `n${i}`, phone: `6710${String(i).padStart(5, "0")}`, name: "Noise" });
      s.payments.push({ id: `pn${i}`, customerId: `n${i}`, planId: "weekly", amount: 1000, status: "paid", provider: "mock", confirmedAt: ended, createdAt: ended });
      s.vouchers.push({ id: `vn${i}`, customerId: `n${i}`, planId: "weekly", code: `NC-NOIS-${String(1000 + i)}`, status: "expired", expiresAt: ended, quotaBytes: 5e9, usedBytes: 0, deviceLimit: 1 });
      s.events.push({ id: `e${i}`, type: "noise", meta: {}, at: ended });
    }
  });
  const server = await new Promise((resolve) => { const s = http.createServer(createHandler({ store, validateConfig: false, logger: silentLogger, env })); s.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body, signedIn) => {
    const response = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json", origin, ...(signedIn ? { cookie: "customer_session=buyer-token", "x-csrf-token": "csrf" } : {}) }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const fallbacks = store.stats.fullFallbacks, targeted = store.stats.targeted;

  // A new number, with a friend's code.
  const guest = await post("/api/purchase", { phone: "670000599", name: "New Person", planId: "weekly", network: "mtn", requestKey: "guest-key-1", referralCode: "amina-7k2" });
  assert.equal(guest.status, 201, JSON.stringify(guest.body));
  // The same request again answers with the same payment.
  const again = await post("/api/purchase", { phone: "670000599", name: "New Person", planId: "weekly", network: "mtn", requestKey: "guest-key-1", referralCode: "amina-7k2" });
  assert.equal(again.status, 200); assert.equal(again.body.payment.id, guest.body.payment.id);
  // An existing account's number is sent to sign in, as before.
  assert.equal((await post("/api/purchase", { phone: "670000502", planId: "weekly", network: "mtn", requestKey: "guest-key-2" })).body.code, "ACCOUNT_SIGN_IN_REQUIRED");
  // A signed-in renewal, then a second one while it waits.
  const renewal = await post("/api/account/plan/purchase", { action: "renew", planId: "weekly", network: "mtn", requestKey: "account-key-1" }, true);
  assert.equal(renewal.status, 201, JSON.stringify(renewal.body));
  const blocked = await post("/api/account/plan/purchase", { action: "renew", planId: "weekly", network: "mtn", requestKey: "account-key-2" }, true);
  assert.equal(blocked.status, 409); assert.equal(blocked.body.code, "PAYMENT_IN_PROGRESS");
  // A plan that is not on sale, and a session that is not one.
  assert.equal((await post("/api/purchase", { phone: "670000598", planId: "no-such-plan", network: "mtn" })).status, 400);
  assert.equal((await post("/api/account/plan/purchase", { action: "renew", planId: "weekly", network: "mtn" }, false)).status, 401);

  assert.equal(store.stats.fullFallbacks, fallbacks, "no rerun on the whole state");
  assert.ok(store.stats.targeted > targeted, "the requests ran on targeted loads");

  const s = await store.snapshot();
  const created = [renewal.body.payment.id, guest.body.payment.id];
  assert.deepEqual(s.payments.slice(0, 2).map((p) => p.id), created, "new payments go first, newest first");
  assert.equal(s.payments.length, 63);
  assert.equal(s.payments.find((p) => p.id === "p-old").status, "paid", "nobody else's payment was touched");
  const newcomer = s.customers.find((c) => c.phone === "670000599");
  // New customers go last, in the order they came (the refused checkout's number is kept too, as before).
  assert.deepEqual(s.customers.slice(-2).map((c) => c.phone), ["670000599", "670000598"]);
  assert.deepEqual(s.referrals.map((r) => [r.referrerId, r.friendId, r.status]), [["friend", newcomer.id, "pending"]]);
  assert.equal(s.events.filter((e) => e.type === "payment.reserved").length, 2);
  assert.equal(s.events[0].type === "noise", false, "new log entries go first");
  return { post, store };
}

test("payment start runs on its own rows in memory", async (t) => {
  await purchases(t, createStore({ persistent: false, verifyTargeted: false }));
});

test("payment start runs on its own rows on PostgreSQL", { skip: url ? false : "TEST_DATABASE_URL is not set" }, async (t) => {
  const { post, store } = await purchases(t, createPostgresStore({ pool, initialState: blank }));
  // A gift for someone else's number, bought while the buyer's own payment waits.
  const before = store.stats.fullFallbacks;
  const gift = await post("/api/account/plan/purchase", { action: "gift", planId: "weekly", network: "mtn", recipientPhone: "670000503", recipientName: "Aunt", requestKey: "gift-key-1" }, true);
  assert.ok([201, 409].includes(gift.status), JSON.stringify(gift.body));
  assert.equal(store.stats.fullFallbacks, before, "no rerun on the whole state for a gift");
});
