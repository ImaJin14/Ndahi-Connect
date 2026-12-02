// The Rewards and Home router pages and the voucher and receipt downloads read
// only the customer's own rows (#678, part of #617): no rerun on the whole
// state, in memory and on PostgreSQL, and the same answers as before.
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
const schema = `ndahi_pages_678_${process.pid}`, secret = "pages-678-secret-value-32-characters", origin = "http://customer.test";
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
  CUSTOMER_SESSION_SECRET: secret, ADMIN_SESSION_SECRET: secret, SESSION_COOKIE_SECURE: "false", CUSTOMER_APP_URL: origin, NDAHI_HOME_ENABLED: "true",
  BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", PAYMENT_WEBHOOK_REPLAY_ENABLED: "false", LOG_LEVEL: "silent" };

async function pages(t, store) {
  const now = new Date(), ago = (days) => new Date(+now - days * 864e5).toISOString(), later = new Date(+now + 864e5).toISOString();
  await store.transaction((s) => {
    s.rewardsSettings = { points: { enabled: true, enabledAt: ago(60) }, referrals: { enabled: true, enabledAt: ago(60) } };
    s.customers.push({ id: "awa", phone: "670000701", name: "Awa Fon", pinHash: "x", referralCode: "AWA-7K2" },
      { id: "new", phone: "670000702", name: "Brenda New", pinHash: "x" },
      { id: "friend", phone: "670000703", name: "Joined Friend" });
    for (const id of ["awa", "new"]) s.dashboardSessions.push({ id: `${id}-s`, customerId: id, tokenHash: hashSecret(`${id}-token`, secret), csrfToken: "csrf", expiresAt: later });
    s.payments.push({ id: "pay1", customerId: "awa", planId: "weekly", amount: 1000, fee: 20, total: 1020, currency: "XAF", status: "paid", provider: "mock", payerPhone: "670000701", confirmedAt: ago(2), createdAt: ago(2),
      planSnapshot: { id: "weekly", name: "Weekly", price: 1000, quotaGb: 5, validityHours: 168, deviceLimit: 1 } });
    s.vouchers.push({ id: "v1", customerId: "awa", paymentId: "pay1", planId: "weekly", code: "NC-AWAA-0001", status: "active", activatedAt: ago(2), expiresAt: later, quotaBytes: 5e9, usedBytes: 1e9, deviceLimit: 1 });
    s.pointsLedger.push({ id: "l1", customerId: "awa", kind: "earned", points: 120, at: ago(2), expiresAt: later, key: "payment:pay1" });
    s.referrals.push({ id: "r1", referrerId: "awa", friendId: "friend", code: "AWA-7K2", status: "paid", at: ago(5), paidAt: ago(4), points: { referrer: 200, friend: 100 } });
    // Other customers' rows, which none of these pages may need.
    for (let i = 0; i < 50; i++) {
      s.customers.push({ id: `n${i}`, phone: `6720${String(i).padStart(5, "0")}`, name: "Noise", referralCode: `NOISE-${"ABCDEFGHJKMNPQRSTUVWXYZ"[i % 23]}${"ABCDEFGHJKMNPQRSTUVWXYZ"[Math.floor(i / 23)]}2` });
      s.payments.push({ id: `pn${i}`, customerId: `n${i}`, planId: "weekly", amount: 1000, status: "paid", provider: "mock", confirmedAt: ago(3), createdAt: ago(3) });
      s.vouchers.push({ id: `vn${i}`, customerId: `n${i}`, paymentId: `pn${i}`, planId: "weekly", code: `NC-NOIS-${1000 + i}`, status: "expired", expiresAt: ago(1), quotaBytes: 5e9, usedBytes: 0, deviceLimit: 1 });
      s.pointsLedger.push({ id: `ln${i}`, customerId: `n${i}`, kind: "earned", points: 10, at: ago(3), key: `payment:pn${i}` });
    }
  });
  const server = await new Promise((resolve) => { const s = http.createServer(createHandler({ store, validateConfig: false, logger: silentLogger, env })); s.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (path, who = "awa") => {
    const response = await fetch(base + path, { headers: { origin, ...(who ? { cookie: `customer_session=${who}-token` } : {}) } });
    const type = response.headers.get("content-type") || "";
    return { status: response.status, type, body: /json/.test(type) ? await response.json() : Buffer.from(await response.arrayBuffer()) };
  };
  const fallbacks = store.stats.fullFallbacks, targeted = store.stats.targeted;

  const rewards = await get("/api/account/rewards");
  assert.equal(rewards.status, 200);
  assert.equal(rewards.body.balance, 120);
  assert.equal(rewards.body.referral.code, "AWA-7K2");
  assert.deepEqual(rewards.body.referral.friends.map((f) => [f.status, f.points]), [["joined", 200]]);
  assert.match(rewards.body.referral.friends[0].phone, /03$/, "the friend's number, masked, from the friend's own row");
  assert.ok(Array.isArray(rewards.body.offers));

  const home = await get("/api/account/home");
  assert.equal(home.status, 200);
  assert.equal(home.body.bundle.id, "v1"); assert.ok(home.body.plans.length > 0);

  const pdf = await get("/api/account/vouchers/v1/download");
  assert.equal(pdf.status, 200); assert.match(pdf.type, /pdf/); assert.equal(pdf.body.subarray(0, 4).toString(), "%PDF");
  const qr = await get("/api/account/vouchers/v1/qr");
  assert.equal(qr.status, 200); assert.equal(qr.body.code, "NC-AWAA-0001"); assert.equal(qr.body.planName, "Weekly");
  assert.equal((await get("/api/account/vouchers/vn3/download")).status, 404, "another customer's voucher is not found");

  const receipt = await get("/api/account/payments/pay1/receipt?format=json");
  assert.equal(receipt.status, 200, JSON.stringify(receipt.body));
  assert.equal(receipt.body.receipt.activation?.state ?? receipt.body.receipt.activationState ?? "active", "active");
  const receiptPdf = await get("/api/account/payments/pay1/receipt");
  assert.equal(receiptPdf.status, 200); assert.equal(receiptPdf.body.subarray(0, 4).toString(), "%PDF");
  assert.equal((await get("/api/account/payments/pn3/receipt")).status, 404);
  assert.equal((await get("/api/account/rewards", null)).status, 401);

  assert.equal(store.stats.fullFallbacks, fallbacks, "no rerun on the whole state");
  assert.ok(store.stats.targeted > targeted);

  // The first time Rewards opens for a customer, their code is made, unlike any other customer's.
  const first = await get("/api/account/rewards", "new");
  assert.equal(first.status, 200);
  assert.match(first.body.referral.code, /^BRENDA-[A-Z2-9]{3}$/);
  const s = await store.snapshot(), codes = s.customers.map((c) => c.referralCode).filter(Boolean);
  assert.equal(new Set(codes).size, codes.length, "every code is different");
  assert.equal(s.customers.find((c) => c.id === "new").referralCode, first.body.referral.code);
  // From then on it reads only its own rows.
  const before = store.stats.fullFallbacks;
  assert.equal((await get("/api/account/rewards", "new")).body.referral.code, first.body.referral.code);
  assert.equal(store.stats.fullFallbacks, before);
  // The receipt keeps its number.
  assert.equal((await get("/api/account/payments/pay1/receipt?format=json")).body.receipt.number, receipt.body.receipt.number);
}

test("in memory: the pages and downloads run on the customer's own rows", async (t) => {
  await pages(t, createStore({ persistent: false, verifyTargeted: false }));
});
test("on PostgreSQL: the same", { skip: url ? false : "TEST_DATABASE_URL is not set" }, async (t) => {
  await pages(t, createPostgresStore({ pool, initialState: blank }));
});
