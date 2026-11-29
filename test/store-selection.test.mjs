// Targeted reads (#283 step 2). The in-memory store answers a targeted read
// with exactly the rows and settings PostgreSQL would, and anything the read
// did not load throws, so a test catches a read that forgot something. On
// PostgreSQL, every named row filter selects the same rows as its JavaScript
// form, and the STORE_TARGETED_READS=false switch widens every read again.
import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import { createStore, blank } from "../server.mjs";
import { createPostgresStore } from "../lib/postgres-store.mjs";
import { predicates, isLoaded, wholeStateStore, readRows } from "../lib/store-selection.mjs";

const memory = async (state) => {
  const store = createStore({ persistent: false });
  await store.transaction((s) => { Object.assign(s, state); });
  return store;
};

test("a targeted read loads only what it names, and anything else throws", async () => {
  const store = await memory({
    customers: [{ id: "c1", phone: "650000001" }, { id: "c2", phone: "650000002" }],
    vouchers: [{ id: "v1", customerId: "c1", status: "active" }, { id: "v2", customerId: "c2", status: "expired" }, { id: "v3", customerId: "c1", status: "expired" }],
    payments: [{ id: "p1", customerId: "c1" }],
    catalogue: { mode: "unlimited" },
  });
  const s = await store.read([
    { rows: { customers: { phone: ["650000001"] } }, settings: ["catalogue"] },
    (loaded) => ({ rows: { vouchers: { customerId: loaded.customers.map((c) => c.id) } } }),
    { rows: { vouchers: { status: ["active"] } } },
  ]);
  assert.deepEqual(s.customers.map((c) => c.id), ["c1"]);
  // Step order, each row once.
  assert.deepEqual(s.vouchers.map((v) => v.id), ["v1", "v3"]);
  assert.equal(s.catalogue.mode, "unlimited");
  assert.equal(isLoaded(s, "vouchers"), true);
  assert.equal(isLoaded(s, "payments"), false);
  assert.throws(() => s.payments, { code: "STORE_UNLOADED", key: "payments" });
  assert.throws(() => s.networkSetup, { code: "STORE_UNLOADED", key: "networkSetup" });
  // A copy for the caller: changing it never changes the store.
  s.vouchers[0].status = "changed";
  assert.equal((await store.snapshot()).vouchers[0].status, "active");
  // Unloaded keys stay out of copies and JSON.
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(s))).sort(), Object.keys(s).sort());
});

test("snapshot({ only }) loads whole collections and only the settings it names", async () => {
  const store = await memory({ outages: [{ id: "o1", status: "live" }], zone: { status: "degraded" }, networkSetup: { connections: {} } });
  const s = await store.snapshot({ only: ["outages"], settings: ["networkSetup"] });
  assert.deepEqual(s.outages, [{ id: "o1", status: "live" }]);
  assert.deepEqual(s.networkSetup, { connections: {} });
  assert.throws(() => s.zone, { code: "STORE_UNLOADED" });
  assert.throws(() => s.customers, { code: "STORE_UNLOADED" });
  // Without `only`, the whole state as before.
  assert.equal((await store.snapshot()).zone.status, "degraded");
});

test("a named filter selects the rows its test accepts", async () => {
  const store = await memory({
    securityAlerts: [{ id: "a1", status: "pending" }, { id: "a2", status: "sent" }, { id: "a3" }],
  });
  const s = await store.read([{ rows: { securityAlerts: { $match: "securityAlertOpen" } } }]);
  assert.deepEqual(s.securityAlerts.map((a) => a.id), ["a1", "a3"]);
  await assert.rejects(store.read([{ rows: { securityAlerts: { $match: "nope" } } }]), /Unknown row filter/);
});

test("the rollback switch widens every read and load to the whole state", async () => {
  const base = await memory({ customers: [{ id: "c1" }, { id: "c2" }] });
  const whole = wholeStateStore(base);
  const s = await whole.read([{ rows: { customers: { id: ["c1"] } } }]);
  assert.equal(s.customers.length, 2);
  assert.equal((await whole.snapshot({ only: [] })).customers.length, 2);
  let seen;
  await whole.transaction((state) => { seen = state.customers.length; }, { load: [{ rows: { customers: { id: ["c1"] } } }] });
  assert.equal(seen, 2);
  // A test double without `read` answers with its snapshot.
  assert.deepEqual(await readRows({ snapshot: async () => ({ ok: true }) }, []), { ok: true });
});

// Rows that sit on each side of every filter's conditions.
const fixtures = {
  payments: [
    { id: "pay-pending", status: "pending" }, { id: "pay-processing", status: "processing" },
    { id: "pay-failed", status: "failed" }, { id: "pay-expired", status: "expired" }, { id: "pay-cancelled", status: "cancelled" },
    { id: "pay-reserved", status: "paid", creationState: "reserved", receiptEmail: { status: "sent" } },
    { id: "pay-review", status: "paid", fulfillmentStatus: "needs_review", receiptEmail: { status: "sent" } },
    { id: "pay-refund", status: "paid", refund: { status: "requested" }, receiptEmail: { status: "sent" } },
    { id: "pay-refund-done", status: "refunded", refund: { status: "completed" }, receiptEmail: { status: "sent" } },
    { id: "pay-no-receipt", status: "paid", confirmedAt: "2030-01-01T00:00:00Z" },
    { id: "pay-receipt-retry", status: "paid", receiptEmail: { status: "retrying", attempts: 2 } },
    { id: "pay-receipt-sent", status: "paid", confirmedAt: "2030-01-01T00:00:00Z", receiptEmail: { status: "sent" } },
    { id: "pay-receipt-cancelled", status: "refund-pending", receiptEmail: { status: "cancelled" } },
    { id: "pay-confirmed-null", status: "unknown", confirmedAt: null },
  ],
  customers: [
    { id: "cus-plain", phone: "650000001" },
    { id: "cus-link", phone: "650000002", pendingEmail: { delivery: { status: "pending" } } },
    { id: "cus-link-sent", phone: "650000003", pendingEmail: { delivery: { status: "sent" } } },
    { id: "cus-link-none", phone: "650000004", pendingEmail: { email: "a@example.test" } },
    { id: "cus-welcome", phone: "650000005", welcomeEmail: { status: "failed", attempts: 1 } },
    { id: "cus-welcome-sent", phone: "650000006", welcomeEmail: { status: "sent" } },
    { id: "cus-welcome-null", phone: "650000007", welcomeEmail: null },
  ],
  vouchers: [
    { id: "vou-paid", paymentId: "pay-pending", customerId: "c" },
    { id: "vou-paid-sent", paymentId: "pay-failed", emailStatus: "sent", customerId: "c" },
    { id: "vou-paid-delivered", paymentId: "pay-expired", emailDelivery: { status: "sent" }, customerId: "c" },
    { id: "vou-paid-retry", paymentId: "pay-cancelled", emailDelivery: { status: "retrying" }, customerId: "c" },
    { id: "vou-gift", paymentId: null, customerId: "c" },
    { id: "vou-activation", activationEmail: { status: "pending" }, customerId: "c" },
    { id: "vou-activation-sent", activationEmail: { status: "sent" }, customerId: "c" },
    { id: "vou-alert", usageAlerts: { 90: { status: "pending" }, low: { status: "skipped" } }, customerId: "c" },
    { id: "vou-alert-sent", usageAlerts: { 90: { status: "sent" } }, customerId: "c" },
    { id: "vou-alert-empty", usageAlerts: {}, customerId: "c" },
    { id: "vou-issue", networkReconciliation: { checkedAt: "2030-01-01T00:00:00Z", issue: "missing_on_router" }, customerId: "c" },
    { id: "vou-issue-resolved", networkReconciliation: { checkedAt: "2030-01-01T00:00:00Z", issue: null }, customerId: "c" },
  ],
  securityAlerts: [{ id: "sec-pending", status: "pending" }, { id: "sec-sent", status: "sent" }, { id: "sec-skipped", status: "skipped" },
    { id: "sec-none" }, { id: "sec-sending", status: "sending" }],
};
const filterCollections = { billingDue: "payments", customerEmailDue: "customers", voucherEmailDue: "vouchers", usageAlertPending: "vouchers",
  reconciliationIssue: "vouchers", securityAlertOpen: "securityAlerts" };

test("every named filter has fixtures and the in-memory store follows its test", async () => {
  assert.deepEqual(Object.keys(filterCollections).sort(), Object.keys(predicates).sort());
  const store = await memory(structuredClone(fixtures));
  for (const [name, key] of Object.entries(filterCollections)) {
    const s = await store.read([{ rows: { [key]: { $match: name } } }]);
    const expected = fixtures[key].filter(predicates[name].test).map((row) => row.id);
    assert.deepEqual(s[key].map((row) => row.id), expected, name);
    assert.ok(expected.length > 0 && expected.length < fixtures[key].length, `${name} needs rows on both sides`);
  }
});

const url = process.env.TEST_DATABASE_URL;
const skip = url ? false : "TEST_DATABASE_URL is not set";

test("on PostgreSQL every named filter selects exactly what its test accepts", { skip }, async () => {
  const schema = `ndahi_selection_${process.pid}`, admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 4 });
  try {
    const directory = new URL("../migrations/", import.meta.url);
    for (const file of (await readdir(directory)).filter((name) => /^\d+_.+\.sql$/.test(name)).sort()) {
      await pool.query(await readFile(new URL(file, directory), "utf8"));
    }
    const store = createPostgresStore({ pool, initialState: blank });
    await store.transaction((s) => {
      // Customers first: vouchers and payments reference them.
      s.customers = [...structuredClone(fixtures.customers), { id: "c", phone: "650000009" }];
      s.payments = fixtures.payments.map((p) => ({ ...structuredClone(p), customerId: "c" }));
      s.vouchers = structuredClone(fixtures.vouchers);
      s.securityAlerts = structuredClone(fixtures.securityAlerts);
    });
    for (const [name, key] of Object.entries(filterCollections)) {
      const s = await store.read([{ rows: { [key]: { $match: name } } }]);
      const all = (await store.snapshot({ only: [key] }))[key];
      assert.deepEqual(s[key].map((row) => row.id).sort(), all.filter(predicates[name].test).map((row) => row.id).sort(), name);
    }
    // Unloaded collections read as blank on PostgreSQL (the in-memory store throws instead).
    const partial = await store.read([{ rows: { securityAlerts: { $match: "securityAlertOpen" } } }]);
    assert.deepEqual(partial.customers, []);
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});
