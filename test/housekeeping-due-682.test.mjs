// Housekeeping finds the bundles that are due by query (#682, part of #617),
// instead of loading every active, unused and paused bundle every 30 seconds.
// What it does to each kind of bundle is unchanged, in memory and on PostgreSQL.
import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import { createStore, createServer, blank } from "../server.mjs";
import { createPostgresStore } from "../lib/postgres-store.mjs";
import { silentLogger } from "../lib/logger.mjs";

const url = process.env.TEST_DATABASE_URL, schema = `ndahi_housekeeping_due_${process.pid}`;
let admin, pool;
test.before(async () => {
  if (!url) return;
  admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`);
  pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 6 });
  const directory = new URL("../migrations/", import.meta.url);
  for (const file of (await readdir(directory)).filter((name) => /^\d+_.+\.sql$/.test(name)).sort()) await pool.query(await readFile(new URL(file, directory), "utf8"));
});
test.after(async () => {
  if (!url) return;
  await pool.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

async function pass(store) {
  let now = new Date("2030-03-01T10:00:00.000Z");
  const iso = (ms) => new Date(+now + ms).toISOString(), DAY = 864e5;
  await store.transaction((s) => {
    s.customers.push({ id: "c", phone: "670000601" });
    s.storeOrders ??= [];
    s.storeOrders.push({ id: "o1", reference: "NS-1", status: "collected", bonus: { status: "given", voucherId: "bonus-late" } });
    s.vouchers.push(
      // Due on this pass, one for each thing housekeeping does to a bundle.
      { id: "ended", customerId: "c", status: "active", expiresAt: iso(60000), quotaBytes: null, usedBytes: 0 },
      { id: "used-up", customerId: "c", status: "active", expiresAt: iso(30 * DAY), quotaBytes: 5e9, usedBytes: 5e9 },
      { id: "code-late", status: "available", useBy: iso(30000), planId: "weekly" },
      { id: "reward-late", customerId: "c", status: "available", reward: { startBy: iso(30000) } },
      { id: "bonus-late", customerId: "c", status: "available", promotion: { rule: "customer_start", orderId: "o1", startBy: iso(30000) } },
      { id: "bonus-over", customerId: "c", status: "expired", expiresAt: iso(-1000) },
      { id: "waiting", customerId: "c", status: "paused", expiresAt: iso(-1000), pausedFor: { voucherId: "bonus-over", remainingMs: 36e5 } },
      // Not due: each sits just past the same condition.
      { id: "running", customerId: "c", status: "active", expiresAt: iso(30 * DAY), quotaBytes: null, usedBytes: 9e12 },
      { id: "has-data", customerId: "c", status: "active", expiresAt: iso(30 * DAY), quotaBytes: 5e9, usedBytes: 4.9e9 },
      { id: "code-fresh", status: "available", useBy: iso(60 * DAY), planId: "weekly" },
      { id: "code-undated", status: "available", planId: "weekly" },
      { id: "reward-fresh", customerId: "c", status: "available", reward: { startBy: iso(60 * DAY) } },
      { id: "bonus-fresh", customerId: "c", status: "available", promotion: { rule: "customer_start", orderId: "o1", startBy: iso(60 * DAY) } },
    );
    // The bundles a busy site holds: running, or unused with time left.
    for (let i = 0; i < 300; i++) s.vouchers.push(i % 2
      ? { id: `busy${i}`, customerId: "c", status: "active", expiresAt: iso((1 + i) * DAY), quotaBytes: null, usedBytes: i }
      : { id: `stock${i}`, status: "available", useBy: iso((1 + i) * DAY), planId: "weekly" });
  });
  const server = createServer({ store, now: () => now, validateConfig: false, logger: silentLogger,
    env: { NODE_ENV: "test", PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", LOG_LEVEL: "silent", STORE_TARGETED_READS: "true" } });
  const handler = server.listeners("request")[0];
  // Before any date has passed: the pass holds the bundle that is out of data and the paused one, not the 313.
  const early = await store.read([{ rows: { vouchers: { $match: "bundleDue", at: iso(5000) } } }]);
  assert.deepEqual(early.vouchers.map((v) => v.id), ["used-up", "waiting"]);
  now = new Date(+now + 120000);
  const due = await store.read([{ rows: { vouchers: { $match: "bundleDue", at: iso(5000) } } }]);
  assert.deepEqual(due.vouchers.map((v) => v.id).sort(), ["bonus-late", "code-late", "ended", "reward-late", "used-up", "waiting"]);
  await handler.housekeeping();
  const s = await store.snapshot(), status = Object.fromEntries(s.vouchers.filter((v) => !/^(busy|stock)/.test(v.id)).map((v) => [v.id, v.status]));
  assert.deepEqual(status, { ended: "expired", "used-up": "exhausted", "code-late": "expired", "reward-late": "expired", "bonus-late": "expired", "bonus-over": "expired", waiting: "active",
    running: "active", "has-data": "active", "code-fresh": "available", "code-undated": "available", "reward-fresh": "available", "bonus-fresh": "available" });
  assert.equal(s.vouchers.filter((v) => /^busy/.test(v.id)).every((v) => v.status === "active"), true);
  assert.equal(s.vouchers.filter((v) => /^stock/.test(v.id)).every((v) => v.status === "available"), true);
  assert.equal(s.vouchers.length, 313, "no bundle was dropped or reordered");
  assert.deepEqual(s.vouchers.slice(0, 3).map((v) => v.id), ["ended", "used-up", "code-late"]);
  for (const id of ["router:disconnect_voucher:ended", "router:disconnect_voucher:used-up", "router:sync_voucher:waiting"]) assert.ok(s.routerCommands.some((c) => c.id === id), id);
  assert.equal(s.storeOrders[0].bonus.status, "expired");
  // A second pass has nothing left to do, and reads nothing but itself.
  const fallbacks = store.stats.fullFallbacks;
  await handler.housekeeping();
  assert.equal(store.stats.fullFallbacks, fallbacks, "an idle pass never needs the whole state");
  assert.deepEqual((await store.read([{ rows: { vouchers: { $match: "bundleDue", at: iso(5000) } } }])).vouchers, []);
}

test("in memory: housekeeping holds only the bundles that are due, and does to each what it did", async () => {
  await pass(createStore({ persistent: false, verifyTargeted: false }));
});
test("on PostgreSQL: the same", { skip: url ? false : "TEST_DATABASE_URL is not set" }, async () => {
  await pass(createPostgresStore({ pool, initialState: blank }));
});
