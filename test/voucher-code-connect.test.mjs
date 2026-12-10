// A voucher code alone connects the device, then Save to my account (#684).
// Server rules only, on an isolated store with canned router answers: what the
// site router does with a connection is the owner's on-site test
// (docs/operations/voucher-code-connect.md).
import test from "node:test";
import assert from "node:assert/strict";
import { pairingFixture } from "./helpers/wifi-pairing-fixture.mjs";
import { VOUCHER_CONNECT_LIMITS } from "../lib/voucher-code-connect.mjs";

const path = "/api/wifi/pairing/voucher", savePath = "/api/account/device-management/voucher-save";
const CODE = "NC-KKKK-2222", deviceA = "AA:BB:CC:DD:EE:21", deviceB = "AA:BB:CC:DD:EE:22", keyA = "a1".repeat(16), keyB = "b2".repeat(16);
async function fixture(t, { on = true, env = {}, router } = {}) {
  const f = await pairingFixture({ env: { ...(on ? { VOUCHER_CODE_CONNECT: "on" } : {}), ...env }, ...(router ? { router } : {}) });
  t.after(f.close);
  await f.store.transaction((s) => {
    const stock = (id, code, extra = {}) => ({ id, code, customerId: null, status: "available", planId: "weekly", deviceLimit: 1, quotaBytes: 5e9, usedBytes: 0, resale: true, generatedByAdmin: true,
      createdAt: f.now().toISOString(), activatedAt: null, expiresAt: null, ...extra });
    s.vouchers.push(stock("slip", CODE), stock("slip2", "NC-MMMM-3333"),
      // A gift waits for its number (#254): the code alone never claims it.
      stock("gift", "NC-GGGG-4444", { resale: false, reservation: { phone: "670050009", at: f.now().toISOString(), expiresAt: new Date(+f.now() + 864e5).toISOString() } }));
  });
  const send = (input, options) => f.call(path, { code: CODE, mac: deviceA, address: "10.20.0.41", key: keyA, ...input }, { session: "", controller: "", ...options });
  // The router job that prepares the bundle, as the worker would after it is queued.
  const prepared = (id = "slip") => f.store.transaction((s) => { const v = s.vouchers.find((x) => x.id === id); v.routerSyncStatus = "synchronized"; v.wifiDevices = []; v.wifiDevicesAt = f.now().toISOString(); });
  return { ...f, send, prepared };
}

test("off unless the switch is on: the code path answers that sign-in is needed, and starts nothing", async (t) => {
  const f = await fixture(t, { on: false });
  const result = await f.send();
  assert.equal(result.status, 404); assert.equal(result.body.code, "VOUCHER_CONNECT_OFF");
  assert.equal((await f.store.snapshot()).vouchers.find((v) => v.id === "slip").status, "available");
});

test("a valid code starts the bundle for this device with no account, then the device is connected", async (t) => {
  const f = await fixture(t);
  const first = await f.send({ code: "nc kkkk 2222" });
  assert.equal(first.status, 202); assert.equal(first.body.preparing, true);
  assert.equal(first.body.voucher.code, CODE);
  let s = await f.store.snapshot();
  const v = s.vouchers.find((x) => x.id === "slip"), holder = s.customers.find((c) => c.id === v.customerId);
  assert.equal(v.status, "active"); assert.equal(Date.parse(v.expiresAt) - Date.parse(v.activatedAt), 168 * 36e5, "the plan's validity, from now");
  assert.equal(holder.phone, null); assert.equal(holder.pinHash, undefined); assert.equal(holder.voucherHolder.mac, deviceA);
  assert.notEqual(holder.voucherHolder.keyHash, keyA, "the key is kept hashed");
  assert.ok(s.routerCommands.some((c) => c.action === "sync_voucher" && c.targetId === "slip"), "the bundle is prepared on the router first");
  assert.ok(s.auditLogs.some((a) => (a.action || a.type) === "voucher.code_activated"));
  // The same request again while the router prepares it: still preparing, nothing started twice.
  assert.equal((await f.send()).body.preparing, true);
  assert.equal((await f.store.snapshot()).customers.filter((c) => c.voucherHolder).length, 1);
  await f.prepared();
  const queued = await f.send();
  assert.equal(queued.status, 202); assert.equal(queued.body.request.status, "connecting");
  s = await f.store.snapshot();
  const p = s.wifiPairingRequests.find((x) => x.kind === "voucher_code");
  assert.equal(p.mac, deviceA); assert.equal(p.customerId, holder.id);
  await f.process(p.commandId);
  s = await f.store.snapshot();
  assert.equal(s.wifiPairingRequests.find((x) => x.id === p.id).status, "connected");
  assert.deepEqual(f.calls.map((d) => d.mac), [deviceA], "the router was asked to admit this device only");
  assert.equal(s.wifiDeviceGrants.find((g) => g.mac === deviceA).customerId, holder.id);
  // The device reads its request with its own key.
  const status = await f.call("/api/wifi/pairing/status", { id: p.id, key: keyA }, { session: "", controller: "" });
  assert.equal(status.body.request.status, "connected");
  // Entering the code again while online starts nothing new; once the device has dropped off, it is connected again.
  assert.equal((await f.send()).body.request.id, p.id);
  await f.store.transaction((state) => { const slip = state.vouchers.find((x) => x.id === "slip"); slip.wifiDevices = []; slip.wifiDevicesAt = f.now().toISOString(); });
  const again = await f.send();
  assert.equal(again.status, 202); assert.notEqual(again.body.request.id, p.id); assert.equal(again.body.request.status, "connecting");
  assert.equal((await f.store.snapshot()).customers.filter((c) => c.voucherHolder).length, 1);
});

test("each code works once: another device, even with the first browser's key, gets the same refusal as a wrong code", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.send()).status, 202);
  await f.prepared();
  const wrong = await f.send({ code: "NC-ZZZZ-9999", mac: deviceB, address: "10.20.0.42", key: keyB });
  const other = await f.send({ mac: deviceB, address: "10.20.0.42", key: keyB });
  const stolenKey = await f.send({ mac: deviceB, address: "10.20.0.42", key: keyA });
  for (const result of [wrong, other, stolenKey]) { assert.equal(result.status, 401); assert.deepEqual(result.body, wrong.body, "nothing tells a used code from one that never existed"); }
  // The same device in another browser (another key) is that device's own code (#767): it is not a guess.
  const newKey = await f.send({ key: keyB });
  assert.equal(newKey.status, 202); assert.equal(newKey.body.request.macSuffix, deviceA.slice(-5)); assert.equal(newKey.body.voucher.code, CODE);
  // A gift's code, and a code already in an account, read the same.
  assert.deepEqual((await f.send({ code: "NC-GGGG-4444", mac: deviceB, address: "10.20.0.42", key: keyB })).body, wrong.body);
  assert.deepEqual((await f.send({ code: "NC-AAAA-1111", mac: deviceB, address: "10.20.0.42", key: keyB })).body, wrong.body);
  const s = await f.store.snapshot();
  assert.equal(s.vouchers.find((v) => v.id === "gift").status, "available"); assert.equal(s.vouchers.find((v) => v.id === "gift").customerId, null);
  assert.equal(s.customers.filter((c) => c.voucherHolder).length, 1);
  assert.equal(s.wifiPairingRequests.filter((p) => p.kind === "voucher_code" && p.mac === deviceB).length, 0);
});

test("guesses are limited per device, per address and overall", async (t) => {
  const f = await fixture(t);
  const guess = (n, extra = {}, options) => f.send({ code: `NC-QQQQ-${String(1000 + n)}`, mac: deviceB, address: "10.20.0.42", key: keyB, ...extra }, options);
  for (let n = 0; n < VOUCHER_CONNECT_LIMITS.device; n++) assert.equal((await guess(n)).status, 401);
  const locked = await guess(99);
  assert.equal(locked.status, 429); assert.equal(locked.body.code, "VOUCHER_CODE_LOCKED");
  assert.equal((await f.send({ mac: deviceB, address: "10.20.0.42", key: keyB })).status, 429, "a right code waits out the lock too");
  // Another device is not locked by the first one's guesses.
  assert.equal((await f.send()).status, 202);
  // The address and overall limits count every device, so changing the MAC does not reset them.
  await f.store.transaction((s) => { for (let n = 0; n < VOUCHER_CONNECT_LIMITS.address; n++) s.rateLimitEvents.push({ id: "w" + n, scope: "voucher_connect", ip: "203.0.113.10", mac: `AA:BB:CC:00:${String(10 + (n % 80))}:01`, at: f.now().toISOString() }); });
  assert.equal((await f.send({ code: "NC-MMMM-3333", mac: "AA:BB:CC:DD:EE:23", address: "10.20.0.43", key: "c3".repeat(16) })).status, 429);
  f.advance(16 * 60);
  await f.prepared();
  assert.notEqual((await f.send({ code: "NC-MMMM-3333", mac: "AA:BB:CC:DD:EE:23", address: "10.20.0.43", key: "c3".repeat(16) })).status, 429, "the limits lift after 15 minutes");
});

test("off NDAHI Wi-Fi, or when the router does not confirm the device, nothing starts", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.send({}, { address: "198.51.100.7" })).status, 403);
  assert.equal((await f.send({ key: "short" })).status, 400);
  const g = await pairingFixture({ env: { VOUCHER_CODE_CONNECT: "on" }, router: { async readGuestDevice() { return { mac: deviceB, address: "10.20.0.41", hostId: "*x", server: "ndahi-hotspot" }; } } });
  t.after(g.close);
  await g.store.transaction((s) => s.vouchers.push({ id: "slip", code: CODE, customerId: null, status: "available", planId: "weekly", deviceLimit: 1, quotaBytes: 5e9, usedBytes: 0 }));
  const result = await g.call(path, { code: CODE, mac: deviceA, address: "10.20.0.41", key: keyA }, { session: "", controller: "" });
  assert.equal(result.status, 503, "a MAC the router does not see at that address is not admitted");
  for (const store of [f.store, g.store]) assert.equal((await store.snapshot()).vouchers.find((v) => v.id === "slip").status, "available");
});

test("Save to my account moves the voucher and its device to the account, once, and only with this device's key", async (t) => {
  const f = await fixture(t);
  await f.send(); await f.prepared();
  const queued = await f.send(); await f.process(queued.body.request.commandId);
  // c2 has no bundle running; c1 has one.
  assert.equal((await f.call(savePath, { key: keyB }, { session: "other" })).status, 404, "another browser's key saves nothing");
  assert.equal((await f.call(savePath, { key: keyA }, { session: "" })).status, 401);
  const busy = await f.call(savePath, { key: keyA }, { session: "main" });
  assert.equal(busy.status, 409); assert.equal(busy.body.code, "ACTIVE_BUNDLE_EXISTS");
  assert.equal((await f.store.snapshot()).customers.filter((c) => c.voucherHolder).length, 1, "the voucher stays on the device");
  const saved = await f.call(savePath, { key: keyA }, { session: "other" });
  assert.equal(saved.status, 200); assert.deepEqual(saved.body.voucherIds, ["slip"]);
  const s = await f.store.snapshot();
  assert.equal(s.vouchers.find((v) => v.id === "slip").customerId, "c2");
  assert.equal(s.customers.some((c) => c.voucherHolder), false, "the holder is gone");
  const grant = s.wifiDeviceGrants.find((g) => g.mac === deviceA);
  assert.equal(grant.customerId, "c2");
  assert.ok(s.auditLogs.some((a) => (a.action || a.type) === "voucher.saved_to_account"));
  assert.equal((await f.call(savePath, { key: keyA }, { session: "other" })).status, 404, "saved once");
  assert.equal((await f.send()).status, 401, "the code no longer connects anyone by itself");
});

// #767: the code typed again on the same device is the second proof for Save
// to my account, for a browser that never held the first one's key (the
// sign-in window closed, the phone's browser app). Synthetic, locally
// administered addresses only.
const phone = "02:00:00:00:67:01", otherPhone = "02:00:00:00:67:02", here = "10.20.0.67", there = "10.20.0.68";
// The slip started and connected on `phone` by its first browser (keyA); then a second browser (keyB).
async function onPhone(t, options) {
  const f = await fixture(t, options);
  const first = (input) => f.send({ mac: phone, address: here, ...input });
  await first(); await f.prepared();
  await first(); await f.process();
  assert.equal((await f.store.snapshot()).wifiPairingRequests.at(-1).status, "connected");
  const typed = (input, callOptions) => f.call(savePath, { key: keyB, code: CODE, mac: phone, address: here, ...input }, { session: "other", ...callOptions });
  const guesses = async () => (await f.store.snapshot()).rateLimitEvents.filter((e) => e.scope === "voucher_connect");
  return { ...f, first, typed, guesses };
}
const audits = (s, action) => s.auditLogs.filter((a) => (a.action || a.type) === action);

test("the same device typing the same code in another browser connects it again, and that saves it (#767)", async (t) => {
  const f = await onPhone(t);
  // The code page: this phone's own code, not a wrong one.
  const again = await f.first({ key: keyB });
  assert.equal(again.status, 202); assert.equal(again.body.voucher.code, CODE); assert.equal(again.body.request.macSuffix, phone.slice(-5));
  let s = await f.store.snapshot();
  assert.equal(s.customers.filter((c) => c.voucherHolder).length, 1, "the same holder");
  // An account with another bundle running is refused, and the voucher stays on the device.
  const busy = await f.typed({}, { session: "main" });
  assert.equal(busy.status, 409); assert.equal(busy.body.code, "ACTIVE_BUNDLE_EXISTS");
  assert.equal((await f.store.snapshot()).customers.filter((c) => c.voucherHolder).length, 1);
  // Signed in to an account with no bundle: saved, with no key from the first browser.
  const saved = await f.typed();
  assert.equal(saved.status, 200, JSON.stringify(saved.body)); assert.deepEqual(saved.body.voucherIds, ["slip"]);
  s = await f.store.snapshot();
  assert.equal(s.vouchers.find((v) => v.id === "slip").customerId, "c2");
  assert.equal(s.customers.some((c) => c.voucherHolder), false, "the holder is gone");
  assert.equal(s.wifiDeviceGrants.find((g) => g.mac === phone).customerId, "c2", "the device moves with it");
  // The audit says which proof saved it, with the end of the device's Wi-Fi address as device lists show it.
  const [entry] = audits(s, "voucher.saved_to_account");
  assert.deepEqual(entry.meta, { voucherId: "slip", customerId: "c2", proof: "device_code", device: phone.slice(-5) });
  assert.equal(s.securityEvents.find((e) => e.type === "voucher_connect.saved").meta.proof, "device_code");
  assert.equal((await f.guesses()).length, 0, "the right code on the right device is not a wrong guess");
  // Saved once: typed again, it is already in this account; nothing to save and no guess counted.
  const twice = await f.typed();
  assert.equal(twice.status, 404); assert.equal(twice.body.code, "NOTHING_TO_SAVE");
  assert.equal((await f.guesses()).length, 0);
});

test("another device with the code, or the device with another code, gets the same answer as a wrong code, and each counts (#767)", async (t) => {
  const f = await onPhone(t);
  const onPage = await f.send({ code: "NC-ZZZZ-9999", mac: otherPhone, address: there, key: keyB });
  assert.equal(onPage.status, 401);
  const tries = [
    await f.typed({ mac: otherPhone, address: there }), // another device with this code
    await f.typed({ code: "NC-MMMM-3333" }), // this device with another slip's (unused) code
    await f.typed({ code: "NC-QQQQ-7777" }), // a code that never existed
    await f.typed({ code: "NC-AAAA-1111" }), // another account's bundle
  ];
  for (const result of tries) { assert.equal(result.status, 401); assert.deepEqual(result.body, onPage.body, "the code page's wrong-code answer, word for word"); }
  const s = await f.store.snapshot();
  assert.equal(s.vouchers.find((v) => v.id === "slip").customerId, s.customers.find((c) => c.voucherHolder).id, "still on the device");
  assert.equal(s.vouchers.find((v) => v.id === "slip2").status, "available");
  assert.equal((await f.guesses()).length, 1 + tries.length, "each counts with the code page's wrong codes");
  assert.equal(s.securityEvents.filter((e) => e.type === "voucher_connect.failed" && e.meta.save).length, tries.length);
  assert.equal(audits(s, "voucher.saved_to_account").length, 0);
});

test("the code proof needs the voucher's device approval: a device the router never admitted saves only with its key (#767)", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.send({ mac: phone, address: here })).status, 202, "started, not yet connected");
  const typed = await f.call(savePath, { key: keyB, code: CODE, mac: phone, address: here }, { session: "other" });
  assert.equal(typed.status, 401); assert.equal(typed.body.code, "VOUCHER_CODE_WRONG");
  // This browser's key still saves it, as before, and the audit says so.
  const saved = await f.call(savePath, { key: keyA }, { session: "other" });
  assert.equal(saved.status, 200);
  const [entry] = audits(await f.store.snapshot(), "voucher.saved_to_account");
  assert.deepEqual(entry.meta, { voucherId: "slip", customerId: "c2", proof: "browser_key" });
});

test("switched off, the code proof saves nothing and counts nothing; the browser key saves as before (#767)", async (t) => {
  const f = await onPhone(t);
  // The same store and accounts, served with VOUCHER_CODE_CONNECT unset.
  const off = await pairingFixture({ store: f.store, seed: false });
  t.after(off.close);
  const refused = await off.call(savePath, { key: keyB, code: CODE, mac: phone, address: here }, { session: "other" });
  assert.equal(refused.status, 404); assert.equal(refused.body.code, "NOTHING_TO_SAVE");
  let s = await f.store.snapshot();
  assert.equal(s.customers.filter((c) => c.voucherHolder).length, 1);
  assert.equal((await f.guesses()).length, 0);
  const saved = await off.call(savePath, { key: keyA }, { session: "other" });
  assert.equal(saved.status, 200);
  s = await f.store.snapshot();
  assert.equal(audits(s, "voucher.saved_to_account")[0].meta.proof, "browser_key");
});

test("wrong codes on the save are limited with the code page's: per device, per address before the router is asked, and they lift after 15 minutes (#767)", async (t) => {
  let reads = 0;
  const f = await onPhone(t, { router: { async readGuestDevice({ mac, address }) { reads++; return { mac, address, loginAddress: address, hostId: "*guest-" + mac.slice(-2), server: "ndahi-hotspot", name: "Phone" }; } } });
  for (let n = 0; n < VOUCHER_CONNECT_LIMITS.device; n++) assert.equal((await f.typed({ code: `NC-QQQQ-${1000 + n}` })).status, 401);
  const locked = await f.typed();
  assert.equal(locked.status, 429); assert.equal(locked.body.code, "VOUCHER_CODE_LOCKED");
  assert.equal((await f.store.snapshot()).customers.filter((c) => c.voucherHolder).length, 1, "the right code waits out the lock too");
  assert.equal((await f.first({ key: keyB })).status, 429, "the code page counts the same guesses for this device");
  assert.equal((await f.typed({ mac: otherPhone, address: there })).status, 401, "another device is not locked by this one's guesses");
  // The address limit counts every device, and is checked before the router is asked.
  await f.store.transaction((s) => { for (let n = 0; n < VOUCHER_CONNECT_LIMITS.address; n++) s.rateLimitEvents.push({ id: "w" + n, scope: "voucher_connect", ip: "203.0.113.10", mac: "", at: f.now().toISOString() }); });
  const before = reads;
  assert.equal((await f.typed({ mac: "02:00:00:00:67:03", address: "10.20.0.69" })).status, 429);
  assert.equal(reads, before, "no router read at the address limit");
  f.advance(16 * 60);
  const saved = await f.typed();
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
});

test("not signed in, off NDAHI Wi-Fi, or a device the router doesn't confirm: nothing is saved, and only signed in is the router asked (#767)", async (t) => {
  let reads = 0;
  const f = await onPhone(t, { router: { async readGuestDevice({ mac, address }) {
    reads++;
    // The router sees another device at that address.
    return { mac: address === "10.20.0.99" ? otherPhone : mac, address, loginAddress: address, hostId: "*guest-" + mac.slice(-2), server: "ndahi-hotspot", name: "Phone" };
  } } });
  const before = reads;
  const signedOut = await f.typed({}, { session: "" });
  assert.equal(signedOut.status, 401); assert.equal(signedOut.body.error, "Customer session expired.");
  const away = await f.typed({}, { address: "198.51.100.7" });
  assert.equal(away.status, 403); assert.equal(away.body.code, "WIFI_REQUIRED");
  assert.equal(reads, before, "the router is not asked for these");
  const unconfirmed = await f.typed({ address: "10.20.0.99" });
  assert.equal(unconfirmed.status, 503);
  const s = await f.store.snapshot();
  assert.equal(s.customers.filter((c) => c.voucherHolder).length, 1);
  assert.equal((await f.guesses()).length, 0, "an unconfirmed device is not a guess");
});
