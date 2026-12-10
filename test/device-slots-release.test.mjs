// Departed devices release their Personal Unlimited slots (owner, 10 Dec:
// "automatically release devices after router disconnects them so that next
// login, they easily reconnect even if mac address changes"). Server rules
// only: what the router does is checked on site with
// docs/operations/departed-device-release.md. Synthetic devices only.
import test from "node:test";
import assert from "node:assert/strict";
import { blank } from "../lib/api/state.mjs";
import { routerRevision } from "../lib/device-identities.mjs";
import { configureSlotRelease, slotReleaseEnabled, departed, occupiedSlots, registeredSlots, slotRefusal, revokeDeviceGrant, DEPARTED_AFTER_MS } from "../lib/device-slots.mjs";
import { slotRows } from "../lib/admin-records.mjs";
import { approveDevice } from "../lib/wifi-approval.mjs";
import { pairingFixture, guestMac, mainMac } from "./helpers/wifi-pairing-fixture.mjs";

const now = new Date("2026-12-10T10:00:00Z"), ago = (ms) => new Date(+now - ms).toISOString();
const A = "AA:AA:AA:AA:AA:01", B = "AA:AA:AA:AA:AA:02", C = "AA:AA:AA:AA:AA:03";
function state({ slots = 1, readAt = now.toISOString(), online = [] } = {}) {
  const s = blank();
  s.customers.push({ id: "amina", phone: "670000001" });
  s.vouchers.push({ id: "personal", customerId: "amina", status: "active", activatedAt: ago(36e5), expiresAt: new Date(+now + 36e5).toISOString(),
    quotaBytes: null, deviceLimit: slots, deviceSlots: slots, accessType: "personal_unlimited", wifiDevicesAt: readAt, wifiDevices: online.map((mac) => ({ mac })) });
  return s;
}
// Approved ten minutes ago; `seen` is when a reading last listed it.
const grant = (s, mac, seen, extra = {}) => s.wifiDeviceGrants.push({ id: mac, customerId: "amina", mac, voucherId: "personal", status: "approved",
  routerRevision: routerRevision(s), approvedAt: ago(10 * 60000), ...(seen ? { lastSeenAt: seen } : {}), ...extra });
const on = (t) => { configureSlotRelease({ releaseDepartedDevices: true }); t.after(() => configureSlotRelease()); };

test("switched off, a device that left keeps its slot, as before", () => {
  configureSlotRelease();
  const s = state(), v = s.vouchers[0];
  grant(s, A, ago(30 * 60000));
  assert.equal(slotReleaseEnabled(), false);
  assert.equal(departed(v, s.wifiDeviceGrants[0], now), false);
  assert.deepEqual(occupiedSlots(s, v, now), [A]);
  const refused = slotRefusal(s, v, B, 0, now);
  assert.equal(refused.body.code, "DEVICE_SLOTS_FULL");
  assert.match(refused.body.error, /even when that device is offline/);
});

test("a device the router disconnected releases its slot, and a phone with a new address takes it", (t) => {
  on(t);
  const s = state(), v = s.vouchers[0];
  grant(s, A, ago(DEPARTED_AFTER_MS));
  assert.equal(departed(v, s.wifiDeviceGrants[0], now), true);
  assert.deepEqual(occupiedSlots(s, v, now), [], "the slot is free");
  assert.deepEqual(registeredSlots(s, v), [A], "the device stays registered: it was not removed");
  assert.equal(slotRefusal(s, v, B, 0, now), null, "the same phone back with another Wi-Fi address connects");
  assert.equal(slotRefusal(s, v, A, 0, now), null, "and so does the device itself, with its old address");
  assert.equal(s.wifiDeviceGrants[0].status, "approved", "its approval is kept: nothing to clear on the router");
  assert.deepEqual(slotRows(s, v, now), [], "Devices shows the slot free");
});

test("a device online now never releases its slot, however long ago its last departure", (t) => {
  on(t);
  const s = state({ online: [A] }), v = s.vouchers[0];
  grant(s, A, ago(5 * 3600e3));
  assert.deepEqual(occupiedSlots(s, v, now), [A]);
  const refused = slotRefusal(s, v, B, 0, now);
  assert.deepEqual([refused.body.code, refused.refresh], ["DEVICE_SLOTS_FULL", undefined]);
  assert.match(refused.body.error, /in use by a connected device/);
});

test("a device that just left holds its slot until the next reading; the new phone is asked to wait, not to replace it", (t) => {
  on(t);
  const s = state(), v = s.vouchers[0];
  grant(s, A, ago(DEPARTED_AFTER_MS - 1000));
  assert.deepEqual(occupiedSlots(s, v, now), [A]);
  const wait = slotRefusal(s, v, B, 0, now);
  assert.deepEqual([wait.status, wait.body.code, wait.refresh], [409, "DEVICE_REFRESH_REQUIRED", true]);
  assert.match(wait.body.error, /releasing its slot/);
  // Time alone releases nothing: it takes a reading two minutes after it was last seen.
  const later = new Date(+now + 1000);
  assert.equal(slotRefusal(s, v, B, 0, later).body.code, "DEVICE_REFRESH_REQUIRED");
  v.wifiDevicesAt = later.toISOString();
  assert.equal(slotRefusal(s, v, B, 0, later), null);
});

test("an old reading never releases a slot: the server asks for a fresh one first", (t) => {
  on(t);
  const s = state({ readAt: ago(5 * 60000) }), v = s.vouchers[0];
  grant(s, A, ago(60 * 60000));
  assert.deepEqual(occupiedSlots(s, v, now), [A], "a stale reading says nothing about who is online");
  const wait = slotRefusal(s, v, B, 0, now);
  assert.deepEqual([wait.body.code, wait.refresh], ["DEVICE_REFRESH_REQUIRED", true]);
  assert.match(wait.body.error, /Refreshing connected devices/);
  for (const readAt of [null, "not a time", new Date(+now + 60000).toISOString()]) {
    const odd = state({ readAt }); grant(odd, A, ago(60 * 60000));
    assert.deepEqual(occupiedSlots(odd, odd.vouchers[0], now), [A], `reading at ${readAt}`);
  }
});

test("a removal waiting for the router still holds its slot; only approved devices are released by leaving", (t) => {
  on(t);
  const s = state({ slots: 2 }), v = s.vouchers[0];
  grant(s, A, ago(60 * 60000)); grant(s, B, ago(60 * 60000));
  revokeDeviceGrant(s, "amina", s.wifiDeviceGrants[1], now, { kind: "customer", actor: "amina" });
  assert.deepEqual(occupiedSlots(s, v, now), [B], "B's removal is unconfirmed; A left and is released");
  assert.equal(slotRefusal(s, v, C, 0, now), null);
  assert.equal(slotRefusal(s, v, C, 1, now).body.code, "DEVICE_SLOTS_FULL", "a device already connecting counts");
});

test("on a bundle with several slots only the devices that left are released", (t) => {
  on(t);
  const s = state({ slots: 2, online: [A] }), v = s.vouchers[0];
  grant(s, A, ago(60 * 60000)); grant(s, B, ago(15 * 60000));
  assert.deepEqual(occupiedSlots(s, v, now), [A]);
  assert.deepEqual(slotRows(s, v, now).map((row) => row.online), [true]);
  assert.equal(slotRefusal(s, v, C, 0, now), null);
});

test("bundles without slots are untouched", (t) => {
  on(t);
  const s = state(), v = s.vouchers[0];
  delete v.accessType; delete v.deviceSlots;
  grant(s, A, ago(60 * 60000));
  assert.equal(slotRefusal(s, v, B, 0, now), null, "no slot rule: the router's device count decides, as before");
});

// The API, end to end, with the switch read from the API's environment.
const root = "/api/account/device-management/connect";
async function personal(t, env, { lastSeen }) {
  const f = await pairingFixture({ env }); t.after(f.close); t.after(() => configureSlotRelease());
  await f.store.transaction((s) => {
    const v = s.vouchers[0];
    Object.assign(v, { deviceLimit: 1, deviceSlots: 1, accessType: "personal_unlimited", quotaBytes: null, sharing: false, wifiDevices: [], wifiDevicesAt: f.now().toISOString() });
    s.customers[0].wifiFirstConnectedAt = new Date(+f.now() - 36e5).toISOString();
    approveDevice(s, "c1", { mac: mainMac, voucherId: "v1" }, new Date(+f.now() - 36e5), "bootstrap");
    s.wifiDeviceGrants[0].lastSeenAt = new Date(+f.now() - lastSeen).toISOString();
  });
  return f;
}
const connect = (f) => f.call(root, { key: "c".repeat(32), mac: guestMac, address: "10.20.0.30", recover: true, pin: "2468" });

test("API: with WIFI_RELEASE_DEPARTED_DEVICES=true the next sign-in connects a phone whose address changed", async (t) => {
  const f = await personal(t, { WIFI_RELEASE_DEPARTED_DEVICES: "true" }, { lastSeen: 5 * 60000 });
  assert.equal(slotReleaseEnabled(), true);
  const asked = await connect(f);
  assert.equal(asked.status, 202, JSON.stringify(asked.body));
  await f.process();
  const s = await f.store.snapshot();
  assert.equal(s.wifiPairingRequests[0].status, "connected");
  assert.deepEqual(occupiedSlots(s, s.vouchers[0], f.now()), [guestMac], "one device, one slot");
  assert.equal(s.wifiDeviceGrants.find((g) => g.mac === mainMac).status, "approved", "the old address keeps its approval");
});

test("API: while the device that left is still within its two minutes, the new phone is told to wait and a reading is asked for", async (t) => {
  const f = await personal(t, { WIFI_RELEASE_DEPARTED_DEVICES: "true" }, { lastSeen: 30000 });
  const asked = await connect(f);
  assert.deepEqual([asked.status, asked.body.code], [409, "DEVICE_REFRESH_REQUIRED"]);
  const s = await f.store.snapshot();
  assert.ok(s.routerCommands.some((c) => c.action === "sync_usage" && c.status === "queued"), "a fresh router reading is queued");
  assert.equal(s.wifiPairingRequests.length, 0);
});

test("API: without the switch the slot stays with the device that left", async (t) => {
  const f = await personal(t, {}, { lastSeen: 60 * 60000 });
  assert.equal(slotReleaseEnabled(), false);
  assert.equal((await connect(f)).body.code, "DEVICE_SLOTS_FULL");
  for (const value of ["1", "TRUE", "on"]) {
    const g = await personal(t, { WIFI_RELEASE_DEPARTED_DEVICES: value }, { lastSeen: 60 * 60000 });
    assert.equal(slotReleaseEnabled(), false, `"${value}" does not switch it on`);
    assert.equal((await connect(g)).body.code, "DEVICE_SLOTS_FULL");
  }
});
