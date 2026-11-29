// Scoped locking (#283 step 4). On PostgreSQL, while one customer's
// transaction holds its lock, admin pages and another customer's pages still
// answer: they take only their own scope, not the lock every write used to
// queue behind. An admin change still waits, as before.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import { createHandler, blank } from "../server.mjs";
import { createPostgresStore } from "../lib/postgres-store.mjs";
import { hashSecret } from "../lib/security.mjs";
import { silentLogger } from "../lib/logger.mjs";

const url = process.env.TEST_DATABASE_URL;
const skip = url ? false : "TEST_DATABASE_URL is not set";
const schema = `ndahi_scoped_${process.pid}`, secret = "scoped-locks-secret", origin = "http://customer.test", adminOrigin = "http://admin.test";
let admin, pool;

test.before(async () => {
  if (skip) return;
  admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`);
  pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 12 });
  const directory = new URL("../migrations/", import.meta.url);
  for (const file of (await readdir(directory)).filter((name) => /^\d+_.+\.sql$/.test(name)).sort()) {
    await pool.query(await readFile(new URL(file, directory), "utf8"));
  }
});
test.after(async () => {
  if (skip) return;
  await pool.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

const env = {
  NODE_ENV: "production", PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock",
  SECRET_PEPPER: secret, CUSTOMER_SESSION_SECRET: secret, ADMIN_SESSION_SECRET: secret, SESSION_COOKIE_SECURE: "false",
  CUSTOMER_APP_URL: origin, ADMIN_APP_URL: adminOrigin, BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false",
  SECURITY_ALERTS_ENABLED: "false", PAYMENT_WEBHOOK_REPLAY_ENABLED: "false", LOG_LEVEL: "silent",
};
async function serve(handler, t) {
  const server = await new Promise((resolve) => { const s = http.createServer(handler); s.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (method, path, { cookie, body, headers = {}, from = origin } = {}) => {
    const response = await fetch(base + path, { method, headers: { ...(method === "POST" ? { "content-type": "application/json", origin: from } : {}),
      ...(cookie ? { cookie } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
}
// Resolves to "answered" or, when `ms` pass first, "waiting".
const within = (promise, ms) => Promise.race([promise.then(() => "answered"), new Promise((resolve) => setTimeout(() => resolve("waiting"), ms))]);

test("pages answer while another customer's transaction holds its lock", { skip }, async (t) => {
  const now = new Date();
  const store = createPostgresStore({ pool, initialState: blank });
  const call = await serve(createHandler({ store, validateConfig: false, logger: silentLogger, env }), t);
  const iso = (ms) => new Date(+now + ms).toISOString();
  const tokens = { a: "a".repeat(43), b: "b".repeat(43), admin: "d".repeat(43) };
  await store.transaction((s) => {
    s.customers.push({ id: "ca", phone: "650000001", name: "A" }, { id: "cb", phone: "650000002", name: "B" });
    for (const [key, id] of [["a", "ca"], ["b", "cb"]]) s.dashboardSessions.push({ id: `session-${key}`, tokenHash: hashSecret(tokens[key], secret), customerId: id,
      role: "customer", csrfToken: `csrf-${key}`, expiresAt: iso(36e5), createdAt: iso(0), lastSeenAt: iso(0) });
    s.adminUsers.push({ id: "owner", username: "owner", role: "owner", active: true });
    s.adminSessions.push({ id: "admin-session", tokenHash: hashSecret(tokens.admin, secret), userId: "owner", role: "owner", csrfToken: "csrf-admin",
      expiresAt: iso(36e5), createdAt: iso(0), lastSeenAt: iso(0) });
  });
  const customer = (key) => ({ cookie: `customer_session=${tokens[key]}` }), staff = { cookie: `admin_session=${tokens.admin}` };

  // Customer A's transaction holds A's lock until released.
  let release, holding;
  const held = new Promise((resolve) => { release = resolve; });
  const entered = new Promise((resolve) => { holding = resolve; });
  const blocker = store.transaction(async () => { holding(); await held; }, { scope: ["customer:650000001"] });
  await entered;
  try {
    for (const [path, options] of [["/api/account/security", customer("b")], ["/api/account/notifications", customer("b")],
      ["/api/account/connectivity", customer("b")], ["/api/account/dashboard", customer("b")],
      ["/api/admin/catalogue", staff], ["/api/admin/outages", staff], ["/api/admin/dashboard", staff]]) {
      const answer = call("GET", path, options);
      // Generous: other test files share the database's advisory locks. Without
      // scoping, the page waits for A's lock, which is held until released below.
      assert.equal(await within(answer, 20000), "answered", `${path} answered beside another customer's transaction`);
      assert.equal((await answer).status, 200, path);
    }
    // A's own page waits for A's lock: the same customer stays serialized.
    const own = call("GET", "/api/account/security", customer("a"));
    assert.equal(await within(own, 500), "waiting");
    release();
    assert.equal((await own).status, 200);
  } finally {
    release();
    await blocker;
  }

  // An admin change still waits for every transaction in flight, as before.
  let release2, holding2;
  const held2 = new Promise((resolve) => { release2 = resolve; });
  const entered2 = new Promise((resolve) => { holding2 = resolve; });
  const blocker2 = store.transaction(async () => { holding2(); await held2; }, { scope: ["customer:650000002"] });
  await entered2;
  try {
    const change = call("POST", "/api/admin/outages/areas", { ...staff, from: adminOrigin, headers: { "x-csrf-token": "csrf-admin" }, body: { sites: ["Site"], areas: [] } });
    assert.equal(await within(change, 500), "waiting");
    release2();
    assert.ok((await change).status < 500);
  } finally {
    release2();
    await blocker2;
  }
});
