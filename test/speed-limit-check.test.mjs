// Bundle upload limit not applied on the RB5009 (#326). Router reconciliation
// now reads how each limited bundle's speed queue stands and shows it in
// Admin → Network checks: a missing queue or a wrong limit is re-synced; a
// queue another one shadows, hotspot traffic left to FastTrack, and uploads
// that never pass through the queue are reported for the owner. The router
// itself is checked on site (docs/operations/router-command-queue.md).
import test from "node:test";
import assert from "node:assert/strict";
import { createStore } from "../server.mjs";
import { createRouterReconciler, speedFinding } from "../lib/router-reconciliation.mjs";
import { RouterHotspot } from "../lib/router-hotspot.mjs";

const now = new Date("2030-02-01T12:00:00Z");
// 2 Mbps up, 10 Mbps down, two devices online.
const voucher = (overrides = {}) => ({
  id: "v1", customerId: "c1", code: "NC-ABCD-2345", status: "active", expiresAt: new Date(+now + 36e5).toISOString(),
  quotaBytes: null, usedBytes: 0, deviceLimit: 2, speedSnapshot: { uploadMbps: 2, downloadMbps: 10 },
  wifiDevices: [{ mac: "AA:BB:CC:DD:EE:01", address: "10.20.0.11" }, { mac: "AA:BB:CC:DD:EE:02", address: "10.20.0.12" }], ...overrides,
});
const queue = (overrides = {}) => ({ voucherId: "v1", maxLimit: "2000000/10000000", targets: ["10.20.0.11", "10.20.0.12"],
  uploadBytes: 250000, downloadBytes: 9e6, disabled: false, shadowed: false, ...overrides });
const both = { fasttrack: true, upload: true, download: true };

test("each way the limit can fail is named, the fixable ones with their repair", () => {
  assert.equal(speedFinding(voucher(), { queues: [queue()], fasttrack: both }), null);
  // RouterOS may answer with unit suffixes.
  assert.equal(speedFinding(voucher(), { queues: [queue({ maxLimit: "2M/10M" })], fasttrack: both }), null);
  assert.deepEqual(speedFinding(voucher(), { queues: [], fasttrack: both }), { issue: "speed_queue_missing", action: "sync_speed" });
  // The owner's case: upload following the download speed.
  assert.deepEqual(speedFinding(voucher(), { queues: [queue({ maxLimit: "10000000/10000000" })], fasttrack: both }),
    { issue: "speed_limit_mismatch", action: "sync_speed" });
  assert.deepEqual(speedFinding(voucher(), { queues: [queue({ shadowed: true })], fasttrack: both }), { issue: "speed_queue_shadowed" });
  assert.deepEqual(speedFinding(voucher(), { queues: [queue()], fasttrack: { fasttrack: true, upload: false, download: true } }), { issue: "speed_upload_fasttracked" });
  assert.deepEqual(speedFinding(voucher(), { queues: [queue()], fasttrack: { fasttrack: true, upload: true, download: false } }), { issue: "speed_download_fasttracked" });
  assert.deepEqual(speedFinding(voucher(), { queues: [queue({ uploadBytes: 0 })], fasttrack: both }), { issue: "speed_upload_not_queued" });
  // No FastTrack rule at all: nothing to keep traffic out of.
  assert.equal(speedFinding(voucher(), { queues: [queue()], fasttrack: { fasttrack: false, upload: false, download: false } }), null);
  // Nothing to check without a limit or without a device online.
  assert.equal(speedFinding(voucher({ speedSnapshot: { uploadMbps: null, downloadMbps: null } }), { queues: [], fasttrack: both }), null);
  assert.equal(speedFinding(voucher({ wifiDevices: [] }), { queues: [], fasttrack: both }), null);
  // An unlimited upload never reports a missing upload count.
  assert.equal(speedFinding(voucher({ speedSnapshot: { uploadMbps: null, downloadMbps: 10 } }),
    { queues: [queue({ maxLimit: "0/10000000", uploadBytes: 0 })], fasttrack: both }), null);
});

test("the router reading names each queue's limit, counters, shadowing and the FastTrack exceptions", async () => {
  const router = new RouterHotspot({});
  const rows = {
    "queue/simple": [
      { ".id": "*1", name: "<hotspot-NC-OTHER>", target: "10.20.0.30/32", "max-limit": "0/0", dynamic: "true" },
      { ".id": "*2", name: "ndahi-speed-v1", comment: "ndahi:speed:v1", target: "10.20.0.11/32,10.20.0.12/32", "max-limit": "2000000/10000000", bytes: "0/5000000" },
      { ".id": "*3", name: "whole-hotspot", target: "10.20.0.0/24", "max-limit": "50M/50M" },
      { ".id": "*4", name: "ndahi-speed-v2", comment: "ndahi:speed:v2", target: "10.20.0.40/32", "max-limit": "1M/2M", bytes: "100/200" },
    ],
    "ip/firewall/filter": [
      { chain: "input", action: "accept" },
      { chain: "forward", action: "accept", "connection-state": "established,related", "dst-address": "10.20.0.0/24", comment: "ndahi: no fasttrack for hotspot (download)" },
      { chain: "forward", action: "fasttrack-connection", "connection-state": "established,related" },
      { chain: "forward", action: "accept", "connection-state": "established,related", "src-address": "10.20.0.0/24" },
    ],
  };
  router.request = async (path) => structuredClone(rows[path] || []);
  const speed = await router.readSpeedSetup();
  assert.deepEqual(speed.queues.map((q) => [q.voucherId, q.maxLimit, q.targets, q.uploadBytes, q.downloadBytes, q.shadowed]), [
    ["v1", "2000000/10000000", ["10.20.0.11", "10.20.0.12"], 0, 5000000, false],
    // Below a queue for the whole hotspot network: that one takes its traffic.
    ["v2", "1M/2M", ["10.20.0.40"], 100, 200, true],
  ]);
  // The upload exception sits below the FastTrack rule, so it never applies.
  assert.deepEqual(speed.fasttrack, { fasttrack: true, upload: false, download: true });
  // readState carries it only when asked.
  rows["ip/hotspot/user"] = []; rows["ip/hotspot/user/profile"] = [];
  assert.equal((await router.readState()).speed, undefined);
  assert.equal((await router.readState({ speed: true })).speed.queues.length, 2);
});

test("reconciliation shows speed findings in Network checks and re-syncs a wrong limit, only with limits on", async () => {
  const store = createStore({ persistent: false });
  await store.transaction((s) => { s.vouchers.push(voucher()); });
  const reading = { vouchers: [{ voucherId: "v1", enabled: true, sessionPolicyReady: true, approvalPolicyReady: true }], sessions: [],
    speed: { queues: [queue({ maxLimit: "10000000/10000000" })], fasttrack: both } };
  let asked;
  const router = { readState: async (options) => { asked = options; return structuredClone(reading); } };

  await createRouterReconciler({ store, router, now: () => now })();
  assert.equal(asked, undefined, "limits off: the router isn't asked about queues");
  assert.equal((await store.snapshot()).vouchers[0].networkReconciliation.issue, null);

  const reconcile = createRouterReconciler({ store, router, now: () => now, speedLimits: true });
  await reconcile();
  assert.deepEqual(asked, { speed: true });
  let s = await store.snapshot();
  assert.equal(s.vouchers[0].networkReconciliation.issue, "speed_limit_mismatch");
  assert.equal(s.routerCommands.find((c) => c.id === "router:sync_speed:v1")?.status, "queued");
  assert.ok(s.events.some((e) => e.type === "network.reconciliation_issue" && e.meta.issue === "speed_limit_mismatch"));

  // Once the queue is right, the finding clears; a report-only finding queues nothing.
  reading.speed.queues = [queue({ uploadBytes: 0 })];
  await store.transaction((t) => { t.routerCommands = []; });
  await reconcile();
  s = await store.snapshot();
  assert.equal(s.vouchers[0].networkReconciliation.issue, "speed_upload_not_queued");
  assert.equal(s.routerCommands.length, 0);
  reading.speed.queues = [queue()];
  await reconcile();
  s = await store.snapshot();
  assert.equal(s.vouchers[0].networkReconciliation.issue, null);
  assert.ok(s.events.some((e) => e.type === "network.reconciliation_resolved"));

  // A bundle that isn't right on the router keeps that finding first.
  reading.vouchers = [];
  await reconcile();
  assert.equal((await store.snapshot()).vouchers[0].networkReconciliation.issue, "missing_on_router");
});
