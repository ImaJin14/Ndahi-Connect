import test from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { readFile, readdir } from "node:fs/promises";
import { createServer, createStore, createHandler, blank } from "../server.mjs";
import { createPostgresStore } from "../lib/postgres-store.mjs";
import { createPerformanceMetrics } from "../lib/performance.mjs";
import { withTiming, timedStore, serverTimingValue } from "../lib/server-timing.mjs";
import http from "node:http";

// #283 step 1: every API answer says how long the store took (db) and the rest
// (app), and the request histogram has a 30 ms bucket (the p95 target).
const TIMING = /^db;dur=(\d+(?:\.\d)?), app;dur=(\d+(?:\.\d)?)$/;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("store time leaves out the caller's own code inside a transaction", async () => {
  await withTiming(async () => {
    await timedStore(async (inside) => { await pause(15); await inside(() => pause(60)); });
    const [, db] = serverTimingValue(100).match(TIMING);
    assert.ok(Number(db) >= 10 && Number(db) < 50, `db ${db} counts the 15 ms, not the callback's 60`);
  });
  assert.equal(serverTimingValue(5), "db;dur=0, app;dur=5", "outside a request nothing is counted");
});

test("every API answer carries Server-Timing, errors and 404s included", async (t) => {
  const app = createServer({ store: createStore({ persistent: false }), validateConfig: false, env: { NODE_ENV: "test", BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", BOOTSTRAP_MODE: "false", LOG_LEVEL: "silent" } });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { app.closeAllConnections(); app.close(resolve); }));
  const base = `http://127.0.0.1:${app.address().port}`;
  for (const [path, status] of [["/api/plans", 200], ["/api/health", 200], ["/api/account/dashboard", 401], ["/api/nothing-here", 404]]) {
    const response = await fetch(base + path);
    assert.equal(response.status, status, path);
    assert.match(response.headers.get("server-timing") || "", TIMING, path);
    await response.arrayBuffer();
  }
});

test("the request histogram has 10 ms and 30 ms buckets", async () => {
  const metrics = createPerformanceMetrics({ enabled: true, token: "x".repeat(32) });
  metrics.observe("/api/account/login/pin", 200, 0.02);
  const text = await metrics.registry.metrics();
  assert.match(text, /ndahi_request_duration_seconds_bucket\{le="0\.01",[^}]*\} 0/);
  assert.match(text, /ndahi_request_duration_seconds_bucket\{le="0\.03",[^}]*\} 1/);
});

const url = process.env.TEST_DATABASE_URL;
test("PostgreSQL: the store's time shows as db", { skip: url ? false : "TEST_DATABASE_URL is not set", timeout: 60000 }, async (t) => {
  const schema = `ndahi_timing283_${process.pid}`, admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const dir = new URL("../migrations/", import.meta.url);
  for (const file of (await readdir(dir)).filter((x) => /^\d+_.+\.sql$/.test(x)).sort()) await pool.query(await readFile(new URL(file, dir), "utf8"));
  const store = createPostgresStore({ pool, initialState: blank });
  const server = http.createServer(createHandler({ store, validateConfig: false, env: { NODE_ENV: "test", LOG_LEVEL: "silent", NETWORK_QUEUE_ENABLED: "false", BILLING_WORKER_ENABLED: "false" } }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/plans`);
  const [, db] = response.headers.get("server-timing").match(TIMING);
  assert.ok(Number(db) > 0, "reading the catalogue takes store time");
});
