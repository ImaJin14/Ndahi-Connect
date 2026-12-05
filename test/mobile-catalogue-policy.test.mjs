import test from "node:test";
import assert from "node:assert/strict";
import argon2 from "argon2";
import { createServer, createStore } from "../server.mjs";
import { blank, catalogue } from "../lib/api/state.mjs";
import { seedCatalogue } from "../lib/catalogue.mjs";
import { hashSecret } from "../lib/security.mjs";
import { kitBuyable } from "../lib/store-kits.mjs";
import { bonusPlan } from "../lib/store-promotions.mjs";
import { bonusTerms } from "../lib/store-promotion-bonus.mjs";

const secret = "mobile-catalogue-policy", pin = "482913";
const now = new Date("2026-12-04T12:00:00Z");

test("legacy catalogue excludes retired and draft rows without removing them from history", () => {
  const s = blank();
  s.bundles.push(
    { id: "old-archived", status: "archived" }, { id: "old-deprecated", deprecated: true },
    { id: "old-discontinued", discontinued: true }, { id: "old-unpublished", status: "unpublished" },
    { id: "stock-only", resale: true }, { id: "current-custom", price: 500 },
  );
  const ids = catalogue(s).map((p) => p.id);
  for (const id of ["old-archived", "old-deprecated", "old-discontinued", "old-unpublished"])
    assert.equal(ids.includes(id), false, id);
  assert.ok(ids.includes("current-custom"));
  assert.ok(ids.includes("stock-only"), "an existing legacy resale bundle remains available");
  assert.equal(s.bundles.length, 6, "catalogue filtering never deletes historical rows");
});

async function fixture(t, targeted) {
  const store = createStore({ persistent: false, verifyTargeted: targeted });
  const passwordHash = await argon2.hash(pin);
  await store.transaction((s) => {
    seedCatalogue(s, now);
    s.catalogue.mode = "unlimited";
    s.bundles.find((b) => b.id === "unlimited-24h-1").status = "archived";
    s.bundles.find((b) => b.id === "unlimited-24h-2").deprecated = true;
    s.bundles.find((b) => b.id === "unlimited-24h-3").status = "unpublished";
    s.customers.push({ id: "customer", name: "Amina", phone: "670001245" });
    s.dashboardSessions.push({ id: "customer-session", customerId: "customer", tokenHash: hashSecret("customer-token", secret), csrfToken: "customer-csrf", expiresAt: "2099-01-01T00:00:00Z" });
    s.adminUsers.push({ id: "owner", username: "owner", role: "owner", active: true, passwordHash, passkeys: [] });
    s.adminSessions.push({ id: "owner-session", userId: "owner", role: "owner", tokenHash: hashSecret("owner-token", secret), csrfToken: "owner-csrf", expiresAt: "2099-01-01T00:00:00Z" });
    s.payments.push({ id: "old-payment", customerId: "customer", planId: "weekly", amount: 1000, currency: "XAF", status: "paid", provider: "mock",
      planSnapshot: { id: "weekly", name: "Weekly", price: 1000, quotaGb: 5, validityHours: 168, deviceLimit: 1 } });
    s.vouchers.push({ id: "old-voucher", customerId: "customer", paymentId: "old-payment", planId: "weekly", code: "NC-OLD1-0001", status: "expired",
      quotaBytes: 5e9, usedBytes: 1e9, deviceLimit: 1, activatedAt: "2026-11-01T12:00:00Z", expiresAt: "2026-11-08T12:00:00Z" });
  });
  const server = createServer({ store, now: () => now, validateConfig: false, env: {
    NODE_ENV: "test", PAYMENT_MODE: "mock", CUSTOMER_SESSION_SECRET: secret, ADMIN_SESSION_SECRET: secret, SECRET_PEPPER: secret,
    STORE_TARGETED_READS: targeted ? "true" : "false", NETWORK_QUEUE_ENABLED: "false", BILLING_WORKER_ENABLED: "false",
    HOUSEKEEPING_WORKER_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent",
  } });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, input, role) => {
    const headers = { ...(input ? { "content-type": "application/json" } : {}) };
    if (role === "owner") Object.assign(headers, { cookie: "admin_session=owner-token", "x-csrf-token": "owner-csrf" });
    if (role === "customer") Object.assign(headers, { cookie: "customer_session=customer-token", "x-csrf-token": "customer-csrf" });
    const response = await fetch(base + path, { method: input ? "POST" : "GET", headers, ...(input ? { body: JSON.stringify(input) } : {}) });
    return { status: response.status, body: await response.json() };
  };
  return { store, call };
}

for (const targeted of [true, false]) {
  test(`current offers, staff issuance and historical mobile views agree (${targeted ? "targeted" : "full-state"} reads)`, async (t) => {
    const { store, call } = await fixture(t, targeted);
    const retired = ["weekly", "unlimited-24h-1", "unlimited-24h-2"];
    const unpublished = "unlimited-24h-3";
    const before = await store.snapshot();
    const plans = await call("/api/plans");
    assert.equal(plans.status, 200);
    for (const id of retired) assert.equal(plans.body.plans.some((p) => p.id === id), false, id);
    assert.equal(plans.body.plans.some((p) => p.id === unpublished), false, "unpublished is not a customer offer");
    assert.ok(plans.body.plans.some((p) => p.id === "unlimited-7d-2"));

    const dashboard = await call("/api/account/dashboard", undefined, "customer");
    assert.equal(dashboard.status, 200, JSON.stringify(dashboard.body));
    assert.equal(dashboard.body.currentPlan.plan.onSale, false);
    assert.equal(dashboard.body.currentPlan.plan.name, "Weekly");
    assert.equal(dashboard.body.currentPlan.plan.quotaGb, 5);
    assert.equal(dashboard.body.availablePlans.some((p) => retired.includes(p.id)), false);
    const status = await call("/api/account/bundle-status", undefined, "customer");
    assert.equal(status.status, 200, JSON.stringify(status.body));
    assert.equal(status.body.bundle.plan.onSale, false);
    const admin = await call("/api/admin/dashboard", undefined, "owner");
    assert.equal(admin.status, 200, JSON.stringify(admin.body));
    assert.ok(admin.body.bundles.some((p) => p.id === "unlimited-24h-1"), "history remains available to reports");
    assert.equal(admin.body.issuableBundles.some((p) => retired.includes(p.id)), false);
    assert.ok(admin.body.issuableBundles.some((p) => p.id === unpublished), "staff can still issue an unpublished bundle directly");
    const archived = await call("/api/admin/catalogue?status=archived", undefined, "owner");
    assert.ok(archived.body.bundles.some((p) => p.id === "unlimited-24h-2" && p.status === "archived"));
    const republish = await call("/api/admin/catalogue/publish", { id: "unlimited-24h-2" }, "owner");
    assert.equal(republish.status, 409);

    for (const [index, id] of retired.entries()) {
      const sold = await call("/api/purchase", { phone: `67010000${index}`, planId: id, network: "mtn", requestKey: `off-sale-purchase-${index}` });
      assert.equal(sold.status, 409, JSON.stringify(sold.body));
      const issued = await call("/api/admin/vouchers/generate", { purpose: "resale", saleType: "sold", planId: id, quantity: 1 }, "owner");
      assert.deepEqual([issued.status, issued.body.code], [409, "PLAN_ARCHIVED"], id);
      const bulk = await call("/api/admin/customers/bulk", { action: "gift", customerIds: ["customer"], planId: id,
        requestKey: `bulk-off-sale-${index}-0123456789`, currentPassword: pin }, "owner");
      assert.deepEqual([bulk.status, bulk.body.code], [409, "PLAN_ARCHIVED"], id);
    }
    const after = await store.snapshot();
    assert.deepEqual(after.vouchers.find((v) => v.id === "old-voucher"), before.vouchers.find((v) => v.id === "old-voucher"));
    assert.deepEqual(after.payments.find((p) => p.id === "old-payment"), before.payments.find((p) => p.id === "old-payment"));
    assert.equal(after.vouchers.length, before.vouchers.length, "retired choices created no vouchers");
  });
}

test("bulk Unlimited gifts preserve their access policy and wait for the first connection", async (t) => {
  const { store, call } = await fixture(t, true);
  for (const [planId, type, slots] of [["unlimited-7d-2", "personal_unlimited", 2], ["home-wisp-30d", "home_wisp_unlimited", 1]]) {
    const result = await call("/api/admin/customers/bulk", { action: "gift", customerIds: ["customer"], planId,
      requestKey: `bulk-gift-${planId}-0123456789`, currentPassword: pin }, "owner");
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const gift = (await store.snapshot()).vouchers.find((v) => v.giftBatchId === result.body.batchId);
    assert.deepEqual([gift.status, gift.accessType, gift.deviceSlots, gift.deviceLimit, gift.startsOnFirstConnection], ["available", type, slots, slots, true]);
    assert.ok(gift.validityHours > 0);
    assert.equal(gift.activatedAt, null);
  }
});

test("the admin catalogue labels retired legacy rows as archived", async (t) => {
  const { store, call } = await fixture(t, true);
  await store.transaction((s) => {
    s.catalogue.mode = "legacy";
    s.bundles.push({ id: "old-archived", name: "Old archived", price: 500, status: "archived", quotaGb: 1, validityHours: 24, deviceLimit: 1 },
      { id: "old-deprecated", name: "Old deprecated", price: 600, deprecated: true, quotaGb: 1, validityHours: 24, deviceLimit: 1 });
  });
  const admin = await call("/api/admin/catalogue", undefined, "owner");
  assert.equal(admin.status, 200);
  for (const id of ["old-archived", "old-deprecated"])
    assert.equal(admin.body.legacy.find((b) => b.id === id)?.status, "archived");
  const plans = await call("/api/plans");
  assert.equal(plans.body.plans.some((p) => ["old-archived", "old-deprecated"].includes(p.id)), false);
});

test("a pending checkout can be recovered after its bundle is archived", async (t) => {
  const { store, call } = await fixture(t, true);
  const input = { phone: "670199001", planId: "unlimited-7d-1", network: "mtn", requestKey: "recover-before-archive-12345" };
  const first = await call("/api/purchase", input);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  await store.transaction((s) => { s.bundles.find((b) => b.id === input.planId).status = "archived"; });
  const replay = await call("/api/purchase", input);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.idempotent, true);
  assert.equal(replay.body.payment.id, first.body.payment.id);
  assert.equal((await store.snapshot()).payments.filter((p) => p.planId === input.planId).length, 1);
});

test("a retired kit or promotion bonus is not offered, while an existing order keeps its snapshot", () => {
  const s = blank(); seedCatalogue(s, now);
  s.storeProducts = [{ id: "router", status: "published", price: 1000 }];
  const id = "unlimited-7d-1", kit = { status: "on_sale", firstBundleId: id, items: [{ productId: "router", quantity: 1 }] };
  const bonus = { bundleId: id, validityHours: 168, startsAt: "customer_start" };
  assert.equal(kitBuyable(s, kit), true);
  const sold = bonusTerms(bonus, bonusPlan(s, bonus));
  s.bundles.find((b) => b.id === id).deprecated = true;
  assert.equal(kitBuyable(s, kit), false);
  assert.equal(bonusPlan(s, bonus), null);
  assert.equal(sold.bundle.id, id);
  assert.equal(sold.bundle.deprecated, undefined, "an already placed order retains its original terms");
});

test("deleting a bundle named only by a promotion's free Unlimited bonus archives it instead", async (t) => {
  const { store, call } = await fixture(t, true);
  const named = "unlimited-30d-1", unused = "unlimited-30d-2";
  await store.transaction((s) => {
    s.storeSettings = { ...(s.storeSettings || {}), promotions: [{ id: "promo", name: "Free month", bonus: { bundleId: named, validityHours: 720, startsAt: "customer_start" } }] };
  });
  const before = await store.snapshot();
  for (const id of [named, unused]) {
    assert.equal(before.payments.some((p) => p.planId === id) || before.vouchers.some((v) => v.planId === id), false, `${id} has no sales`);
  }
  const kept = await call("/api/admin/catalogue/delete", { id: named }, "owner");
  assert.equal(kept.status, 200, JSON.stringify(kept.body));
  assert.equal(kept.body.archived, true);
  const removed = await call("/api/admin/catalogue/delete", { id: unused }, "owner");
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.deleted, true);
  const after = await store.snapshot();
  assert.equal(after.bundles.find((b) => b.id === named)?.status, "archived", "the promotion still finds its bundle");
  assert.equal(after.bundles.some((b) => b.id === unused), false);
});
