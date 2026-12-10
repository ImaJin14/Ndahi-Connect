// A waiting bundle's clock starts when the router confirms it, not when it is
// asked for (#747). A Personal Unlimited bundle bought or given waits for its
// first connection; that connection asks the router to prepare it
// (sync_voucher), and its validity runs from the router's confirmation. While
// the router hasn't confirmed it, or after the router gave up, it hasn't
// started: the customer still sees it waiting, with its full validity.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import { pairingFixture, guestMac } from "./helpers/wifi-pairing-fixture.mjs";
import { seedCatalogue } from "../lib/catalogue.mjs";
import { createStore, blank } from "../server.mjs";
import { createPostgresStore } from "../lib/postgres-store.mjs";
import { startWaitingBundle, confirmWaitingStart, waitingBundle } from "../lib/device-slots.mjs";
import { waitingWindowOpen } from "../lib/waiting-terms.mjs";
import { expireUnusedCodes } from "../lib/voucher-use-by.mjs";
import { activeSubscription } from "../lib/subscription-policy.mjs";
import { createRouterReconciler } from "../lib/router-reconciliation.mjs";

const HOUR = 36e5, WEEK = 168 * HOUR;
const connect = { key: "b".repeat(32), mac: guestMac, address: "10.20.0.30" };
const waiting = (extra = {}) => ({ id: "waiting", customerId: "c2", code: "NC-WAIT-1111", planId: "unlimited-7d-1", status: "available",
  activatedAt: null, expiresAt: null, startsOnFirstConnection: true, validityHours: 168, accessType: "personal_unlimited",
  deviceSlots: 1, deviceLimit: 1, quotaBytes: null, usedBytes: 0, ...extra });

// The real API and router worker, with a router whose answer each test sets.
// In memory, and on PostgreSQL when TEST_DATABASE_URL is set (a schema of its own).
const url = process.env.TEST_DATABASE_URL;
async function postgresStore(t) {
  const schema = "ndahi_waiting_start_" + randomUUID().replaceAll("-", ""), admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const migrations = new URL("../migrations/", import.meta.url);
  for (const file of (await readdir(migrations)).filter((name) => /^\d+_.+\.sql$/.test(name)).sort()) await pool.query(await readFile(new URL(file, migrations), "utf8"));
  return createPostgresStore({ pool, initialState: blank });
}
async function fixture(t, store) {
  const router = { answer: async () => ({ confirmed: true }), sent: [] };
  const f = await pairingFixture({ store, env: { NODE_ENV: "test", PAYMENT_MODE: "mock", STORE_TARGETED_READS: "true", LOG_LEVEL: "silent" },
    router: { async syncVoucher(voucher) { router.sent.push(structuredClone(voucher)); return router.answer(voucher); } } });
  t.after(f.close);
  await f.store.transaction((s) => { seedCatalogue(s, f.now()); s.catalogue.mode = "unlimited"; s.vouchers.push(waiting()); });
  const ask = () => f.call("/api/account/device-management/connect", connect, { session: "other", controller: "" });
  const voucher = async () => (await f.store.snapshot()).vouchers.find((v) => v.id === "waiting");
  const command = async () => (await f.store.snapshot()).routerCommands.find((c) => c.id === "router:sync_voucher:waiting");
  const status = async () => (await f.call("/api/account/bundle-status", undefined, { session: "other" })).body;
  return { f, router, ask, voucher, command, status };
}

async function routerFailure(t, store) {
  const { f, router, ask, voucher, command, status } = await fixture(t, store);
  const askedAt = f.now().toISOString();
  const first = await ask();
  assert.deepEqual([first.status, first.body.code], [202, "HOTSPOT_PENDING"], JSON.stringify(first.body));
  let v = await voucher();
  assert.deepEqual([v.status, v.activatedAt, v.expiresAt, v.validityHours, v.startPending], ["available", null, null, 168, { requestedAt: askedAt, how: "device_request" }]);

  // The router can't be reached: the command retries, and nothing has started.
  router.answer = async () => { throw Error("router unreachable"); };
  f.advance(60);
  await f.process("router:sync_voucher:waiting");
  v = await voucher();
  assert.deepEqual([v.status, v.activatedAt, v.expiresAt, v.validityHours, v.routerSyncStatus], ["available", null, null, 168, "pending"]);
  assert.equal((await command()).status, "retry");
  let bundle = (await status()).bundle;
  assert.deepEqual([bundle.id, bundle.waiting, bundle.validityHours], ["waiting", true, 168], "the customer sees it hasn't started");
  // Asking again meanwhile changes nothing: the first request still stands.
  assert.equal((await ask()).body.code, "HOTSPOT_PENDING");
  assert.equal((await voucher()).startPending.requestedAt, askedAt);

  // The router gives up (dead letter): still waiting, with its full validity, and staff are told.
  router.answer = async () => { throw Object.assign(Error("router refused the bundle"), { permanent: true }); };
  f.advance(120);
  await f.process("router:sync_voucher:waiting");
  v = await voucher();
  assert.deepEqual([v.status, v.activatedAt, v.expiresAt, v.validityHours, v.startPending, v.routerSyncStatus, v.startFailedAt],
    ["available", null, null, 168, undefined, "dead_letter", f.now().toISOString()]);
  assert.equal((await command()).status, "dead_letter");
  const failed = (await f.store.snapshot()).auditLogs.find((a) => a.action === "voucher.start_failed");
  assert.deepEqual([failed?.meta.voucherId, failed?.meta.requestedAt], ["waiting", askedAt]);
  assert.equal((await f.store.snapshot()).auditLogs.some((a) => a.action === "voucher.started_on_first_connection"), false);
  bundle = (await status()).bundle;
  assert.deepEqual([bundle.waiting, bundle.validityHours], [true, 168]);
  // Straight after, the phone is told it hasn't started and needs support, instead of resending it every few seconds.
  const refused = await ask();
  assert.deepEqual([refused.status, refused.body.code], [409, "BUNDLE_START_UNAVAILABLE"]);
  assert.deepEqual([(await command()).status, (await voucher()).status], ["dead_letter", "available"]);

  // Later the router is back: the next connection asks again, and the week runs from the confirmation.
  router.answer = async () => ({ confirmed: true });
  f.advance(3600);
  const again = await ask();
  assert.equal(again.body.code, "HOTSPOT_PENDING");
  assert.equal((await command()).status, "queued", "the dead-lettered command is queued again");
  f.advance(30);
  await f.process("router:sync_voucher:waiting");
  v = await voucher();
  assert.deepEqual([v.status, v.activatedAt, v.expiresAt, v.startFailedAt], ["active", f.now().toISOString(), new Date(+f.now() + WEEK).toISOString(), undefined]);
}

async function confirmedStart(t, store) {
  const { f, router, ask, voucher } = await fixture(t, store);
  const askedAt = f.now();
  assert.equal((await ask()).body.code, "HOTSPOT_PENDING");
  // The worker picks it up 40 seconds later and the router takes 5 more to confirm.
  f.advance(40);
  router.answer = async () => { f.advance(5); return { confirmed: true }; };
  await f.process("router:sync_voucher:waiting");
  const confirmedAt = f.now();
  assert.equal(+confirmedAt, +askedAt + 45000);
  const v = await voucher();
  assert.deepEqual([v.status, v.activatedAt, v.expiresAt, v.startedBy, v.startPending, v.routerSyncStatus],
    ["active", confirmedAt.toISOString(), new Date(+confirmedAt + WEEK).toISOString(), "device_request", undefined, "synchronized"]);
  // The router was sent the bundle running, its guard never before NDAHI's own end of the bundle.
  const sent = router.sent.at(-1);
  assert.equal(sent.status, "active");
  assert.ok(Date.parse(sent.expiresAt) >= Date.parse(v.expiresAt), "the router never cuts the bundle short");
  assert.ok(Date.parse(sent.expiresAt) - Date.parse(v.expiresAt) <= 60000, "and keeps it at most a minute longer");
  const started = (await f.store.snapshot()).auditLogs.filter((a) => a.action === "voucher.started_on_first_connection");
  assert.equal(started.length, 1);
  assert.deepEqual([started[0].at, started[0].meta.requestedAt, started[0].meta.expiresAt], [confirmedAt.toISOString(), askedAt.toISOString(), v.expiresAt]);
  // A repeat confirmation (the router re-synced it) never restarts it.
  f.advance(600);
  await f.store.transaction((s) => { assert.equal(confirmWaitingStart(s, s.vouchers.find((x) => x.id === "waiting"), f.now()), false); });
  assert.equal((await voucher()).activatedAt, confirmedAt.toISOString());
  // Prepared on the router, the device's connection goes ahead.
  await f.store.transaction((s) => { const x = s.vouchers.find((item) => item.id === "waiting"); x.wifiDevicesAt = f.now().toISOString(); x.wifiDevices = []; });
  const connected = await ask();
  assert.equal(connected.status, 202, JSON.stringify(connected.body));
  assert.equal(connected.body.request.status, "connecting");
}

test("a router failure leaves the bundle waiting, unstarted, with its full validity; the next connection asks again", (t) => routerFailure(t));
test("a confirmed start runs the bundle from the router's confirmation, and the device then connects", (t) => confirmedStart(t));
const onPostgres = { skip: url ? false : "TEST_DATABASE_URL is not set", timeout: 90000 };
test("PostgreSQL: a router failure leaves the bundle waiting; a later confirmation starts it", onPostgres, async (t) => routerFailure(t, await postgresStore(t)));
test("PostgreSQL: a confirmed start runs the bundle from the router's confirmation", onPostgres, async (t) => confirmedStart(t, await postgresStore(t)));

test("a start asked for in time survives its window closing while the router prepares it", () => {
  const s = { vouchers: [], routerCommands: [], auditLogs: [], customers: [], payments: [] };
  const now = new Date("2030-01-01T12:00:00Z"), soon = new Date(+now + 60000).toISOString();
  const v = waiting({ startBy: soon, useBy: soon });
  s.vouchers.push(v);
  assert.equal(startWaitingBundle(s, v, now, "code"), true);
  const later = new Date(+now + 10 * 60000);
  assert.equal(waitingWindowOpen(v, later), true, "the request was made inside the window");
  assert.deepEqual(expireUnusedCodes(s, later), [], "housekeeping doesn't expire it meanwhile");
  assert.equal(waitingBundle(s, "c2", later)?.id, "waiting");
  assert.equal(activeSubscription(s, "c2", later)?.id, "waiting", "still the customer's bundle: no second one meanwhile");
  assert.equal(confirmWaitingStart(s, v, later), true);
  assert.deepEqual([v.status, v.activatedAt, v.expiresAt, v.startBy], ["active", later.toISOString(), new Date(+later + WEEK).toISOString(), undefined]);
  // Without a pending request, the closed window is final.
  const other = waiting({ id: "other", startBy: soon });
  assert.equal(startWaitingBundle(s, other, later, "code"), false);
  assert.equal(other.startPending, undefined);
});

test("network reconciliation leaves a bundle the router is confirming alone", async () => {
  const store = createStore({ persistent: false }), now = new Date("2030-01-01T12:00:00Z");
  await store.transaction((s) => { const v = waiting(); s.vouchers.push(v); startWaitingBundle(s, v, now, "device_request"); s.vouchers.push(waiting({ id: "plain", code: "NC-WAIT-2222" })); });
  const reconcile = createRouterReconciler({ store, now: () => now,
    router: { readState: async () => ({ vouchers: [{ voucherId: "waiting", enabled: true }, { voucherId: "plain", enabled: true }], sessions: [] }) } });
  await reconcile();
  const s = await store.snapshot();
  assert.equal(s.vouchers.find((v) => v.id === "waiting").networkReconciliation.issue, null, "its start is being confirmed");
  assert.equal(s.routerCommands.some((c) => c.action === "disconnect_voucher" && c.targetId === "waiting"), false);
  assert.equal(s.vouchers.find((v) => v.id === "plain").networkReconciliation.issue, "still_enabled_on_router", "a bundle nobody started is still taken off the router");
});
