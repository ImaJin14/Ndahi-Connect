import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pairingFixture, guestMac } from "./helpers/wifi-pairing-fixture.mjs";
import { seedCatalogue } from "../lib/catalogue.mjs";
import { issueKitBundle } from "../lib/store-kits.mjs";
import { startHomeWisp } from "../lib/home-wisp.mjs";
import { homeWispBundle } from "../lib/home.mjs";
import { waitingValidityHours } from "../lib/waiting-terms.mjs";
import { redeemVoucher } from "../lib/domain/vouchers.mjs";
import { purchasedPlan } from "../lib/api/state.mjs";
import { pairingVoucher } from "../lib/wifi-pairing.mjs";

async function fixture(t, options = {}) {
  const f = await pairingFixture({ env: { NODE_ENV: "test", PAYMENT_MODE: "mock", STORE_TARGETED_READS: "true", LOG_LEVEL: "silent" }, ...options });
  t.after(f.close);
  await f.store.transaction((s) => { seedCatalogue(s, f.now()); s.catalogue.mode = "unlimited"; });
  return f;
}
async function buyGift(f, phone = "670050002") {
  const made = await f.call("/api/account/plan/purchase", { action: "gift", planId: "unlimited-7d-2", recipientPhone: phone,
    payerPhone: "670050001", network: "mtn", requestKey: randomUUID() });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const confirmed = await f.call(`/api/payments/${made.body.payment.id}/confirm`, {});
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  const state = await f.store.snapshot(), v = state.vouchers.find((item) => item.paymentId === made.body.payment.id);
  assert.ok(v);
  return { paymentId: made.body.payment.id, voucher: v };
}
const ownerConnect = { key: "b".repeat(32), mac: guestMac, address: "10.20.0.30" };
// A router that prepares bundles (sync_voucher) and confirms them.
const preparing = { router: { async syncVoucher() { return { confirmed: true }; } } };
// The router confirms the bundle a minute and a half after it was asked for:
// its clock starts then (#747). Returns the confirmation time.
async function confirmStart(f, voucherId) {
  const asked = (await f.store.snapshot()).vouchers.find((v) => v.id === voucherId);
  assert.deepEqual([asked.status, asked.activatedAt ?? null, asked.startPending?.requestedAt], ["available", null, f.now().toISOString()], "asked for, not started");
  f.advance(90);
  await f.process(`router:sync_voucher:${voucherId}`);
  return f.now().toISOString();
}

async function preparedGift(t) {
  const f = await fixture(t, { router: { async syncVoucher() { return { confirmed: true }; } } });
  const { voucher } = await buyGift(f);
  const first = await f.call("/api/account/device-management/connect", ownerConnect, { session: "other", controller: "" });
  assert.deepEqual([first.status, first.body.code], [202, "HOTSPOT_PENDING"]);
  await f.process(`router:sync_voucher:${voucher.id}`);
  await f.store.transaction((s) => { const v = s.vouchers.find((item) => item.id === voucher.id); v.wifiDevicesAt = f.now().toISOString(); v.wifiDevices = []; });
  return { f, voucher };
}

test("a confirmed gift payment belonging to the giver authorizes the recipient after router sync", async (t) => {
  const { f, voucher } = await preparedGift(t), before = await f.store.snapshot();
  const v = before.vouchers.find((item) => item.id === voucher.id), p = before.payments.find((item) => item.id === v.paymentId);
  assert.equal(p.customerId, "c1"); assert.equal(v.customerId, "c2"); assert.equal(p.gift.voucherId, v.id);
  // Each payment and gift link is necessary; mismatches and refunds fail closed.
  for (const tamper of [
    (s) => { s.payments.find((x) => x.id === p.id).gift.voucherId = "another-voucher"; },
    (s) => { s.vouchers.find((x) => x.id === v.id).giftedBy = "another-giver"; },
    (s) => { s.payments.find((x) => x.id === p.id).planId = "another-plan"; },
    (s) => { s.payments.find((x) => x.id === p.id).confirmedAt = null; },
    (s) => { s.payments.find((x) => x.id === p.id).status = "refunded"; },
  ]) {
    const changed = structuredClone(before); tamper(changed);
    assert.equal(pairingVoucher(changed, { customerId: "c2", voucherId: v.id }, f.now()), null);
  }
  assert.equal(pairingVoucher(before, { customerId: "c1", voucherId: v.id }, f.now()), null, "the buyer does not own the gift");
  const started = await f.call("/api/account/device-management/connect", ownerConnect, { session: "other", controller: "" });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.equal(started.body.request.status, "connecting");
  const state = await f.store.snapshot(), request = state.wifiPairingRequests.find((x) => x.id === started.body.request.id);
  await f.process(request.commandId);
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].voucherId, v.id);
  assert.equal((await f.store.snapshot()).wifiPairingRequests.find((x) => x.id === request.id).status, "connected");
});

test("a gift refunded before router processing is not connected", async (t) => {
  const { f, voucher } = await preparedGift(t);
  const started = await f.call("/api/account/device-management/connect", ownerConnect, { session: "other", controller: "" });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const request = (await f.store.snapshot()).wifiPairingRequests.find((x) => x.id === started.body.request.id);
  await f.store.transaction((s) => { s.payments.find((x) => x.id === voucher.paymentId).status = "refunded"; });
  await f.process(request.commandId);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.store.snapshot()).wifiPairingRequests.find((x) => x.id === request.id).status, "failed");
});

test("a newly claimed paid gift connects from the recipient's new account", async (t) => {
  const f = await fixture(t, { router: { async syncVoucher() { return { confirmed: true }; } } });
  const { voucher } = await buyGift(f, "670009999");
  const checked = await f.call("/api/account/claim/check", { phone: "670009999", code: voucher.code }, { session: "", controller: "" });
  const claimed = await f.call("/api/account/claim/complete", { token: checked.body.token, name: "Paul", pin: "2468", confirmPin: "2468" }, { session: "", controller: "" });
  assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
  const cookie = claimed.headers.get("set-cookie").split(";")[0].split("=")[1];
  const dashboard = await f.call("/api/account/dashboard", undefined, { session: cookie, controller: "" });
  assert.equal(dashboard.status, 200);
  const options = { session: cookie, controller: "", csrf: dashboard.body.csrfToken };
  const first = await f.call("/api/account/device-management/connect", ownerConnect, options);
  assert.deepEqual([first.status, first.body.code], [202, "HOTSPOT_PENDING"]);
  await f.process(`router:sync_voucher:${voucher.id}`);
  await f.store.transaction((s) => { const v = s.vouchers.find((x) => x.id === voucher.id); v.wifiDevicesAt = f.now().toISOString(); v.wifiDevices = []; });
  const second = await f.call("/api/account/device-management/connect", ownerConnect, options);
  assert.equal(second.status, 202, JSON.stringify(second.body));
  const request = (await f.store.snapshot()).wifiPairingRequests.find((x) => x.id === second.body.request.id);
  await f.process(request.commandId);
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].voucherId, voucher.id);
});

test("a paid Personal Unlimited gift appears on the recipient's Home and starts at their deliberate first connection", async (t) => {
  const f = await fixture(t, preparing), { voucher } = await buyGift(f);
  assert.deepEqual([voucher.customerId, voucher.status, voucher.startsOnFirstConnection, voucher.validityHours, voucher.activatedAt],
    ["c2", "available", true, 168, null]);
  const dashboard = await f.call("/api/account/dashboard", undefined, { session: "other" });
  assert.equal(dashboard.status, 200);
  assert.deepEqual([dashboard.body.bundleStatus.bundle.id, dashboard.body.bundleStatus.bundle.waiting,
    dashboard.body.bundleStatus.bundle.validityHours, dashboard.body.activeBundle], [voucher.id, true, 168, null]);
  assert.equal(dashboard.body.payments.some((p) => p.id === voucher.paymentId), false, "the giver's payment is not disclosed");
  assert.equal((await f.call("/api/account/dashboard", undefined, { session: "main" })).body.vouchers.some((v) => v.id === voucher.id), false);
  const started = await f.call("/api/account/device-management/connect", ownerConnect, { session: "other", controller: "" });
  assert.deepEqual([started.status, started.body.code], [202, "HOTSPOT_PENDING"], JSON.stringify(started.body));
  const confirmedAt = await confirmStart(f, voucher.id);
  const after = (await f.store.snapshot()).vouchers.find((v) => v.id === voucher.id);
  assert.deepEqual([after.status, after.activatedAt, after.expiresAt, after.startedBy],
    ["active", confirmedAt, new Date(Date.parse(confirmedAt) + 168 * 36e5).toISOString(), "device_request"]);
  assert.equal((await f.store.snapshot()).vouchers.find((v) => v.id === "v1").status, "active", "the giver's bundle is untouched");
  assert.equal((await f.call("/api/account/bundle-status", undefined, { session: "other" })).body.bundle.id, voucher.id);
});

test("an older unmarked paid gift uses its immutable purchase snapshot for Home and first connection", async (t) => {
  const f = await fixture(t, preparing), { voucher } = await buyGift(f);
  await f.store.transaction((s) => {
    const old = s.vouchers.find((v) => v.id === voucher.id);
    delete old.startsOnFirstConnection; delete old.validityHours;
    s.bundles.find((b) => b.id === old.planId).validityHours = 1;
  });
  const status = await f.call("/api/account/bundle-status", undefined, { session: "other" });
  assert.equal(status.status, 200);
  assert.deepEqual([status.body.bundle.waiting, status.body.bundle.validityHours], [true, 168]);
  const started = await f.call("/api/account/device-management/connect", ownerConnect, { session: "other", controller: "" });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const confirmedAt = await confirmStart(f, voucher.id);
  const after = (await f.store.snapshot()).vouchers.find((v) => v.id === voucher.id);
  assert.deepEqual([after.validityHours, after.startsOnFirstConnection, after.expiresAt], [168, true, new Date(Date.parse(confirmedAt) + 168 * 36e5).toISOString()]);
});

test("a gift for a new number is claimed by that number and remains waiting in its new account", async (t) => {
  const f = await fixture(t), { voucher } = await buyGift(f, "670009999");
  assert.deepEqual([voucher.customerId, voucher.reservation.status, voucher.startsOnFirstConnection], [null, "waiting", true]);
  const wrong = await f.call("/api/account/claim/check", { phone: "670009998", code: voucher.code }, { session: "", controller: "" });
  assert.equal(wrong.status, 401);
  const check = await f.call("/api/account/claim/check", { phone: "670009999", code: voucher.code }, { session: "", controller: "" });
  assert.equal(check.status, 200, JSON.stringify(check.body));
  assert.equal(check.body.gift.plan.accessType, "personal_unlimited");
  const complete = await f.call("/api/account/claim/complete", { token: check.body.token, name: "Paul", pin: "2468", confirmPin: "2468" }, { session: "", controller: "" });
  assert.equal(complete.status, 200, JSON.stringify(complete.body));
  const saved = (await f.store.snapshot()).vouchers.find((v) => v.id === voucher.id);
  assert.equal(saved.reservation.status, "claimed");
  assert.equal(saved.status, "available");
  assert.ok(saved.customerId);
  const cookie = complete.headers.get("set-cookie").split(";")[0];
  const response = await fetch(f.api + "/api/account/dashboard", { headers: { cookie } });
  const dashboard = await response.json();
  assert.equal(response.status, 200, JSON.stringify(dashboard));
  assert.deepEqual([dashboard.bundleStatus.bundle.id, dashboard.bundleStatus.bundle.waiting, dashboard.bundleStatus.bundle.validityHours], [voucher.id, true, 168]);
});

test("a saved gift cannot interrupt a running bundle or bypass its start deadline", async (t) => {
  const f = await fixture(t), { voucher } = await buyGift(f);
  await f.store.transaction((s) => {
    s.vouchers.push({ id: "recipient-running", customerId: "c2", planId: "family", code: "NC-RUNN-1111", status: "active",
      activatedAt: f.now().toISOString(), expiresAt: new Date(+f.now() + 36e5).toISOString(), quotaBytes: null, usedBytes: 0, deviceLimit: 1, routerSyncStatus: "synchronized" });
  });
  const conflict = await f.request({ phone: "670050002", code: voucher.code });
  assert.deepEqual([conflict.status, conflict.body.code], [409, "ACTIVE_BUNDLE_EXISTS"]);
  let state = await f.store.snapshot();
  assert.equal(state.vouchers.find((v) => v.id === voucher.id).status, "available");
  await f.store.transaction((s) => {
    s.vouchers.find((v) => v.id === "recipient-running").status = "expired";
    s.vouchers.find((v) => v.id === voucher.id).startBy = new Date(+f.now() - 1).toISOString();
  });
  const expired = await f.request({ phone: "670050002", code: voucher.code, key: "c".repeat(32) });
  assert.deepEqual([expired.status, expired.body.code], [409, "START_WINDOW_ENDED"]);
  const status = await f.call("/api/account/bundle-status", undefined, { session: "other" });
  assert.equal(status.body.purchase.allowed, true, "an expired gift does not prevent another purchase");
  state = await f.store.snapshot();
  assert.equal(state.vouchers.find((v) => v.id === voucher.id).status, "available", "the deadline does not start the gift");
});

test("kit bundles retain their sold terms; missing or mismatched gift snapshots fail closed", async (t) => {
  const f = await fixture(t), { voucher } = await buyGift(f);
  await f.store.transaction((s) => {
    const v = s.vouchers.find((x) => x.id === voucher.id);
    delete v.startsOnFirstConnection; delete v.validityHours;
    s.payments.find((p) => p.id === v.paymentId).planSnapshot.id = "another-plan";
    assert.equal(waitingValidityHours(s, v), null);
    const plan = structuredClone(s.bundles.find((b) => b.id === "unlimited-24h-1"));
    const order = { id: "order-kit", reference: "KIT-1", kitId: "kit-1", customerId: "c1", status: "collected", payment: { status: "paid" }, kit: { firstBundle: plan } };
    issueKitBundle(s, order, f.now(), () => "NC-KITS-1111");
    const kit = s.vouchers.find((x) => x.kit?.orderId === order.id);
    assert.deepEqual([kit.status, kit.startsOnFirstConnection, kit.validityHours], ["available", true, 24]);
    delete kit.startsOnFirstConnection; delete kit.validityHours;
    s.bundles.find((b) => b.id === plan.id).validityHours = 7;
    assert.equal(waitingValidityHours(s, kit), 24, "an older kit retains the terms recorded at sale");
    const home = { id: "expired-home", customerId: "c2", status: "available", accessType: "home_wisp_unlimited", startsOnFirstConnection: true,
      validityHours: 720, startBy: new Date(+f.now() - 1).toISOString() };
    s.vouchers.push(home);
    s.customers.find((c) => c.id === "c2").homeConnectionId = "old-router";
    s.homeConnections.push({ id: "old-router", customerId: "c2", status: "linked", mac: "AA:BB:CC:DD:EE:77", generation: "old" });
    assert.equal(homeWispBundle(s, "c2", f.now()), undefined, "an expired gift cannot qualify a router registration");
    assert.equal(startHomeWisp(s, "c2", f.now()), null);
    assert.equal(home.status, "available");
  });
  const status = await f.call("/api/account/bundle-status", undefined, { session: "other" });
  assert.deepEqual([status.body.bundle.waiting, status.body.bundle.startAvailable, status.body.bundle.validityHours, status.body.bundle.plan.validityHours], [true, false, null, null]);
  const dashboard = await f.call("/api/account/dashboard", undefined, { session: "other" });
  assert.equal(dashboard.body.vouchers.find((v) => v.id === voucher.id).plan.validityHours, null);
  const result = await f.call("/api/account/device-management/connect", ownerConnect, { session: "other", controller: "" });
  assert.deepEqual([result.status, result.body.code], [409, "BUNDLE_START_UNAVAILABLE"]);
  assert.equal((await f.store.snapshot()).vouchers.find((v) => v.id === voucher.id).status, "available");
});

test("a reserved older paid gift entered by code starts with its purchased terms", async (t) => {
  // The router takes 45 seconds to confirm: the week runs from its confirmation (#747).
  let fx;
  const f = fx = await fixture(t, { router: { async syncVoucher() { fx.advance(45); return { confirmed: true }; } } }), { voucher } = await buyGift(f, "670009991");
  await f.store.transaction((s) => {
    const old = s.vouchers.find((v) => v.id === voucher.id);
    delete old.startsOnFirstConnection; delete old.validityHours;
    s.bundles.find((b) => b.id === old.planId).validityHours = 1;
    delete s.networkSetup.deviceApproval;
  });
  const wrong = await f.call("/api/vouchers/redeem", { phone: "670009990", code: voucher.code, deviceId: "phone" }, { session: "", controller: "" });
  assert.equal(wrong.status, 401);
  const askedAt = +f.now();
  const started = await f.call("/api/vouchers/redeem", { phone: "670009991", code: voucher.code, deviceId: "phone" }, { session: "", controller: "" });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const after = (await f.store.snapshot()).vouchers.find((v) => v.id === voucher.id);
  assert.equal(+f.now(), askedAt + 45000);
  assert.deepEqual([after.reservation.status, after.status, after.validityHours, after.activatedAt, after.expiresAt],
    ["claimed", "active", 168, f.now().toISOString(), new Date(+f.now() + 168 * 36e5).toISOString()]);
});

test("an older collected Personal kit appears on Home and starts with its kit snapshot", async (t) => {
  const f = await fixture(t, preparing);
  let voucherId;
  await f.store.transaction((s) => {
    const plan = structuredClone(s.bundles.find((b) => b.id === "unlimited-24h-1"));
    const order = { id: "personal-kit-order", reference: "KIT-2", kitId: "kit-2", customerId: "c2", status: "collected", payment: { status: "paid" }, kit: { firstBundle: plan } };
    issueKitBundle(s, order, f.now(), () => "NC-KITS-2222");
    const voucher = s.vouchers.find((v) => v.kit?.orderId === order.id);
    voucherId = voucher.id;
    delete voucher.startsOnFirstConnection; delete voucher.validityHours;
    s.bundles.find((b) => b.id === plan.id).validityHours = 7;
  });
  const status = await f.call("/api/account/bundle-status", undefined, { session: "other" });
  assert.deepEqual([status.status, status.body.bundle.id, status.body.bundle.waiting, status.body.bundle.validityHours], [200, voucherId, true, 24]);
  const started = await f.call("/api/account/device-management/connect", ownerConnect, { session: "other", controller: "" });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const confirmedAt = await confirmStart(f, voucherId);
  const v = (await f.store.snapshot()).vouchers.find((item) => item.id === voucherId);
  assert.deepEqual([v.status, v.validityHours, v.expiresAt], ["active", 24, new Date(Date.parse(confirmedAt) + 24 * 36e5).toISOString()]);
});

test("a Home WISP code starts the selected saved bundle, and uncertain active access blocks a second", async (t) => {
  const f = await fixture(t);
  await f.store.transaction((s) => {
    delete s.networkSetup.deviceApproval;
    s.customers.find((c) => c.id === "c2").homeConnectionId = "linked-router";
    s.homeConnections.push({ id: "linked-router", customerId: "c2", status: "linked", mac: "AA:BB:CC:DD:EE:77", generation: "gen" });
    const home = (id, code) => ({ id, code, customerId: "c2", planId: "home-wisp-30d", status: "available", accessType: "home_wisp_unlimited",
      startsOnFirstConnection: true, validityHours: 720, deviceLimit: 1, quotaBytes: null, usedBytes: 0 });
    const earlier = home("home-earlier", "NC-HOME-1111"), chosen = home("home-chosen", "NC-HOME-2222");
    s.vouchers.unshift(earlier, chosen);
    s.vouchers.push({ id: "uncertain-active", customerId: "c2", status: "active", expiresAt: null, quotaBytes: null });
    assert.equal(startHomeWisp(s, "c2", f.now(), chosen.id), null, "an active record without a reliable expiry is not assumed ended");
    s.vouchers.find((v) => v.id === "uncertain-active").status = "expired";
    const result = redeemVoucher(s, { phone: "670050002", code: chosen.code }, { clock: f.now, requester: { ip: "198.51.100.1" }, generic: "Check the code." });
    assert.deepEqual([result.status, result.body.code], [202, "HOME_WISP_STARTED"]);
    assert.deepEqual([earlier.status, chosen.status], ["available", "active"]);
  });
});

test("invalid saved kit terms are unavailable in API responses, rather than guessed", () => {
  const voucher = { id: "kit", planId: "p", status: "available", startsOnFirstConnection: true, accessType: "personal_unlimited",
    customTerms: { id: "p", name: "Personal Unlimited", accessType: "personal_unlimited", validityHours: 0 } };
  assert.equal(purchasedPlan({ payments: [], bundles: [] }, voucher).validityHours, null);
});
