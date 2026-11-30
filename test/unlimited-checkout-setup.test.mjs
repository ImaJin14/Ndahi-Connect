import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, createStore } from "../server.mjs";
import { seedCatalogue } from "../lib/catalogue.mjs";

async function fixture(t, planId = "unlimited-7d-2") {
  const store = createStore({ persistent: false });
  const now = new Date("2030-01-01T08:00:00Z");
  await store.transaction((s) => { seedCatalogue(s, now); s.catalogue.mode = "unlimited"; });
  const server = createServer({ store, now: () => now, validateConfig: false, env: {
    NODE_ENV: "test", PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock",
    BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SESSION_COOKIE_SECURE: "false", NDAHI_HOME_ENABLED: "true",
    CUSTOMER_SESSION_SECRET: "unlimited-setup-test", SECRET_PEPPER: "unlimited-setup-test", LOG_LEVEL: "silent",
  } });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, data, cookie = "") => {
    const response = await fetch(base + path, { method: data === undefined ? "GET" : "POST", headers: { "content-type": "application/json", cookie },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    return { response, body: await response.json() };
  };
  const input = { phone: "670080002", planId, network: "mtn", requestKey: randomUUID().replaceAll("-", "") };
  const order = await call("/api/purchase", input);
  assert.equal(order.response.status, 201);
  const id = order.body.payment.id, proof = { paymentId: id, requestKey: input.requestKey };
  return { store, call, id, proof, paid: () => call(`/api/payments/${id}/confirm`, {}), exchange: (data = proof) => call("/api/account/setup/checkout", data) };
}
const cookie = (result) => result.response.headers.getSetCookie().find((v) => v.startsWith("checkout_setup="))?.split(";")[0];
const pin = { checkoutSetup: true, pin: "2468", confirmPin: "2468" };

for (const [label, plan, accessType] of [["Personal Unlimited", "unlimited-7d-2", "personal_unlimited"], ["Home WISP", "home-wisp-30d", "home_wisp_unlimited"]]) {
  test(`${label}: confirmed checkout permits one PIN setup while its bundle waits`, async (t) => {
    const f = await fixture(t, plan);
    assert.equal((await f.exchange()).response.status, 404, "unpaid checkout is not a setup proof");
    assert.equal((await f.paid()).response.status, 200);
    let state = await f.store.snapshot();
    assert.deepEqual([state.vouchers[0].status, state.vouchers[0].startsOnFirstConnection, state.vouchers[0].accessType], ["available", true, accessType]);
    assert.equal((await f.exchange({ ...f.proof, requestKey: "x".repeat(32) })).response.status, 404);
    const exchanged = await f.exchange(), grant = cookie(exchanged);
    assert.equal(exchanged.response.status, 200);
    assert.equal((await f.call("/api/account/dashboard", undefined, grant)).response.status, 401, "the setup grant is not an account session");
    assert.equal((await f.call("/api/account/setup/pin", pin, grant)).response.status, 200);
    assert.equal((await f.call("/api/account/setup/pin", pin, grant)).response.status, 401, "the grant is single-use");
    state = await f.store.snapshot();
    assert.equal(state.payments.length, 1);
    assert.equal(state.vouchers[0].status, "available", "account setup does not start validity");
    assert.ok(state.customers[0].pinHash);
  });
}

for (const [label, change] of [
  ["unmarked available voucher", (v) => { delete v.startsOnFirstConnection; }],
  ["other access type", (v) => { v.accessType = "other"; }],
  ["reserved voucher", (v) => { v.reservation = { status: "waiting" }; }],
  ["foreign customer", (v) => { v.customerId = "someone-else"; }],
  ["different payment", (v) => { v.paymentId = "another-payment"; }],
  ["revoked voucher", (v) => { v.status = "revoked"; }],
]) test(`a waiting ${label} cannot mint or use a PIN grant`, async (t) => {
  const f = await fixture(t); await f.paid();
  const original = await f.store.snapshot();
  await f.store.transaction((s) => change(s.vouchers[0]));
  assert.equal((await f.exchange()).response.status, 404);
  await f.store.transaction((s) => Object.assign(s, structuredClone(original)));
  const grant = cookie(await f.exchange()); assert.ok(grant);
  await f.store.transaction((s) => change(s.vouchers[0]));
  assert.equal((await f.call("/api/account/setup/pin", pin, grant)).response.status, 401);
  assert.equal((await f.store.snapshot()).customers[0].pinHash, undefined);
});
