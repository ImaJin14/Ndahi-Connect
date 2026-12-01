// Personal Unlimited slots at every door (#595). On 29 Nov a 1-device bundle
// ended up with two devices holding its slot: the one-device "switch" path
// disconnected the first device but kept its approval, then approved the
// second, and never asked `slotRefusal`. Each path that gives a device a slot
// is checked here: the switch, the owner's own connection with the first
// device offline, the queued connection when its turn comes, and choosing a
// main device. Synthetic devices and addresses only.
import test from "node:test";
import assert from "node:assert/strict";
import { pairingFixture, guestMac, mainMac } from "./helpers/wifi-pairing-fixture.mjs";
import { approveDevice } from "../lib/wifi-approval.mjs";
import { occupiedSlots, noteSlotsExceeded } from "../lib/device-slots.mjs";
import { connectionAdmission } from "../lib/wifi-connection-admission.mjs";

const root = "/api/account/device-management/connect";
const input = (key = "a", mac = guestMac) => ({ key: key.repeat(32), mac, address: mac === guestMac ? "10.20.0.30" : "10.20.0.40" });
// A running Personal Unlimited bundle with `slots` slots; the first device holds one and is online.
async function fixture(t, { slots = 1, online = true } = {}) {
  const disconnected = [], f = await pairingFixture({ router: { async disconnectWifiDevice(d) { disconnected.push(d); return { confirmed: true, outcome: "disconnected" }; } } });
  t.after(f.close);
  await f.store.transaction((s) => {
    const v = s.vouchers[0];
    Object.assign(v, { deviceLimit: slots, deviceSlots: slots, accessType: "personal_unlimited", quotaBytes: null, sharing: false });
    v.wifiDevices.length = 1;
    if (!online) v.wifiDevices = [];
    s.customers[0].wifiFirstConnectedAt = f.now().toISOString();
    approveDevice(s, "c1", { mac: mainMac, voucherId: "v1" }, f.now(), "bootstrap");
  });
  return { ...f, disconnected };
}
const holders = async (f) => { const s = await f.store.snapshot(); return occupiedSlots(s, s.vouchers[0]); };

test("the one-device switch can't put a second device on a 1-device Personal Unlimited bundle", async (t) => {
  const f = await fixture(t);
  // The first device is online: before the fix this answered SINGLE_DEVICE_SLOT_OCCUPIED and offered the switch.
  const asked = await f.call(root, input());
  assert.deepEqual([asked.status, asked.body.code, asked.body.slots], [409, "DEVICE_SLOTS_FULL", 1]);
  assert.equal(asked.body.replacement, undefined, "no switch is offered: the customer replaces the device");
  // Asking for the switch outright, with the session's details and the PIN, is refused the same way.
  const session = (await f.store.snapshot()).vouchers[0].wifiDevices[0];
  const forced = await f.call(root, { ...input(), replace: true, replacement: { mac: session.mac, sessionId: session.sessionId, startedAt: session.startedAt }, pin: "2468" });
  assert.equal(forced.body.code, "DEVICE_SLOTS_FULL");
  const s = await f.store.snapshot();
  assert.equal(s.wifiPairingRequests.length, 0);
  assert.equal(s.routerCommands.filter((c) => ["connect_wifi_device", "disconnect_wifi_device"].includes(c.action)).length, 0);
  assert.equal(f.disconnected.length, 0);
  assert.deepEqual(await holders(f), [mainMac]);
});

test("with the registered device offline, the owner's own connection of another device is refused too", async (t) => {
  const f = await fixture(t, { online: false });
  const asked = await f.call(root, { ...input(), recover: true, pin: "2468" });
  assert.equal(asked.body.code, "DEVICE_SLOTS_FULL");
  assert.deepEqual(await holders(f), [mainMac]);
  // The registered device itself reconnects.
  const again = await f.call(root, input("b", mainMac));
  assert.equal(again.status, 202);
});

test("a bundle of the earlier catalogue keeps its one-device switch", async (t) => {
  const f = await fixture(t);
  await f.store.transaction((s) => { delete s.vouchers[0].accessType; delete s.vouchers[0].deviceSlots; s.vouchers[0].quotaBytes = 1e9; });
  assert.equal((await f.call(root, input())).body.code, "SINGLE_DEVICE_SLOT_OCCUPIED");
});

test("a queued connection is refused when its turn comes if the slots filled meanwhile", async (t) => {
  const f = await fixture(t, { slots: 2 });
  const s = await f.store.snapshot(), v = s.vouchers[0];
  const p = { id: "p1", customerId: "c1", voucherId: "v1", mac: guestMac, status: "connecting" };
  assert.equal(connectionAdmission(s, p, v, f.now()), null, "one slot free: the device may connect");
  // Another device took the last slot (offline, so the online count alone would let this one in).
  approveDevice(s, "c1", { mac: "AA:BB:CC:DD:EE:09", voucherId: "v1" }, f.now(), "main_approval");
  assert.equal(connectionAdmission(s, p, v, f.now())?.code, "DEVICE_SLOTS_FULL");
  assert.equal(connectionAdmission(s, { ...p, mac: mainMac }, v, f.now()), null, "a device that holds a slot still reconnects");
});

test("choosing a main device doesn't give a slot to a device over the limit", async (t) => {
  const f = await fixture(t, { slots: 2 });
  await f.store.transaction((s) => {
    const v = s.vouchers[0], at = f.now().toISOString();
    approveDevice(s, "c1", { mac: "AA:BB:CC:DD:EE:09", voucherId: "v1" }, f.now(), "main_approval");
    // A third device shows in the router's reading without holding a slot.
    v.wifiDevices.push({ mac: guestMac, name: "laptop", address: "10.20.0.30", sessionId: "*9", startedAt: at });
    v.wifiDevicesAt = at;
  });
  const chosen = await f.call("/api/account/device-management/main", { mac: guestMac, pin: "2468" });
  assert.deepEqual([chosen.status, chosen.body.code], [409, "DEVICE_SLOTS_FULL"]);
  assert.deepEqual((await holders(f)).sort(), [mainMac, "AA:BB:CC:DD:EE:09"].sort());
});

test("every page gets the same count: devices holding a slot, online or not", async (t) => {
  const f = await fixture(t, { slots: 2 });
  await f.store.transaction((s) => { approveDevice(s, "c1", { mac: "AA:BB:CC:DD:EE:09", voucherId: "v1" }, f.now(), "main_approval"); });
  // One device online, two holding slots.
  const list = (await f.call("/api/account/wifi-devices")).body, management = (await f.call("/api/account/device-management")).body;
  assert.equal(list.devices.length, 1);
  assert.equal(list.slotsUsed, 2, "the Devices and Internet count");
  assert.equal(management.slots.rows.length, 2, "the slots view");
  assert.equal(management.slots.total, 2);
});

test("a bundle already over its slots is noted for staff once, and nothing is removed", async (t) => {
  const f = await fixture(t);
  await f.store.transaction((s) => {
    // As left by the 29 Nov fault: two approvals on a one-slot bundle.
    approveDevice(s, "c1", { mac: guestMac, voucherId: "v1" }, f.now(), "single_switch");
    assert.equal(noteSlotsExceeded(s, s.vouchers[0], f.now()), true);
    assert.equal(noteSlotsExceeded(s, s.vouchers[0], f.now()), false, "once per bundle and count");
  });
  const s = await f.store.snapshot(), notes = s.auditLogs.filter((a) => a.action === "voucher.device_slots_exceeded");
  assert.equal(notes.length, 1);
  assert.deepEqual([notes[0].meta.voucherId, notes[0].meta.customerId, notes[0].meta.slots, notes[0].meta.holding], ["v1", "c1", 1, 2]);
  assert.equal(JSON.stringify(notes[0]).includes(guestMac), false, "no Wi-Fi address in the note");
  assert.equal(occupiedSlots(s, s.vouchers[0]).length, 2, "nothing is removed automatically");
});
