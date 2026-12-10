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
    { id: "pay-refund-null", status: "paid", refund: null, receiptEmail: { status: "sent" } },
    { id: "pay-refund-false", status: "paid", refund: false, receiptEmail: { status: "sent" } },
    // Gateway payments a cash report from 2030-06-01 counts or flags (#683), and beside each one it does not.
    { id: "gw-late", status: "paid", provider: "mesomb", confirmedAt: "2030-06-02T10:00:00Z", receiptEmail: { status: "sent" } },
    { id: "gw-at", status: "paid", provider: "flutterwave", confirmedAt: "2030-06-01T00:00:00.000Z", receiptEmail: { status: "sent" } },
    { id: "gw-early", status: "paid", provider: "mesomb", confirmedAt: "2030-05-31T23:59:59Z", receiptEmail: { status: "sent" } },
    { id: "gw-finer-at", status: "paid", provider: "mesomb", confirmedAt: "2030-06-01T00:00:00.0000001Z", receiptEmail: { status: "sent" } },
    { id: "gw-rolled-over", status: "paid", provider: "mesomb", confirmedAt: "2030-02-30T10:00:00Z", receiptEmail: { status: "sent" } },
    { id: "gw-odd-time", status: "paid", provider: "mesomb", confirmedAt: "1 June 2030", receiptEmail: { status: "sent" } },
    { id: "gw-unreadable", status: "paid", provider: "mesomb", confirmedAt: "2030-13-01T00:00:00Z", receiptEmail: { status: "sent" } },
    { id: "gw-hour-24", status: "paid", provider: "mesomb", confirmedAt: "2030-05-01T24:00:00Z", receiptEmail: { status: "sent" } },
    { id: "gw-number", status: "paid", provider: "mesomb", confirmedAt: 1906502400000, receiptEmail: { status: "sent" } },
    { id: "gw-true", status: "paid", provider: "flutterwave", confirmedAt: true, receiptEmail: { status: "sent" } },
    { id: "gw-blank", status: "paid", provider: "mesomb", confirmedAt: "", receiptEmail: { status: "sent" } },
    { id: "gw-zero", status: "paid", provider: "mesomb", confirmedAt: 0, receiptEmail: { status: "sent" } },
    { id: "gw-unconfirmed", status: "pending", provider: "mesomb" },
    { id: "gw-mock", status: "paid", provider: "mock", confirmedAt: "2030-06-02T10:00:00Z", receiptEmail: { status: "sent" } },
    { id: "gw-provider-odd", status: "paid", provider: { name: "mesomb" }, confirmedAt: "2030-06-02T10:00:00Z", receiptEmail: { status: "sent" } },
  ],
  // Store orders, whose payment a cash report reads the same way.
  storeOrders: [
    { id: "so-paid", payment: { provider: "mesomb", confirmedAt: "2030-06-03T00:00:00Z" } },
    { id: "so-early", payment: { provider: "mesomb", confirmedAt: "2030-05-02T00:00:00Z" } },
    { id: "so-odd-time", payment: { provider: "flutterwave", confirmedAt: "yesterday" } },
    { id: "so-unpaid", payment: { provider: "mesomb" } },
    { id: "so-no-payment" },
    { id: "so-payment-text", payment: "mesomb" },
  ],
  customers: [
    { id: "cus-plain", phone: "650000001" },
    { id: "cus-link", phone: "650000002", pendingEmail: { delivery: { status: "pending" } } },
    { id: "cus-link-sent", phone: "650000003", pendingEmail: { delivery: { status: "sent" } } },
    { id: "cus-link-none", phone: "650000004", pendingEmail: { email: "a@example.test" } },
    { id: "cus-welcome", phone: "650000005", email: "welcome@example.test", welcomeEmail: { status: "failed", attempts: 1 } },
    // Waiting for an address the customer never added: not read until they add one.
    { id: "cus-welcome-no-email", phone: "650000008", welcomeEmail: { status: "needs_email" } },
    { id: "cus-welcome-blank-email", phone: "650000010", email: "", welcomeEmail: { status: "needs_email" } },
    // An address typed but not confirmed, where confirmation is required; and one confirmed.
    { id: "cus-welcome-unconfirmed", phone: "650000011", email: "typed@example.test", emailVerificationRequired: true, welcomeEmail: { status: "needs_email" } },
    { id: "cus-welcome-confirmed", phone: "650000012", email: "ok@example.test", emailVerificationRequired: true, emailVerifiedAt: "2030-01-01T00:00:00Z", welcomeEmail: { status: "pending" } },
    { id: "cus-welcome-sent", phone: "650000006", email: "sent@example.test", welcomeEmail: { status: "sent" } },
    { id: "cus-welcome-null", phone: "650000007", welcomeEmail: null },
    // Passkeys: the credential asked about, another one, and values that are not a list of keys.
    { id: "cus-passkey", phone: "650000020", passkeys: [{ id: "cred-other" }, { id: "cred-asked", label: "Phone" }] },
    { id: "cus-passkey-other", phone: "650000021", passkeys: [{ id: "cred-other-2" }] },
    { id: "cus-passkey-none", phone: "650000022", passkeys: [] },
    { id: "cus-passkey-odd", phone: "650000023", passkeys: { id: "cred-asked" } },
    { id: "cus-passkey-strings", phone: "650000024", passkeys: ["cred-asked", null] },
    // Who the bundles below belong to.
    { id: "c", phone: "650000009", email: "owner@example.test" },
  ],
  vouchers: [
    { id: "vou-paid", paymentId: "pay-pending", customerId: "c" },
    { id: "vou-paid-sent", paymentId: "pay-failed", emailStatus: "sent", customerId: "c" },
    { id: "vou-paid-delivered", paymentId: "pay-expired", emailDelivery: { status: "sent" }, customerId: "c" },
    { id: "vou-paid-retry", paymentId: "pay-cancelled", emailDelivery: { status: "retrying" }, customerId: "c" },
    { id: "vou-gift", paymentId: null, customerId: "c" },
    // The same emails for customers with no address (or no customer at all) wait unread.
    { id: "vou-paid-no-email", paymentId: "pay-pending", emailStatus: "needs_email", emailDelivery: { status: "needs_email" }, customerId: "cus-plain" },
    { id: "vou-activation-no-email", activationEmail: { status: "pending" }, customerId: "cus-welcome-blank-email" },
    { id: "vou-paid-unowned", paymentId: "pay-pending" },
    { id: "vou-paid-unconfirmed", paymentId: "pay-pending", emailStatus: "needs_email", customerId: "cus-welcome-unconfirmed" },
    { id: "vou-paid-confirmed", paymentId: "pay-pending", emailStatus: "needs_email", customerId: "cus-welcome-confirmed" },
    { id: "vou-activation", activationEmail: { status: "pending" }, customerId: "c" },
    { id: "vou-activation-sent", activationEmail: { status: "sent" }, customerId: "c" },
    { id: "vou-alert", usageAlerts: { 90: { status: "pending" }, low: { status: "skipped" } }, customerId: "c" },
    { id: "vou-alert-sent", usageAlerts: { 90: { status: "sent" } }, customerId: "c" },
    { id: "vou-alert-empty", usageAlerts: {}, customerId: "c" },
    { id: "vou-issue", networkReconciliation: { checkedAt: "2030-01-01T00:00:00Z", issue: "missing_on_router" }, customerId: "c" },
    { id: "vou-issue-resolved", networkReconciliation: { checkedAt: "2030-01-01T00:00:00Z", issue: null }, customerId: "c" },
    // Bundles housekeeping could change at 2030-06-01 (#682), and beside each one that it could not.
    { id: "due-paused", status: "paused", pausedFor: { voucherId: "x", remainingMs: 1 } },
    { id: "due-ended", status: "active", expiresAt: "2030-05-31T23:59:59.000Z", quotaBytes: null },
    { id: "due-ends-now", status: "active", expiresAt: "2030-06-01T00:00:00.000Z", quotaBytes: null },
    { id: "run-ends-later", status: "active", expiresAt: "2030-06-01T00:00:00.001Z", quotaBytes: null },
    { id: "run-ends-next-year", status: "active", expiresAt: "2031-01-01T00:00:00.000Z", quotaBytes: null, usedBytes: 9e12 },
    { id: "due-no-end", status: "active", quotaBytes: null },
    { id: "due-end-null", status: "active", expiresAt: null, quotaBytes: null },
    { id: "due-end-odd", status: "active", expiresAt: "1 June 2031", quotaBytes: null },
    { id: "due-end-number", status: "active", expiresAt: 1906502400000, quotaBytes: null },
    { id: "due-quota", status: "active", expiresAt: "2031-01-01T00:00:00.000Z", quotaBytes: 5e9, usedBytes: 5e9 },
    { id: "run-quota-left", status: "active", expiresAt: "2031-01-01T00:00:00.000Z", quotaBytes: 5e9, usedBytes: 4999999999 },
    { id: "due-quota-odd", status: "active", expiresAt: "2031-01-01T00:00:00.000Z", quotaBytes: 5e9, usedBytes: "6000000000" },
    { id: "run-quota-missing", status: "active", expiresAt: "2031-01-01T00:00:00.000Z", usedBytes: 9e12 },
    { id: "due-bonus", status: "available", promotion: { rule: "customer_start", startBy: "2030-01-01T00:00:00.000Z" } },
    { id: "run-bonus", status: "available", promotion: { rule: "customer_start", startBy: "2030-12-01T00:00:00.000Z" } },
    { id: "due-bonus-no-date", status: "available", promotion: { rule: "customer_start" } },
    { id: "run-other-promotion", status: "available", promotion: { rule: "at_collection", startBy: "2030-01-01T00:00:00.000Z" } },
    { id: "due-use-by", status: "available", useBy: "2030-05-01T00:00:00.000Z" },
    { id: "run-use-by", status: "available", useBy: "2030-07-01T00:00:00.000Z" },
    { id: "run-no-use-by", status: "available" },
    { id: "run-use-by-blank", status: "available", useBy: "" },
    { id: "due-reward", status: "available", reward: { startBy: "2030-05-01T00:00:00.000Z" } },
    { id: "run-reward", status: "available", reward: { startBy: "2030-07-01T00:00:00.000Z" } },
    { id: "due-reward-no-date", status: "available", reward: {} },
    { id: "run-expired", status: "expired", expiresAt: "2030-01-01T00:00:00.000Z", quotaBytes: 1, usedBytes: 2 },
    { id: "run-exhausted", status: "exhausted", expiresAt: "2030-01-01T00:00:00.000Z" },
  ],
  // Values a refund or a replay count could hold: only JavaScript's truthy ones count.
  routerCommands: [{ id: "cmd-dead", status: "dead_letter" }, { id: "cmd-resolved", status: "resolved" }, { id: "cmd-replayed", status: "queued", replays: 2 },
    { id: "cmd-done", status: "processed" }, { id: "cmd-never-replayed", status: "processed", replays: 0 }, { id: "cmd-null", status: "retry", replays: null },
    { id: "cmd-blank", status: "queued", replays: "" }, { id: "cmd-flag", status: "queued", replays: true }],
  securityAlerts: [{ id: "sec-pending", status: "pending" }, { id: "sec-sent", status: "sent" }, { id: "sec-skipped", status: "skipped" },
    { id: "sec-none" }, { id: "sec-sending", status: "sending" }],
};
const filterCollections = { billingDue: "payments", customerEmailDue: "customers", voucherEmailDue: "vouchers", usageAlertPending: "vouchers",
  reconciliationIssue: "vouchers", bundleDue: "vouchers", passkeyHolder: "customers", securityAlertOpen: "securityAlerts", paymentNeedsStaff: "payments", commandNeedsStaff: "routerCommands",
  customerEmailConfirmed: "customers", gatewayConfirmed: "payments", storeGatewayConfirmed: "storeOrders" };

// The time a filter that takes one is asked about.
const filterAt = { bundleDue: "2030-06-01T00:00:00.000Z", passkeyHolder: "cred-asked", gatewayConfirmed: "2030-06-01T00:00:00.000Z", storeGatewayConfirmed: "2030-06-01T00:00:00.000Z" };
const named = (name) => ({ $match: name, ...(filterAt[name] ? { at: filterAt[name] } : {}) });

test("every named filter has fixtures and the in-memory store follows its test", async () => {
  assert.deepEqual(Object.keys(filterCollections).sort(), Object.keys(predicates).sort());
  const store = await memory(structuredClone(fixtures));
  for (const [name, key] of Object.entries(filterCollections)) {
    const s = await store.read([{ rows: { [key]: named(name) } }]);
    const expected = fixtures[key].filter((row) => predicates[name].test(row, fixtures, filterAt[name])).map((row) => row.id);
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
      s.customers = structuredClone(fixtures.customers);
      s.payments = fixtures.payments.map((p) => ({ ...structuredClone(p), customerId: "c" }));
      s.vouchers = structuredClone(fixtures.vouchers);
      s.routerCommands = structuredClone(fixtures.routerCommands);
      s.securityAlerts = structuredClone(fixtures.securityAlerts);
      s.storeOrders = structuredClone(fixtures.storeOrders);
    });
    for (const [name, key] of Object.entries(filterCollections)) {
      const s = await store.read([{ rows: { [key]: named(name) } }]);
      const whole = await store.snapshot(), all = whole[key];
      assert.deepEqual(s[key].map((row) => row.id).sort(), all.filter((row) => predicates[name].test(row, whole, filterAt[name])).map((row) => row.id).sort(), name);
      assert.deepEqual(s[key].map((row) => row.id).sort(), fixtures[key].filter((row) => predicates[name].test(row, fixtures, filterAt[name])).map((row) => row.id).sort(), `${name}, as in memory`);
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
