// Who can read and change what in Admin (#665; "Who can do what" on AdminFlow and AdminMap; owner, 2 Dec).
// - Owner: everything. Operator: the daily work, the catalogue, Resellers, Cash & settlements and the audit log.
// - Auditor: reads everything except customers' contacts and payments, and changes nothing.
// - Reseller: their own vouchers and ledger only; Live devices and Connections are the network's.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, createStore } from "../server.mjs";
import { hashSecret } from "../lib/security.mjs";
import { seedCatalogue } from "../lib/catalogue.mjs";

const secret = "admin-roles-665", ROLES = ["owner", "operator", "auditor", "reseller"];
// A customer whose name, number and email must never reach an auditor or a reseller.
const NAME = "Zephyrine Quillfeather", PHONE = "670091827", EMAIL = "zephyrine@example.test", PAYER = "690045561", ADDRESS = "Quillfeather compound";

async function site(t) {
  const store = createStore({ persistent: false }), now = Date.now(), at = (m) => new Date(now + m * 60000).toISOString();
  await store.transaction((s) => {
    seedCatalogue(s, new Date(now)); s.catalogue.mode = "unlimited";
    for (const role of ROLES) { s.adminUsers.push({ id: role, username: role, displayName: role, role, active: true, passkeys: [] });
      s.adminSessions.push({ userId: role, role, tokenHash: hashSecret(`t-${role}`, secret), csrfToken: `c-${role}`, expiresAt: "2099-01-01T00:00:00.000Z" }); }
    s.customers.push({ id: "c1", name: NAME, phone: PHONE, email: EMAIL, status: "active", createdAt: at(-90000), pinHash: "x", passkeys: [] });
    const plan = s.bundles.find((b) => b.id === "unlimited-7d-2");
    s.vouchers.push({ id: "v1", code: "NC-HX7D-2KQM", customerId: "c1", planId: plan.id, status: "active", accessType: "personal_unlimited", deviceSlots: 2, deviceLimit: 2, validityHours: 168, quotaBytes: null, usedBytes: 4e9,
      activatedAt: at(-3000), expiresAt: at(7000), createdAt: at(-3000), usageDays: { [new Date(now).toLocaleDateString("en-CA", { timeZone: "Africa/Douala" })]: 4e9 },
      wifiDevices: [{ mac: "A4:BB:CC:4F:A2:10", name: "Galaxy A14", address: "10.20.0.5", sessionId: "*1", startedAt: at(-60) }], wifiDevicesAt: at(-1) },
      { id: "v-res", code: "NC-RESL-0001", planId: plan.id, status: "available", assignedResellerId: "reseller", resale: true, generatedByAdmin: true, quotaBytes: null, deviceLimit: 2, createdAt: at(-500) });
    s.payments.push({ id: "p1", customerId: "c1", planId: plan.id, amount: 4000, fee: 80, total: 4080, status: "paid", provider: "mesomb", network: "mtn", payerPhone: PAYER, phone: PHONE, createdAt: at(-3001), confirmedAt: at(-3000), providerReference: "MP-REF-91827" });
    s.auditLogs.unshift({ id: "a1", action: "customer.suspension_changed", actor: "owner", ip: "203.0.113.9", at: at(-50), meta: { customerId: "c1", status: "active", reason: `called ${PHONE}` } },
      { id: "a2", action: "voucher.resale_batch_generated", actor: "operator", ip: "203.0.113.9", at: at(-40), meta: { quantity: 20, voucherIds: ["v-res"] } });
    s.storeProducts ??= []; s.storeOrders ??= []; s.homeConnections ??= [];
    s.storeProducts.push({ id: "prod1", name: { en: "Test router", fr: "Routeur test" }, price: 25000, cost: 18000, stock: 4, status: "published", images: [], categoryId: null });
    s.storeOrders.push({ id: "o1", reference: "NS-0212-0001", product: { id: "prod1", name: { en: "Test router", fr: "Routeur test" }, price: 25000 }, quantity: 1, status: "preparing", customerId: "c1", contact: { name: NAME, phone: PHONE, email: EMAIL, address: ADDRESS },
      payment: { amount: 25000, status: "paid", confirmedAt: at(-200), payerPhone: PAYER, network: "mtn", providerReference: "MP-ORDER-555" }, collectionCode: "COLLECT-7781", notes: `deliver to ${ADDRESS}`, createdAt: at(-210), expiresAt: at(900), history: [], version: 1 });
    s.homeConnections.push({ id: "h1", customerId: "c1", mac: "A4:BB:CC:00:11:22", status: "linked", updatedAt: at(-100) });
  });
  const server = createServer({ store, validateConfig: false, env: { NODE_ENV: "test", ADMIN_SESSION_SECRET: secret, CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false", ADMIN_APP_URL: "http://admin.test", ALLOWED_ADMIN_ORIGINS: "http://admin.test",
    PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", BOOTSTRAP_MODE: "false", NDAHI_HOME_ENABLED: "true", BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (role, path, data) => { const r = await fetch(base + path, { method: data ? "POST" : "GET", headers: { "content-type": "application/json", cookie: `admin_session=t-${role}`, origin: "http://admin.test", "x-csrf-token": `c-${role}` }, body: data ? JSON.stringify(data) : undefined });
    return { status: r.status, text: await r.text() }; };
  return { store, call };
}
const period = () => { const day = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10); return `from=${day(6)}&to=${day(0)}`; };
// Each read, and which roles get it.
const READS = [
  ["/api/admin/dashboard", ROLES],
  ["/api/admin/records?collection=vouchers", ROLES],
  ["/api/admin/records?collection=wifiDevices", ["owner", "operator", "auditor"]],
  ["/api/admin/wifi-devices?customers=1", ["owner", "operator", "auditor"]],
  ["/api/admin/records?collection=audit", ["owner", "operator", "auditor"]],
  ["/api/admin/cash?period=week", ["owner", "operator", "auditor"]],
  ["/api/admin/settlements", ["owner", "operator", "auditor"]],
  [`/api/admin/insights?${period()}`, ["owner", "auditor"]],
  ["/api/admin/catalogue", ["owner", "operator", "auditor"]],
  ["/api/admin/store", ["owner", "operator", "auditor"]],
  ["/api/admin/home", ["owner", "operator", "auditor"]],
  ["/api/admin/outages", ["owner", "operator", "auditor"]],
  ["/api/admin/resellers/ledger", ROLES],
  ["/api/admin/records?collection=customers", ["owner", "operator"]],
  ["/api/admin/records?collection=payments", ["owner", "operator"]],
  ["/api/admin/customers/c1/usage", ["owner", "operator"]],
  ["/api/admin/export?collection=customers", ["owner", "operator"]],
  ["/api/admin/router-backups", ["owner", "operator"]],
  ["/api/admin/rewards", ["owner"]],
];

test("each role reads what the board says, and nothing else", async (t) => {
  const { call } = await site(t);
  for (const [path, allowed] of READS) for (const role of ROLES) {
    const { status } = await call(role, path);
    if (allowed.includes(role)) assert.ok(status < 400, `${role} reads ${path} (got ${status})`);
    else assert.equal(status, 403, `${role} is refused ${path}`);
  }
});

test("nothing an auditor or a reseller reads carries a customer's name, number, email, address or payment", async (t) => {
  const { call } = await site(t);
  const SECRETS = [NAME, "Zephyrine", "Quillfeather", PHONE, EMAIL, PAYER, ADDRESS, "MP-REF-91827", "MP-ORDER-555", "COLLECT-7781", "203.0.113.9", "NC-HX7D-2KQM"];
  for (const role of ["auditor", "reseller"]) for (const [path, allowed] of READS.filter(([, roles]) => roles.includes(role))) {
    const { text } = await call(role, path);
    for (const secret of SECRETS.filter((value) => !(role === "reseller" && value === "NC-RESL-0001"))) assert.equal(text.includes(secret), false, `${role} ${path} leaks ${secret}`);
  }
  // The owner's same reads do carry them: the test's data reaches these answers.
  const owner = (await Promise.all(["/api/admin/records?collection=audit", "/api/admin/store", "/api/admin/home"].map((path) => call("owner", path)))).map((r) => r.text).join("");
  for (const present of ["Quillfeather", "203.0.113.9", "COLLECT-7781"]) assert.ok(owner.includes(present), `the owner's answers carry ${present}`);
  // What the auditor does get: the audit entries with who did what, the order's reference and state, the router's row.
  const audit = JSON.parse((await call("auditor", "/api/admin/records?collection=audit")).text).items;
  assert.deepEqual(audit.map((a) => [a.action, a.actorName, a.target, a.meta]), [["voucher.resale_batch_generated", "operator", null, { quantity: 20 }], ["customer.suspension_changed", "owner", null, { status: "active" }]]);
  const store = JSON.parse((await call("auditor", "/api/admin/store")).text);
  assert.deepEqual([store.readOnly, store.orders.map((o) => [o.reference, o.status, o.amount])], [true, [["NS-0212-0001", "preparing", 25000]]]);
  assert.equal(store.products[0].cost, undefined);
  const home = JSON.parse((await call("auditor", "/api/admin/home")).text);
  assert.deepEqual([home.readOnly, home.routers.rows.length, home.routers.rows[0].name, home.routers.rows[0].revocable], [true, 1, "", false]);
  // A reseller's dashboard has no service checks or internet links, and only their own vouchers.
  const dash = JSON.parse((await call("reseller", "/api/admin/dashboard")).text);
  assert.deepEqual([dash.serviceHealth, dash.internet], [[], null]);
  assert.deepEqual(JSON.parse((await call("reseller", "/api/admin/records?collection=vouchers")).text).items.map((v) => v.id), ["v-res"]);
});

test("an auditor changes nothing; a reseller only makes and prints their vouchers and records cash", async (t) => {
  const { call, store } = await site(t);
  const WRITES = [["/api/admin/customers/suspend", { customerId: "c1" }], ["/api/admin/vouchers/revoke", { voucherId: "v1" }], ["/api/admin/catalogue/create", { name: "X" }], ["/api/admin/store/settings", { open: true }],
    ["/api/admin/home/reconcile", {}], ["/api/admin/rewards/adjust", { customerId: "c1", points: 5, reason: "x" }], ["/api/admin/service-health/test", { service: "uplink" }], ["/api/admin/router-backups", {}], ["/api/admin/outages", { area: "x" }]];
  const before = JSON.stringify((await store.snapshot()).customers);
  for (const role of ["auditor", "reseller"]) for (const [path, data] of WRITES) assert.equal((await call(role, path, data)).status, 403, `${role} can't write ${path}`);
  assert.equal(JSON.stringify((await store.snapshot()).customers), before);
  assert.ok((await call("reseller", "/api/admin/vouchers/generate", { planId: "none", quantity: 1, purpose: "resale" })).status !== 403, "a reseller reaches voucher generation (its own rules apply)");
  // Refused writes are in the audit log.
  const denied = (await store.snapshot()).auditLogs.filter((a) => a.action === "admin.authorization.denied");
  assert.ok(denied.length >= 2 * WRITES.length - 4);
});
