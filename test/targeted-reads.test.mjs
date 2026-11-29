// API optimization phase 1: the polled and public routes read only the rows they
// use. On one PostgreSQL database, with the clock frozen, every response must
// match the original full-state path (STORE_TARGETED_READS=false), and lifecycle
// housekeeping must still happen when a poll touches an expired bundle.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import { createHandler, createServer, createStore, blank } from "../server.mjs";
import { createPostgresStore } from "../lib/postgres-store.mjs";
import { hashSecret } from "../lib/security.mjs";
import { silentLogger } from "../lib/logger.mjs";

const url = process.env.TEST_DATABASE_URL;
const skip = url ? false : "TEST_DATABASE_URL is not set";
const schema = `ndahi_targeted_${process.pid}`;
const secret = "targeted-reads-secret", origin = "http://customer.test";
let admin, pool;

test.before(async () => {
  if (skip) return;
  admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`);
  pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 20 });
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

const env = (extra) => ({
  NODE_ENV: "production", PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock",
  SECRET_PEPPER: secret, CUSTOMER_SESSION_SECRET: secret, ADMIN_SESSION_SECRET: secret, SESSION_COOKIE_SECURE: "false",
  CUSTOMER_APP_URL: origin, BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false",
  PAYMENT_WEBHOOK_REPLAY_ENABLED: "false", LOG_LEVEL: "silent", ...extra,
});
async function serve(handler, t) {
  const server = await new Promise((resolve) => { const s = http.createServer(handler); s.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (method, path, { cookie, body, headers = {} } = {}) => {
    const response = await fetch(base + path, { method, headers: { ...(method === "POST" ? { "content-type": "application/json", origin } : {}),
      ...(cookie ? { cookie } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
}

test("targeted routes answer exactly as the full-state routes", { skip }, async (t) => {
  let now = new Date("2030-03-01T10:00:00Z");
  const clock = () => now, store = createPostgresStore({ pool, initialState: blank });
  t.after(() => pool.query(`TRUNCATE customers, admin_users, bundles, payments, vouchers, network_sessions,
    dashboard_sessions, admin_sessions, challenges, events, audit_logs, app_settings CASCADE`));
  const handlers = Object.fromEntries(["true", "false"].map((value) => [value, createHandler({ store, now: clock, validateConfig: false,
    logger: silentLogger, env: env({ STORE_TARGETED_READS: value }) })]));
  const targeted = await serve(handlers.true, t), full = await serve(handlers.false, t);
  // Real flows build the records: a paid, redeemed bundle and a guest's open checkout.
  const setup = await serve(createHandler({ store, now: clock, validateConfig: false, logger: silentLogger, env: env({ NODE_ENV: "test" }) }), t);
  const bought = await setup("POST", "/api/purchase", { body: { phone: "670000201", name: "Paid Customer", planId: "weekly", requestKey: "a".repeat(40) } });
  assert.equal(bought.status, 201);
  const paid = await setup("POST", `/api/payments/${bought.body.payment.id}/confirm`, { body: {} });
  assert.equal(paid.status, 200);
  assert.ok((await setup("POST", "/api/vouchers/redeem", { body: { phone: "670000201", deviceId: "device-1", code: paid.body.access.code } })).status < 400);
  const pendingKey = "b".repeat(40);
  const pending = await setup("POST", "/api/purchase", { body: { phone: "670000202", name: "Guest", planId: "daily", requestKey: pendingKey } });
  assert.equal(pending.status, 201);
  const token = "c".repeat(43), csrf = "csrf-token-value";
  await store.transaction((s) => {
    const customer = s.customers.find((c) => c.phone === "670000201");
    s.dashboardSessions.push({ id: "session-1", tokenHash: hashSecret(token, secret), customerId: customer.id, role: "customer", csrfToken: csrf,
      expiresAt: new Date(+now + 1800000).toISOString(), createdAt: now.toISOString(), lastSeenAt: now.toISOString() });
    s.bundles.push({ id: "custom-1", name: "Custom", price: 700, quotaGb: 3, validityHours: 72, deviceLimit: 1 });
    s.zone = { id: "ndahi-wisp-main", status: "online", notes: "Planned works tonight" };
  });
  const cookie = `customer_session=${token}`;
  const requests = [
    ["GET", "/api/plans"],
    ["GET", "/api/status"],
    ["GET", "/api/account/bundle-status", { cookie }],
    ["GET", "/api/account/bundle-status"],
    ["GET", "/api/account/bundle-status", { cookie: "customer_session=unknown" }],
    ["GET", `/api/account/payments/${bought.body.payment.id}/status`, { cookie }],
    ["GET", `/api/payments/${bought.body.payment.id}/status`, { cookie }],
    ["GET", `/api/account/payments/${pending.body.payment.id}/status`, { cookie }],
    ["GET", `/api/payments/${pending.body.payment.id}/status`, { headers: { "x-checkout-key": pendingKey } }],
    ["GET", `/api/payments/${pending.body.payment.id}/status`],
    ["POST", "/api/account/gift/recipient", { cookie, body: { phone: "670000209" }, headers: { "x-csrf-token": "wrong" } }],
    ["POST", "/api/account/gift/recipient", { body: { phone: "670000209" }, headers: { "x-csrf-token": csrf } }],
    // Home's full account answer (#283 step 3).
    ["GET", "/api/account/dashboard", { cookie }],
    ["GET", "/api/account/dashboard", { cookie: "customer_session=unknown" }],
  ];
  for (const [method, path, options] of requests) {
    const expected = await full(method, path, options), actual = await targeted(method, path, options);
    assert.deepEqual(actual, expected, `${method} ${path} ${JSON.stringify(options || {})}`);
  }
  // The CSRF check accepts the right token from the session it loaded.
  assert.equal((await targeted("POST", "/api/account/gift/recipient", { cookie, body: { phone: "670000209" }, headers: { "x-csrf-token": csrf } })).status, 200);
  assert.ok(store.stats.targeted > 0, "targeted transactions ran");
  assert.equal(store.stats.fullFallbacks, 0, "no request needed the full state");

  // Two days later the bundle has expired. A poll that touches it still records
  // the expiry and queues the router disconnect, as the full-state path does.
  now = new Date(+now + 8 * 86400000);
  await store.transaction((s) => { s.dashboardSessions[0].expiresAt = new Date(+now + 1800000).toISOString(); });
  const status = await targeted("GET", "/api/account/bundle-status", { cookie });
  assert.equal(status.status, 200);
  assert.equal(status.body.bundle.status, "expired");
  const state = await store.snapshot(), voucher = state.vouchers.find((v) => v.paymentId === bought.body.payment.id);
  assert.equal(voucher.status, "expired");
  assert.ok(state.routerCommands.some((c) => c.id === `router:disconnect_voucher:${voucher.id}` && c.status === "queued"));
  // Router commands are only ever appended, so the new one is added after every
  // other row without the whole state (#283 step 3).
  assert.equal(store.stats.fullFallbacks, 0, "the expiry write appended its router command");
  assert.equal(state.routerCommands.at(-1).id, `router:disconnect_voucher:${voucher.id}`);
});

test("the housekeeping worker expires bundles without any request", async () => {
  let now = new Date("2030-03-01T10:00:00Z");
  const store = createStore({ persistent: false });
  await store.transaction((s) => {
    s.customers.push({ id: "c", phone: "670000301" });
    s.vouchers.push({ id: "v", customerId: "c", status: "active", expiresAt: new Date(+now + 60000).toISOString(), quotaBytes: null, usedBytes: 0 });
  });
  const server = createServer({ store, now: () => now, validateConfig: false, logger: silentLogger, env: env({ NODE_ENV: "test", STORE_TARGETED_READS: "true" }) });
  const handler = server.listeners("request")[0];
  assert.equal(handler.housekeepingEnabled, true);
  assert.equal(handler.housekeepingIntervalMs, 30000);
  now = new Date(+now + 120000);
  await handler.housekeeping();
  const state = await store.snapshot();
  assert.equal(state.vouchers[0].status, "expired");
  assert.ok(state.routerCommands.some((c) => c.id === "router:disconnect_voucher:v"));
  const off = createServer({ store, validateConfig: false, logger: silentLogger, env: env({ NODE_ENV: "test", STORE_TARGETED_READS: "false" }) });
  assert.equal(off.listeners("request")[0].housekeepingEnabled, false, "the switch restores the original behaviour");
});

// The signed-in pages Home, Devices and Account load (#283): security,
// notifications, Wi-Fi devices and their operation poll, this device's
// connection, hotspot credentials, push and device controls. Each reads one
// customer's rows and must answer exactly as it does on the whole state.
test("signed-in pages answer exactly as the full-state routes, from the customer's own rows", { skip }, async (t) => {
  const now = new Date("2030-03-01T10:00:00Z"), at = (seconds) => new Date(+now + seconds * 1000).toISOString();
  const clock = () => now, store = createPostgresStore({ pool, initialState: blank });
  t.after(() => pool.query(`TRUNCATE customers, admin_users, bundles, payments, vouchers, network_sessions,
    dashboard_sessions, admin_sessions, challenges, events, audit_logs, app_settings CASCADE`));
  const handlers = Object.fromEntries(["true", "false"].map((value) => [value, createHandler({ store, now: clock, validateConfig: false,
    logger: silentLogger, env: env({ STORE_TARGETED_READS: value }) })]));
  const targeted = await serve(handlers.true, t), full = await serve(handlers.false, t);
  const MAIN = "AA:BB:CC:00:00:01", GUEST = "AA:BB:CC:00:00:02", OTHER = "AA:BB:CC:00:00:03";
  const tokens = { mine: "m".repeat(43), other: "o".repeat(43) };
  const session = (id, customerId, token, extra = {}) => ({ id, tokenHash: hashSecret(token, secret), customerId, role: "customer", csrfToken: `csrf-${id}`,
    expiresAt: at(1800), createdAt: at(-3600), lastSeenAt: at(-60), ip: "10.0.0.9", userAgent: "Test browser", ...extra });
  const bundle = (id, customerId, extra = {}) => ({ id, customerId, planId: "weekly", code: `NC-PAGE-${id.toUpperCase().padStart(4, "0")}`, status: "active", paymentId: `pay-${id}`,
    activatedAt: at(-7200), expiresAt: at(5 * 86400), quotaBytes: 5e9, usedBytes: 1e9, deviceLimit: 2, routerSyncStatus: "synchronized", wifiDevicesAt: at(-5), ...extra });
  const online = (mac, n) => ({ mac, address: `10.20.0.${n}`, sessionId: `*${n}`, startedAt: at(-600), usedBytes: 1000, name: `device-${n}` });
  const grant = (id, customerId, mac, voucherId, extra = {}) => ({ id, customerId, mac, voucherId, status: "approved", routerRevision: "r1", generation: `gen-${id}`, approvedAt: at(-7000), name: `saved-${id}`, ...extra });
  const disconnect = (id, voucherId, mac, n, extra = {}) => ({ id: `router:disconnect_wifi_device:${id}`, kind: "wifi_disconnect", action: "disconnect_wifi_device", targetId: id,
    status: "processed", result: "disconnected", attempts: 1, totalAttempts: 1, at: at(-900), processedAt: at(-880), nextAttemptAt: null,
    device: { voucherId, mac, sessionId: `*${n}`, startedAt: at(-600) }, ...extra });
  await store.transaction((s) => {
    s.networkSetup = { runtimeRouterEnabled: true, connections: { router: { mode: "live", revision: "r1" } }, deviceApproval: { version: 1, revision: "r1" } };
    s.zone = { id: "ndahi-wisp-main", status: "degraded", notes: "Planned works tonight", updatedAt: at(-300) };
    s.customers.push({ id: "c1", phone: "670000301", name: "Page Owner", status: "active", wifiMainDevice: { mac: MAIN, routerRevision: "r1", name: "Owner phone" }, deviceNicknames: { [GUEST]: "Tablet" } },
      { id: "c2", phone: "670000302", name: "Someone Else", status: "active" });
    // The ended bundle comes first in the collection, as an older purchase does.
    s.vouchers.push(bundle("v0", "c1", { status: "expired", activatedAt: at(-20 * 86400), expiresAt: at(-13 * 86400), wifiDevicesAt: undefined }),
      bundle("v1", "c1", { wifiDevices: [online(MAIN, 11), online(GUEST, 12)] }), bundle("v2", "c2", { wifiDevices: [online(OTHER, 13)] }));
    s.payments.push(...["v0", "v1", "v2"].map((id) => ({ id: `pay-${id}`, customerId: id === "v2" ? "c2" : "c1", planId: "weekly", status: "paid", amount: 1500, currency: "XAF",
      confirmedAt: at(-7300), createdAt: at(-7400), payerPhone: id === "v2" ? "670000302" : "670000301" })));
    s.dashboardSessions.push(session("mine", "c1", tokens.mine, { currentWifi: { mac: MAIN, address: "10.20.0.11", loginAddress: "10.20.0.11", routerRevision: "r1", sessionId: "mine", verifiedAt: at(-20) } }),
      session("mine-laptop", "c1", "l".repeat(43)), session("other", "c2", tokens.other));
    s.wifiDeviceGrants.push(grant("g-main", "c1", MAIN, "v1"),
      grant("g-guest", "c1", GUEST, "v1", { expiries: [{ generation: "gen-old", at: at(-86400), commandId: "router:revoke_wifi_device:old", name: "Old tablet", mac: GUEST }] }),
      grant("g-other", "c2", OTHER, "v2"));
    s.wifiPairingRequests.push({ id: "pair-1", customerId: "c1", mac: GUEST, name: "Tablet", kind: "main_approval", status: "connected", at: at(-7100), updatedAt: at(-7000), expiresAt: at(-6800), routerRevision: "r1", target: { address: "10.20.0.12" } },
      { id: "pair-2", customerId: "c2", mac: OTHER, name: "Phone", kind: "main_approval", status: "pending", at: at(-60), updatedAt: at(-60), expiresAt: at(240), routerRevision: "r1" });
    s.routerCommands.push(
      { id: "router:sync_usage:global", kind: "router_command", action: "sync_usage", targetId: "global", status: "processed", attempts: 1, totalAttempts: 9, at: at(-9000), processedAt: at(-5), nextAttemptAt: null },
      disconnect("mine-done", "v1", GUEST, 12, { customerId: "c1" }),
      // Recorded before commands carried their customer: found through its bundle.
      disconnect("mine-old", "v1", GUEST, 10, { status: "dead_letter", result: undefined, processedAt: undefined, lastAttemptAt: at(-4000), deadLetteredAt: at(-3990) }),
      disconnect("theirs", "v2", OTHER, 13, { customerId: "c2" }),
      { id: "router:revoke_wifi_device:old", kind: "wifi_approval_expiry", action: "revoke_wifi_device", targetId: "old", status: "dead_letter", attempts: 8, totalAttempts: 8, at: at(-86400), deadLetteredAt: at(-80000), customerId: "c1", grantId: "g-guest" },
      { id: "router:connect_wifi_device:pair-1", kind: "wifi_connect", action: "connect_wifi_device", targetId: "pair-1", status: "processed", result: "connected", attempts: 1, totalAttempts: 1, at: at(-7050), processedAt: at(-7000), nextAttemptAt: null,
        customerId: "c1", device: { voucherId: "v1", mac: GUEST } });
    s.securityEvents.push({ id: "sign-1", type: "customer.pin_login.succeeded", at: at(-3600), ip: "10.0.0.9", meta: { customerId: "c1" } },
      { id: "sign-2", type: "customer.pin_login.succeeded", at: at(-3500), ip: "10.0.0.7", meta: { customerId: "c2" } });
    s.securityAlerts.push({ id: "alert-1", type: "security_alert", customerId: "c1", kind: "new_sign_in", subject: "New sign-in", lines: ["A new browser signed in."], recipient: null, status: "skipped", attempts: 0, at: at(-3600), sourceSignInId: "sign-1" },
      { id: "alert-2", type: "security_alert", customerId: "c2", kind: "pin_changed", subject: "PIN changed", lines: ["Your PIN was changed."], recipient: null, status: "skipped", attempts: 0, at: at(-3000) });
    s.customerMessages.push({ id: "msg-1", customerId: "c1", body: "Thank you for staying with us.", at: at(-500) }, { id: "msg-2", customerId: "c2", body: "For someone else.", at: at(-400) });
    s.outages.push({ id: "out-1", notify: true, showToCustomers: true, status: "live", area: "Bonamoussadi", message: { en: "Internet is down while we repair the link.", fr: "Internet est coupé." }, updates: [], startedAt: at(-1200) });
    s.operationalIncidents.push({ id: "inc-1", key: "k1", status: "open", action: "sync_voucher", problem: "timeout", count: 2, failures: {}, customerIds: ["c1"], firstAt: at(-2000), lastAt: at(-1500), updatedAt: at(-1500), actionRequired: true },
      { id: "inc-2", key: "k2", status: "open", action: "sync_voucher", problem: "timeout", count: 1, failures: {}, customerIds: ["c2"], firstAt: at(-2000), lastAt: at(-1500), updatedAt: at(-1500), actionRequired: true });
    s.notificationStates.push({ id: "preferences:customer:c1", actor: "customer:c1", categories: { devices: true }, expiryWarnings: true },
      { id: "preferences:customer:c2", actor: "customer:c2", categories: { devices: false } });
    // History no page needs.
    for (let i = 0; i < 40; i++) s.events.push({ id: `e${i}`, type: "noise", meta: {}, at: at(-i * 60) });
  });
  const cookie = `customer_session=${tokens.mine}`, csrf = "csrf-mine";
  // Marking one notification read first gives the inbox a saved row to find.
  const list = await full("GET", "/api/account/notifications", { cookie });
  assert.equal(list.status, 200);
  const ids = list.body.items.map((n) => n.id);
  for (const id of ["message:msg-1", "outage:out-1", "service-incident:inc-1", "wifi-disconnect:router:disconnect_wifi_device:mine-done", "wifi-disconnect:router:disconnect_wifi_device:mine-old",
    "wifi-connected:router:connect_wifi_device:pair-1", "approval-expiry:g-guest:gen-old"]) assert.ok(ids.includes(id), `${id} is in the list (${ids.join(", ")})`);
  assert.ok(!ids.some((id) => /msg-2|inc-2|theirs/.test(id)), "nothing of the other customer's");
  assert.equal((await full("POST", "/api/account/notifications", { cookie, headers: { "x-csrf-token": csrf }, body: { action: "read", id: "message:msg-1" } })).status, 200);
  const before = { ...store.stats };
  const requests = [
    ["GET", "/api/account/security"],
    ["GET", "/api/account/notifications"],
    ["GET", "/api/account/notifications?category=devices"],
    ["GET", "/api/account/wifi-devices"],
    ["GET", `/api/account/wifi-devices/operations/${encodeURIComponent("router:disconnect_wifi_device:mine-done")}`],
    // Another customer's operation is not found, on either path.
    ["GET", `/api/account/wifi-devices/operations/${encodeURIComponent("router:disconnect_wifi_device:theirs")}`],
    ["GET", "/api/account/connectivity"],
    ["GET", "/api/account/hotspot-credentials"],
    ["GET", "/api/account/push"],
    ["GET", "/api/account/device-management"],
  ];
  const answers = {};
  for (const [method, path] of requests) {
    for (const options of [{ cookie }, { cookie: "customer_session=unknown" }, {}]) {
      const expected = await full(method, path, options), actual = await targeted(method, path, options);
      assert.deepEqual(actual, expected, `${method} ${path} ${JSON.stringify(options)}`);
      if (options.cookie === cookie) answers[path] = actual;
    }
  }
  // The answers are the customer's own, not empty ones that happen to match.
  assert.deepEqual(answers["/api/account/security"].body.sessions.map((x) => [x.id, x.current]), [["mine", true], ["mine-laptop", false]]);
  assert.deepEqual(answers["/api/account/security"].body.recentLogins.map((x) => x.ip), ["10.0.0.9"]);
  assert.equal(answers["/api/account/notifications"].body.items.find((n) => n.id === "message:msg-1").read, true);
  assert.deepEqual(answers["/api/account/wifi-devices"].body.devices.map((d) => [d.mac, d.nickname, Boolean(d.main)]), [[MAIN, "", true], [GUEST, "Tablet", false]]);
  assert.deepEqual(answers["/api/account/wifi-devices"].body.approvedDevices.map((d) => d.id), ["g-main", "g-guest"]);
  assert.equal(answers[`/api/account/wifi-devices/operations/${encodeURIComponent("router:disconnect_wifi_device:mine-done")}`].status, 200);
  assert.equal(answers[`/api/account/wifi-devices/operations/${encodeURIComponent("router:disconnect_wifi_device:theirs")}`].status, 404);
  assert.deepEqual([answers["/api/account/connectivity"].body.subscription.state, answers["/api/account/connectivity"].body.router.state], ["active", "reachable"]);
  assert.equal(answers["/api/account/hotspot-credentials"].body.code, "DEVICE_APPROVAL_REQUIRED");
  assert.equal(answers["/api/account/device-management"].body.mainDevice.mac, MAIN);
  // A change through the page (marking everything read) saves the same rows either way.
  const marked = await targeted("POST", "/api/account/notifications", { cookie, headers: { "x-csrf-token": csrf }, body: { action: "read-all" } });
  assert.deepEqual([marked.status, marked.body.unreadCount], [200, 0]);
  assert.deepEqual((await full("GET", "/api/account/notifications", { cookie })).body, (await targeted("GET", "/api/account/notifications", { cookie })).body);
  assert.equal(store.stats.fullFallbacks, before.fullFallbacks, "no page needed the whole state");
  assert.ok(store.stats.targeted - before.targeted >= requests.length * 2);
  // What no page loaded is untouched: the other customer's rows and the event log.
  const s = await store.snapshot();
  assert.deepEqual([s.events.filter((e) => e.type === "noise").length, s.notificationStates.find((n) => n.id === "preferences:customer:c2").categories.devices], [40, false]);
});
