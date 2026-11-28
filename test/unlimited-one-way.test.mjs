import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, createStore } from "../server.mjs";
import { seedCatalogue } from "../lib/catalogue.mjs";
import { hashSecret } from "../lib/security.mjs";

// Owner, 28 Nov 2026: once the Unlimited catalogue is on, the bundles that
// aren't in the new design (the earlier plans and the old custom bundles) are
// archived for good. The switch is one way, and no voucher can be made for them.
const secret = "one-way-tests";

async function server(t) {
  const store = createStore({ persistent: false });
  await store.transaction((s) => {
    seedCatalogue(s, new Date());
    s.bundles.push({ id: "custom-old", name: "Unlimited Week 2MBps", price: 3000, quotaGb: null, validityHours: 168, deviceLimit: 1, custom: true });
    s.customers.push({ id: "amina", name: "Amina Ndi", phone: "+237670001245" });
    for (const role of ["owner", "operator"]) {
      s.adminUsers.push({ id: role, role, username: role, active: true });
      s.adminSessions.push({ id: role, userId: role, role, tokenHash: hashSecret(role, secret), csrfToken: "csrf-" + role, expiresAt: "2031-01-01T00:00:00Z" });
    }
  });
  const app = createServer({ store, validateConfig: false, env: { NODE_ENV: "test", PAYMENT_MODE: "mock", ADMIN_SESSION_SECRET: secret, CUSTOMER_SESSION_SECRET: secret,
    SECRET_PEPPER: secret, NETWORK_QUEUE_ENABLED: "false", BILLING_WORKER_ENABLED: "false", BOOTSTRAP_MODE: "false", LOG_LEVEL: "silent" } });
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => { app.closeAllConnections(); app.close(r); }));
  const base = "http://127.0.0.1:" + app.address().port;
  const call = async (path, input, role) => {
    const r = await fetch(base + path, { method: input ? "POST" : "GET", headers: { ...(input ? { "content-type": "application/json" } : {}),
      ...(role ? { cookie: "admin_session=" + role, "x-csrf-token": "csrf-" + role } : {}) }, ...(input ? { body: JSON.stringify(input) } : {}) });
    return { status: r.status, body: await r.json() };
  };
  return { store, call };
}
const resale = (planId, extra = {}) => ({ purpose: "resale", saleType: "sold", planId, quantity: 1, ...extra });

test("before the switch, the earlier plans sell and their vouchers can still be made", async (t) => {
  const { call } = await server(t);
  assert.equal((await call("/api/admin/vouchers/generate", resale("weekly"), "owner")).status, 201);
  assert.equal((await call("/api/purchase", { phone: "670100001", planId: "weekly", network: "mtn", requestKey: randomUUID() })).status, 201);
  // Switching between legacy and legacy is a no-op, not a refusal.
  assert.equal((await call("/api/admin/catalogue/mode", { mode: "legacy" }, "owner")).status, 200);
});

test("once on Unlimited, the catalogue can't go back and the earlier plans stay archived for good", async (t) => {
  const { store, call } = await server(t);
  assert.equal((await call("/api/admin/catalogue/mode", { mode: "unlimited" }, "owner")).status, 200);
  const back = await call("/api/admin/catalogue/mode", { mode: "legacy" }, "owner");
  assert.deepEqual([back.status, back.body.code], [409, "CATALOGUE_ONE_WAY"]);
  assert.equal((await store.snapshot()).catalogue.mode, "unlimited");
  const listed = (await call("/api/admin/catalogue", undefined, "owner")).body;
  assert.ok(listed.legacy.length >= 9 && listed.legacy.every((p) => p.status === "archived"), "every earlier plan, the old custom one included, is archived");

  // Nothing earlier can be sold or made again.
  const sold = await call("/api/purchase", { phone: "670100002", planId: "weekly", network: "mtn", requestKey: randomUUID() });
  assert.deepEqual([sold.status, sold.body.code], [409, "BUNDLE_NOT_ON_SALE"]);
  for (const [input, label] of [[resale("weekly"), "an earlier plan"], [resale("custom-old"), "an old custom bundle"],
    [{ purpose: "resale", saleType: "sold", planMode: "custom", name: "Weekend", price: 1000, quotaGb: 2, validityHours: 48, deviceLimit: 1, quantity: 1 }, "an old-style custom voucher"]]) {
    const refused = await call("/api/admin/vouchers/generate", input, "owner");
    assert.deepEqual([refused.status, refused.body.code], [409, "PLAN_ARCHIVED"], label);
  }
  // The Unlimited catalogue and custom Unlimited gifts still work.
  assert.equal((await call("/api/admin/vouchers/generate", resale("unlimited-24h-1"), "owner")).status, 201);
  const gift = await call("/api/admin/vouchers/generate", { purpose: "assigned", saleType: "gift", planMode: "customGift", customerId: "amina", reason: "Thanks",
    customTerms: { accessType: "personal_unlimited", validityValue: 1, validityUnit: "days", deviceSlots: 1 } }, "owner");
  assert.equal(gift.status, 201, JSON.stringify(gift.body));
  assert.equal((await call("/api/purchase", { phone: "670100003", planId: "unlimited-24h-1", network: "mtn", requestKey: randomUUID() })).status, 201);
});
