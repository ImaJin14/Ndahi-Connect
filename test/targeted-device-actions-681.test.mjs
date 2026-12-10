// Device actions and their router commands read only their account's rows
// (#681, part of #617): a connection request, the owner's approval, the
// router's connection, a disconnection, a voucher code and saving it (with the
// code typed again on the same device, #767). No rerun
// on the whole state, in memory and on PostgreSQL, and each does what it did.
// The router here answers from a script; what the site router does is tested on site.
import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import { createStore, blank } from "../server.mjs";
import { createPostgresStore } from "../lib/postgres-store.mjs";
import { pairingFixture, guestMac, publicRoot, ownerRoot } from "./helpers/wifi-pairing-fixture.mjs";
import { hashSecret } from "../lib/security.mjs";

const url = process.env.TEST_DATABASE_URL, schema = `ndahi_devices_681_${process.pid}`;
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

async function devices(t, store) {
  const f = await pairingFixture({ store, env: { VOUCHER_CODE_CONNECT: "on" }, router: { async disconnectWifiDevice() { return { confirmed: true, outcome: "disconnected" }; } } });
  t.after(f.close);
  await store.transaction((s) => {
    s.vouchers.push({ id: "slip", code: "NC-KKKK-2222", customerId: null, status: "available", planId: "weekly", deviceLimit: 1, quotaBytes: 5e9, usedBytes: 0 },
      { id: "v-other", customerId: "c2", code: "NC-BBBB-2222", status: "active", planId: "weekly", deviceLimit: 1, expiresAt: new Date(+f.now() + 864e5).toISOString(), quotaBytes: 5e9, usedBytes: 0, routerSyncStatus: "synchronized" });
    // An account with no bundle, signed in on another browser of the slip's device (#767).
    s.customers.push({ id: "c3", phone: "670050003" });
    s.dashboardSessions.push({ id: "third", customerId: "c3", tokenHash: hashSecret("third", "pairing-tests"), csrfToken: "csrf", expiresAt: new Date(+f.now() + 864e5).toISOString() });
    // Other accounts' rows, which no action here may need.
    for (let i = 0; i < 40; i++) {
      s.customers.push({ id: `n${i}`, phone: `6740${String(i).padStart(5, "0")}`, name: "Noise" });
      s.vouchers.push({ id: `vn${i}`, customerId: `n${i}`, code: `NC-NOIS-${1000 + i}`, status: "active", planId: "weekly", deviceLimit: 1, expiresAt: new Date(+f.now() + 864e5).toISOString(), quotaBytes: 5e9, usedBytes: 0 });
      s.wifiDeviceGrants.push({ id: `gn${i}`, customerId: `n${i}`, mac: `02:00:00:00:00:${String(10 + i)}`, status: "approved", routerRevision: "router-1", approvedAt: f.now().toISOString() });
      s.routerCommands.push({ id: `router:noise:${i}`, kind: "router_command", action: "sync_voucher", targetId: `vn${i}`, status: "processed", at: f.now().toISOString() });
    }
  });
  const anyone = { session: "", controller: "" };
  const fallbacks = store.stats.fullFallbacks, targeted = store.stats.targeted;

  // A new device asks with the account's number and bundle code; it reads its own request with its key.
  const asked = await f.request();
  assert.equal(asked.status, 201, JSON.stringify(asked.body));
  const id = asked.body.request.id, key = asked.requestKey;
  assert.equal((await f.call(publicRoot + "/status", { id, key }, anyone)).body.request.status, "pending");
  assert.equal((await f.call(publicRoot + "/status", { id, key: "b".repeat(32) }, anyone)).status, 404, "another key reads nothing");
  // The owner sees it, another account does not, and the owner approves on the main device.
  assert.equal((await f.call(ownerRoot)).body.requests.length, 1);
  assert.equal((await f.call(ownerRoot, undefined, { session: "other", controller: "" })).body.requests.length, 0);
  const issued = await f.call(ownerRoot + "/approve", { id });
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  const redeemed = await f.call(publicRoot + "/redeem", { id, key, approvalCode: issued.body.approvalCode }, anyone);
  assert.equal(redeemed.status, 202, JSON.stringify(redeemed.body)); assert.equal(redeemed.body.request.status, "connecting");
  // The router connects it: the claim and the completion both run on the account's rows.
  await f.process();
  f.advance(2);
  assert.equal((await f.call(publicRoot + "/status", { id, key }, anyone)).body.request.status, "connected");
  let s = await store.snapshot();
  assert.deepEqual(f.calls.map((d) => d.mac), [guestMac]);
  assert.ok(s.vouchers.find((v) => v.id === "v1").wifiDevices.some((d) => d.mac === guestMac));
  assert.equal(s.wifiDeviceGrants.find((g) => g.mac === guestMac).customerId, "c1");
  assert.equal(s.wifiDeviceGrants.at(-1).mac, guestMac, "a saved device goes last");
  assert.equal(s.wifiPairingRequests.length, 1);
  // The Devices page, then the owner disconnects that device with their PIN.
  assert.equal((await f.call("/api/account/device-management")).status, 200);
  const device = s.vouchers.find((v) => v.id === "v1").wifiDevices.find((d) => d.mac === guestMac);
  const off = await f.call("/api/account/device-management/disconnect", { mac: device.mac, sessionId: device.sessionId, startedAt: device.startedAt, pin: "2468" });
  assert.equal(off.status, 202, JSON.stringify(off.body));
  await f.process(off.body.operation.id);
  s = await store.snapshot();
  assert.equal(s.vouchers.find((v) => v.id === "v1").wifiDevices.some((d) => d.mac === guestMac), false);
  // A voucher code alone connects another device, with no account; then it is saved to an account.
  const slip = { code: "NC-KKKK-2222", mac: "AA:BB:CC:DD:EE:21", address: "10.20.0.41", key: "c1".repeat(16) };
  assert.equal((await f.call(publicRoot + "/voucher", { ...slip, code: "NC-ZZZZ-0000" }, anyone)).status, 401);
  assert.equal((await f.call(publicRoot + "/voucher", slip, anyone)).status, 202);
  await store.transaction((state) => { const v = state.vouchers.find((x) => x.id === "slip"); v.routerSyncStatus = "synchronized"; v.wifiDevices = []; v.wifiDevicesAt = f.now().toISOString(); });
  const queued = await f.call(publicRoot + "/voucher", slip, anyone);
  assert.equal(queued.body.request?.status, "connecting", JSON.stringify(queued.body));
  await f.process(queued.body.request.commandId ?? (await store.snapshot()).wifiPairingRequests.at(-1).commandId);
  assert.equal((await store.snapshot()).wifiPairingRequests.at(-1).status, "connected");
  // Saved from another browser on that device: the code typed again, no key (#767).
  const saved = await f.call("/api/account/device-management/voucher-save", { key: "d4".repeat(16), code: slip.code, mac: slip.mac, address: slip.address }, { session: "third" });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  s = await store.snapshot();
  assert.equal(s.vouchers.find((v) => v.id === "slip").customerId, "c3");
  assert.equal(s.wifiDeviceGrants.find((g) => g.mac === slip.mac).customerId, "c3");

  assert.equal(store.stats.fullFallbacks, fallbacks, "no rerun on the whole state");
  assert.ok(store.stats.targeted - targeted >= 12, "the actions ran on targeted loads");

  // Nobody else's rows moved.
  s = await store.snapshot();
  assert.equal(s.customers.filter((c) => /^n\d+$/.test(c.id)).length, 40);
  assert.equal(s.vouchers.filter((v) => /^vn/.test(v.id)).every((v) => v.status === "active" && !v.wifiDevices), true);
  assert.equal(s.wifiDeviceGrants.filter((g) => /^gn/.test(g.id)).length, 40);
  assert.equal(s.routerCommands.filter((c) => /^router:noise:/.test(c.id)).every((c) => c.status === "processed"), true);
  assert.equal(s.vouchers.find((v) => v.id === "v-other").status, "active");
}

test("in memory: device actions run on their account's rows", async (t) => {
  await devices(t, createStore({ persistent: false, verifyTargeted: false }));
});
test("on PostgreSQL: the same", { skip: url ? false : "TEST_DATABASE_URL is not set" }, async (t) => {
  await devices(t, createPostgresStore({ pool, initialState: blank }));
});
