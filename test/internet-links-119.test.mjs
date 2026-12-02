// The site's internet links (#119): which default route carries traffic, each
// link in use, ready or down, when the site moved to the backup and back, the
// audit entry for each switch, and "Slower than usual" for customers while the
// backup is in use. RouterOS replies are canned JSON for a read-only check, as
// in service-health.test.mjs; nothing here sends a command that changes the
// router. The router's own failover is checked on site (docs/operations/internet-links.md).
import test from "node:test";
import assert from "node:assert/strict";
import { createStore } from "../server.mjs";
import { seal } from "../lib/network-secrets.mjs";
import { createServiceHealth } from "../lib/service-health.mjs";
import { linksFromRoutes, linksState, trackLinks, savedLinks } from "../lib/internet-links.mjs";

const route = (gateway, distance, active, extra = {}) => ({ "dst-address": "0.0.0.0/0", gateway, distance: String(distance), active: String(active), inactive: String(!active), ...(active ? { "immediate-gw": `${gateway}%${extra.port}` } : {}), ...(extra.comment ? { comment: extra.comment } : {}) });
const ADDRESSES = [{ address: "192.168.1.123/24", interface: "ether1" }, { address: "192.168.8.100/24", interface: "ether2" }, { address: "10.20.0.1/24", interface: "vlan20-hotspot" }];
const PORTS = [{ name: "ether1", comment: "Starlink" }, { name: "ether2", comment: "MTN 4G" }, { name: "vlan20-hotspot" }];
const two = (mainUp) => [route("192.168.1.1", 1, mainUp, { port: "ether1" }), route("192.168.8.1", 2, !mainUp, { port: "ether2" })];

test("the default routes become links: main first, names and ports from the router", () => {
  const links = linksFromRoutes(two(true), ADDRESSES, PORTS);
  assert.deepEqual(links.map((l) => [l.name, l.role, l.port, l.active, l.gateway]), [["Starlink", "main", "ether1", true, "192.168.1.1"], ["MTN 4G", "backup", "ether2", false, "192.168.8.1"]]);
  // The standing-by route has no next hop yet: its port is the one whose network holds its gateway.
  assert.equal(linksFromRoutes(two(false), ADDRESSES, PORTS)[0].port, "ether1");
  // A route's own comment names the link; without any comment the port does. Other tables and disabled routes aren't links.
  assert.deepEqual(linksFromRoutes([{ ...route("192.168.1.1", 1, true, { port: "ether1", comment: "Fibre" }) }, { ...route("10.9.0.1", 1, true, { port: "wg0" }), "routing-table": "vpn" }, { ...route("192.168.8.1", 2, false, { port: "ether2" }), disabled: "true" }], ADDRESSES, [])
    .map((l) => [l.name, l.port]), [["Fibre", "ether1"]]);
  assert.deepEqual(linksFromRoutes([route("192.168.8.1", 2, false, { port: "ether2" })], ADDRESSES, []).map((l) => l.name), ["ether2"]);
  assert.deepEqual(linksFromRoutes(undefined), []);
});

test("a reading says which link is in use, which is ready and which is down", () => {
  const read = (mainUp, pings) => ({ links: linksFromRoutes(two(mainUp), ADDRESSES, PORTS).map((l, i) => ({ ...l, ...pings[i] })) });
  const ok = (ms, mbps) => ({ pingMs: ms, lossPercent: 0, ...(mbps === undefined ? {} : { mbps }) }), none = { pingMs: null, lossPercent: 100 };
  const main = linksState(read(true, [ok(24, 41), ok(61)]));
  assert.deepEqual([main.mode, main.inUse, main.links.map((l) => [l.state, l.pingMs, l.mbps])], ["main", "ether1", [["in_use", 24, 41], ["ready", 61, null]]]);
  // The router passed the main link over: it is down, whatever its own gateway answers.
  const backup = linksState(read(false, [ok(2), ok(61, 9)]));
  assert.deepEqual([backup.mode, backup.inUse, backup.links.map((l) => l.state)], ["backup", "ether2", ["down", "in_use"]]);
  // The link in use doesn't reach the internet and nothing else carries traffic.
  assert.deepEqual([linksState(read(true, [none, ok(61)])).mode, linksState(read(true, [none, ok(61)])).links.map((l) => l.state)], ["down", ["down", "ready"]]);
  assert.equal(linksState(read(false, [none, none])).mode, "down");
  // A backup whose gateway doesn't answer isn't ready.
  assert.deepEqual(linksState(read(true, [ok(24, 41), none])).links.map((l) => l.state), ["in_use", "down"]);
  // A slow or lossy link in use is still in use.
  assert.equal(linksState(read(true, [{ pingMs: 400, lossPercent: 33, mbps: 1 }, ok(61)])).links[0].slow, true);
  // One link only: the site today.
  assert.deepEqual(linksState({ links: linksFromRoutes([route("192.168.1.1", 1, true, { port: "ether1" })], ADDRESSES, PORTS).map((l) => ({ ...l, ...ok(24, 18.2) })) }).mode, "main");
});

test("tracking keeps since when, the missed checks and when the backup was last used", () => {
  const state = (mainUp) => linksState({ links: linksFromRoutes(two(mainUp), ADDRESSES, PORTS).map((l) => ({ ...l, pingMs: 30, lossPercent: 0, mbps: l.active ? 20 : undefined })) });
  const a = trackLinks(null, state(true), "2026-11-23T09:00:00Z");
  assert.deepEqual([a.mode, a.since, a.switched], ["main", "2026-11-23T09:00:00.000Z", false]);
  const b = trackLinks(a, state(true), "2026-11-23T09:01:00Z");
  assert.deepEqual([b.since, b.switched], ["2026-11-23T09:00:00.000Z", false], "the same mode keeps its start");
  const c = trackLinks(b, state(false), "2026-11-23T13:20:00Z");
  assert.deepEqual([c.mode, c.since, c.switched, c.from], ["backup", "2026-11-23T13:20:00.000Z", true, "main"]);
  assert.deepEqual(c.links.map((l) => [l.state, l.downSince, l.missed]), [["down", "2026-11-23T13:20:00.000Z", 1], ["in_use", null, 0]]);
  const d = trackLinks(trackLinks(c, state(false), "2026-11-23T13:21:00Z"), state(false), "2026-11-23T13:22:00Z");
  assert.deepEqual([d.switched, d.links[0].missed, d.links[0].downSince], [false, 3, "2026-11-23T13:20:00.000Z"]);
  const e = trackLinks(d, state(true), "2026-11-23T13:54:00Z");
  assert.deepEqual([e.mode, e.switched, e.from, e.links[0].missed], ["main", true, "backup", 0]);
  assert.deepEqual(e.links[1].lastUsed, { from: "2026-11-23T13:20:00.000Z", to: "2026-11-23T13:54:00.000Z" }, "Last used 14:20–14:54");
  // What is kept between restarts carries no readings, and a restart continues from it.
  const saved = savedLinks(e);
  assert.deepEqual(Object.keys(saved.links[0]).sort(), ["downSince", "lastUsed", "missed", "name", "port", "role", "state", "usedFrom"]);
  assert.equal(trackLinks(saved, state(true), "2026-11-23T14:00:00Z").since, e.since);
});

const KEY = "c".repeat(64), ROUTER = "https://router.example.test";
const env = { NETWORK_CONFIG_KEY: KEY, NETWORK_ALLOWED_ORIGINS: ROUTER, MIKROTIK_MODE: "live", PAYMENT_MODE: "mesomb", EMAIL_MODE: "resend", OMADA_MODE: "standalone" };
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function router(site) {
  const calls = [];
  const fetcher = async (url, init) => {
    const path = String(url).replace(ROUTER + "/rest/", ""), body = init.body ? JSON.parse(init.body) : undefined;
    calls.push([init.method, path, body]);
    if (path === "system/resource") return reply({ version: "7.24.5 (stable)" });
    if (path === "ip/hotspot/active") return reply([{ ".id": "*1" }]);
    if (path.startsWith("ip/route")) return reply(two(site.mainUp));
    if (path === "ip/address") return reply(ADDRESSES);
    if (path === "interface") return reply(PORTS);
    if (path === "ping") return reply([{ seq: "0" }, body.address === "1.1.1.1" && site.internet === false ? { sent: "3", received: "0", "packet-loss": "100" } : { sent: "3", received: "3", "packet-loss": "0", "avg-rtt": body.address === "1.1.1.1" ? (site.mainUp ? "24ms" : "61ms") : "2ms" }]);
    if (path === "interface/monitor-traffic") return reply([{ "rx-bits-per-second": site.mainUp ? "41000000" : "9000000" }]);
    return reply({}, 404);
  };
  return { fetcher, calls };
}

test("the minute check tracks the links, records each switch once and reads the router only", async () => {
  const store = createStore({ persistent: false });
  await store.transaction((s) => { s.networkSetup = { connections: { router: { kind: "router", mode: "live", secret: seal({ url: ROUTER, username: "ndahi", password: "x" }, { NETWORK_CONFIG_KEY: KEY }) } } }; });
  const site = { mainUp: true }, { fetcher, calls } = router(site), switches = [];
  let at = new Date("2026-11-23T13:19:00Z");
  const health = createServiceHealth({ store, env, now: () => at, fetcher, recordSwitch: async (tracked) => { switches.push([tracked.from, tracked.mode, tracked.since]); } });
  assert.equal(health.internet(), null, "nothing before the first reading");
  await health.run();
  let internet = health.internet();
  assert.deepEqual([internet.mode, internet.inUse, internet.links.map((l) => [l.name, l.role, l.port, l.state, l.pingMs, l.mbps])], ["main", "ether1", [["Starlink", "main", "ether1", "in_use", 24, 41], ["MTN 4G", "backup", "ether2", "ready", 2, null]]]);
  assert.deepEqual(switches, [], "the first reading is not a switch");
  // The uplink card still reports the link in use.
  assert.deepEqual(health.view({ payments: [] }).find((c) => c.id === "uplink").detail.values, { ms: 24, mbps: 41 });
  // Starlink stops: the router's backup route becomes the one in use.
  site.mainUp = false; at = new Date("2026-11-23T13:20:00Z");
  await health.run();
  internet = health.internet();
  assert.deepEqual([internet.mode, internet.since, internet.links.map((l) => l.state)], ["backup", "2026-11-23T13:20:00.000Z", ["down", "in_use"]]);
  at = new Date("2026-11-23T13:21:00Z"); await health.run();
  assert.deepEqual(switches, [["main", "backup", "2026-11-23T13:20:00.000Z"]], "once, not every minute");
  // The backup loses the internet too, then Starlink returns.
  site.internet = false; at = new Date("2026-11-23T13:31:00Z"); await health.run();
  assert.equal(health.internet().mode, "down");
  site.internet = true; site.mainUp = true; at = new Date("2026-11-23T13:45:00Z"); await health.run();
  assert.deepEqual(switches.map(([from, to]) => [from, to]), [["main", "backup"], ["backup", "down"], ["down", "main"]]);
  // Read-only: GETs, RouterOS's own ping and monitor-traffic, nothing else.
  assert.deepEqual([...new Set(calls.filter(([method]) => method !== "GET").map(([, path]) => path))].sort(), ["interface/monitor-traffic", "ping"]);
  assert.deepEqual([...new Set(calls.filter(([method]) => method === "GET").map(([, path]) => path.split("?")[0]))].sort(), ["interface", "ip/address", "ip/hotspot/active", "ip/route", "system/resource"]);
});

test("a switch is in the audit log and the dashboard, and customers are told while the backup is in use", async (t) => {
  const { createServer } = await import("../server.mjs"), { hashSecret } = await import("../lib/security.mjs");
  const store = createStore({ persistent: false }), secret = "links-secret", site = { mainUp: true };
  await store.transaction((s) => {
    s.networkSetup = { connections: { router: { kind: "router", mode: "live", secret: seal({ url: ROUTER, username: "ndahi", password: "x" }, { NETWORK_CONFIG_KEY: KEY }) } } };
    for (const role of ["owner", "auditor"]) { s.adminUsers.push({ id: role, username: role, role, active: true, passkeys: [] });
      s.adminSessions.push({ userId: role, role, tokenHash: hashSecret(`t-${role}`, secret), csrfToken: `c-${role}`, expiresAt: "2099-01-01T00:00:00.000Z" }); }
    s.customers.push({ id: "c1", name: "Amina N.", phone: "670001245", status: "active", createdAt: "2026-09-12T08:00:00.000Z", pinHash: "x", passkeys: [] });
    s.dashboardSessions.push({ id: "s1", customerId: "c1", tokenHash: hashSecret("t-customer", secret), csrfToken: "c", expiresAt: "2099-01-01T00:00:00.000Z" });
  });
  const server = createServer({ store, validateConfig: false, routerFetch: router(site).fetcher, env: { ...env, NODE_ENV: "test", ADMIN_SESSION_SECRET: secret, CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret,
    SESSION_COOKIE_SECURE: "false", ADMIN_APP_URL: "http://admin.test", ALLOWED_ADMIN_ORIGINS: "http://admin.test", BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const admin = async (path, role, data) => { const r = await fetch(base + path, { method: data ? "POST" : "GET", headers: { "content-type": "application/json", cookie: `admin_session=t-${role}`, origin: "http://admin.test", "x-csrf-token": `c-${role}` }, body: data ? JSON.stringify(data) : undefined }); return { status: r.status, body: await r.json() }; };
  const customer = async () => (await fetch(base + "/api/account/dashboard", { headers: { cookie: "customer_session=t-customer" } })).json();

  assert.equal((await admin("/api/admin/dashboard", "owner")).body.internet, null, "before the first reading");
  // "Test both links" reads them now and answers with them.
  const first = await admin("/api/admin/service-health/test", "owner", { service: "uplink" });
  assert.deepEqual([first.body.internet.mode, first.body.internet.links.map((l) => [l.name, l.state])], ["main", [["Starlink", "in_use"], ["MTN 4G", "ready"]]]);
  assert.equal((await customer()).outage, null, "nothing for customers on the main link");
  // The main link stops answering.
  site.mainUp = false;
  await admin("/api/admin/service-health/test", "owner", { service: "uplink" });
  const dash = (await admin("/api/admin/dashboard", "owner")).body;
  assert.deepEqual([dash.internet.mode, dash.internet.links.map((l) => l.state)], ["backup", ["down", "in_use"]]);
  assert.equal(JSON.stringify(dash.internet).includes("192.168."), false, "no addresses leave the API");
  const state = await store.snapshot();
  const logged = state.auditLogs.filter((a) => a.action === "network.uplink_switched");
  assert.deepEqual(logged.map((a) => [a.actor, a.meta.from, a.meta.to, a.meta.link, a.meta.port, a.meta.mainLink]), [["system", "main", "backup", "MTN 4G", "ether2", "Starlink"]]);
  assert.deepEqual([state.networkUplink.mode, state.networkUplink.inUse], ["backup", "ether2"], "kept for a restart");
  // Customers: "Slower than usual", since the switch.
  const notice = (await customer()).outage;
  assert.deepEqual([notice.state, notice.since], ["backup", dash.internet.since]);
  // Back on the main link: one more entry, and the notice goes.
  site.mainUp = true;
  await admin("/api/admin/service-health/test", "owner", { service: "uplink" });
  assert.equal((await customer()).outage, null);
  assert.deepEqual((await store.snapshot()).auditLogs.filter((a) => a.action === "network.uplink_switched").map((a) => a.meta.to), ["main", "backup"]);
});
