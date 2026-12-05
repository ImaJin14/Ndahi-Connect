import test from "node:test";
import assert from "node:assert/strict";
import { createServer, createStore } from "../server.mjs";

// Help and Forgot PIN name the shop's pickup place (#642 follow-up): a read of
// the store settings alone, never the products, kits and orders.
test("the pickup read returns the shop's pickup place and nothing else", async (t) => {
  const store = createStore({ persistent: false });
  await store.transaction((s) => {
    s.storeSettings = { ...(s.storeSettings || {}), open: true, pickup: "Bandja Street", contact: "670000001", promotions: [{ id: "secret-promo" }] };
    s.storeOrders = [{ id: "order-1", reference: "NS-ORDER1", contact: { name: "Private buyer", phone: "670111111" } }];
  });
  const server = createServer({ store, validateConfig: false, env: { NODE_ENV: "test", PAYMENT_MODE: "mock", LOG_LEVEL: "silent",
    NETWORK_QUEUE_ENABLED: "false", BILLING_WORKER_ENABLED: "false", HOUSEKEEPING_WORKER_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false" } });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;

  const response = await fetch(base + "/api/store/pickup");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { pickup: "Bandja Street" });

  await store.transaction((s) => { s.storeSettings.pickup = ""; });
  assert.deepEqual(await (await fetch(base + "/api/store/pickup")).json(), { pickup: "" }, "no place set: the pages keep their wording without one");
});
