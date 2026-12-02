// Targeted writes (#283 step 3). A transaction with `load` sees only the rows
// its steps select, on PostgreSQL and in memory alike:
// - a partial load never deletes or reorders data it didn't load;
// - reading anything it didn't load reruns it on the whole state, even when the
//   callback catches the error;
// - a partly loaded collection may gain rows only where they always go last
//   (router commands and the like); anywhere else the transaction reruns.
import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import { createStore, createServer, blank } from "../server.mjs";
import { createPostgresStore } from "../lib/postgres-store.mjs";
import { silentLogger } from "../lib/logger.mjs";

const url = process.env.TEST_DATABASE_URL;
const pgSkip = url ? false : "TEST_DATABASE_URL is not set";
let admin, pool;
const schema = `ndahi_targeted_writes_${process.pid}`;

test.before(async () => {
  if (pgSkip) return;
  admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`);
  pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 6 });
  const directory = new URL("../migrations/", import.meta.url);
  for (const file of (await readdir(directory)).filter((name) => /^\d+_.+\.sql$/.test(name)).sort()) {
    await pool.query(await readFile(new URL(file, directory), "utf8"));
  }
});
test.after(async () => {
  if (pgSkip) return;
  await pool.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

const seed = {
  customers: [{ id: "c1", phone: "650000001" }, { id: "c2", phone: "650000002" }, { id: "c3", phone: "650000003" }, { id: "c4", phone: "650000004" }],
  vouchers: [
    { id: "v1", customerId: "c1", status: "active", code: "NC-AAAA-AAA1" },
    { id: "v2", customerId: "c2", status: "expired", code: "NC-AAAA-AAA2" },
    { id: "v3", customerId: "c1", status: "expired", code: "NC-AAAA-AAA3" },
    { id: "v4", customerId: "c3", status: "active", code: "NC-AAAA-AAA4" },
  ],
  routerCommands: [{ id: "router:sync_voucher:v1", kind: "router_command", action: "sync_voucher", targetId: "v1", status: "processed" },
    { id: "router:sync_voucher:v4", kind: "router_command", action: "sync_voucher", targetId: "v4", status: "processed" }],
  outages: [{ id: "o1", status: "fixed" }],
};
const stores = {
  memory: { skip: false, make: async () => {
    const store = createStore({ persistent: false, verifyTargeted: false });
    await store.transaction((s) => { Object.assign(s, structuredClone(seed)); });
    return store;
  } },
  postgres: { skip: pgSkip, make: async () => {
    await pool.query("TRUNCATE customers, vouchers, payments, events, app_settings CASCADE");
    const store = createPostgresStore({ pool, initialState: blank });
    await store.transaction((s) => { Object.assign(s, structuredClone(seed)); });
    return store;
  } },
};

for (const [name, { skip, make }] of Object.entries(stores)) {
  // The capped logs (#283): log, sec and audit put each new entry first. A
  // transaction that loaded none of a log, or only some entries, may still add
  // entries; they go before every existing one and nothing else moves.
  test(`${name}: a log gains entries without being loaded, newest first, and the rest is untouched`, { skip }, async () => {
    const store = await make();
    await store.transaction((s) => {
      s.events = [{ id: "e2", type: "newer" }, { id: "e1", type: "older" }];
      s.securityEvents = [{ id: "s3", type: "customer.pin.failed", meta: { phone: "650000001" } }, { id: "s2", type: "other" }, { id: "s1", type: "customer.pin.failed", meta: { phone: "650000002" } }];
      s.auditLogs = [{ id: "a1", action: "kept" }];
    });
    const before = store.stats.fullFallbacks;
    let counted;
    await store.transaction((s) => {
      // What the request helpers do: add at the front, then cut to the cap.
      s.events.unshift({ id: "e3", type: "first write" }); s.events = s.events.slice(0, 500);
      s.events.unshift({ id: "e4", type: "second write" }); s.events = s.events.slice(0, 500);
      counted = s.securityEvents.filter((e) => e.type === "customer.pin.failed").map((e) => e.id);
      s.securityEvents.unshift({ id: "s4", type: "customer.pin.failed", meta: { phone: "650000001" } }); s.securityEvents = s.securityEvents.slice(0, 500);
      s.auditLogs.unshift({ id: "a2", action: "added" });
    }, { load: [{ rows: { events: { id: [] }, securityEvents: { type: ["customer.pin.failed"] }, auditLogs: { id: [] } } }] });
    assert.deepEqual(counted, ["s3", "s1"], "the entries its limit counts, in the log's order");
    assert.equal(store.stats.fullFallbacks, before, "no rerun on the whole state");
    const after = await store.snapshot();
    assert.deepEqual(after.events.map((e) => e.id), ["e4", "e3", "e2", "e1"]);
    assert.deepEqual(after.securityEvents.map((e) => e.id), ["s4", "s3", "s2", "s1"]);
    assert.deepEqual(after.auditLogs.map((e) => e.id), ["a2", "a1"]);
    // Any other partly loaded collection still reruns on the whole state when it gains a row.
    await store.transaction((s) => { s.outages.unshift({ id: "o-new", status: "live" }); }, { load: [{ rows: { outages: { id: [] } } }] });
    assert.equal(store.stats.fullFallbacks, before + 1);
  });

  // A router command is queued under an id made from what it is for, so the
  // same id comes round again (a bundle synced when it started and again when
  // it resumes). A transaction that did not load the earlier command would
  // add a second row under its id: PostgreSQL refuses that row, every time it
  // is retried. It reruns on the whole state, which finds the command.
  test(`${name}: adding a row whose id the collection already holds reruns on the whole state, which finds it`, { skip }, async () => {
    const store = await make(), before = { ...store.stats };
    const order = (await store.snapshot()).routerCommands.map((c) => c.id);
    const queue = (targetId) => store.transaction((s) => {
      const id = `router:sync_voucher:${targetId}`, existing = s.routerCommands.find((c) => c.id === id);
      if (existing) Object.assign(existing, { status: "queued", attempts: 0 });
      else s.routerCommands.push({ id, kind: "router_command", action: "sync_voucher", targetId, status: "queued", attempts: 0 });
      return existing ? "queued again" : "added";
    }, { load: [{ rows: { vouchers: { id: [targetId] }, routerCommands: { id: ["router:sync_usage:global"] } } }] });
    assert.equal(await queue("v1"), "queued again", "the answer of the run that saw the earlier command");
    assert.equal(store.stats.fullFallbacks - before.fullFallbacks, 1, "one rerun on the whole state, not a failure");
    let s = await store.snapshot();
    assert.deepEqual(s.routerCommands.map((c) => [c.id, c.status]), [["router:sync_voucher:v1", "queued"], ["router:sync_voucher:v4", "processed"]], "one row for the id, in its place");
    // A command that really is new is added after the others, on its own rows.
    assert.equal(await queue("v2"), "added");
    assert.equal(store.stats.fullFallbacks - before.fullFallbacks, 1);
    s = await store.snapshot();
    assert.deepEqual(s.routerCommands.map((c) => c.id), [...order, "router:sync_voucher:v2"]);
  });

  test(`${name}: a partial load never deletes or reorders what it didn't load`, { skip }, async () => {
    const store = await make(), before = store.stats.fullFallbacks;
    let seen;
    await store.transaction((s) => {
      seen = s.vouchers.map((v) => v.id);
      // Remove one loaded bundle and change the other; empty a whole collection loaded by id.
      s.vouchers = s.vouchers.filter((v) => v.id !== "v3");
      s.vouchers[0].status = "paused";
      s.customers = [];
    }, { load: [{ rows: { vouchers: { customerId: ["c1"] }, customers: { id: ["c4"] } } }] });
    assert.deepEqual(seen, ["v1", "v3"]);
    assert.equal(store.stats.fullFallbacks, before, "no rerun on the whole state");
    const after = await store.snapshot();
    assert.deepEqual(after.vouchers.map((v) => [v.id, v.status]), [["v1", "paused"], ["v2", "expired"], ["v4", "active"]]);
    assert.deepEqual(after.customers.map((c) => c.id), ["c1", "c2", "c3"]);
    assert.deepEqual(after.outages, seed.outages);
    assert.equal(after.routerCommands.length, 2);
  });

  test(`${name}: reading anything not loaded reruns on the whole state, even if caught`, { skip }, async () => {
    const store = await make(), before = store.stats.fullFallbacks, runs = [];
    await store.transaction((s) => {
      let outages;
      try { outages = s.outages.length; } catch { outages = "unloaded"; }
      runs.push({ vouchers: s.vouchers.length, outages });
      s.vouchers[0].status = "checked";
    }, { load: [{ rows: { vouchers: { id: ["v1"] } } }] });
    assert.deepEqual(runs, [{ vouchers: 1, outages: "unloaded" }, { vouchers: 4, outages: 1 }]);
    assert.equal(store.stats.fullFallbacks, before + 1);
    assert.equal((await store.snapshot()).vouchers.find((v) => v.id === "v1").status, "checked");
    // A setting that wasn't named reruns too.
    const settingRuns = [];
    await store.transaction((s) => { settingRuns.push("run"); settingRuns.push(s.catalogue?.mode ?? "none"); }, { load: [{ rows: { vouchers: { id: ["v1"] } } }] });
    assert.deepEqual(settingRuns, ["run", "run", "none"]);
  });

  test(`${name}: new rows go last in appendable collections, and rerun elsewhere`, { skip }, async () => {
    const store = await make(), before = store.stats.fullFallbacks;
    await store.transaction((s) => {
      s.routerCommands.push({ id: "router:disconnect_voucher:v1", kind: "router_command", action: "disconnect_voucher", targetId: "v1", status: "queued" });
    }, { load: [{ rows: { routerCommands: { id: ["router:disconnect_voucher:v1"] } } }] });
    assert.equal(store.stats.fullFallbacks, before, "appended without the whole state");
    assert.deepEqual((await store.snapshot()).routerCommands.map((c) => c.id),
      ["router:sync_voucher:v1", "router:sync_voucher:v4", "router:disconnect_voucher:v1"]);
    // A new bundle always goes first (#679), so a partly loaded vouchers collection places it without the whole state.
    let runs = 0;
    await store.transaction((s) => {
      runs++;
      s.vouchers.unshift({ id: "v5", customerId: "c1", status: "available", code: "NC-AAAA-AAA5" });
    }, { load: [{ rows: { vouchers: { customerId: ["c1"] } } }] });
    assert.equal(runs, 1);
    assert.equal(store.stats.fullFallbacks, before);
    assert.deepEqual((await store.snapshot()).vouchers.map((v) => v.id), ["v5", "v1", "v2", "v3", "v4"]);
    // A plan added to a partly loaded catalogue: its place among the plans not loaded is unknown.
    runs = 0;
    await store.transaction((s) => {
      runs++;
      s.bundles.push({ id: "plan-new", name: "New plan", price: 100 });
    }, { load: [{ rows: { bundles: { id: ["no-such-plan"] } } }] });
    assert.equal(runs, 2);
    assert.equal(store.stats.fullFallbacks, before + 1);
    assert.equal((await store.snapshot()).bundles.at(-1).id, "plan-new");
  });
}

test("postgres: appended rows follow the last row even when it wasn't loaded", { skip: pgSkip }, async () => {
  const store = await stores.postgres.make();
  for (const id of ["a", "b"]) {
    await store.transaction((s) => { s.routerCommands.push({ id: `router:mark_inactive:${id}`, kind: "router_command", action: "mark_inactive", targetId: id, status: "queued" }); },
      { load: [{ rows: { routerCommands: { id: [`router:mark_inactive:${id}`] } } }] });
  }
  const { rows } = await pool.query("SELECT id, ordinal FROM events WHERE kind = 'router_command' ORDER BY ordinal, id");
  assert.deepEqual(rows.map((r) => r.id), ["router:sync_voucher:v1", "router:sync_voucher:v4", "router:mark_inactive:a", "router:mark_inactive:b"]);
  assert.ok(rows[2].ordinal > rows[1].ordinal && rows[3].ordinal > rows[2].ordinal);
});

test("housekeeping touches only what could change, and still expires, resumes and tidies", async () => {
  let now = new Date("2030-03-01T10:00:00Z");
  const store = createStore({ persistent: false, verifyTargeted: false });
  const iso = (ms) => new Date(+now + ms).toISOString();
  await store.transaction((s) => {
    s.customers.push({ id: "c", phone: "670000301" });
    s.vouchers.push(
      { id: "ends", customerId: "c", status: "active", expiresAt: iso(60000), quotaBytes: null, usedBytes: 0 },
      { id: "old", customerId: "c", status: "expired", expiresAt: iso(-864e5), quotaBytes: null, usedBytes: 0 },
      { id: "bonus", customerId: "c", status: "expired", expiresAt: iso(-1000) },
      { id: "paused", customerId: "c", status: "paused", expiresAt: iso(-1000), pausedFor: { voucherId: "bonus", remainingMs: 36e5 } },
    );
    s.sessions.push({ id: "online", voucherId: "ends", status: "online", lastSeenAt: iso(-3600000) });
    s.dashboardSessions.push({ id: "gone", customerId: "c", tokenHash: "x", expiresAt: iso(-1) }, { id: "live", customerId: "c", tokenHash: "y", expiresAt: iso(864e5) });
  });
  const server = createServer({ store, now: () => now, validateConfig: false, logger: silentLogger,
    env: { NODE_ENV: "test", PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", LOG_LEVEL: "silent", STORE_TARGETED_READS: "true" } });
  const handler = server.listeners("request")[0];
  now = new Date(+now + 120000);
  const fallbacks = store.stats.fullFallbacks;
  await handler.housekeeping();
  const s = await store.snapshot();
  const status = Object.fromEntries(s.vouchers.map((v) => [v.id, v.status]));
  assert.deepEqual(status, { ends: "expired", old: "expired", bonus: "expired", paused: "active" });
  assert.equal(s.sessions[0].status, "inactive");
  assert.deepEqual(s.dashboardSessions.map((x) => x.id), ["live"]);
  assert.ok(s.routerCommands.some((c) => c.id === "router:disconnect_voucher:ends"));
  assert.ok(s.routerCommands.some((c) => c.id === "router:sync_voucher:paused"));
  // The expired bundle with nothing to do was never part of the pass; the
  // router commands it queued were appended. Its log notes need the whole state.
  assert.ok(store.stats.fullFallbacks - fallbacks <= 1);
});
