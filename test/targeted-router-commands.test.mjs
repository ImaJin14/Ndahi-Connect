// Router commands on their own rows (#283). The once-a-minute usage read
// (queue, claim, completion) and the commands a purchase or an expiry queues
// load only what they read, on PostgreSQL and in memory alike, and do exactly
// what they did on the whole state:
// - usage, device lists, alerts, quota cut-off and the hour's counters are written;
// - a command already on record is reused, never queued twice;
// - saved approvals still expire after 30 minutes away;
// - a failed read keeps the whole state, and so does the recovery that closes its incident;
// - rows loaded in several steps keep the collection's order.
import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import { createStore, blank } from "../server.mjs";
import { createPostgresStore } from "../lib/postgres-store.mjs";
import { createRouterCommandProcessor, enqueueRouterCommand } from "../lib/router-queue.mjs";
import { createUsageSyncScheduler } from "../lib/router-reconciliation.mjs";
import { grantId } from "../lib/wifi-approval.mjs";
import { secondaryApprovalGraceMs } from "../lib/secondary-approval-expiry.mjs";

const url = process.env.TEST_DATABASE_URL;
const pgSkip = url ? false : "TEST_DATABASE_URL is not set";
let admin, pool;
const schema = `ndahi_targeted_router_${process.pid}`;

test.before(async () => {
  if (pgSkip) return;
  admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`);
  pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 6 });
  const directory = new URL("../migrations/", import.meta.url);
  for (const file of (await readdir(directory)).filter((name) => /^\d+_.+\.sql$/.test(name)).sort()) {
    await pool.query(await readFile(new URL(file, directory), "utf8"));
  }
});
test.after(async () => {
  if (pgSkip) return;
  await pool.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

const start = new Date("2031-03-10T09:00:00Z"), iso = (ms) => new Date(ms).toISOString();
const MAIN = "AA:BB:CC:00:00:01", GUEST = "AA:BB:CC:00:00:02", OTHER = "AA:BB:CC:00:00:03";
const bundle = (id, customerId, extra = {}) => ({ id, customerId, planId: "weekly", code: `NC-TEST-${id.toUpperCase().padStart(4, "0")}`, status: "active",
  activatedAt: iso(+start - 36e5), expiresAt: iso(+start + 6 * 864e5), quotaBytes: 5e9, usedBytes: 0, deviceLimit: 2, ...extra });
// Three customers; c1 has an older, ended bundle listed before the active one,
// and a main and a guest device approved. History no command should need:
// events, payments, the audit log and commands processed long ago.
const seed = () => ({
  networkSetup: { runtimeRouterEnabled: true, connections: { router: { mode: "live", revision: "r1" } }, deviceApproval: { version: 1, revision: "r1" } },
  customers: [{ id: "c1", phone: "650000101", wifiMainDevice: { mac: MAIN, routerRevision: "r1" } }, { id: "c2", phone: "650000102" }, { id: "c3", phone: "650000103" }],
  vouchers: [bundle("v0", "c1", { status: "expired", expiresAt: iso(+start - 864e5) }), bundle("v1", "c1"), bundle("v2", "c2", { quotaBytes: null, deviceLimit: 1 }),
    bundle("v3", "c3", { status: "expired", expiresAt: iso(+start - 864e5) })],
  wifiDeviceGrants: [
    { id: grantId("c1", MAIN), customerId: "c1", mac: MAIN, status: "approved", routerRevision: "r1", generation: "g-main", approvedAt: iso(+start - 72e5), voucherId: "v1" },
    { id: grantId("c1", GUEST), customerId: "c1", mac: GUEST, status: "approved", routerRevision: "r1", generation: "g-guest", approvedAt: iso(+start - 72e5), voucherId: "v1" }],
  routerCommands: [
    { id: "router:sync_voucher:v0", kind: "router_command", action: "sync_voucher", targetId: "v0", status: "processed", attempts: 1, totalAttempts: 1, at: iso(+start - 9 * 864e5) },
    { id: "router:disconnect_voucher:v1", kind: "router_command", action: "disconnect_voucher", targetId: "v1", status: "processed", attempts: 1, totalAttempts: 1, at: iso(+start - 8 * 864e5), nextAttemptAt: null }],
  events: Array.from({ length: 40 }, (_, i) => ({ id: `e${i}`, type: "noise", meta: {}, at: iso(+start - i * 6e4) })),
  payments: Array.from({ length: 20 }, (_, i) => ({ id: `p${i}`, customerId: "c3", status: "paid", amount: 500 })),
  auditLogs: Array.from({ length: 20 }, (_, i) => ({ id: `a${i}`, action: "noise", actor: "system", at: iso(+start - i * 6e4) })),
});
const stores = {
  memory: { skip: false, make: async (options) => {
    const store = createStore({ persistent: false, ...options });
    await store.transaction((s) => { Object.assign(s, structuredClone(seed())); });
    return store;
  } },
  postgres: { skip: pgSkip, make: async () => {
    await pool.query("TRUNCATE network_sessions, dashboard_sessions, challenges, vouchers, payments, events, audit_logs, customers, app_settings CASCADE");
    const store = createPostgresStore({ pool, initialState: blank });
    await store.transaction((s) => { Object.assign(s, structuredClone(seed())); });
    return store;
  } },
};

// A processor on `store` with a clock the test moves and a router that
// answers `readings` (stamped as one complete read at the current time).
function network(store, options = {}) {
  let now = start;
  const calls = [], state = { readings: [], fail: null };
  const router = {
    async readUsage() {
      calls.push("readUsage");
      if (state.fail) throw Error(state.fail);
      return state.readings.map((reading) => ({ devices: [], ...reading, observation: { startedAt: now.toISOString(), completedAt: now.toISOString(), bootAt: iso(+start - 864e5) } }));
    },
    async syncVoucher(voucher) { calls.push(`syncVoucher:${voucher.id}`); return {}; },
    async disconnectVoucher(id) { calls.push(`disconnectVoucher:${id}`); return {}; },
    async revokeWifiDevice(device) { calls.push(`revokeWifiDevice:${device.mac}`); return { confirmed: true, outcome: "revoked" }; },
  };
  const clock = () => now;
  const processor = createRouterCommandProcessor({ store, router, now: clock, ...options });
  const schedule = createUsageSyncScheduler({ store, now: clock, env: options.secondaryApprovalExpiry ? { WIFI_SECONDARY_EXPIRY_ENABLED: "true" } : {} });
  return { processor, schedule, calls, state, advance: (seconds) => { now = new Date(+now + seconds * 1000); }, now: clock };
}

for (const [name, { skip, make }] of Object.entries(stores)) {
  test(`${name}: the usage read queues, claims and completes on its own rows`, { skip }, async () => {
    const store = await make(), n = network(store), before = { ...store.stats };
    n.state.readings = [
      { voucherId: "v1", usedBytes: 4.6e9, counterBytes: 4.6e9, devices: [{ mac: MAIN, address: "10.20.0.11", sessionId: "*1", startedAt: iso(+start - 6e5), usedBytes: 4.6e9 }] },
      { voucherId: "v2", usedBytes: 900, counterBytes: 900, devices: [{ mac: OTHER, address: "10.20.0.12", sessionId: "*2", startedAt: iso(+start - 3e5), usedBytes: 900 }] }];
    assert.deepEqual(await n.schedule(), { queued: true });
    assert.deepEqual(await n.schedule(), { queued: false }, "one read at a time");
    await n.processor.run();
    let s = await store.snapshot();
    assert.deepEqual(n.calls, ["readUsage"]);
    assert.equal(store.stats.fullFallbacks, before.fullFallbacks, "none of it needed the whole state");
    assert.equal(store.stats.targeted - before.targeted, 3, "the queueing, the claim and the completion");
    const v1 = s.vouchers.find((v) => v.id === "v1"), v2 = s.vouchers.find((v) => v.id === "v2");
    assert.deepEqual([v1.usedBytes, v1.status, v1.wifiDevices.map((d) => d.mac), v1.lastUsageSyncAt], [4.6e9, "active", [MAIN], start.toISOString()]);
    assert.equal(v1.usageAlerts["90"].status, "pending", "the 90% alert is recorded");
    assert.deepEqual([v2.usedBytes, v2.wifiDevices.map((d) => d.mac)], [900, [OTHER]]);
    assert.equal(s.routerCommands.find((c) => c.id === "router:sync_usage:global").status, "processed");
    assert.deepEqual(s.insightCounters.filter((row) => row.type !== "usage_daily").map((row) => [row.type, row.samples ?? row.checks, row.peak ?? row.reached]).sort(), [["devices_hourly", 1, 2], ["router_hourly", 1, 1]]);
    // The day's network usage row (#621), written by the same targeted read.
    assert.deepEqual(s.insightCounters.filter((row) => row.type === "usage_daily").map((row) => [row.id.startsWith("usage:"), row.bytes > 0, row.homeBytes]), [[true, true, 0]]);

    // The next read passes the quota: the bundle is cut off through the
    // disconnect command already on record, and that command runs on its rows.
    n.advance(60);
    n.state.readings = [{ voucherId: "v1", usedBytes: 5.2e9, counterBytes: 5.2e9, devices: [] }, { voucherId: "v2", usedBytes: 1900, counterBytes: 1900, devices: [] }];
    await n.schedule();
    await n.processor.run();
    s = await store.snapshot();
    assert.deepEqual(n.calls, ["readUsage", "readUsage", "disconnectVoucher:v1"]);
    const cut = s.vouchers.find((v) => v.id === "v1"), disconnects = s.routerCommands.filter((c) => c.id === "router:disconnect_voucher:v1");
    assert.deepEqual([cut.usedBytes, cut.status, cut.routerSyncStatus, cut.usageAlerts["100"].status], [5.2e9, "exhausted", "disconnected", "pending"]);
    assert.deepEqual(disconnects.map((c) => [c.status, c.totalAttempts]), [["processed", 2]], "the command on record ran again; none was added beside it");
    assert.equal(s.insightCounters.find((row) => row.type === "router_hourly").checks, 2);
    assert.equal(store.stats.fullFallbacks, before.fullFallbacks, "still none on the whole state");
    assert.equal(store.stats.targeted - before.targeted, 8, "the second read's three, and the disconnect's claim and completion");
    // What no command loaded is as it was, in order.
    assert.deepEqual(s.events.map((e) => e.id), seed().events.map((e) => e.id));
    assert.deepEqual([s.payments.length, s.auditLogs.length, s.vouchers.map((v) => v.id)], [20, 20, ["v0", "v1", "v2", "v3"]]);
    assert.equal(s.routerCommands.find((c) => c.id === "router:sync_voucher:v0").status, "processed");
  });

  test(`${name}: a purchase's router command runs on its own rows, and two workers never both take it`, { skip }, async () => {
    const store = await make(), n = network(store), before = { ...store.stats };
    await store.transaction((s) => { enqueueRouterCommand(s, { action: "sync_voucher", targetId: "v2" }, n.now); });
    const results = await Promise.all([n.processor.process(), n.processor.process()]);
    assert.deepEqual(n.calls, ["syncVoucher:v2"], "one router call");
    // The other worker finds it taken: after its read (it looks again) or before it (nothing due).
    const outcomes = results.map((r) => (r.processed ? "processed" : r.skipped ? "skipped" : r.idle ? "idle" : "other")).sort();
    assert.ok(["idle,processed", "processed,skipped"].includes(outcomes.join()), outcomes.join());
    const s = await store.snapshot();
    assert.equal(s.vouchers.find((v) => v.id === "v2").routerSyncStatus, "synchronized");
    assert.equal(s.vouchers.find((v) => v.id === "v2").approvalRequired, true, "the approval policy read from the network setup");
    assert.equal(store.stats.fullFallbacks, before.fullFallbacks);
    assert.deepEqual(await n.processor.process(), { idle: true });
    assert.deepEqual(await n.processor.process("router:sync_voucher:v2"), { idle: true }, "asked for by id, a finished command is nothing to do");
  });

  test(`${name}: a failed read keeps the whole state, and its recovery closes the incident`, { skip }, async () => {
    const store = await make(), n = network(store);
    n.state.fail = "connect ECONNREFUSED";
    await n.schedule();
    await n.processor.run();
    let s = await store.snapshot();
    const failed = s.routerCommands.find((c) => c.id === "router:sync_usage:global");
    assert.deepEqual([failed.status, s.operationalIncidents.length, s.operationalIncidents[0].status], ["retry", 1, "open"]);
    assert.equal(s.insightCounters.find((row) => row.type === "router_hourly").reached, 0, "the check that did not reach the router is counted");
    // The retry succeeds: usage is written and the incident resolves, with its audit entry.
    n.state.fail = null;
    n.state.readings = [{ voucherId: "v1", usedBytes: 700, counterBytes: 700, devices: [] }];
    n.advance(45);
    await n.processor.run();
    s = await store.snapshot();
    assert.equal(s.vouchers.find((v) => v.id === "v1").usedBytes, 700);
    assert.deepEqual([s.operationalIncidents[0].status, s.operationalIncidents[0].resolution], ["resolved", "confirmed"]);
    assert.equal(s.auditLogs[0].action, "network.incident.resolved");
    assert.equal(s.auditLogs.length, 22, "opened and resolved, on top of the 20 already there");
    // With the incident closed, later reads are on their own rows again.
    const before = store.stats.fullFallbacks;
    n.advance(60);
    n.state.readings = [{ voucherId: "v1", usedBytes: 800, counterBytes: 800, devices: [] }];
    await n.schedule();
    await n.processor.run();
    assert.equal((await store.snapshot()).vouchers.find((v) => v.id === "v1").usedBytes, 800);
    assert.equal(store.stats.fullFallbacks, before);
  });

  test(`${name}: a saved approval away for 30 minutes still expires, from targeted loads`, { skip }, async () => {
    const store = await make(), n = network(store, { secondaryApprovalExpiry: true }), before = { ...store.stats };
    // A pairing code waiting for the guest, and a remembered sign-in on it.
    await store.transaction((s) => {
      s.wifiPairingRequests.push({ id: "code-1", customerId: "c1", mac: GUEST, status: "awaiting_code", expiresAt: iso(+start + 864e5), codeHash: "x", codeNonce: "y" });
      s.dashboardSessions.push({ id: "d1", customerId: "c1", tokenHash: "t1", expiresAt: iso(+start + 864e5), currentWifi: { mac: GUEST } },
        { id: "d2", customerId: "c2", tokenHash: "t2", expiresAt: iso(+start + 864e5), currentWifi: { mac: GUEST } });
    });
    // Only the main device is online, read after read, a minute apart.
    n.state.readings = [{ voucherId: "v1", usedBytes: 10, counterBytes: 10, devices: [{ mac: MAIN, address: "10.20.0.11", sessionId: "*1", startedAt: iso(+start - 6e5), usedBytes: 10 }] }];
    const guest = async () => (await store.snapshot()).wifiDeviceGrants.find((g) => g.mac === GUEST);
    for (let minute = 0; minute <= 29; minute++) {
      await n.schedule();
      await n.processor.run();
      n.advance(60);
    }
    assert.deepEqual([(await guest()).status, (await guest()).secondaryOffline.durationMs], ["approved", secondaryApprovalGraceMs - 60000]);
    assert.equal(store.stats.fullFallbacks, before.fullFallbacks, "thirty reads, none on the whole state");
    await n.schedule();
    await n.processor.run();
    const s = await store.snapshot(), g = s.wifiDeviceGrants.find((x) => x.mac === GUEST), command = s.routerCommands.find((c) => c.id === g.revocationCommandId);
    assert.deepEqual([g.status, command.kind, command.status, command.result], ["revoked", "wifi_approval_expiry", "processed", "revoked"]);
    assert.ok(g.revocationConfirmedAt, "the router confirmed the cleanup in the same pass");
    // The cleanup is followed by a fresh read of who is online.
    assert.deepEqual(n.calls.slice(-2), [`revokeWifiDevice:${GUEST}`, "readUsage"]);
    assert.equal(s.wifiDeviceGrants.find((x) => x.mac === MAIN).status, "approved", "the main device is exempt");
    assert.equal(s.wifiPairingRequests.find((p) => p.id === "code-1").status, "cancelled");
    assert.equal(s.dashboardSessions.find((a) => a.id === "d1").currentWifi, undefined, "the account's remembered device is forgotten");
    assert.deepEqual(s.dashboardSessions.find((a) => a.id === "d2").currentWifi, { mac: GUEST }, "another account's is not");
    assert.equal(store.stats.fullFallbacks, before.fullFallbacks, "the expiry itself ran on its own rows too");
  });

  test(`${name}: queueing the usage read reads no bundle history while any bundle is active`, { skip }, async () => {
    const store = await make(), seen = [], watched = Object.create(store);
    // What the scheduler's read loaded of the bundles, pass by pass.
    watched.read = async (steps) => { const s = await store.read(steps); seen.push(s.vouchers.map((v) => v.id)); return s; };
    const clock = () => start, expiring = { WIFI_SECONDARY_EXPIRY_ENABLED: "true" };
    // c1 has two saved devices and an ended bundle; with or without saved-approval expiry, only the active bundles are read.
    for (const env of [{}, expiring]) {
      assert.deepEqual(await createUsageSyncScheduler({ store: watched, now: clock, env })(), { queued: env === expiring ? false : true }, "one read is queued, then it is in flight");
    }
    assert.deepEqual(seen, [["v1", "v2"], ["v1", "v2"]], "never v0 or v3, the ended ones");
    // Every bundle ends. Where saved approvals expire they are still watched:
    // the approved devices' customer and that customer's bundles are read, and no one else's.
    await store.transaction((s) => {
      for (const v of s.vouchers) v.status = "expired";
      s.routerCommands.find((c) => c.id === "router:sync_usage:global").status = "processed";
    });
    seen.length = 0;
    assert.deepEqual(await createUsageSyncScheduler({ store: watched, now: clock, env: {} })(), { queued: false }, "nothing to read usage for");
    assert.deepEqual(seen, [[]]);
    const before = store.stats.fullFallbacks;
    assert.deepEqual(await createUsageSyncScheduler({ store: watched, now: clock, env: expiring })(), { queued: true });
    assert.deepEqual(seen.at(-1), ["v0", "v1"], "c1's bundles, in the collection's order; not c2's or c3's");
    assert.equal(store.stats.fullFallbacks, before);
  });

  test(`${name}: rows loaded in several steps keep the collection's order`, { skip }, async () => {
    // This one looks at the targeted rows themselves, so it is not compared with the whole state.
    const store = await make({ verifyTargeted: false });
    // c1's active bundle by id first, then everything c1 owns: the ended bundle comes first, as in the collection.
    const steps = [{ rows: { vouchers: { id: ["v1"] } } }, (s) => ({ rows: { vouchers: { customerId: s.vouchers.map((v) => v.customerId) } } }), { rows: { vouchers: { id: ["v3"] } } }];
    assert.deepEqual((await store.read(steps)).vouchers.map((v) => v.id), ["v0", "v1", "v3"]);
    let seen;
    await store.transaction((s) => { seen = [s.vouchers.map((v) => v.id), s.vouchers.find((v) => v.customerId === "c1").id]; }, { load: steps });
    assert.deepEqual(seen, [["v0", "v1", "v3"], "v0"], "the first match is the one the whole state gives");
  });
}
