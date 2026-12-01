// Older Activity rows named a plan by its id ("Bundle · daily") because their
// payments hold no copy of the plan (#597). The dashboard now names the plan,
// archived or not; a payment with its own copy keeps it.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, createStore } from "../server.mjs";
import { hashSecret } from "../lib/security.mjs";

const secret = "payment-plan-name-597";
test("a payment without a copy of its plan is still named by the plan's name", async (t) => {
  const store = createStore({ persistent: false });
  await store.transaction((s) => {
    s.customers.push({ id: "c1", name: "Amina Nfor", phone: "670001245", createdAt: "2026-08-01T10:00:00.000Z" });
    s.dashboardSessions.push({ id: "a1", customerId: "c1", role: "customer", tokenHash: hashSecret("amina", secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" });
    const paid = (id, planId, extra = {}) => ({ id, customerId: "c1", provider: "mesomb", network: "mtn", amount: 500, currency: "XAF", planId, status: "paid", payerPhone: "237670001245",
      createdAt: "2026-08-10T10:00:00.000Z", confirmedAt: "2026-08-10T10:01:00.000Z", providerReference: "r-" + id, ...extra });
    s.payments.push(paid("p-daily", "daily"), paid("p-monthly", "monthly"),
      paid("p-copy", "weekly", { planSnapshot: { id: "weekly", name: "Weekly (as sold)", price: 1000 } }), paid("p-gone", "no-such-plan"));
  });
  const server = createServer({ store, validateConfig: false, env: { NODE_ENV: "test", PAYMENT_MODE: "mock", CUSTOMER_SESSION_SECRET: secret, ADMIN_SESSION_SECRET: secret, SECRET_PEPPER: secret,
    SESSION_COOKIE_SECURE: "false", NETWORK_QUEUE_ENABLED: "false", BILLING_WORKER_ENABLED: "false", BOOTSTRAP_MODE: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => { server.closeAllConnections(); server.close(r); }));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/account/dashboard`, { headers: { cookie: "customer_session=amina" } });
  assert.equal(response.status, 200);
  const names = Object.fromEntries((await response.json()).payments.map((p) => [p.id, p.plan?.name ?? null]));
  assert.deepEqual(names, { "p-daily": "Daily", "p-monthly": "Monthly", "p-copy": "Weekly (as sold)", "p-gone": null });
});
