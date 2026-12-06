import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import { blank } from "../server.mjs";
import { createPostgresStore } from "../lib/postgres-store.mjs";
import { seedCatalogue } from "../lib/catalogue.mjs";
import { pairingFixture, guestMac } from "./helpers/wifi-pairing-fixture.mjs";

const url = process.env.TEST_DATABASE_URL;
test("PostgreSQL loads the giver's payment to connect the recipient's paid gift", { skip: url ? false : "TEST_DATABASE_URL is not set", timeout: 90000 }, async () => {
  const schema = "ndahi_paid_gift_" + randomUUID().replaceAll("-", ""), admin = new pg.Client({ connectionString: url });
  await admin.connect();
  let pool, f;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    const migrations = new URL("../migrations/", import.meta.url);
    for (const file of (await readdir(migrations)).filter((name) => /^\d+_.+\.sql$/.test(name)).sort()) await pool.query(await readFile(new URL(file, migrations), "utf8"));
    const store = createPostgresStore({ pool, initialState: blank });
    f = await pairingFixture({ store, env: { NODE_ENV: "test", PAYMENT_MODE: "mock", STORE_TARGETED_READS: "true", LOG_LEVEL: "silent" },
      router: { async syncVoucher() { return { confirmed: true }; } } });
    await store.transaction((s) => { seedCatalogue(s, f.now()); s.catalogue.mode = "unlimited"; });
    const made = await f.call("/api/account/plan/purchase", { action: "gift", planId: "unlimited-7d-2", recipientPhone: "670050002",
      payerPhone: "670050001", network: "mtn", requestKey: randomUUID() });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal((await f.call(`/api/payments/${made.body.payment.id}/confirm`, {})).status, 200);
    const gift = (await store.snapshot()).vouchers.find((v) => v.paymentId === made.body.payment.id);
    assert.equal(gift.customerId, "c2");
    const input = { key: "b".repeat(32), mac: guestMac, address: "10.20.0.30" }, options = { session: "other", controller: "" };
    const first = await f.call("/api/account/device-management/connect", input, options);
    assert.deepEqual([first.status, first.body.code], [202, "HOTSPOT_PENDING"]);
    await f.process(`router:sync_voucher:${gift.id}`);
    await store.transaction((s) => { const v = s.vouchers.find((x) => x.id === gift.id); v.wifiDevicesAt = f.now().toISOString(); v.wifiDevices = []; });
    const retry = await f.call("/api/account/device-management/connect", input, options);
    assert.equal(retry.status, 202, JSON.stringify(retry.body));
    const request = (await store.snapshot()).wifiPairingRequests.find((p) => p.id === retry.body.request.id);
    await f.process(request.commandId);
    assert.equal(f.calls.length, 1); assert.equal(f.calls[0].voucherId, gift.id);
    assert.equal((await store.snapshot()).wifiPairingRequests.find((p) => p.id === request.id).status, "connected");
  } finally {
    if (f) await f.close();
    await pool?.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});
