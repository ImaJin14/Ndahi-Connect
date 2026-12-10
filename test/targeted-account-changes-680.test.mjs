// Account changes read only their own rows (#680, part of #617): the name, the
// PIN, backup codes, the profile (a new number, a new email by code), the
// account number, and sign-in sessions. No rerun on the whole state, in memory
// and on PostgreSQL, and each change does what it did: the other customer's
// number is refused, sessions and challenges end, the security log is written.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import { createHandler, createStore, blank } from "../server.mjs";
import { createPostgresStore } from "../lib/postgres-store.mjs";
import { pairingFixture } from "./helpers/wifi-pairing-fixture.mjs";
import { hashSecret } from "../lib/security.mjs";
import { MockEmailAdapter } from "../lib/email.mjs";

const url = process.env.TEST_DATABASE_URL, schema = `ndahi_account_680_${process.pid}`, secret = "pairing-tests";
const now = () => new Date("2030-01-01T12:00:00Z");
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

async function changes(t, store) {
  // c1 (670050001, PIN 2468, sessions "main" and "secondary") and c2 (670050002, session "other").
  const f = await pairingFixture();
  try {
    const seeded = await f.store.snapshot();
    await store.transaction((s) => {
      Object.assign(s, seeded);
      Object.assign(s.customers[0], { name: "Original", email: "old@example.test", emailVerifiedAt: now().toISOString() });
      // Challenges a change must end: the customer's own, one for their number, one for their bundle; and another customer's, which stays.
      s.pinResetChallenges.push({ id: "ch-own", customerId: "c1", expiresAt: "2031-01-01T00:00:00Z" }, { id: "ch-number", phone: "670050001", expiresAt: "2031-01-01T00:00:00Z" },
        { id: "ch-other", customerId: "c2", phone: "670050002", expiresAt: "2031-01-01T00:00:00Z" });
      s.customerAccessChallenges.push({ id: "ch-bundle", voucherId: "v1", expiresAt: "2031-01-01T00:00:00Z" });
      for (let i = 0; i < 40; i++) {
        s.customers.push({ id: `n${i}`, phone: `6730${String(i).padStart(5, "0")}`, name: "Noise" });
        s.securityEvents.push({ id: `se${i}`, type: "noise", ip: "10.9.9.9", meta: { customerId: `n${i}` }, at: now().toISOString() });
        s.dashboardSessions.push({ id: `ns${i}`, customerId: `n${i}`, tokenHash: `x${i}`, csrfToken: "x", expiresAt: "2031-01-01T00:00:00Z" });
      }
    });
  } finally { await f.close(); }
  const messages = [], email = new MockEmailAdapter();
  email.sendVerification = async (m) => { messages.push(m); return { messageId: "fixture" }; };
  const handler = createHandler({ store, email, now, validateConfig: false, env: { NODE_ENV: "production", CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false",
    CUSTOMER_APP_URL: "http://customer.test", LOG_LEVEL: "warn", BILLING_WORKER_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false" } });
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const tokens = { main: "main", secondary: "secondary", other: "other" };
  async function call(path, input, label = "main") {
    const token = tokens[label], session = (await store.snapshot()).dashboardSessions.find((a) => a.tokenHash === hashSecret(token, secret));
    const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: input === undefined ? "GET" : "POST",
      headers: { origin: "http://customer.test", "content-type": "application/json", "x-csrf-token": session?.csrfToken || "csrf", cookie: "customer_session=" + token },
      ...(input === undefined ? {} : { body: JSON.stringify(input) }) });
    const body = await r.json();
    const set = r.headers.get("set-cookie")?.match(/customer_session=([^;]+)/)?.[1];
    if (set) tokens[label] = set;
    return { status: r.status, body };
  }
  const state = () => store.snapshot(), c1 = async () => (await state()).customers.find((c) => c.id === "c1");
  const fallbacks = store.stats.fullFallbacks, targeted = store.stats.targeted;

  // The name.
  assert.equal((await call("/api/account/profile/name", { name: "  Awa   Fon " })).body.name, "Awa Fon");
  // The PIN, keeping other devices signed in; a wrong current PIN is counted.
  assert.equal((await call("/api/account/security/pin", { currentPin: "0000", newPin: "1357", confirmPin: "1357", keepOtherSessions: true }, "other")).status, 401);
  const pin = await call("/api/account/security/pin", { currentPin: "2468", newPin: "1357", confirmPin: "1357", keepOtherSessions: true });
  assert.equal(pin.status, 200, JSON.stringify(pin.body)); assert.equal(pin.body.otherSessionsKept, true);
  let s = await state();
  assert.deepEqual(s.pinResetChallenges.map((c) => c.id), ["ch-other"], "the customer's challenges ended: their own and their number's");
  assert.deepEqual(s.customerAccessChallenges, [], "and their bundle's");
  assert.equal(s.dashboardSessions.filter((a) => a.customerId === "c1").length, 2, "other devices stay signed in");
  assert.ok(s.securityEvents.some((e) => e.type === "customer.pin_changed") && s.securityEvents.some((e) => e.type === "customer.credential_change.failed"));
  assert.ok(s.securityAlerts.some((a) => a.customerId === "c1" && a.kind === "pin_changed"));
  // Backup codes are no longer issued (#762).
  const codes = await call("/api/account/security/account-backup/generate", { currentPin: "1357" });
  assert.equal(codes.status, 410, JSON.stringify(codes.body)); assert.equal(codes.body.codes, undefined);
  // The profile: another customer's number is refused, in any spelling; a free one is taken with the PIN.
  assert.equal((await call("/api/account/profile", { name: "Awa Fon", phone: "+237670050002", email: "old@example.test", pin: "1357" })).status, 409);
  const moved = await call("/api/account/profile", { name: "Awa Fon", phone: "670050099", email: "old@example.test", pin: "1357" });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal((await c1()).phone, "670050099");
  // A new email, confirmed with the code sent to it.
  const asked = await call("/api/account/profile/email", { email: "new@example.test", pin: "1357" });
  assert.equal(asked.status, 202, JSON.stringify(asked.body));
  await handler.transactionalEmails.run();
  const code = /\b(\d{6})\b/.exec(JSON.stringify(messages.at(-1)))?.[1];
  assert.ok(code, "a code was sent");
  assert.equal((await call("/api/account/profile/email/confirm", { code: "000000" })).status, 400);
  const confirmed = await call("/api/account/profile/email/confirm", { code });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal((await c1()).email, "new@example.test");
  // The account number route: the other customer's number is refused, a free one accepted.
  assert.equal((await call("/api/account/profile/phone", { phone: "670050002", pin: "1357" })).status, 409);
  assert.equal((await call("/api/account/profile/phone", { phone: "670050098", pin: "1357" })).status, 200);
  assert.equal((await c1()).phone, "670050098");
  // Sign-in sessions: a completed change is read back, then all other devices are signed out.
  assert.equal((await call("/api/account/security/actions/" + "a".repeat(32))).status, 404);
  const out = await call("/api/account/security/logout-everywhere", { keepCurrent: true });
  assert.equal(out.status, 200); assert.equal(out.body.loggedOut, false);
  s = await state();
  assert.equal(s.dashboardSessions.filter((a) => a.customerId === "c1").length, 1);
  assert.equal(s.dashboardSessions.filter((a) => a.customerId !== "c1").length, 41, "nobody else was signed out");
  assert.equal(s.customers.find((c) => c.id === "c2").phone, "670050002");
  assert.equal(s.customers.length, 42);

  assert.equal(store.stats.fullFallbacks, fallbacks, "no rerun on the whole state");
  assert.ok(store.stats.targeted > targeted);
}

test("in memory: account changes run on the customer's own rows", async (t) => {
  await changes(t, createStore({ persistent: false, verifyTargeted: false }));
});
test("on PostgreSQL: the same", { skip: url ? false : "TEST_DATABASE_URL is not set" }, async (t) => {
  await changes(t, createPostgresStore({ pool, initialState: blank }));
});
