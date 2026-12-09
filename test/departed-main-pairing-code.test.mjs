// The main device is released like any other, and a pairing code adds a
// device by itself while the bundle has a free slot (owner, 10 Dec: "release
// even it ... and let user use pairing code to add more than one device when
// the bundle still has open slots"). Server rules only, behind
// WIFI_RELEASE_DEPARTED_DEVICES; the router's part is checked on site with
// docs/operations/departed-device-release.md. Synthetic devices only.
import test from "node:test";
import assert from "node:assert/strict";
import { configureSlotRelease, departedMain, occupiedSlots } from "../lib/device-slots.mjs";
import { isMainDevice, isRegisteredMainDevice, mainDeviceView, mainRegistrationValid } from "../lib/device-identities.mjs";
import { approveDevice } from "../lib/wifi-approval.mjs";
import { connectAuthorization } from "../lib/wifi-pairing.mjs";
import { pairingFixture, publicRoot, ownerRoot, mainMac, guestMac } from "./helpers/wifi-pairing-fixture.mjs";

const secondMac = "AA:BB:CC:DD:EE:02", devicesRoot = "/api/account/device-management", on = { WIFI_RELEASE_DEPARTED_DEVICES: "true" };
// A running Personal Unlimited bundle with `slots` slots. The main device and a
// second one are approved; `online` lists the devices in a reading taken now,
// and the others were last seen ten minutes ago.
async function personal(t, { env = on, slots = 3, online = [secondMac] } = {}) {
  const f = await pairingFixture({ env }); t.after(f.close); t.after(() => configureSlotRelease());
  await f.store.transaction((s) => {
    const v = s.vouchers[0], now = f.now();
    Object.assign(v, { deviceLimit: slots, deviceSlots: slots, accessType: "personal_unlimited", quotaBytes: null, sharing: false,
      wifiDevicesAt: now.toISOString(), wifiDevices: v.wifiDevices.filter((d) => online.includes(d.mac)) });
    s.customers[0].wifiFirstConnectedAt = new Date(+now - 36e5).toISOString();
    for (const mac of [mainMac, secondMac]) {
      approveDevice(s, "c1", { mac, voucherId: "v1" }, new Date(+now - 36e5), mac === mainMac ? "bootstrap" : "main_approval");
      if (!online.includes(mac)) s.wifiDeviceGrants.find((g) => g.mac === mac).lastSeenAt = new Date(+now - 10 * 60000).toISOString();
    }
  });
  return f;
}
const ask = (f, code, overrides = {}) => f.call(publicRoot + "/request", { pairingCode: code, key: "b".repeat(32), mac: guestMac, address: "10.20.0.30", ...overrides }, { session: "", controller: "" });
const issue = async (f, session = "main") => { const issued = await f.call(ownerRoot + "/code", {}, { session }); assert.equal(issued.status, 201, JSON.stringify(issued.body)); return issued.body.code; };

test("a main device the router disconnected loses its role until it is back online with the same address", async (t) => {
  const f = await personal(t);
  let s = await f.store.snapshot(), c = s.customers[0];
  assert.equal(departedMain(s, c, f.now()), true);
  assert.equal(isRegisteredMainDevice(s, c, mainMac), true, "its registration stays, so approval expiry keeps exempting it");
  assert.equal(isMainDevice(s, c, mainMac, f.now()), false);
  assert.equal(mainDeviceView(s, c, f.now()), null);
  assert.equal(mainRegistrationValid(s, c, "pairing-tests", "", f.now()), false);
  assert.deepEqual(occupiedSlots(s, s.vouchers[0], f.now()), [secondMac], "its slot is free");
  let devices = await f.call(devicesRoot);
  assert.equal(devices.status, 200, JSON.stringify(devices.body));
  assert.deepEqual([devices.body.isMainController, devices.body.setupRequired, devices.body.mainDevice], [false, true, null], "the browser that set it up can't approve meanwhile");
  assert.equal(devices.body.approvedDevices.find((d) => d.mac === mainMac)?.main, false);
  const list = await f.call(ownerRoot);
  assert.deepEqual([list.body.isMainController, list.body.mainRequired], [false, true]);

  await f.store.transaction((s) => { const v = s.vouchers[0];
    v.wifiDevices.push({ mac: mainMac, name: "imajin", address: "10.20.0.1", sessionId: "*1", startedAt: f.now().toISOString(), usedBytes: 0 });
    v.wifiDevicesAt = f.now().toISOString(); });
  s = await f.store.snapshot(); c = s.customers[0];
  assert.equal(departedMain(s, c, f.now()), false);
  assert.equal(isMainDevice(s, c, mainMac, f.now()), true);
  devices = await f.call(devicesRoot);
  assert.deepEqual([devices.body.isMainController, devices.body.setupRequired, devices.body.mainDevice?.mac], [true, false, mainMac], "back online, it is the main device again");
});

test("switched off, a main device that left keeps its role, as before", async (t) => {
  const f = await personal(t, { env: {} });
  const s = await f.store.snapshot(), c = s.customers[0];
  assert.equal(departedMain(s, c, f.now()), false);
  assert.equal(isMainDevice(s, c, mainMac, f.now()), true);
  const devices = await f.call(devicesRoot);
  assert.deepEqual([devices.body.isMainController, devices.body.setupRequired], [true, false]);
});

test("a pairing code connects the new device by itself while the bundle has a free slot", async (t) => {
  const f = await personal(t, { online: [mainMac, secondMac] });
  const code = await issue(f);
  let s = await f.store.snapshot();
  assert.equal(s.customers[0].pairingCode.sessionId, "main", "the code remembers the session that showed it");
  const r = await ask(f, code);
  assert.equal(r.status, 202, JSON.stringify(r.body));
  assert.equal(r.body.request.status, "connecting");
  assert.equal(r.body.request.comparisonCode, undefined, "nobody compares a reference: nobody approves it");
  s = await f.store.snapshot();
  const p = s.wifiPairingRequests[0];
  assert.deepEqual([p.kind, p.viaPairingCode, p.ownerSessionId, p.referenceHash], ["pairing_code", true, "main", undefined]);
  assert.equal(s.customers[0].pairingCode, undefined, "used once");
  assert.ok(s.securityEvents.some((e) => e.type === "wifi_pairing.code_connected" && e.meta.requestId === p.id));
  await f.process();
  s = await f.store.snapshot();
  assert.equal(s.wifiPairingRequests[0].status, "connected");
  assert.equal(s.wifiDeviceGrants.find((g) => g.mac === guestMac)?.status, "approved");
  assert.deepEqual(f.calls.map((d) => d.mac), [guestMac]);
  assert.deepEqual(occupiedSlots(s, s.vouchers[0], f.now()).sort(), [mainMac, secondMac, guestMac].sort(), "three devices, three slots");
});

test("while the main device is away, a code from any signed-in session of the account adds a device", async (t) => {
  const f = await personal(t);
  const code = await issue(f, "secondary");
  const r = await ask(f, code);
  assert.equal(r.status, 202, JSON.stringify(r.body));
  await f.process();
  const s = await f.store.snapshot();
  assert.equal(s.wifiPairingRequests[0].status, "connected");
  assert.deepEqual(occupiedSlots(s, s.vouchers[0], f.now()).sort(), [secondMac, guestMac].sort(), "the main device's slot went to the new device");
});

test("with every slot in use the code is refused but kept, and works once a device leaves", async (t) => {
  const f = await personal(t, { slots: 2, online: [mainMac, secondMac] });
  const code = await issue(f);
  const full = await ask(f, code);
  assert.deepEqual([full.status, full.body.code], [409, "DEVICE_SLOTS_FULL"], JSON.stringify(full.body));
  let s = await f.store.snapshot();
  assert.equal(s.wifiPairingRequests.length, 0);
  assert.ok(s.customers[0].pairingCode, "the code still works for another try");
  await f.store.transaction((s) => { const v = s.vouchers[0];
    v.wifiDevices = v.wifiDevices.filter((d) => d.mac !== secondMac); v.wifiDevicesAt = f.now().toISOString();
    s.wifiDeviceGrants.find((g) => g.mac === secondMac).lastSeenAt = new Date(+f.now() - 10 * 60000).toISOString(); });
  const r = await ask(f, code);
  assert.equal(r.status, 202, JSON.stringify(r.body));
  s = await f.store.snapshot();
  assert.equal(s.customers[0].pairingCode, undefined);
});

test("the code still asks the main device to approve when the switch is off, the bundle isn't Personal Unlimited, or the code is older than this change", async (t) => {
  const off = await personal(t, { env: {}, online: [mainMac, secondMac] });
  const offRequest = await ask(off, await issue(off));
  assert.deepEqual([offRequest.status, offRequest.body.request?.status], [201, "awaiting_confirmation"], JSON.stringify(offRequest.body));

  const shared = await pairingFixture({ env: on }); t.after(shared.close); t.after(() => configureSlotRelease());
  const sharedRequest = await ask(shared, await issue(shared));
  assert.deepEqual([sharedRequest.status, sharedRequest.body.request?.status], [201, "awaiting_confirmation"], "a shared data bundle: approval as before");

  const old = await personal(t, { online: [mainMac, secondMac] });
  const code = await issue(old);
  await old.store.transaction((s) => { delete s.customers[0].pairingCode.sessionId; delete s.customers[0].pairingCode.pinVersion; });
  const oldRequest = await ask(old, code);
  assert.deepEqual([oldRequest.status, oldRequest.body.request?.status], [201, "awaiting_confirmation"], "issued before this change: nobody signed for it");
});

test("the router worker connects it only while the session that showed the code, the PIN and the switch still hold", async (t) => {
  const f = await personal(t, { online: [mainMac, secondMac] });
  assert.equal((await ask(f, await issue(f))).status, 202);
  const s = await f.store.snapshot(), p = s.wifiPairingRequests[0], command = { id: p.commandId, targetId: p.id };
  assert.equal(connectAuthorization(s, command, f.now(), "pairing-tests").code, undefined, "as issued, it connects");
  const pinChanged = structuredClone(s); pinChanged.customers[0].pinHash = "changed";
  assert.equal(connectAuthorization(pinChanged, command, f.now(), "pairing-tests").code, "PAIRING_REVOKED", "the PIN changed");
  const signedOut = structuredClone(s); signedOut.dashboardSessions = signedOut.dashboardSessions.filter((a) => a.id !== "main");
  assert.equal(connectAuthorization(signedOut, command, f.now(), "pairing-tests").code, "PAIRING_REVOKED", "the session that showed the code signed out");
  configureSlotRelease();
  assert.equal(connectAuthorization(s, command, f.now(), "pairing-tests").code, "PAIRING_REVOKED", "the switch went off");
});
