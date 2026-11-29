// Hot customer writes load only their rows (#283 step 5). On PostgreSQL, PIN
// sign-in, entering a voucher code and the gift-recipient check run on their
// targeted loads without falling back to the whole state, and do exactly what
// they did: the sign-in session, the network session and the security log
// rows are written, and a wrong PIN or code still counts toward the limits.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readdir, readFile } from "node:fs/promises";
import argon2 from "argon2";
import pg from "pg";
import { createHandler, blank } from "../server.mjs";
import { createPostgresStore } from "../lib/postgres-store.mjs";
import { silentLogger } from "../lib/logger.mjs";

const url = process.env.TEST_DATABASE_URL;
const skip = url ? false : "TEST_DATABASE_URL is not set";
const schema = `ndahi_hot_writes_${process.pid}`, secret = "hot-writes-secret-value-32-chars!!", origin = "http://customer.test";
let admin, pool;

test.before(async () => {
  if (skip) return;
  admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`);
  pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 8 });
  const directory = new URL("../migrations/", import.meta.url);
  for (const file of (await readdir(directory)).filter((name) => /^\d+_.+\.sql$/.test(name)).sort()) await pool.query(await readFile(new URL(file, directory), "utf8"));
});
test.after(async () => {
  if (skip) return;
  await pool.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

const env = { NODE_ENV: "test", PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", SECRET_PEPPER: secret,
  CUSTOMER_SESSION_SECRET: secret, ADMIN_SESSION_SECRET: secret, SESSION_COOKIE_SECURE: "false", CUSTOMER_APP_URL: origin,
  BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", PAYMENT_WEBHOOK_REPLAY_ENABLED: "false", LOG_LEVEL: "silent" };

test("PIN sign-in, a voucher code and the gift check run on their own rows", { skip }, async (t) => {
  const store = createPostgresStore({ pool, initialState: blank }), now = new Date();
  const later = new Date(+now + 864e5).toISOString();
  await store.transaction(async (s) => {
    s.customers.push({ id: "c1", phone: "670000401", name: "Buyer", pinHash: await argon2.hash("482916", { type: argon2.argon2id }), pinCreatedAt: now.toISOString() },
      { id: "c2", phone: "670000402", name: "Other" });
    s.vouchers.push({ id: "v-free", code: "NC-HQ7K-M3PW", planId: "weekly", status: "available", quotaBytes: 5e9, usedBytes: 0, deviceLimit: 1, validityHours: 168 },
      { id: "v-other", code: "NC-ZX9C-V2BN", planId: "weekly", status: "active", customerId: "c2", expiresAt: later, quotaBytes: 5e9, usedBytes: 0, deviceLimit: 1 });
    // History the requests must not need: other people's sessions and logs.
    for (let i = 0; i < 50; i++) s.events.push({ id: `e${i}`, type: "noise", meta: {}, at: now.toISOString() });
    for (let i = 0; i < 50; i++) s.securityEvents.push({ id: `s${i}`, type: "noise", ip: "10.9.9.9", meta: { customerId: "c9" }, at: now.toISOString() });
    for (let i = 0; i < 50; i++) s.auditLogs.push({ id: `a${i}`, action: "noise", actor: "system", meta: {}, at: now.toISOString() });
  });
  const server = await new Promise((resolve) => { const s = http.createServer(createHandler({ store, validateConfig: false, logger: silentLogger, env })); s.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body, cookie) => {
    const response = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json", origin, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json(), cookie: response.headers.get("set-cookie") };
  };
  const fallbacks = store.stats.fullFallbacks, targeted = store.stats.targeted;

  // A wrong PIN is counted (on the other number: a failed one must wait
  // before trying again), and the right one signs in with a new session.
  assert.equal((await post("/api/account/login/pin", { phone: "670000402", pin: "000000" })).status, 401);
  const signedIn = await post("/api/account/login/pin", { phone: "670000401", pin: "482916" });
  assert.equal(signedIn.status, 200);
  const cookie = signedIn.cookie.split(";")[0];
  let s = await store.snapshot();
  assert.equal(s.dashboardSessions.filter((x) => x.customerId === "c1").length, 1);
  assert.ok(s.securityEvents.some((e) => e.type === "customer.pin.failed"));

  // The free code starts for this number, with one network session.
  const redeemed = await post("/api/vouchers/redeem", { phone: "670000401", code: "nc-hq7k-m3pw", deviceId: "phone-1" });
  assert.equal(redeemed.status, 200, JSON.stringify(redeemed.body));
  s = await store.snapshot();
  assert.equal(s.vouchers.find((v) => v.id === "v-free").customerId, "c1");
  assert.equal(s.sessions.filter((x) => x.voucherId === "v-free" && x.status === "online").length, 1);
  assert.ok(s.routerCommands.some((c) => c.id === "router:sync_voucher:v-free"));
  // Someone else's code is refused and counted.
  assert.equal((await post("/api/vouchers/redeem", { phone: "670000401", code: "NC-ZX9C-V2BN", deviceId: "phone-1" })).status, 401);

  // The gift check sees the recipient's running bundle.
  const csrf = (await (await fetch(`${base}/api/account/dashboard`, { headers: { cookie } })).json()).csrfToken;
  const gift = await post("/api/account/gift/recipient", { phone: "670000402" }, `${cookie}`);
  assert.equal(gift.status, 200, JSON.stringify(gift.body));
  assert.ok(csrf);

  assert.equal(store.stats.fullFallbacks, fallbacks, "none needed the whole state");
  assert.ok(store.stats.targeted - targeted >= 6);
  // The logs were added to without being loaded (#283): the new entries are
  // first, newest first, and every older entry is where it was.
  s = await store.snapshot();
  for (const key of ["events", "securityEvents", "auditLogs"]) {
    const old = s[key].filter((e) => (e.type || e.action) === "noise").map((e) => e.id);
    assert.deepEqual(old, Array.from({ length: 50 }, (_, i) => `${key[0]}${i}`), `${key}: the older entries, in order`);
    assert.deepEqual(s[key].slice(-50).map((e) => e.id), old, `${key}: new entries all go before them`);
  }
  assert.ok(s.securityEvents.length > 50 && s.events.length > 50);
  const added = s.securityEvents.slice(0, s.securityEvents.length - 50).map((e) => e.type);
  assert.equal(added.at(-1), "customer.pin.failed", "the first thing that happened is the oldest of the new entries");
  assert.equal(added[0], "gift.recipient_lookup", "and the last is first");
});
