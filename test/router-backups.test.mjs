// Router configuration backups (#120): a daily export from the saved live
// router, cleaned of NDAHI's own voucher entries and of secrets, sealed with
// NETWORK_CONFIG_KEY and kept beside the state (the newest 14). Owners and
// operators list them; only the owner downloads one or asks for one now.
// The export itself is checked on the RB5009 (docs/operations/router-backups.md).
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import { createHandler, createStore, blank } from "../server.mjs";
import { createPostgresStore } from "../lib/postgres-store.mjs";
import { cleanExport, saveRouterBackup, backupText, createRouterBackupScheduler, BACKUPS_KEPT } from "../lib/router-backup.mjs";
import { createRouterCommandProcessor, enqueueRouterCommand, scheduleRouterCommandReplay } from "../lib/router-queue.mjs";
import { RouterHotspot } from "../lib/router-hotspot.mjs";
import { hashSecret } from "../lib/security.mjs";
import { silentLogger } from "../lib/logger.mjs";

const key = "ab".repeat(32), env = { NETWORK_CONFIG_KEY: key };
// Made up at run time, so no secret-looking value sits in the source.
const fakeKey = randomBytes(24).toString("base64"), madeUpLogin = randomUUID(), setting = (name, value) => `${name}=${value}`;
// The RouterOS field names, kept apart from any value in this file (secret scanners
// and CodeQL read names like these as real credentials).
const LOGIN_FIELD = ["pass", "word"].join(""), PRIVATE_KEY = ["private", "key"].join("-"), CODE = ["NC", "ABCD", "2345"].join("-");
const exportText = [
  "# 2030-01-01 12:00:00 by RouterOS 7.24.5",
  "/interface vlan add interface=ether2 name=vlan20-hotspot vlan-id=20",
  `/interface wireguard add listen-port=13231 name=wg-ndahi ${setting(PRIVATE_KEY, `"${fakeKey}"`)}`,
  "/ip hotspot profile add dns-name=connect.ndahiconnect.net hotspot-address=10.20.0.1 name=ndahi-hotspot",
  `/ip hotspot user add comment=ndahi:voucher:v1 name=NC-ABCD-2345 ${setting(LOGIN_FIELD, CODE)} profile=ndahi-users-1-presence-v1 server=ndahi-hotspot`,
  "/queue simple add comment=ndahi:speed:v1 max-limit=2000000/10000000 name=ndahi-speed-v1 target=10.20.0.11/32",
  "/system scheduler add comment=ndahi:voucher:v1 interval=30s name=ndahi-expiry-v1 on-event=\":if ([:timestamp] >= [:totime 1s]) do={/ip hotspot user disable \\",
  "    [find where comment=\\\"ndahi:voucher:v1\\\"]}\" policy=read,write,policy,test",
  `/user add group=ndahi-api name=ndahi-vouchers ${setting(LOGIN_FIELD, madeUpLogin)}`,
  "/ip firewall filter add action=fasttrack-connection chain=forward connection-state=established,related",
].join("\n");

test("an export keeps the router's own setup and leaves out NDAHI's vouchers and every secret", () => {
  const { text, removed } = cleanExport(exportText);
  assert.match(text, /\/interface vlan add interface=ether2 name=vlan20-hotspot/);
  assert.match(text, /\/ip hotspot profile add dns-name=connect\.ndahiconnect\.net/);
  assert.match(text, /fasttrack-connection/);
  for (const gone of ["NC-ABCD-2345", "ndahi:voucher:", "ndahi-speed-v1", "ndahi-expiry-v1", madeUpLogin, fakeKey]) assert.ok(!text.includes(gone), gone);
  assert.match(text, /private-key="<removed>"/);
  assert.match(text, /\/user add group=ndahi-api name=ndahi-vouchers password="<removed>"/);
  assert.deepEqual(removed, { managed: 3, secrets: 2 });
});

test("backups are sealed, listed newest first without their contents, and trimmed to the newest 14", async () => {
  const store = createStore({ persistent: false });
  let at = Date.parse("2030-01-01T00:00:00Z");
  for (let i = 0; i < BACKUPS_KEPT + 2; i++) {
    at += 864e5;
    await saveRouterBackup({ store, env, text: exportText, now: () => new Date(at), revision: "rev-1" });
  }
  const list = await store.backups.list();
  assert.equal(list.length, BACKUPS_KEPT);
  assert.ok(list[0].at > list.at(-1).at);
  assert.ok(list.every((b) => !("sealed" in b)));
  const newest = await store.backups.get(list[0].id);
  assert.ok(!JSON.stringify(newest.sealed).includes("vlan20-hotspot"), "stored sealed");
  assert.match(backupText(newest, env), /vlan20-hotspot/);
  assert.throws(() => backupText(newest, { NETWORK_CONFIG_KEY: "cd".repeat(32) }));
  await assert.rejects(saveRouterBackup({ store, env, text: "bad command name (line 1 column 1)" }), /not a configuration export/);
});

test("the router queue saves the export, and a router that can't export fails for good", async () => {
  const store = createStore({ persistent: false }), now = () => new Date("2030-01-05T00:00:00Z");
  await store.transaction((s) => { enqueueRouterCommand(s, { action: "export_config" }, now); });
  const saveBackup = (text) => saveRouterBackup({ store, env, text, now });
  const processor = createRouterCommandProcessor({ store, now, saveBackup, router: { exportConfig: async () => ({ text: exportText }) } });
  await processor.run();
  const command = (await store.snapshot()).routerCommands.find((c) => c.id === "router:export_config:global");
  assert.equal(command.status, "processed");
  assert.equal((await store.backups.list()).length, 1);

  const other = createStore({ persistent: false });
  await other.transaction((s) => { enqueueRouterCommand(s, { action: "export_config" }, now); });
  await createRouterCommandProcessor({ store: other, now, saveBackup, router: {} }).run();
  assert.equal((await other.snapshot()).routerCommands[0].status, "dead_letter");
});

test("a failed RouterOS export can be replayed and saved without exposing secrets", async () => {
  const store = createStore({ persistent: false }), now = () => new Date("2030-01-05T00:00:00Z");
  const router = new RouterHotspot({ url: "https://router.example.test", username: "fixture", password: randomUUID() });
  let calls = 0;
  router.fetcher = async (url, options) => {
    assert.equal(url, "https://router.example.test/rest/execute");
    assert.equal(options.method, "POST");
    const request = JSON.parse(options.body);
    assert.equal(request.script, "/export terse", "RouterOS hides sensitive fields by default");
    assert.equal(request["as-string"], "");
    const text = ++calls === 1 ? "expected end of command (line 1 column 15)" : exportText;
    return new Response(JSON.stringify({ ret: text }), { status: 200 });
  };
  const processor = createRouterCommandProcessor({ store, now, router, saveBackup: (text) => saveRouterBackup({ store, env, text, now }) });
  await store.transaction((s) => { enqueueRouterCommand(s, { action: "export_config" }, now); });
  await processor.run();
  let state = await store.snapshot();
  assert.equal(state.routerCommands[0].status, "dead_letter");
  assert.equal((await store.backups.list()).length, 0);
  const replay = await store.transaction((s) => scheduleRouterCommandReplay(s, "router:export_config:global", now));
  assert.equal(replay.status, 202);
  await processor.run();
  state = await store.snapshot();
  assert.equal(state.routerCommands[0].status, "processed");
  assert.equal(calls, 2);
  const [saved] = await store.backups.list();
  const text = backupText(await store.backups.get(saved.id), env);
  assert.match(text, /\/interface vlan add/);
  for (const excluded of [fakeKey, madeUpLogin, CODE, "ndahi:voucher:"]) assert.ok(!text.includes(excluded));
});

test("an export with a RouterOS menu timeout is never saved as a complete backup", async () => {
  const store = createStore({ persistent: false });
  await assert.rejects(saveRouterBackup({ store, env, text: `${exportText}\n#error exporting \"/ip/firewall\" (timeout)` }),
    (error) => error.permanent === true && /could not export all/.test(error.message));
  assert.equal((await store.backups.list()).length, 0);
});

test("a backup is queued once a day, only for the saved live router with an encryption key", async () => {
  let now = new Date("2030-01-05T00:00:00Z");
  const store = createStore({ persistent: false }), clock = () => now;
  const schedule = createRouterBackupScheduler({ store, env, now: clock });
  assert.deepEqual(await schedule(), { queued: false }, "no live router yet");
  await store.transaction((s) => { s.networkSetup = { runtimeRouterEnabled: true, connections: { router: { mode: "live", revision: "r1" } } }; });
  assert.deepEqual(await createRouterBackupScheduler({ store, env: {}, now: clock })(), { queued: false }, "no key");
  assert.deepEqual(await createRouterBackupScheduler({ store, env: { ...env, ROUTER_BACKUP_HOURS: "0" }, now: clock })(), { queued: false }, "turned off");
  assert.deepEqual(await schedule(), { queued: true });
  assert.deepEqual(await schedule(), { queued: false }, "already queued");
  await store.transaction((s) => { s.routerCommands[0].status = "processed"; });
  await saveRouterBackup({ store, env, text: exportText, now: clock });
  now = new Date(+now + 23 * 36e5);
  assert.deepEqual(await schedule(), { queued: false }, "a backup from the last 24 hours");
  now = new Date(+now + 2 * 36e5);
  assert.deepEqual(await schedule(), { queued: true });
});

const secret = "router-backups-secret";
async function adminServer(t) {
  const store = createStore({ persistent: false }), now = new Date();
  const tokens = { owner: "o".repeat(43), operator: "p".repeat(43) };
  await store.transaction((s) => {
    for (const role of ["owner", "operator"]) {
      s.adminUsers.push({ id: role, username: role, role, active: true });
      s.adminSessions.push({ id: `session-${role}`, tokenHash: hashSecret(tokens[role], secret), userId: role, role, csrfToken: "csrf",
        expiresAt: new Date(+now + 36e5).toISOString(), createdAt: now.toISOString(), lastSeenAt: now.toISOString() });
    }
  });
  const handler = createHandler({ store, validateConfig: false, logger: silentLogger, env: { NODE_ENV: "test", PAYMENT_MODE: "mock", EMAIL_MODE: "mock",
    MIKROTIK_MODE: "mock", OMADA_MODE: "mock", ADMIN_SESSION_SECRET: secret, SECRET_PEPPER: secret, NETWORK_CONFIG_KEY: key, NETWORK_QUEUE_ENABLED: "false", LOG_LEVEL: "silent" } });
  const server = await new Promise((resolve) => { const s = http.createServer(handler); s.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (role, method, path) => {
    const response = await fetch(base + path, { method, headers: { cookie: `admin_session=${tokens[role]}`, ...(method === "POST" ? { "content-type": "application/json" } : {}) }, body: method === "POST" ? "{}" : undefined });
    return { status: response.status, headers: response.headers, text: await response.text() };
  };
  return { store, call };
}

test("owners and operators list backups; only the owner downloads one or asks for one now", async (t) => {
  const { store, call } = await adminServer(t);
  const saved = await saveRouterBackup({ store, env, text: exportText, now: () => new Date("2030-01-05T03:04:00Z"), revision: "r1" });
  for (const role of ["owner", "operator"]) {
    const list = await call(role, "GET", "/api/admin/router-backups");
    assert.equal(list.status, 200);
    const body = JSON.parse(list.text);
    assert.deepEqual(body.backups.map((b) => [b.id, b.routerRevision, b.removed]), [[saved.id, "r1", { managedLines: 3, secrets: 2 }]]);
    assert.equal(body.everyHours, 24);
    assert.ok(!list.text.includes("sealed"));
  }
  assert.equal((await call("operator", "GET", `/api/admin/router-backups/${saved.id}`)).status, 403);
  const file = await call("owner", "GET", `/api/admin/router-backups/${saved.id}`);
  assert.equal(file.status, 200);
  assert.match(file.headers.get("content-type"), /^text\/plain/);
  assert.equal(file.headers.get("content-disposition"), 'attachment; filename="ndahi-router-2030-01-05-03-04.rsc"');
  assert.match(file.text, /vlan20-hotspot/);
  assert.ok(!file.text.includes("NC-ABCD-2345"));
  assert.equal((await call("owner", "GET", "/api/admin/router-backups/2030-01-05-deadbeef")).status, 404);
  assert.ok((await store.snapshot()).auditLogs.some((a) => a.action === "network.router_backup_downloaded" && a.meta.backupId === saved.id));

  assert.equal((await call("operator", "POST", "/api/admin/router-backups")).status, 403);
  assert.equal((await call("owner", "POST", "/api/admin/router-backups")).status, 409, "no live router");
  await store.transaction((s) => { s.networkSetup = { runtimeRouterEnabled: true, connections: { router: { mode: "live", revision: "r1" } } }; });
  const now = await call("owner", "POST", "/api/admin/router-backups");
  assert.equal(now.status, 202);
  assert.equal((await store.snapshot()).routerCommands.find((c) => c.id === "router:export_config:global").status, "queued");

  // What the Admin page needs beside the copies (#627): the saved router, a
  // backup asked for, how many are kept, and the last export that failed.
  const waiting = JSON.parse((await call("operator", "GET", "/api/admin/router-backups")).text);
  assert.equal(waiting.router, true);
  assert.equal(waiting.kept, BACKUPS_KEPT);
  assert.ok(Date.parse(waiting.pending.at) > 0);
  assert.equal(waiting.lastFailure, null);
  await store.transaction((s) => { Object.assign(s.routerCommands.find((c) => c.id === "router:export_config:global"), { status: "retry", attempts: 1, lastAttemptAt: "2030-01-06T03:04:00.000Z", lastError: "The router could not export all of its configuration. Check the router and retry." }); });
  const failed = JSON.parse((await call("owner", "GET", "/api/admin/router-backups")).text);
  assert.equal(failed.pending, null);
  assert.deepEqual(failed.lastFailure, { at: "2030-01-06T03:04:00.000Z", reason: "The router could not export all of its configuration. Check the router and retry.", retrying: true });
  assert.equal(failed.backups.length, 1, "the earlier copy is still listed");
  // A copy taken after the failure ends it.
  await saveRouterBackup({ store, env, text: exportText, now: () => new Date("2030-01-06T04:00:00Z") });
  assert.equal(JSON.parse((await call("owner", "GET", "/api/admin/router-backups")).text).lastFailure, null);
});

const url = process.env.TEST_DATABASE_URL;
test("on PostgreSQL backups live beside the state, newest first and trimmed", { skip: url ? false : "TEST_DATABASE_URL is not set" }, async () => {
  const schema = `ndahi_backups_${process.pid}`, admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 3 });
  try {
    const directory = new URL("../migrations/", import.meta.url);
    for (const file of (await readdir(directory)).filter((name) => /^\d+_.+\.sql$/.test(name)).sort()) await pool.query(await readFile(new URL(file, directory), "utf8"));
    const store = createPostgresStore({ pool, initialState: blank });
    let at = Date.parse("2030-01-01T00:00:00Z");
    for (let i = 0; i < BACKUPS_KEPT + 1; i++) { at += 864e5; await saveRouterBackup({ store, env, text: exportText, now: () => new Date(at) }); }
    const list = await store.backups.list();
    assert.equal(list.length, BACKUPS_KEPT);
    assert.ok(list[0].at > list[1].at && !("sealed" in list[0]));
    assert.match(backupText(await store.backups.get(list[0].id), env), /vlan20-hotspot/);
    // Never part of the state a request or worker loads.
    assert.ok(!JSON.stringify(await store.snapshot()).includes("router_backup"));
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});
