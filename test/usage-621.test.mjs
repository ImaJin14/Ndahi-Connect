// Usage on Unlimited bundles, the server half (#621): each device's share of
// a bundle, the network's total per Douala day, and what the customer's and
// the admin's usage screens read. Usage never limits an Unlimited bundle:
// nothing here changes usedBytes or what a bundle allows.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "../server.mjs";
import { blank, createStore } from "../lib/api/state.mjs";
import { hashSecret } from "../lib/security.mjs";
import { createRouterCommandProcessor, enqueueRouterCommand } from "../lib/router-queue.mjs";
import { routerRevision } from "../lib/device-identities.mjs";
import { recordNetworkUsage } from "../lib/insights-recording.mjs";
import { recordDeviceUsage, customerUsage, adminCustomerUsage, networkUsage } from "../lib/usage-report.mjs";

const A = "A4:00:00:00:00:01", B = "A4:00:00:00:00:02", C = "A4:00:00:00:00:03", MB = 1e6, GB = 1e9;
const bundle = (extra = {}) => ({ id: "v1", customerId: "c1", code: "NC-USE-0001", planId: "unlimited-7d-2", planName: "Personal Unlimited", status: "active", usedBytes: 0, quotaBytes: null,
  accessType: "personal_unlimited", deviceSlots: 2, deviceLimit: 2, activatedAt: "2026-11-26T09:00:00Z", expiresAt: "2026-12-03T09:00:00Z", ...extra });

test("a session's increase lands on its device, across readings, a router restart and a replaced device", async () => {
  const store = createStore({ persistent: false });
  await store.transaction((s) => {
    s.networkSetup = { runtimeRouterEnabled: true };
    s.customers.push({ id: "c1", name: "Amina", phone: "670000001" });
    s.vouchers.push(bundle());
    s.wifiDeviceGrants.push({ id: "g1", customerId: "c1", voucherId: "v1", mac: A, name: "This phone", status: "approved", routerRevision: routerRevision(s), approvedAt: "2026-11-26T09:00:00Z" });
  });
  // One usage read: the bundle's total and its live sessions.
  const read = async (at, usedBytes, devices) => {
    await store.transaction((s) => enqueueRouterCommand(s, { action: "sync_usage" }, () => at));
    await createRouterCommandProcessor({ store, now: () => at, router: { readUsage: async () => [{ voucherId: "v1", usedBytes, devices }] } }).process();
    return (await store.snapshot()).vouchers[0];
  };
  const session = (mac, sessionId, usedBytes, startedAt = "2026-11-27T08:00:00Z") => ({ mac, sessionId, startedAt, usedBytes });
  let v = await read(new Date("2026-11-27T10:00:00Z"), 1 * GB, [session(A, "*1", 1 * GB)]);
  assert.deepEqual(v.deviceUsage, { [A]: 1 * GB }, "a session seen for the first time counts in full");
  v = await read(new Date("2026-11-27T10:01:00Z"), 1.5 * GB, [session(A, "*1", 1.5 * GB)]);
  assert.deepEqual(v.deviceUsage, { [A]: 1.5 * GB }, "then only its increase");
  v = await read(new Date("2026-11-27T10:02:00Z"), 1.5 * GB, [session(A, "*1", 1.5 * GB)]);
  assert.deepEqual(v.deviceUsage, { [A]: 1.5 * GB }, "an unchanged reading adds nothing");
  // The router restarts: the session comes back under a new id, counting from zero. Nothing is counted twice.
  v = await read(new Date("2026-11-27T10:03:30Z"), 200 * MB, [session(A, "*9", 200 * MB, "2026-11-27T10:03:00Z")]);
  v = await read(new Date("2026-11-27T10:05:00Z"), 300 * MB, [session(A, "*9", 300 * MB, "2026-11-27T10:03:00Z")]);
  assert.deepEqual(v.deviceUsage, { [A]: 1.8 * GB });
  assert.equal(v.usedBytes, 1.8 * GB, "the bundle's own total is the router's, as before");
  // A second device joins; the first is then replaced and keeps its share.
  v = await read(new Date("2026-11-27T10:06:00Z"), 800 * MB, [session(A, "*9", 300 * MB, "2026-11-27T10:03:00Z"), session(B, "*10", 500 * MB, "2026-11-27T10:05:30Z")]);
  assert.deepEqual(v.deviceUsage, { [A]: 1.8 * GB, [B]: 500 * MB });
  await store.transaction((s) => { Object.assign(s.wifiDeviceGrants[0], { status: "revoked", revocationCommandId: "r1", revocationConfirmedAt: "2026-11-27T10:07:00Z" });
    s.wifiDeviceGrants.push({ id: "g2", customerId: "c1", voucherId: "v1", mac: B, name: "HP laptop", status: "approved", routerRevision: routerRevision(s), approvedAt: "2026-11-27T10:05:00Z" }); });
  v = await read(new Date("2026-11-27T10:08:00Z"), 900 * MB, [session(B, "*10", 600 * MB, "2026-11-27T10:05:30Z")]);
  assert.deepEqual(v.deviceUsage, { [A]: 1.8 * GB, [B]: 600 * MB }, "the removed device's share stays");
  // What the customer's screen reads: largest first, the removed device marked, the rows never more than the total.
  const s = await store.snapshot(), usage = customerUsage(s, s.customers[0], new Date("2026-11-27T10:08:30Z"), { currentMac: B }).bundle;
  assert.deepEqual(usage.devices, [{ name: "This phone", macTail: "00:00:01", slot: null, current: false, removed: true, bytes: 1.8 * GB },
    { name: "HP laptop", macTail: "00:00:02", slot: 1, current: true, removed: false, bytes: 600 * MB }]);
  assert.equal(usage.usedBytes, 2.4 * GB);
  assert.equal(usage.devices.reduce((n, d) => n + d.bytes, 0) + usage.otherBytes, usage.usedBytes);
  // The day, in Douala time, on the bundle and on the network's row.
  assert.deepEqual(v.usageDays, { "2026-11-27": 2.4 * GB });
  assert.deepEqual(s.insightCounters.filter((r) => r.type === "usage_daily").map((r) => [r.id, r.day, r.at, r.bytes, r.homeBytes]), [["usage:2026-11-27", "2026-11-27", "2026-11-26T23:00:00.000Z", 2.4 * GB, 0]]);
});

test("at most 20 devices are kept; a Home WISP bundle keeps none; what no device accounts for is 'other' from 10 MB", () => {
  const v = bundle({ usedBytes: 0 });
  for (let n = 1; n <= 22; n++) recordDeviceUsage(v, `A4:00:00:00:01:${String(n).padStart(2, "0")}`, n * MB);
  assert.equal(Object.keys(v.deviceUsage).filter((k) => k !== "other").length, 20);
  assert.equal(v.deviceUsage.other, 43 * MB, "the 21st and 22nd");
  recordDeviceUsage(v, "A4:00:00:00:01:01", 5 * MB); recordDeviceUsage(v, "not-a-mac", 5 * MB); recordDeviceUsage(v, A, 0); recordDeviceUsage(v, A, -3);
  assert.equal(v.deviceUsage["A4:00:00:00:01:01"], 6 * MB);
  const home = bundle({ accessMode: "home", accessType: "home_wisp_unlimited" });
  recordDeviceUsage(home, A, GB);
  assert.equal(home.deviceUsage, undefined);
  const s = blank(); s.customers.push({ id: "c1", name: "Amina" });
  s.vouchers.push(bundle({ usedBytes: 1 * GB, deviceUsage: { [A]: 600 * MB, [B]: 395 * MB }, usageDays: { "2026-11-27": 1 * GB } }));
  let usage = customerUsage(s, s.customers[0], new Date("2026-11-27T12:00:00Z")).bundle;
  assert.equal(usage.otherBytes, 0, "5 MB unaccounted for is not worth a row");
  s.vouchers[0].deviceUsage[B] = 380 * MB;
  usage = customerUsage(s, s.customers[0], new Date("2026-11-27T12:00:00Z")).bundle;
  assert.equal(usage.otherBytes, 20 * MB);
  assert.equal(usage.devices.reduce((n, d) => n + d.bytes, 0) + usage.otherBytes, 1 * GB);
  // Device counters ahead of the bundle's total are trimmed: the rows never exceed it.
  s.vouchers[0].deviceUsage = { [A]: 900 * MB, [B]: 400 * MB };
  usage = customerUsage(s, s.customers[0], new Date("2026-11-27T12:00:00Z")).bundle;
  assert.deepEqual([usage.devices.map((d) => d.bytes), usage.otherBytes], [[900 * MB, 100 * MB], 0]);
  // Home WISP: no device rows; the router's share is the total.
  s.vouchers[0] = bundle({ accessMode: "home", accessType: "home_wisp_unlimited", usedBytes: 3 * GB });
  usage = customerUsage(s, s.customers[0], new Date("2026-11-27T12:00:00Z")).bundle;
  assert.deepEqual([usage.home, usage.devices, usage.otherBytes], [true, [], 0]);
});

test("days run from the bundle's first day to today in Douala time; the network row keeps the Home WISP part", () => {
  const s = blank(); s.customers.push({ id: "c1", name: "Amina" });
  // Activated at 23:30 UTC on the 25th: 00:30 on the 26th in Douala.
  s.vouchers.push(bundle({ activatedAt: "2026-11-25T23:30:00Z", usedBytes: 3 * GB, usageDays: { "2026-11-26": 1 * GB, "2026-11-28": 2 * GB } }));
  const usage = customerUsage(s, s.customers[0], new Date("2026-11-28T23:30:00Z")).bundle; // 00:30 on the 29th
  assert.deepEqual(usage.days, [{ date: "2026-11-26", bytes: 1 * GB }, { date: "2026-11-27", bytes: 0 }, { date: "2026-11-28", bytes: 2 * GB }, { date: "2026-11-29", bytes: 0 }]);
  assert.deepEqual([usage.todayBytes, usage.yesterdayBytes, usage.since], [0, 2 * GB, "2026-11-25T23:30:00Z"]);
  recordNetworkUsage(s, 500 * MB, new Date("2026-11-28T22:59:00Z"));
  recordNetworkUsage(s, 300 * MB, new Date("2026-11-28T23:01:00Z"), { home: true });
  recordNetworkUsage(s, 0, new Date("2026-11-28T23:01:00Z")); recordNetworkUsage(s, -1, new Date("2026-11-28T23:01:00Z"));
  assert.deepEqual(s.insightCounters.map((r) => [r.day, r.bytes, r.homeBytes]), [["2026-11-28", 500 * MB, 0], ["2026-11-29", 300 * MB, 300 * MB]]);
});

test("Insights: the network per day, the period before, and the top customers of the period only", () => {
  const s = blank();
  s.customers.push({ id: "c1", name: "Amina" }, { id: "c2", name: "Paul" });
  s.vouchers.push(bundle({ usageDays: { "2026-11-20": 9 * GB, "2026-11-27": 1 * GB, "2026-11-28": 2 * GB } }),
    bundle({ id: "v2", customerId: "c2", usageDays: { "2026-11-27": 5 * GB } }),
    bundle({ id: "v3", customerId: null, code: "NC-SLIP-0003", usageDays: { "2026-11-28": 4 * GB } }),
    // Ended before the period: not read, whatever it holds.
    bundle({ id: "v-old", customerId: "c2", status: "expired", activatedAt: "2026-10-01T09:00:00Z", expiresAt: "2026-10-08T09:00:00Z", usageDays: { "2026-11-27": 50 * GB } }));
  for (const [day, total, home] of [["2026-11-25", 3 * GB, 0], ["2026-11-27", 6 * GB, 1 * GB], ["2026-11-28", 6 * GB, 0]]) {
    recordNetworkUsage(s, total - home, new Date(day + "T10:00:00Z")); recordNetworkUsage(s, home, new Date(day + "T10:00:00Z"), { home: true });
  }
  const usage = networkUsage(s, { from: "2026-11-26T23:00:00.000Z", to: "2026-11-28T23:00:00.000Z" }); // the 27th and 28th in Douala
  assert.deepEqual(usage.days, [{ date: "2026-11-27", bytes: 6 * GB, homeBytes: 1 * GB }, { date: "2026-11-28", bytes: 6 * GB, homeBytes: 0 }]);
  assert.deepEqual([usage.totalBytes, usage.previousTotalBytes], [12 * GB, 3 * GB]);
  assert.deepEqual(usage.top.map((row) => [row.customerId, row.name, row.bytes]), [["c2", "Paul", 5 * GB], [null, "NC-SLIP-0003", 4 * GB], ["c1", "Amina", 3 * GB]]);
  assert.throws(() => networkUsage(s, { from: "2026-01-01T00:00:00Z", to: "2026-11-28T00:00:00Z" }), RangeError);
});

test("the admin's view: the running bundle, the last 30 days across bundles, every bundle's total", () => {
  const s = blank(); s.customers.push({ id: "c1", name: "Amina" });
  s.vouchers.push(bundle({ usedBytes: 3 * GB, deviceUsage: { [A]: 3 * GB }, usageDays: { "2026-11-27": 1 * GB, "2026-11-28": 2 * GB } }),
    bundle({ id: "v0", status: "expired", code: "NC-USE-0000", activatedAt: "2026-11-10T09:00:00Z", expiresAt: "2026-11-17T09:00:00Z", usedBytes: 7 * GB, usageDays: { "2026-11-12": 4 * GB } }));
  const usage = adminCustomerUsage(s, "c1", new Date("2026-11-28T12:00:00Z"), { codes: true });
  assert.deepEqual([usage.todayBytes, usage.last30Bytes, usage.allTimeBytes], [2 * GB, 7 * GB, 10 * GB]);
  assert.equal(usage.days.length, 30);
  assert.deepEqual([usage.days[0].date, usage.days.at(-1)], ["2026-10-30", { date: "2026-11-28", bytes: 2 * GB, voucherId: "v1", current: true }]);
  assert.deepEqual(usage.days.find((d) => d.date === "2026-11-12"), { date: "2026-11-12", bytes: 4 * GB, voucherId: "v0", current: false });
  assert.deepEqual(usage.days.find((d) => d.date === "2026-11-20"), { date: "2026-11-20", bytes: 0, voucherId: null, current: false }, "no bundle was running");
  assert.deepEqual(usage.bundles.map((b) => [b.voucherId, b.active, b.usedBytes, b.voucher, b.to]), [["v1", true, 3 * GB, "NC-USE-0001", null], ["v0", false, 7 * GB, "NC-USE-0000", "2026-11-17T09:00:00Z"]]);
  assert.equal(usage.bundle.devices[0].mac, "••:••:••:00:00:01", "masked as the admin pages mask them");
  assert.equal(JSON.stringify(usage).includes(A), false);
});

test("the endpoints: a customer reads only their own bundle; owners and operators read a customer's; Insights is the owner's", async (t) => {
  const secret = "usage-621", store = createStore({ persistent: false }), today = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Douala" });
  await store.transaction((s) => {
    s.customers.push({ id: "c1", name: "Amina", phone: "670000001" }, { id: "c2", name: "Paul", phone: "670000002" });
    for (const [id, customerId] of [["a1", "c1"], ["a2", "c2"]]) s.dashboardSessions.push({ id, customerId, role: "customer", tokenHash: hashSecret(id, secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" });
    const at = new Date(Date.now() - 2 * 864e5).toISOString(), ends = new Date(Date.now() + 5 * 864e5).toISOString();
    s.vouchers.push(bundle({ activatedAt: at, expiresAt: ends, usedBytes: 2 * GB, deviceUsage: { [A]: 2 * GB }, usageDays: { [today]: 500 * MB } }),
      bundle({ id: "v2", customerId: "c2", code: "NC-USE-0002", activatedAt: at, expiresAt: ends, usedBytes: 9 * GB, deviceUsage: { [C]: 9 * GB }, usageDays: { [today]: 9 * GB } }));
    recordNetworkUsage(s, 9.5 * GB, new Date());
    for (const role of ["owner", "operator", "reseller", "auditor"]) {
      s.adminUsers.push({ id: role, role, username: role, active: true });
      s.adminSessions.push({ id: role, userId: role, role, tokenHash: hashSecret(role, secret), csrfToken: "csrf-" + role, expiresAt: "2099-01-01T00:00:00Z" });
    }
  });
  const server = createServer({ store, validateConfig: false, env: { NODE_ENV: "test", PAYMENT_MODE: "mock", CUSTOMER_SESSION_SECRET: secret, ADMIN_SESSION_SECRET: secret, SECRET_PEPPER: secret,
    SESSION_COOKIE_SECURE: "false", NETWORK_QUEUE_ENABLED: "false", BILLING_WORKER_ENABLED: "false", BOOTSTRAP_MODE: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => { server.closeAllConnections(); server.close(r); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (path, cookie) => { const r = await fetch(base + path, { headers: cookie ? { cookie } : {} }); return { status: r.status, body: await r.json(), cache: r.headers.get("cache-control") }; };
  // The customer: their own bundle, never another's; signed out, nothing.
  const mine = await get("/api/account/usage", "customer_session=a1");
  assert.deepEqual([mine.status, mine.cache, mine.body.bundle.id, mine.body.bundle.usedBytes, mine.body.bundle.todayBytes], [200, "no-store", "v1", 2 * GB, 500 * MB]);
  assert.deepEqual(mine.body.bundle.devices.map((d) => [d.macTail, d.bytes]), [["00:00:01", 2 * GB]]);
  assert.ok(["fresh", "stale", "recorded", "unavailable"].includes(mine.body.bundle.state));
  assert.equal(JSON.stringify(mine.body).includes("v2") || JSON.stringify(mine.body).includes("00:00:03"), false, "nothing of the other customer's");
  assert.equal((await get("/api/account/usage?voucher=v2&customerId=c2", "customer_session=a1")).body.bundle.id, "v1", "there is no way to name another bundle");
  assert.equal((await get("/api/account/usage")).status, 401);
  assert.equal((await fetch(base + "/api/account/usage", { method: "POST", headers: { cookie: "customer_session=a1" } })).status, 405);
  // Bundle status carries today's bytes for Home's strip.
  assert.equal((await get("/api/account/bundle-status", "customer_session=a1")).body.bundle.usedToday, 500 * MB);
  // The admin: owner and operator; reseller and auditor are refused; an unknown customer is not found.
  for (const role of ["owner", "operator"]) {
    const seen = await get("/api/admin/customers/c2/usage", `admin_session=${role}`);
    assert.deepEqual([seen.status, seen.cache, seen.body.allTimeBytes, seen.body.todayBytes, seen.body.bundle.devices[0].mac], [200, "no-store", 9 * GB, 9 * GB, "••:••:••:00:00:03"], role);
  }
  for (const role of ["reseller", "auditor"]) assert.equal((await get("/api/admin/customers/c2/usage", `admin_session=${role}`)).status, 403, role);
  assert.equal((await get("/api/admin/customers/nobody/usage", "admin_session=owner")).status, 404);
  assert.equal((await get("/api/admin/customers/c2/usage")).status, 401);
  // Insights: the owner only, with the network's days and the top customers.
  const from = new Date(Date.now() - 6 * 864e5).toISOString(), to = new Date(Date.now() + 864e5).toISOString(), query = `?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
  const insights = await get("/api/admin/insights" + query, "admin_session=owner");
  assert.equal(insights.status, 200);
  assert.deepEqual([insights.body.usage.totalBytes, insights.body.usage.top.map((row) => [row.name, row.bytes])], [9.5 * GB, [["Paul", 9 * GB], ["Amina", 500 * MB]]]);
  assert.equal((await get("/api/admin/insights" + query, "admin_session=operator")).status, 403);
});
