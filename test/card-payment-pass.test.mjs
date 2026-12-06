// The card payment pass (lib/card-payment-pass.mjs, owner 6 Dec 2026): a few
// minutes of HTTPS for the one device paying by card, so Flutterwave's page
// and 3-D Secure load inside the Wi-Fi sign-in pop-up before any bundle exists.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { createHandler, createStore } from "../server.mjs";
import { silentLogger } from "../lib/logger.mjs";
import { RouterHotspot } from "../lib/router-hotspot.mjs";
import { CARD_PASS_PROFILE, CARD_PASS_LIST, cardPassSettings, cardPassErrors, isCardPassUser } from "../lib/card-payment-pass.mjs";
import { productionConfigErrors } from "../lib/config.mjs";
import { createRouterCommandProcessor } from "../lib/router-queue.mjs";

const MAC = "AA:BB:CC:00:11:22", ADDRESS = "10.5.50.20", NOW = new Date("2026-12-06T10:00:00Z");
const rules = () => [
  { ".id": "*F1", chain: "forward", comment: "ndahi:card-pass:non-tcp", "src-address-list": CARD_PASS_LIST, action: "drop", disabled: "false" },
  { ".id": "*F2", chain: "forward", comment: "ndahi:card-pass:non-https", "src-address-list": CARD_PASS_LIST, action: "drop", disabled: "false" },
];

// A RouterOS REST double: tables by path, PUT adds, PATCH edits, DELETE removes,
// and a login opens a session for a known, enabled user on the device's address.
function fakeRouter({ filter = rules(), loginWorks = true } = {}) {
  const tables = {
    "ip/firewall/filter": filter,
    "ip/hotspot/host": [{ ".id": "*H1", server: "ndahi-hotspot", "mac-address": MAC, address: ADDRESS, "to-address": ADDRESS }],
    "ip/hotspot/user/profile": [], "ip/hotspot/user": [], "ip/hotspot/active": [], "ip/hotspot/cookie": [], "system/scheduler": [],
    "ip/dhcp-server/lease": [],
  };
  const calls = [];
  let next = 1;
  const router = new RouterHotspot({ url: "https://router.test", username: "u", password: "p", now: () => NOW });
  router.request = async (path, method = "GET", body) => {
    calls.push({ path, method, body });
    if (path === "ip/hotspot/active/login") {
      const user = tables["ip/hotspot/user"].find((u) => u.name === body.user && u.password === body.password && u.disabled !== "true");
      if (!loginWorks || !user) throw Error("invalid username or password");
      tables["ip/hotspot/active"].push({ ".id": `*A${next++}`, user: body.user, "mac-address": body["mac-address"], address: body.ip, server: "ndahi-hotspot", uptime: "1s" });
      return [];
    }
    const [base, id] = Object.keys(tables).includes(path) ? [path] : [path.slice(0, path.lastIndexOf("/")), decodeURIComponent(path.slice(path.lastIndexOf("/") + 1))];
    const rows = tables[base];
    if (!rows) throw Error(`unknown path ${path}`);
    if (method === "GET") return structuredClone(rows);
    if (method === "PUT") { rows.push({ ".id": `*${next++}`, disabled: "false", ...body }); return {}; }
    const index = rows.findIndex((r) => r[".id"] === id);
    if (index < 0) throw Error("no such item");
    if (method === "PATCH") Object.assign(rows[index], body);
    if (method === "DELETE") rows.splice(index, 1);
    return {};
  };
  return { router, tables, calls };
}

test("the pass is on while card payments are, for 2 to 20 minutes", () => {
  assert.deepEqual(cardPassSettings({}), { enabled: true, minutes: 10 });
  assert.deepEqual(cardPassSettings({ CARD_PAYMENT_PASS: "off" }), { enabled: false, minutes: 10 });
  assert.equal(cardPassSettings({ CARD_PAYMENT_PASS_MINUTES: "5" }).minutes, 5);
  assert.equal(cardPassSettings({ CARD_PAYMENT_PASS_MINUTES: "90" }).minutes, 10);
  assert.deepEqual(cardPassErrors({}), []);
  assert.equal(cardPassErrors({ CARD_PAYMENT_PASS: "maybe" }).length, 1);
  assert.equal(cardPassErrors({ CARD_PAYMENT_PASS_MINUTES: "60" }).length, 1);
  assert.ok(productionConfigErrors({ NODE_ENV: "production", CARD_PAYMENT_PASS_MINUTES: "1" }).some((e) => e.includes("CARD_PAYMENT_PASS_MINUTES")));
});

test("a device gets its own short, HTTPS-only login, bound to its MAC, ended by the router on time", async () => {
  const { router, tables } = fakeRouter();
  const pass = await router.grantCardPass({ paymentId: "pay-1", mac: MAC.toLowerCase(), address: ADDRESS, minutes: 10 });
  assert.deepEqual(pass, { confirmed: true, outcome: "granted", expiresAt: "2026-12-06T10:10:00.000Z" });
  const [profile] = tables["ip/hotspot/user/profile"];
  assert.equal(profile.name, CARD_PASS_PROFILE);
  assert.equal(profile["shared-users"], "1");
  assert.equal(profile["address-list"], CARD_PASS_LIST, "its address joins the list the HTTPS-only rules filter");
  assert.equal(profile["add-mac-cookie"], "false", "never remembered as signed in");
  const [user] = tables["ip/hotspot/user"];
  assert.ok(isCardPassUser(user.name), user.name);
  assert.equal(user["mac-address"], MAC);
  assert.equal(user["limit-uptime"], "10m");
  assert.equal(user.comment, "ndahi:pass:pay-1:AABBCC001122");
  assert.ok(user.password.length >= 20, "a random password nobody is shown");
  const [guard] = tables["system/scheduler"];
  assert.equal(guard.name, user.name);
  assert.match(guard["on-event"], /hotspot user disable/);
  assert.match(guard["on-event"], /hotspot user remove/, "the login is removed an hour later");
  assert.equal(tables["ip/hotspot/active"].length, 1);
  assert.equal(tables["ip/hotspot/active"][0].user, user.name);
  // Asking again (a lost answer, a reload) changes nothing.
  assert.equal((await router.grantCardPass({ paymentId: "pay-1", mac: MAC, address: ADDRESS, minutes: 10 })).outcome, "granted");
  assert.equal(tables["ip/hotspot/user"].length, 1);
  assert.equal(tables["ip/hotspot/active"].length, 1);
});

test("no pass without both HTTPS-only rules, for a device the router can't see, or past the hourly limit", async () => {
  await assert.rejects(fakeRouter({ filter: [] }).router.grantCardPass({ paymentId: "pay-1", mac: MAC, address: ADDRESS, minutes: 10 }), { code: "CARD_PASS_UNAVAILABLE" });
  const half = rules().slice(0, 1);
  await assert.rejects(fakeRouter({ filter: half }).router.grantCardPass({ paymentId: "pay-1", mac: MAC, address: ADDRESS, minutes: 10 }), { code: "CARD_PASS_UNAVAILABLE" });
  const off = rules(); off[1].disabled = "true";
  await assert.rejects(fakeRouter({ filter: off }).router.grantCardPass({ paymentId: "pay-1", mac: MAC, address: ADDRESS, minutes: 10 }), { code: "CARD_PASS_UNAVAILABLE" });
  const { router, tables } = fakeRouter();
  await assert.rejects(router.grantCardPass({ paymentId: "pay-1", mac: MAC, address: "10.5.50.99", minutes: 10 }), { code: "WIFI_TARGET_CHANGED" });
  await assert.rejects(router.grantCardPass({ paymentId: "pay 1", mac: MAC, address: ADDRESS, minutes: 10 }), { code: "INVALID_CARD_PASS" });
  await assert.rejects(router.grantCardPass({ paymentId: "pay-1", mac: MAC, address: ADDRESS, minutes: 60 }), { code: "INVALID_CARD_PASS" });
  for (const id of ["pay-1", "pay-2", "pay-3"]) {
    await router.grantCardPass({ paymentId: id, mac: MAC, address: ADDRESS, minutes: 10 });
    await router.revokeCardPass(id);
  }
  await assert.rejects(router.grantCardPass({ paymentId: "pay-4", mac: MAC, address: ADDRESS, minutes: 10 }), { code: "CARD_PASS_LIMIT" });
  assert.equal(tables["ip/hotspot/user"].length, 3, "ended passes still count until the router purges them");
  // An ended pass is not opened again for the same payment.
  await assert.rejects(router.grantCardPass({ paymentId: "pay-1", mac: MAC, address: ADDRESS, minutes: 10 }), { code: "CARD_PASS_ENDED" });
});

test("a device already online needs no pass; an existing profile with other settings is never changed", async () => {
  const online = fakeRouter();
  online.tables["ip/hotspot/active"].push({ ".id": "*A9", user: "NC-AAAA-BBBB", "mac-address": MAC, address: ADDRESS, server: "ndahi-hotspot" });
  assert.deepEqual(await online.router.grantCardPass({ paymentId: "pay-1", mac: MAC, address: ADDRESS, minutes: 10 }), { confirmed: true, outcome: "online" });
  assert.equal(online.tables["ip/hotspot/user"].length, 0);
  const conflict = fakeRouter();
  conflict.tables["ip/hotspot/user/profile"].push({ ".id": "*P1", name: CARD_PASS_PROFILE, "shared-users": "5", "address-list": "" });
  await assert.rejects(conflict.router.grantCardPass({ paymentId: "pay-1", mac: MAC, address: ADDRESS, minutes: 10 }), { code: "CARD_PASS_UNAVAILABLE" });
  assert.equal(conflict.tables["ip/hotspot/user/profile"][0]["shared-users"], "5");
});

test("a failed login is retried with a new password on the same login", async () => {
  const { router, tables } = fakeRouter({ loginWorks: false });
  await assert.rejects(router.grantCardPass({ paymentId: "pay-1", mac: MAC, address: ADDRESS, minutes: 10 }), /invalid username/);
  const first = tables["ip/hotspot/user"][0].password;
  router.request = ((original) => async (path, method, body, options) => {
    if (path === "ip/hotspot/active/login") {
      const user = tables["ip/hotspot/user"].find((u) => u.name === body.user && u.password === body.password);
      if (user) tables["ip/hotspot/active"].push({ ".id": "*A1", user: body.user, "mac-address": body["mac-address"], address: body.ip });
      return [];
    }
    return original(path, method, body, options);
  })(router.request);
  assert.equal((await router.grantCardPass({ paymentId: "pay-1", mac: MAC, address: ADDRESS, minutes: 10 })).outcome, "granted");
  assert.equal(tables["ip/hotspot/user"].length, 1);
  assert.notEqual(tables["ip/hotspot/user"][0].password, first);
});

test("ending a pass disables its login and removes its session and cookie; a bundle login removes it first", async () => {
  const { router, tables } = fakeRouter();
  await router.grantCardPass({ paymentId: "pay-1", mac: MAC, address: ADDRESS, minutes: 10 });
  const name = tables["ip/hotspot/user"][0].name;
  tables["ip/hotspot/cookie"].push({ ".id": "*C1", user: name, "mac-address": MAC });
  assert.deepEqual(await router.revokeCardPass("pay-1"), { confirmed: true, outcome: "revoked" });
  assert.equal(tables["ip/hotspot/user"][0].disabled, "true");
  assert.equal(tables["ip/hotspot/active"].length, 0);
  assert.equal(tables["ip/hotspot/cookie"].length, 0);
  assert.deepEqual(await router.revokeCardPass("pay-9"), { confirmed: true, outcome: "absent" });
  // Paid: the bundle's login replaces the pass session instead of refusing the device.
  const paid = fakeRouter();
  await paid.router.grantCardPass({ paymentId: "pay-1", mac: MAC, address: ADDRESS, minutes: 10 });
  paid.tables["ip/hotspot/user/profile"].push({ ".id": "*P2", name: "ndahi-users-1-presence-v1", "shared-users": "1", "keepalive-timeout": "2m", "idle-timeout": "none" });
  // A voucher's HotSpot login uses its code for both name and password (routerVoucherPayload).
  const code = "NC-AAAA-BBBB";
  paid.tables["ip/hotspot/user"].push({ ".id": "*U9", name: code, password: code, comment: "ndahi:voucher:v1", server: "ndahi-hotspot", profile: "ndahi-users-1-presence-v1", disabled: "false" });
  const connected = await paid.router.connectWifiDevice({ mac: MAC, address: ADDRESS, hostId: "*H1", loginAddress: ADDRESS, voucherId: "v1", username: "NC-AAAA-BBBB",
    expiresAt: "2026-12-13T10:00:00Z", deadline: "2026-12-06T10:05:00Z", deviceLimit: 1, quotaBytes: null });
  assert.equal(connected.confirmed, true);
  assert.deepEqual(paid.tables["ip/hotspot/active"].map((s) => s.user), ["NC-AAAA-BBBB"]);
});

test("the router queue ends a pass and accepts an already-ended one", async () => {
  const store = createStore({ persistent: false });
  await store.transaction((s) => { s.routerCommands = [{ id: "router:revoke_card_pass:pay-1", kind: "router_command", action: "revoke_card_pass", targetId: "pay-1",
    status: "queued", attempts: 0, totalAttempts: 0, at: NOW.toISOString(), nextAttemptAt: NOW.toISOString() }]; });
  const ended = [];
  const processor = createRouterCommandProcessor({ store, router: { async revokeCardPass(id) { ended.push(id); return { confirmed: true, outcome: "absent" }; } }, now: () => NOW });
  await processor.run();
  assert.deepEqual(ended, ["pay-1"]);
  const [command] = (await store.snapshot()).routerCommands;
  assert.equal(command.status, "processed", JSON.stringify(command));
});

// The endpoint, with a router double that records what it was asked.
async function api(t, { env = {}, refuse, paid = () => false } = {}) {
  const granted = [];
  const router = {
    async grantCardPass(input) { granted.push(input); if (refuse) throw Object.assign(Error("Card payments aren't set up on this Wi-Fi yet."), { code: refuse }); return { confirmed: true, outcome: "granted", expiresAt: "2026-12-06T10:10:00.000Z" }; },
    async revokeCardPass() { return { confirmed: true, outcome: "revoked" }; },
  };
  const flw = { configured: () => true,
    async createPayment(p) { return { providerReference: p.id, status: "pending", authorizationMode: "redirect", checkoutUrl: `https://checkout.flutterwave.test/pay/${p.id}` }; },
    async verifyPayment(p) { return paid() ? { status: "paid", providerReference: "9001", transactionReference: p.id, amount: p.chargeAmount, currency: "XAF", card: { brand: "Visa", last4: "4242" } }
      : { status: "pending", providerReference: p.id, transactionReference: p.id, amount: p.chargeAmount, currency: "XAF" }; } };
  const mesomb = { configured: () => true, async createPayment(p) { return { providerReference: `ms-${p.id}`, status: "pending" }; }, async verifyPayment() { return { status: "pending" }; } };
  const store = createStore({ persistent: false });
  const handler = createHandler({ store, router, validateConfig: false, logger: silentLogger, payments: { mesomb, flutterwave: flw },
    env: { NODE_ENV: "test", PAYMENT_MODE: "mesomb", PAYMENT_FEE_MTN: "percent=2", CUSTOMER_APP_URL: "http://customer.test", SECRET_PEPPER: "pass-tests",
      CUSTOMER_SESSION_SECRET: "pass-tests", BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent",
      CARD_PAYMENTS: "on", PAYMENT_FEE_CARD: "percent=4,round=up", FLW_SECRET_KEY: "FLWSECK_TEST-x", FLW_SECRET_HASH: "hash-secret", ...env } });
  const server = await new Promise((resolve) => { const s = http.createServer(handler); s.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, body, headers = {}) => fetch(base + path, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", origin: "http://customer.test", ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}) }).then(async (r) => ({ status: r.status, body: await r.json() }));
  return { call, granted, store };
}
const buy = (fields = {}) => ({ phone: "670000901", name: "Guest", planId: "weekly", network: "card", email: "guest@example.com",
  returnUrl: "http://localhost:8080/onboarding.html", requestKey: randomUUID().replaceAll("-", ""), ...fields });

test("an open card checkout gets a pass for the device paying, and closing the card page ends it", async (t) => {
  const { call, granted, store } = await api(t);
  const input = buy(), started = await call("/api/purchase", input);
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const id = started.body.payment.id, key = { "x-checkout-key": input.requestKey };
  assert.equal((await call("/api/payments/card-pass", { paymentId: id, mac: MAC, address: ADDRESS })).status, 404, "needs the checkout key");
  const pass = await call("/api/payments/card-pass", { paymentId: id, mac: MAC.toLowerCase(), address: ADDRESS }, key);
  assert.equal(pass.status, 200, JSON.stringify(pass.body));
  assert.deepEqual(pass.body.pass, { outcome: "granted", expiresAt: "2026-12-06T10:10:00.000Z" });
  assert.deepEqual(granted[0], { paymentId: id, mac: MAC, address: ADDRESS, minutes: 10 });
  const other = await call("/api/payments/card-pass", { paymentId: id, mac: "AA:BB:CC:00:11:99", address: "10.5.50.21" }, key);
  assert.equal(other.body.code, "CARD_PASS_OTHER_DEVICE");
  let s = await store.snapshot();
  assert.equal(s.payments.find((p) => p.id === id).cardPass.mac, MAC);
  assert.equal((await call("/api/payments/card-return", { paymentId: id, status: "cancelled" }, key)).status, 200);
  s = await store.snapshot();
  assert.ok(s.payments.find((p) => p.id === id).cardPass.endedAt);
  assert.equal(s.routerCommands.find((c) => c.id === `router:revoke_card_pass:${id}`)?.status, "queued");
  const closed = await call("/api/payments/card-pass", { paymentId: id, mac: MAC, address: ADDRESS }, key);
  assert.equal(closed.body.code, "CARD_PASS_CLOSED");
  assert.equal(granted.length, 1, "a closed checkout never reaches the router");
});

test("no pass while it is switched off or the router refuses; the customer is told to use Mobile Money", async (t) => {
  const off = await api(t, { env: { CARD_PAYMENT_PASS: "off" } });
  const input = buy({ phone: "670000902" }), started = await off.call("/api/purchase", input);
  const refused = await off.call("/api/payments/card-pass", { paymentId: started.body.payment.id, mac: MAC, address: ADDRESS }, { "x-checkout-key": input.requestKey });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "CARD_PASS_OFF");
  assert.equal(off.granted.length, 0);
  const unready = await api(t, { refuse: "CARD_PASS_UNAVAILABLE" });
  const again = buy({ phone: "670000903" }), made = await unready.call("/api/purchase", again);
  const answer = await unready.call("/api/payments/card-pass", { paymentId: made.body.payment.id, mac: MAC, address: ADDRESS }, { "x-checkout-key": again.requestKey });
  assert.equal(answer.status, 409);
  assert.equal(answer.body.code, "CARD_PASS_UNAVAILABLE");
  assert.equal((await unready.store.snapshot()).payments[0].cardPass, undefined);
});

test("once paid, the pass ends before the new bundle reaches the router", async (t) => {
  let paid = false;
  const { call, store } = await api(t, { paid: () => paid });
  const input = buy({ phone: "670000904" }), started = await call("/api/purchase", input), id = started.body.payment.id, key = { "x-checkout-key": input.requestKey };
  assert.equal((await call("/api/payments/card-pass", { paymentId: id, mac: MAC, address: ADDRESS }, key)).status, 200);
  paid = true;
  const status = await call(`/api/payments/${id}/status`, null, key);
  assert.equal(status.body.payment.status, "paid", JSON.stringify(status.body));
  const commands = (await store.snapshot()).routerCommands.map((c) => c.id);
  const revoke = commands.indexOf(`router:revoke_card_pass:${id}`), sync = commands.findIndex((c) => c.startsWith("router:sync_voucher:"));
  assert.ok(revoke >= 0 && sync > revoke, JSON.stringify(commands));
});
