// Measures API request cost against PostgreSQL as stored data grows, with
// targeted reads on and off (STORE_TARGETED_READS), in one run.
//
//   BENCH_DATABASE_URL=postgres://… node scripts/benchmark-api-reads.mjs [--scales=100x3,300x8] [--modes=off,on] [--out=file.json]
//     [--routes=all]       every signed-in page, PIN sign-in and voucher codes as well as the polled routes
//     [--workers=off|text] skip the worker passes, or keep those whose name contains the text
//     [--billing=off]      skip the billing pass (minutes long on the whole state)
//     [--history=double]   then double the audit, event and security logs and time the routes again
//     [--only=text]        time only the routes whose name contains the text
//     [--confirm=on]       also time confirming a payment by webhook
//
// It works only inside its own new schema, which it drops at the end, so any
// disposable or development database will do. Never point it at production: it
// loads synthetic customers and runs the billing worker against them. Synthetic
// records are cloned from the shapes the real purchase flow produces (mock
// provider, no network calls). The load generator shares the process with the
// API, so absolute numbers are local; compare the on/off columns and the growth.
import http from "node:http";
import { writeFile, readdir, readFile } from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import pg from "pg";
import argon2 from "argon2";
import { createHandler, blank } from "../server.mjs";
import { createPostgresStore } from "../lib/postgres-store.mjs";
import { hashSecret } from "../lib/security.mjs";
import { silentLogger } from "../lib/logger.mjs";
import { MockRouterOSAdapter } from "../lib/routeros.mjs";
import { createUsageSyncScheduler } from "../lib/router-reconciliation.mjs";
import { wholeStateStore } from "../lib/store-selection.mjs";
import { enqueuePaymentWebhook } from "../lib/payment-webhooks.mjs";

const url = process.env.BENCH_DATABASE_URL;
if (!url) { console.error("Set BENCH_DATABASE_URL to a disposable PostgreSQL database."); process.exit(2); }
const arg = (name, fallback) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ?? fallback;
const scales = arg("scales", "100x3,300x8,600x20,1000x40").split(",").map((s) => s.split("x").map(Number));
const modes = arg("modes", "off,on").split(",").filter((mode) => ["off", "on"].includes(mode));
// --workers=off skips the worker passes; any other text keeps the workers whose name contains it.
const workerFilter = arg("workers", "on"), workersWanted = workerFilter !== "off";
const progress = (text) => process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${text}\n`);
const secret = "benchmark-secret", schema = `ndahi_bench_${process.pid}`, origin = "http://customer.bench";
const env = (extra) => ({ NODE_ENV: "production", PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock",
  SECRET_PEPPER: secret, CUSTOMER_SESSION_SECRET: secret, ADMIN_SESSION_SECRET: secret, SESSION_COOKIE_SECURE: "false",
  CUSTOMER_APP_URL: origin, ADMIN_APP_URL: "http://admin.bench", BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false",
  SECURITY_ALERTS_ENABLED: "false", PAYMENT_WEBHOOK_REPLAY_ENABLED: "false", LOG_LEVEL: "silent", ...extra });
const round = (x) => Math.round(x * 10) / 10;
const stats = (values) => {
  const v = [...values].sort((a, b) => a - b), at = (q) => v[Math.min(v.length - 1, Math.floor(v.length * q))];
  return { n: v.length, median: round(at(0.5)), p95: round(at(0.95)), p99: round(at(0.99)), max: round(v.at(-1)) };
};
const PIN = "482916";

// The mock router, reporting usage for every active bundle as the site's
// router does each minute: a little more data each read, one device online.
class BenchRouter extends MockRouterOSAdapter {
  bundles = [];
  reads = 0;
  async readUsage() {
    this.reads++;
    return this.bundles.map((voucherId, i) => ({ voucherId, usedBytes: this.reads * 1e6, counterBytes: this.reads * 1e6,
      devices: [{ mac: `02:00:00:${[i >> 16, i >> 8, i].map((n) => (n & 255).toString(16).padStart(2, "0").toUpperCase()).join(":")}`,
        address: `10.20.${(i >> 8) & 255}.${i & 255}`, sessionId: `*${i}`, startedAt: new Date(Date.now() - 6e5).toISOString(), usedBytes: this.reads * 1e6 }] }));
  }
}
const router = new BenchRouter();
// The periodic workers server.mjs runs, in its timer order. `usageRead`
// queues the minute's usage read as the scheduler does against a live router.
const workers = (h, usageRead) => [
  ["usage read: queue, claim, complete (60 s)", async () => { await usageRead(); await h.routerProcessor.run(); }],
  ["housekeeping (30 s)", () => h.housekeeping()],
  ["store worker (15 s)", () => h.storeCommerce.run()],
  ["billing (30 s)", () => h.billing.run()],
  ["transactional emails (30 s)", () => h.transactionalEmails.run()],
  ["security alerts (30 s)", () => h.securityAlerts.run()],
  ["webhook replay (30 s)", () => h.webhookProcessor.run()],
  ["router queue (15 s)", () => h.routerProcessor.run()],
  ["usage sync schedule", () => h.scheduleUsageSync()],
  ["usage alerts + notifications (15 s)", () => h.sendUsageAlerts()],
  ["router reconciliation", () => h.reconcileRouter()],
  ["payment reconciliation", () => h.reconcilePayments()],
  ["service health (60 s)", () => h.serviceHealth.run()],
  ["device places (60 s)", () => h.devicePlaces.run()],
];
// A pass's time and its longest event-loop stall (lag of a 5 ms timer).
async function stall(run) {
  let last = performance.now(), worst = 0;
  const tick = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last - 5); last = now; }, 5);
  const started = performance.now();
  try { await run(); } catch { /* a failing pass still counts its time */ }
  const ms = performance.now() - started;
  await new Promise((resolve) => setTimeout(resolve, 10));
  clearInterval(tick);
  return { ms: round(ms), stallMs: round(Math.max(0, worst)) };
}

const admin = new pg.Client({ connectionString: url });
await admin.connect();
await admin.query(`CREATE SCHEMA ${schema}`);
const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 12 });
const servers = [];
async function serve(handler) {
  const server = await new Promise((resolve) => { const s = http.createServer(handler); s.listen(0, "127.0.0.1", () => resolve(s)); });
  servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (method, path, { cookie, body, headers = {}, from = origin } = {}) => {
    const started = performance.now();
    const response = await fetch(base + path, { method, headers: { ...(method === "POST" ? { "content-type": "application/json", origin: from } : {}),
      ...(cookie ? { cookie } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    // What the API reports it spent in the store (Server-Timing, #283).
    const db = Number(/db;dur=([0-9.]+)/.exec(response.headers.get("server-timing") || "")?.[1]);
    return { status: response.status, ms: performance.now() - started, bytes: text.length, db: Number.isFinite(db) ? db : null };
  };
}

try {
  const directory = new URL("../migrations/", import.meta.url);
  for (const file of (await readdir(directory)).filter((name) => /^\d+_.+\.sql$/.test(name)).sort()) {
    await pool.query(await readFile(new URL(file, directory), "utf8"));
  }
  const store = createPostgresStore({ pool, initialState: blank });
  const handlers = { on: createHandler({ store, router, validateConfig: false, logger: silentLogger, env: env({ STORE_TARGETED_READS: "true" }) }),
    off: createHandler({ store, router, validateConfig: false, logger: silentLogger, env: env({ STORE_TARGETED_READS: "false" }) }) };
  const live = { MIKROTIK_MODE: "live", MIKROTIK_API_URL: "http://router.bench" };
  const usageRead = { on: createUsageSyncScheduler({ store, env: live }), off: createUsageSyncScheduler({ store: wholeStateStore(store), env: live }) };
  const call = { on: await serve(handlers.on), off: await serve(handlers.off) };
  // Payment start needs a provider: the mock one is refused in production mode, so
  // those routes run on the same store with the test mode's settings (#677).
  // Their provider confirms what it is asked about, so a webhook can settle a payment (#679).
  const provider = { mesomb: { async createPayment(payment) { return { providerReference: `bench-${payment.id}` }; },
    async verifyPayment(payment) { return { status: "paid", providerReference: `bench-${payment.id}`, transactionReference: payment.id, amount: payment.amount, currency: payment.currency }; } } };
  const payHandlers = { on: createHandler({ store, router, payments: provider, validateConfig: false, logger: silentLogger, env: env({ NODE_ENV: "test", PAYMENT_MODE: "mesomb", STORE_TARGETED_READS: "true" }) }),
    off: createHandler({ store, router, payments: provider, validateConfig: false, logger: silentLogger, env: env({ NODE_ENV: "test", PAYMENT_MODE: "mesomb", STORE_TARGETED_READS: "false" }) }) };
  const paying = { on: await serve(payHandlers.on), off: await serve(payHandlers.off) };
  // Record shapes from the real flow: a guest purchase, mock confirmation and voucher sign-in.
  const setup = await serve(createHandler({ store, validateConfig: false, logger: silentLogger, env: env({ NODE_ENV: "test" }) }));
  const bought = await setup("POST", "/api/purchase", { body: { phone: "670000001", name: "Template", planId: "weekly", requestKey: "t".repeat(40) } });
  if (bought.status !== 201) throw Error("template purchase failed");
  const template = await store.snapshot();
  await setup("POST", `/api/payments/${template.payments[0].id}/confirm`, { body: {} });
  const confirmed = await store.snapshot(), voucher = confirmed.vouchers[0];
  await setup("POST", "/api/vouchers/redeem", { body: { phone: "670000001", deviceId: "template", code: voucher.code } });
  const t = await store.snapshot();
  const shapes = { customer: t.customers[0], payment: t.payments[0], voucher: t.vouchers[0], session: t.sessions[0],
    pinHash: await argon2.hash(PIN, { type: argon2.argon2id }) };

  const results = [];
  for (const [customers, perCustomer] of scales) {
    const fixture = build(shapes, customers, perCustomer);
    await load(pool, fixture.state);
    router.bundles = fixture.state.vouchers.filter((v) => v.status === "active").map((v) => v.id);
    const size = (await pool.query(`SELECT (SELECT count(*) FROM payments)::int AS payments, (SELECT count(*) FROM vouchers)::int AS vouchers,
      (SELECT count(*) FROM events)::int AS events, pg_database_size(current_database())::bigint AS bytes`)).rows[0];
    const signedIn = fixture.sessions[Math.floor(fixture.sessions.length / 2)];
    const cookie = `customer_session=${signedIn.token}`, payment = fixture.state.payments.find((p) => p.customerId === signedIn.customerId);
    const ownVoucher = fixture.state.vouchers.find((v) => v.customerId === signedIn.customerId);
    // The owner's session for the admin overview pages (#683), and what their searches look for.
    const staff = { cookie: `admin_session=${fixture.admin.token}` }, someone = fixture.state.customers[Math.floor(customers / 3)];
    const routes = [
      ["GET /api/plans", "GET", "/api/plans", {}],
      ["GET /api/status", "GET", "/api/status", {}],
      ["GET /api/account/bundle-status (Home poll)", "GET", "/api/account/bundle-status", { cookie }],
      ["GET /api/account/payments/:id/status (checkout poll)", "GET", `/api/account/payments/${payment.id}/status`, { cookie }],
      ["POST /api/account/gift/recipient (CSRF check + write)", "POST", "/api/account/gift/recipient", { cookie, body: { phone: "650099999" }, headers: { "x-csrf-token": signedIn.csrf } }],
      ["GET /api/account/dashboard (not yet targeted)", "GET", "/api/account/dashboard", { cookie }],
      ...(arg("routes") === "all" ? [
        ["GET /api/account/security", "GET", "/api/account/security", { cookie }],
        ["GET /api/account/notifications", "GET", "/api/account/notifications", { cookie }],
        ["GET /api/account/wifi-devices", "GET", "/api/account/wifi-devices", { cookie }],
        ["GET /api/account/device-management", "GET", "/api/account/device-management", { cookie }],
        ["GET /api/account/connectivity", "GET", "/api/account/connectivity", { cookie }],
        ["GET /api/account/rewards (page, #678)", "GET", "/api/account/rewards", { cookie }],
        ["GET /api/account/push", "GET", "/api/account/push", { cookie }],
        ["GET /api/account/hotspot-credentials", "GET", "/api/account/hotspot-credentials", { cookie }],
        ["GET /api/account/home (page, #678)", "GET", "/api/account/home", { cookie }],
        // A voucher's QR and PDF and a receipt (#678); the PDFs include drawing the file, which is fixed work.
        ["GET /api/account/vouchers/:id/qr (download, #678)", "GET", `/api/account/vouchers/${ownVoucher?.id}/qr`, { cookie }],
        ["GET /api/account/vouchers/:id/download (download, #678)", "GET", `/api/account/vouchers/${ownVoucher?.id}/download`, { cookie }],
        ["GET /api/account/payments/:id/receipt (download, #678)", "GET", `/api/account/payments/${payment.id}/receipt?format=json`, { cookie }],
        ["GET /api/account/store/context", "GET", "/api/account/store/context", { cookie }],
        ["GET /api/purchase/access", "GET", "/api/purchase/access", { cookie }],
        // Device actions (#681): the owner's list of connection requests, and a device reading a request with its key.
        ["GET /api/account/device-management/pairing (device action, #681)", "GET", "/api/account/device-management/pairing", { cookie }],
        ["POST /api/wifi/pairing/status (device action, #681)", "POST", "/api/wifi/pairing/status", { body: { id: "00000000-0000-4000-8000-000000000000", key: "a".repeat(32) } }],
        // Account changes (#680): the name, and signing out other devices.
        ["POST /api/account/profile/name (account change, #680)", "POST", "/api/account/profile/name", { cookie, headers: { "x-csrf-token": signedIn.csrf }, body: { name: "Bench Customer" } }],
        ["POST /api/account/security/logout-everywhere (account change, #680)", "POST", "/api/account/security/logout-everywhere", { cookie, headers: { "x-csrf-token": signedIn.csrf }, body: { keepCurrent: true } }],
        ["GET /api/store/catalogue", "GET", "/api/store/catalogue", {}],
        // Each call a different customer or code, so no limit is reached. PIN
        // sign-in includes the PIN hash check, which is fixed work by design.
        ["POST /api/account/login/pin (PIN sign-in)", "POST", "/api/account/login/pin", () => ({ body: { phone: fixture.next("idle"), pin: PIN } })],
        ["POST /api/vouchers/redeem (voucher code)", "POST", "/api/vouchers/redeem", () => ({ body: { phone: fixture.next("idle"), code: fixture.next("code"), deviceId: `bench-${randomUUID()}` } })],
        // Payment start (#677): a new number each call, and a signed-in renewal (after the first, "a payment is waiting").
        ["POST /api/purchase (payment start, new number)", "POST", "/api/purchase", () => ({ body: { phone: `66${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`, name: "Bench", planId: "weekly", network: "mtn", requestKey: randomUUID() } })],
        ["POST /api/account/plan/purchase (payment start, signed in)", "POST", "/api/account/plan/purchase", () => ({ cookie, headers: { "x-csrf-token": signedIn.csrf }, body: { action: "renew", planId: "weekly", network: "mtn", requestKey: randomUUID() } })],
        // The admin overview pages (#683): Payments as it opens, on a chip far down, for one customer (their
        // detail page), for a number, and for one letter, which matches nearly every payment; the three logs;
        // Cash & settlements for the week it opens on and for the month.
        ["GET /api/admin/records payments (overview, #683)", "GET", "/api/admin/records?collection=payments", staff],
        ["GET /api/admin/records payments, paid, page 40 (overview, #683)", "GET", "/api/admin/records?collection=payments&status=paid&page=40", staff],
        ["GET /api/admin/records payments, one customer's (overview, #683)", "GET", `/api/admin/records?collection=payments&q=${someone.id}&pageSize=50`, staff],
        ["GET /api/admin/records payments, a number (overview, #683)", "GET", `/api/admin/records?collection=payments&q=${someone.phone}`, staff],
        ["GET /api/admin/records payments, one letter (overview, #683)", "GET", "/api/admin/records?collection=payments&q=e", staff],
        ["GET /api/admin/records security (overview, #683)", "GET", "/api/admin/records?collection=security", staff],
        ["GET /api/admin/records events (overview, #683)", "GET", "/api/admin/records?collection=events", staff],
        ["GET /api/admin/records audit (overview, #683)", "GET", "/api/admin/records?collection=audit&pageSize=100", staff],
        ["GET /api/admin/cash week (overview, #683)", "GET", "/api/admin/cash?period=week", staff],
        ["GET /api/admin/cash month (overview, #683)", "GET", "/api/admin/cash?period=month", staff],
      ] : []),
    ];
    const callAll = call;
    const n = size.payments > 20000 ? 6 : size.payments > 5000 ? 10 : 20;
    const row = { customers, perCustomer, payments: size.payments, vouchers: size.vouchers, events: size.events, databaseMB: round(Number(size.bytes) / 1e6), routes: {} };
    // One route in one mode: a warm-up call, then `count` timed calls.
    async function time(mode, [name, method, path, options], count) {
      const each = () => (typeof options === "function" ? options() : options);
      const call = /payment start/.test(name) ? paying : callAll;
      await call[mode](method, path, each());
      const times = [], store = [];
      let status;
      for (let i = 0; i < count; i++) { const r = await call[mode](method, path, each()); times.push(r.ms); if (r.db !== null) store.push(r.db); status = r.status; }
      return { status, ...stats(times), ...(store.length ? { storeP95: stats(store).p95 } : {}) };
    }
    for (const route of routes) {
      if (arg("only") && !route[0].includes(arg("only"))) continue;
      progress(route[0]);
      row.routes[route[0]] = {};
      // The whole state takes over a second a call at the large scales; the targeted path can afford more
      // samples (the gift check allows only so many tries, so it keeps the smaller count).
      for (const mode of modes) row.routes[route[0]][mode] = await time(mode, route, mode === "on" && !/gift/.test(route[0]) ? Math.max(n, 30) : Math.min(n, 12));
    }
    // Confirming a payment (#679): a new number buys, then its webhook is processed (verified with the provider, settled, bundle issued).
    if (arg("confirm") === "on") {
      row.confirmation = {};
      for (const mode of modes) {
        const times = [];
        for (let i = 0; i < (mode === "on" ? 20 : 5); i++) {
          const requestKey = randomUUID();
          const bought = await paying[mode]("POST", "/api/purchase", { body: { phone: `65${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`, name: "Bench", planId: "weekly", network: "mtn", requestKey } });
          const paymentId = (await pool.query("SELECT id FROM payments WHERE payload->>'requestKey' = $1", [requestKey])).rows[0]?.id;
          if (bought.status !== 201 || !paymentId) throw Error("benchmark purchase failed");
          const event = await enqueuePaymentWebhook(store, "mesomb", { paymentId, transactionId: `bench-${paymentId}`, eventId: randomUUID() }, "{}", () => new Date());
          const at = performance.now();
          const reply = await payHandlers[mode].webhookProcessor.process(event.id);
          if (reply?.status !== 200) throw Error(`benchmark confirmation answered ${reply?.status}`);
          times.push(performance.now() - at);
        }
        row.confirmation[mode] = stats(times);
      }
      progress(`payment confirmation ${JSON.stringify(row.confirmation)}`);
    }
    // 16 different signed-in customers polling Home at the same moment.
    row.concurrent = {};
    for (const mode of modes) {
      const started = performance.now();
      const each = await Promise.all(fixture.sessions.slice(0, 16).map((s) => call[mode]("GET", "/api/account/bundle-status", { cookie: `customer_session=${s.token}` })));
      row.concurrent[mode] = { wallMs: round(performance.now() - started), ...stats(each.map((r) => r.ms)) };
    }
    // What Home asks for when it opens: the dashboard and security together,
    // then notifications and Wi-Fi devices. All four at once, as the wall time
    // one request for everything would have to beat (#283's Home bootstrap).
    row.home = {};
    if (arg("routes") === "all") for (const mode of modes) {
      const paths = ["/api/account/dashboard", "/api/account/security", "/api/account/notifications", "/api/account/wifi-devices"], walls = [], slowest = [];
      for (let i = 0; i < (mode === "on" ? 20 : 3); i++) {
        const started = performance.now(), each = await Promise.all(paths.map((path) => call[mode]("GET", path, { cookie })));
        walls.push(performance.now() - started); slowest.push(Math.max(...each.map((r) => r.ms)));
      }
      row.home[mode] = { "four at once, wall p50": stats(walls).median, "wall p95": stats(walls).p95, "slowest single p50": stats(slowest).median };
    }
    // One billing worker pass: up to 25 payments whose receipt email is not sent.
    row.billingRun = {};
    for (const mode of arg("billing", "on") === "off" ? [] : modes) {
      const before = store.stats.committed, started = performance.now();
      await handlers[mode].billing.run();
      row.billingRun[mode] = { ms: round(performance.now() - started), transactions: store.stats.committed - before };
    }
    // One pass of every periodic worker server.mjs starts (#283): its time and
    // the longest event-loop stall, which every request waits through. In
    // production they share one process with the requests.
    // "off" is the whole state everywhere (STORE_TARGETED_READS=false), as before #283.
    row.workers = {};
    if (workersWanted) {
      for (const mode of modes) {
        for (const [name, run] of workers(handlers[mode], usageRead[mode]).filter(([name]) => workerFilter === "on" || name.includes(workerFilter))) {
          progress(`${mode}: ${name}`);
          await run().catch(() => {});
          const passes = [];
          for (let i = 0; i < 3; i++) passes.push(await stall(run));
          row.workers[name] = { ...row.workers[name], [`${mode} ms`]: Math.max(...passes.map((p) => p.ms)), [`${mode} stall`]: Math.max(...passes.map((p) => p.stallMs)) };
        }
      }
    }
    // Request time must not grow with history (#283): the audit, event and
    // security logs twice as long, and the same routes on the targeted path again.
    if (arg("history") === "double" && modes.includes("on")) {
      // Timed again just before, so both sides are equally warm.
      const history = {};
      for (const route of routes) if (!/gift/.test(route[0])) history[route[0]] = await time("on", route, 30);
      progress("doubling the logs");
      await pool.query(`INSERT INTO audit_logs (id, ordinal, payload) SELECT id || '-again', ordinal + 1000000, payload FROM audit_logs`);
      await pool.query(`INSERT INTO events (kind, id, ordinal, payload) SELECT kind, id || '-again', ordinal + 1000000, payload FROM events WHERE kind IN ('application', 'security')`);
      await pool.query("ANALYZE");
      row.historyDoubled = {};
      for (const route of routes) {
        if (/gift/.test(route[0])) continue;
        const again = await time("on", route, 30), before = history[route[0]];
        row.historyDoubled[route[0]] = { "p50 before": before.median, "p50 doubled": again.median, "p95 before": before.p95, "p95 doubled": again.p95, "p95 change ms": round(again.p95 - before.p95) };
      }
    }
    results.push(row);
    console.log(`\n${customers} customers x ${perCustomer} bundles: ${size.payments} payments, ${size.events} event rows, ${row.databaseMB} MB`);
    console.table(Object.fromEntries(Object.entries(row.routes).map(([name, v]) => [name,
      Object.fromEntries(modes.flatMap((mode) => [[`${mode} p50`, v[mode].median], [`${mode} p95`, v[mode].p95], [`${mode} p99`, v[mode].p99],
        ...(mode === "on" && v[mode].storeP95 !== undefined ? [["on store p95", v[mode].storeP95]] : []), [`${mode} status`, v[mode].status]]))])));
    if (row.historyDoubled) console.table(row.historyDoubled);
    if (Object.keys(row.home).length) console.table(row.home);
    console.table({ "16 concurrent Home polls (wall ms)": Object.fromEntries(modes.map((mode) => [mode, row.concurrent[mode].wallMs])),
      ...(Object.keys(row.billingRun).length ? { "billing worker pass (ms)": Object.fromEntries(modes.map((mode) => [mode, row.billingRun[mode].ms])) } : {}) });
    if (workersWanted) console.table(row.workers);
  }
  const out = arg("out");
  if (out) await writeFile(out, JSON.stringify({ node: process.version, measuredAt: new Date().toISOString(), results }, null, 1));
} finally {
  for (const server of servers) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
  await pool.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
}

// Synthetic data: every customer has `perCustomer` bundles (a third have one
// active), a provider webhook per payment and the router jobs kept for 90 days;
// a sixth are signed in. Shapes come from the real flow above.
function build(shapes, count, perCustomer) {
  const now = Date.now(), iso = (ms) => new Date(ms).toISOString(), state = {
    customers: [], payments: [], vouchers: [], sessions: [], dashboardSessions: [], providerEvents: [], routerCommands: [], events: [], securityEvents: [], auditLogs: [],
    wifiDeviceGrants: [], adminUsers: [], adminSessions: [] };
  // The owner, signed in to Admin (#683).
  const admin = { id: randomUUID(), token: randomUUID() + randomUUID() };
  state.adminUsers.push({ id: admin.id, username: "bench-owner", displayName: "Bench Owner", role: "owner", active: true, passkeys: [], createdAt: iso(now - 864e5 * 60) });
  state.adminSessions.push({ id: randomUUID(), userId: admin.id, role: "owner", tokenHash: hashSecret(admin.token, secret), csrfToken: randomUUID(),
    expiresAt: iso(now + 864e5), createdAt: iso(now), lastSeenAt: iso(now) });
  const sessions = [];
  const symbols = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
  let seq = 1;
  const code = () => { let n = seq++, out = ""; for (let i = 0; i < 8; i++) { out = symbols[n % 31] + out; n = Math.floor(n / 31); } return `NC-${out.slice(0, 4)}-${out.slice(4)}`; };
  // Customers with no bundle running, taken one per sign-in or voucher code.
  const idle = [], codes = [];
  for (let i = 0; i < count; i++) {
    // One name in ten has letters beyond ASCII, as Cameroon's French names do: the Payments search checks those in JavaScript (#683).
    const customerId = randomUUID(), phone = String(650000000 + i), name = i % 10 === 0 ? `Hélène Customer ${i}` : `Customer ${i}`;
    state.customers.push({ ...structuredClone(shapes.customer), id: customerId, phone, name, email: `c${i}@example.test`, createdAt: iso(now - 864e5 * 30),
      pinHash: shapes.pinHash, pinCreatedAt: iso(now - 864e5 * 30) });
    if (i % 3 !== 0) idle.push(phone);
    // A saved device each, as customers who have connected through device approval have: anything that reads
    // "the customers with saved devices and their bundles" reads every customer's whole history here.
    state.wifiDeviceGrants.push({ id: createHash("sha256").update(customerId).digest("hex"), customerId, mac: `06:00:00:${[i >> 16, i >> 8, i].map((n) => (n & 255).toString(16).padStart(2, "0").toUpperCase()).join(":")}`,
      status: "approved", routerRevision: "bench", generation: randomUUID(), approvedAt: iso(now - 864e5), name: `Phone ${i}` });
    for (let k = 0; k < perCustomer; k++) {
      const paymentId = randomUUID(), voucherId = randomUUID(), active = k === 0 && i % 3 === 0;
      const created = now - (active ? 36e5 : 864e5 * (8 + k * 8));
      // Taken through MeSomb, as every payment in production is: Cash & settlements counts them (#683).
      state.payments.push({ ...structuredClone(shapes.payment), id: paymentId, customerId, payerPhone: phone, customerName: name, provider: "mesomb", providerReference: `mock-${randomUUID()}`,
        requestKey: randomUUID() + randomUUID(), createdAt: iso(created), confirmedAt: iso(created + 20000) });
      state.vouchers.push({ ...structuredClone(shapes.voucher), id: voucherId, paymentId, customerId, code: code(), status: active ? "active" : "expired",
        activatedAt: iso(created + 20000), expiresAt: iso(active ? now + 864e5 * 5 : created + 864e5 * 7), routerSyncStatus: "synced" });
      if (k < 2) state.sessions.push({ ...structuredClone(shapes.session), id: randomUUID(), voucherId, status: "inactive", lastSeenAt: iso(created + 72e5) });
      if (k < 4) for (const action of ["sync_voucher", "disconnect_voucher"]) state.routerCommands.push({ id: `router:${action}:${voucherId}`,
        kind: "router_command", action, targetId: voucherId, status: "processed", attempts: 1, at: iso(created + 21000), processedAt: iso(created + 26000) });
      state.providerEvents.push({ id: `webhook:mesomb:${createHash("sha256").update(paymentId).digest("hex")}`, kind: "payment_webhook", provider: "mesomb",
        payload: { paymentId, transactionId: randomUUID(), type: "payment.transaction.success" }, status: "processed", attempts: 1, at: iso(created + 19000) });
    }
    if (i % 6 === 0) {
      const token = randomUUID() + randomUUID(), csrf = randomUUID();
      sessions.push({ token, customerId, csrf });
      state.dashboardSessions.push({ id: randomUUID(), tokenHash: hashSecret(token, secret), customerId, role: "customer", csrfToken: csrf,
        expiresAt: iso(now + 864e5), createdAt: iso(now), lastSeenAt: iso(now) });
    }
  }
  for (let i = 0; i < 500; i++) state.events.push({ id: randomUUID(), type: "voucher.activated", meta: {}, at: iso(now - i * 6e4) });
  // The security and audit logs at their caps (500 and 1,000 rows), as a site that has run for a while has them.
  for (let i = 0; i < 500; i++) state.securityEvents.push({ id: randomUUID(), type: "customer.pin_login.succeeded", ip: "10.0.0.1", meta: { customerId: state.customers[i % count].id }, at: iso(now - i * 6e4) });
  // Every third audit entry names a customer or a payment, which the Audit log's On column looks up (#683).
  for (let i = 0; i < 1000; i++) state.auditLogs.push({ id: randomUUID(), action: i % 3 ? "voucher.viewed" : i % 2 ? "customer.updated" : "payment.support_verification.completed",
    actor: i % 3 ? "system" : "bench-owner", ip: "10.0.0.2", at: iso(now - i * 6e4),
    meta: i % 3 ? {} : i % 2 ? { customerId: state.customers[i % count].id } : { paymentId: state.payments[i % state.payments.length].id } });
  // Unused codes for the voucher-code route.
  for (let i = 0; i < 200; i++) {
    const unused = code();
    codes.push(unused);
    state.vouchers.push({ id: randomUUID(), code: unused, planId: "weekly", status: "available", quotaBytes: 5e9, usedBytes: 0, deviceLimit: 1, validityHours: 168 });
  }
  let fresh = 0;
  const next = (kind) => (kind === "idle" ? idle[(fresh++ * 7) % idle.length] : kind === "code" ? codes.pop() : String(660000000 + fresh++));
  return { state, sessions, next, admin };
}

async function load(pool, state) {
  await pool.query("TRUNCATE network_sessions, dashboard_sessions, admin_sessions, challenges, vouchers, payments, events, audit_logs, bundles, admin_users, customers, app_settings");
  const tables = { customers: ["customers"], payments: ["payments"], vouchers: ["vouchers"], sessions: ["network_sessions"], dashboardSessions: ["dashboard_sessions"],
    providerEvents: ["events", "provider"], routerCommands: ["events", "router_command"], events: ["events", "application"], securityEvents: ["events", "security"],
    auditLogs: ["audit_logs"], wifiDeviceGrants: ["challenges", "wifi_device_grant"], adminUsers: ["admin_users"], adminSessions: ["admin_sessions"] };
  for (const [key, [table, kind]] of Object.entries(tables)) {
    const rows = state[key].map((item, ordinal) => ({ id: String(item.id), ordinal, next: item }));
    for (let at = 0; at < rows.length; at += 4000) {
      const chunk = JSON.stringify(rows.slice(at, at + 4000));
      await pool.query(kind
        ? `INSERT INTO ${table} (kind, id, ordinal, payload) SELECT $2, i.id, i.ordinal, i.next FROM jsonb_to_recordset($1::jsonb) AS i(id text, ordinal integer, next jsonb)`
        : `INSERT INTO ${table} (id, ordinal, payload) SELECT i.id, i.ordinal, i.next FROM jsonb_to_recordset($1::jsonb) AS i(id text, ordinal integer, next jsonb)`,
      kind ? [chunk, kind] : [chunk]);
    }
  }
  await pool.query("ANALYZE");
}
