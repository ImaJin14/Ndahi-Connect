// The admin overview pages read in the database (#683, part of #617): the
// Payments list searched, counted and paged by query; the Security events,
// Events and Audit log lists from their one log (and, for the audit log, the
// staff and what its page's entries name); Cash & settlements from the
// period's gateway payments. Old against new: on the same store, every answer
// is exactly the whole-state answer (STORE_TARGETED_READS=false), rows,
// counts, order and wording, over searches, chips, page edges and empty
// results, in memory and on PostgreSQL, and no request falls back to the
// whole state.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import { createHandler, createStore, blank } from "../server.mjs";
import { createPostgresStore } from "../lib/postgres-store.mjs";
import { hashSecret } from "../lib/security.mjs";
import { silentLogger } from "../lib/logger.mjs";
import { queryRecords, parseRecordQuery, ownRowsPage } from "../lib/admin-records.mjs";
import { overviewLoads } from "../lib/api/admin-overview-loads.mjs";
import { voucherAccess, voucherReadState } from "../lib/voucher-access.mjs";
import { listedPage } from "../lib/store-selection.mjs";

const url = process.env.TEST_DATABASE_URL;
const skip = url ? false : "TEST_DATABASE_URL is not set";
const schema = `ndahi_overview_683_${process.pid}`, secret = ["overview", "683", "test", "pepper", "for", "sessions"].join("-");
let admin, pool;
test.before(async () => {
  if (skip) return;
  admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`);
  pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 8 });
  const directory = new URL("../migrations/", import.meta.url);
  for (const file of (await readdir(directory)).filter((name) => /^\d+_.+\.sql$/.test(name)).sort()) await pool.query(await readFile(new URL(file, directory), "utf8"));
});
test.after(async () => {
  if (skip) return;
  await pool.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});
const wipe = () => pool.query(`TRUNCATE customers, admin_users, bundles, payments, vouchers, network_sessions, dashboard_sessions, admin_sessions, challenges, events, audit_logs, app_settings CASCADE`);
const env = (targeted) => ({ NODE_ENV: "test", PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", SECRET_PEPPER: secret,
  CUSTOMER_SESSION_SECRET: secret, ADMIN_SESSION_SECRET: secret, SESSION_COOKIE_SECURE: "false", BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false",
  SECURITY_ALERTS_ENABLED: "false", PAYMENT_WEBHOOK_REPLAY_ENABLED: "false", HOUSEKEEPING_WORKER_ENABLED: "false", LOG_LEVEL: "silent", STORE_TARGETED_READS: targeted });

// Douala, 10 December 2026, mid-morning: the month, the week and today each start on a different day.
const NOW = new Date("2026-12-10T09:30:00.000Z");
const at = (days, hours = 0) => new Date(+NOW - days * 864e5 - hours * 36e5).toISOString();
const ROLES = ["owner", "operator", "auditor", "reseller"];

// Names in other alphabets and cases: JavaScript and PostgreSQL lower some of
// them differently (a dotted capital I, the Kelvin sign), which the search must not show.
const NAMES = ["Hélène Mbarga", "ÉLODIE NGO", "Çağla İnce", "Kelvin K Fon", "Awa Fon", "BRENDA TABI", null, undefined, "Ñora Eyenga", "Jean-Pierre Atangana", "  spaced  "];
const STATUSES = ["pending", "paid", "failed", "expired", "cancelled", "refund-pending", "refunded", "processing", undefined, "PAID"];
const ACTIONS = ["admin.login.pin_verified", "admin.login.succeeded", "admin.logout", "voucher.revoked", "voucher.generated", "payment.refund_requested",
  "payment.support_verification.completed", "customer.suspended", "customer.updated", "device.disconnected", "wifi_device.removed", "store.order.updated",
  "store.product.updated", "reseller.cash_received", "bundle.created", "network.setup.applied", "home.router.registered", "configuration.changed", "Voucher.Odd"];

function overview() {
  const s = { customers: [], payments: [], vouchers: [], adminUsers: [], adminSessions: [], auditLogs: [], securityEvents: [], events: [], storeProducts: [], storeOrders: [], bundles: [] };
  for (const [id, role, displayName] of [["owner1", "owner", "Patrick Owner"], ["operator1", "operator", ""], ["auditor1", "auditor", "Ada Auditor"], ["reseller1", "reseller", "Rita Reseller"]]) {
    s.adminUsers.push({ id: `u-${id}`, username: id, role, displayName, active: true, passkeys: [],
      ...(role === "reseller" ? { remittances: [{ amount: 15000, createdAt: at(0, 1) }, { amount: 4000, createdAt: at(3) }, { amount: 9000, createdAt: at(20) }, { amount: -5, createdAt: at(1) }, { amount: 700, createdAt: "not a date" }] } : {}) });
    s.adminSessions.push({ id: `as-${id}`, userId: `u-${id}`, role, tokenHash: hashSecret(`${id}-token`, secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" });
  }
  for (let i = 0; i < 14; i++) s.customers.push({ id: `cus-${i}`, phone: `67000${String(i).padStart(4, "0")}`, name: NAMES[i % NAMES.length] ?? `Customer ${i}`, createdAt: at(40 - i) });
  s.bundles.push({ id: "custom-night", name: "Custom Night", price: 700, quotaGb: 3, validityHours: 12, deviceLimit: 1 });
  s.storeProducts.push({ id: "prod-1", name: "Outdoor Router" }, { id: "prod-2", name: "Indoor Repeater" });
  // Payments: every status (and none, and one in capitals), names, numbers and references of every shape.
  for (let i = 0; i < 130; i++) {
    const customer = i % 9 === 4 ? null : s.customers[i % s.customers.length], provider = ["mesomb", "flutterwave", "mock"][i % 3];
    const status = STATUSES[i % STATUSES.length], reference = i % 5 === 0 ? undefined : i % 7 === 0 ? 900000 + i : `REF-${i}-Ab`;
    // Confirmed with the evidence a cash report needs (until the end of the test adds rows it flags).
    const settled = provider === "mock" || (["paid", "refund-pending", "refunded"].includes(status) && typeof reference === "string");
    s.payments.push({
      id: i % 10 === 3 ? `PAY-Ab${i}` : `pay-${String(i).padStart(3, "0")}`,
      ...(customer ? { customerId: customer.id } : {}),
      ...(i % 13 === 0 ? {} : { customerName: NAMES[(i * 7) % NAMES.length] }),
      provider,
      ...(reference === undefined ? {} : { providerReference: reference }),
      payerPhone: i % 11 === 0 ? 670100000 + i : `6701${String(i).padStart(5, "0")}`,
      ...(status === undefined ? {} : { status }),
      planId: i % 4 === 0 ? "custom-night" : "weekly", amount: 500 + (i % 6) * 250, fee: 10, total: 510 + (i % 6) * 250, currency: "XAF",
      network: ["mtn", "orange", "card"][i % 3], createdAt: at(i % 45, i % 24), ...(settled ? { confirmedAt: at(i % 45, i % 24) } : {}),
      ...(i % 17 === 0 ? { refund: { status: "completed" } } : {}),
      requestKey: `request-key-${i}`, ...(i % 8 === 0 ? { guestSetup: { token: `setup-${i}` } } : {}),
    });
  }
  for (let i = 0; i < 12; i++) {
    const payment = s.payments[i * 3];
    s.vouchers.push({ id: `vou-${i}`, code: `NC-OVRV-${1000 + i}`, planId: "weekly", status: i % 2 ? "active" : "expired", ...(payment.customerId ? { customerId: payment.customerId, paymentId: payment.id } : {}),
      ...(i % 3 === 0 ? { batchReference: `B-1110-0${i}` } : {}), createdAt: at(i), quotaBytes: 5e9, usedBytes: 1e9, deviceLimit: 1, expiresAt: at(-3) });
  }
  // Store orders, with their own gateway payments.
  for (let i = 0; i < 8; i++) {
    s.storeOrders.push({ id: `ord-${i}`, reference: `NS-2612-00${10 + i}`, status: "paid", ...(i % 2 ? { customerId: `cus-${i}` } : {}),
      payment: { provider: i % 4 === 3 ? "mock" : "mesomb", providerReference: `store-ref-${i}`, amount: 20000 + i * 1000, currency: "XAF", status: "paid", network: i % 2 ? "mtn" : "orange",
        ...(i % 4 === 1 ? {} : { confirmedAt: at(i * 4) }) } });
  }
  // The audit log, not in date order, with sign-ins that fold, times that tie or can't be read, and every kind of target.
  const actors = ["owner1", "operator1", "system", "ghost", "reseller1"];
  for (let i = 0; i < 150; i++) {
    const action = ACTIONS[i % ACTIONS.length], actor = actors[i % actors.length];
    const targets = [{ customerId: `cus-${i % 16}` }, { paymentId: s.payments[i % 40].id }, { productId: "prod-1" }, { bundleId: "custom-night" }, { bundleId: "custom-night", customerId: "cus-1" },
      { planId: "weekly" }, { voucherIds: [`vou-${i % 12}`, "vou-1"] }, { id: `ord-${i % 8}` }, { id: "prod-2" }, { resellerId: "u-reseller1" }, { userId: "u-operator1" },
      { quantity: 5, phone: "670000001", status: "sold" }, null, "free text", { customerId: "cus-404" }];
    s.auditLogs.push({ id: `aud-${i}`, action, actor, ip: `10.0.${i % 4}.${i}`, at: i % 23 === 0 ? "not a date" : at((i * 37) % 30, i % 5),
      ...(i % 41 === 7 ? {} : { meta: targets[i % targets.length] }) });
  }
  // A PIN step that a sign-in followed (folded) and one nobody followed (kept).
  s.auditLogs.push({ id: "aud-pin", action: "admin.login.pin_verified", actor: "owner1", ip: "10.9.9.9", at: at(0, 2) },
    { id: "aud-in", action: "admin.login.succeeded", actor: "owner1", ip: "10.9.9.9", at: new Date(Date.parse(at(0, 2)) + 120000).toISOString() },
    { id: "aud-pin-alone", action: "admin.login.pin_verified", actor: "operator1", ip: "10.9.9.8", at: at(0, 3) });
  for (let i = 0; i < 70; i++) s.securityEvents.push({ id: `sec-${i}`, type: ["customer.pin_login.failed", "customer.pin_login.succeeded", "admin.login.failed", "Rate_Limit.Hit"][i % 4],
    ...(i % 9 === 0 ? {} : { ip: `192.168.${i % 3}.${i}` }), meta: { customerId: `cus-${i % 14}` }, at: at(i % 20, i % 7) });
  for (let i = 0; i < 70; i++) s.events.push({ id: `evt-${i}`, type: ["voucher.activated", "payment.confirmed", "router.sync", "Hélène.noted"][i % 4],
    ...(i % 6 === 0 ? {} : { meta: i % 5 === 0 ? "plain text" : { phone: `67000${i}`, note: NAMES[i % NAMES.length], n: i, nested: { deep: "ÉCOLE" } } }), at: at(i % 20) });
  return s;
}

async function serve(t, store) {
  const call = {};
  for (const [mode, targeted] of [["on", "true"], ["off", "false"]]) {
    const server = await new Promise((resolve) => { const h = http.createServer(createHandler({ store, now: () => NOW, validateConfig: false, logger: silentLogger, env: env(targeted) })); h.listen(0, "127.0.0.1", () => resolve(h)); });
    t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
    call[mode] = async (role, path) => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { cookie: `admin_session=${role}1-token` } });
      const type = response.headers.get("content-type") || "";
      return { status: response.status, body: /json/.test(type) ? await response.json() : await response.text() };
    };
  }
  return call;
}
const records = (params) => `/api/admin/records?${new URLSearchParams(params)}`;

// The searches each list is asked for: letters and digits that match many rows,
// words in other cases and alphabets, punctuation, and nothing at all.
const SEARCHES = ["", "a", "6", "ab", "pay-1", "hél", "HÉLÈNE", "élodie", "i̇", "ı", "k", "K", "mesomb", "zz-none", "670100", "900", "ref-1", "%", "\"", "cus-1", "  awa ", "true", "a\u0000", "\\", "_"];

async function oldAgainstNew(t, store) {
  const call = await serve(t, store);
  const compare = async (role, path) => {
    const fallbacks = store.stats.fullFallbacks, targeted = store.stats.targeted;
    const actual = await call.on(role, path), expected = await call.off(role, path);
    assert.deepEqual(actual, expected, `${role} ${path}`);
    assert.equal(store.stats.fullFallbacks, fallbacks, `${role} ${path}: no rerun on the whole state`);
    return { actual, targeted: store.stats.targeted > targeted };
  };
  const counted = { payments: 0, audit: 0, security: 0, events: 0, cash: 0 };

  // Payments: every chip with a spread of searches, then the page edges.
  for (const status of ["", "paid", "pending", "refund-pending", "refunded", "PAID", "unknown", "paid\u0000"]) {
    for (const q of SEARCHES) {
      const { actual, targeted } = await compare("owner", records({ collection: "payments", q, status, pageSize: 7 }));
      assert.equal(actual.status, 200);
      assert.ok(targeted, "the list ran on a targeted load");
      counted.payments++;
    }
  }
  for (const pageSize of [1, 7, 25, 100]) for (const page of [1, 2, 5, 19, 20, 9999]) for (const q of ["", "a", "zz-none"]) {
    await compare("operator", records({ collection: "payments", q, page, pageSize }));
    counted.payments++;
  }
  const first = (await call.on("owner", records({ collection: "payments", pageSize: 100 }))).body;
  assert.equal(first.total, 130);
  assert.ok(first.items.every((p) => p.requestKey === undefined && p.guestSetup === undefined), "the list never shows a request key or a setup token");
  assert.deepEqual((await call.on("owner", records({ collection: "payments", q: "zz-none" }))).body, { collection: "payments", items: [], total: 0, page: 1, pageSize: 25, pages: 1,
    statuses: ["pending", "paid", "failed", "expired", "cancelled", "refund-pending", "refunded"] });

  // The logs: their searches, the audit chips (one area, a group, and one that matches nothing) and page edges, for each reader.
  for (const role of ROLES) {
    for (const collection of ["security", "events", "audit"]) {
      for (const q of SEARCHES) {
        await compare(role, records({ collection, q, pageSize: 9 }));
        counted[collection]++;
      }
      for (const [page, pageSize] of [[1, 100], [2, 25], [7, 25], [50, 3], [1, 1]]) {
        await compare(role, records({ collection, page, pageSize }));
        counted[collection]++;
      }
    }
    for (const status of ["money", "store", "vouchers", "customers", "signins", "admin", "voucher", "network", "nothing"]) {
      for (const q of ["", "o", "owner1", "10.0.1", "zz-none"]) {
        await compare(role, records({ collection: "audit", status, q, pageSize: 11 }));
        counted.audit++;
      }
    }
    // Refused queries and lists the role may not read answer as before.
    for (const path of [records({ collection: "payments", page: "0" }), records({ collection: "audit", pageSize: "101" }), records({ collection: "nope" }), records({ collection: "payments" }),
      records({ collection: "events" }), records({ collection: "payments", from: "2026-12-01" })]) await compare(role, path);
  }
  // Who and On, as drawn, came from the rows the load named.
  const audit = { items: [...(await call.on("owner", records({ collection: "audit", pageSize: 100 }))).body.items, ...(await call.on("owner", records({ collection: "audit", page: 2, pageSize: 100 }))).body.items] };
  assert.ok(audit.items.some((a) => a.target === "Outdoor Router") && audit.items.some((a) => a.target === "NS-2612-0012") && audit.items.some((a) => a.target === "B-1110-00"));
  assert.ok(audit.items.some((a) => a.actorName === "Patrick Owner") && audit.items.some((a) => a.method === "pin_passkey"));
  assert.ok(audit.items.some((a) => a.targetKind === "bundle"), "a bundle payment's number");

  // Cash & settlements, for each period and reader, as the data is and once it holds rows the report flags.
  for (const role of ROLES) for (const period of ["today", "week", "month", "year", ""]) {
    await compare(role, `/api/admin/cash${period ? `?period=${period}` : ""}`);
    counted.cash++;
  }
  const week = (await call.on("owner", "/api/admin/cash?period=week")).body;
  assert.equal(week.status, "available");
  assert.ok(week.sources.internet.payments > 0 && week.sources.store.payments > 0 && week.resellerCash.handoffs === 2, JSON.stringify(week));
  await store.transaction((s) => {
    // A day past November's end (read as 1 December), a time finer than a millisecond at the very start of
    // today (read as that start, but before it as text), and the same gateway payment saved twice.
    s.payments.push({ id: "late-rolled", customerId: "cus-1", provider: "mesomb", providerReference: "rolled-1", amount: 1000, currency: "XAF", status: "paid", network: "mtn", confirmedAt: "2026-11-31T10:00:00Z" },
      { id: "today-start", customerId: "cus-4", provider: "mesomb", providerReference: "start-1", amount: 1250, currency: "XAF", status: "paid", network: "orange", confirmedAt: "2026-12-09T23:00:00.0000001Z" });
    const copied = s.payments.find((p) => p.id === "pay-001");
    s.storeOrders.push({ id: "ord-dup", payment: { id: copied.id, provider: copied.provider, providerReference: copied.providerReference, amount: copied.amount, currency: "XAF", status: "paid", confirmedAt: copied.confirmedAt } });
  });
  for (const period of ["today", "week", "month"]) await compare("operator", `/api/admin/cash?period=${period}`);
  const month = (await call.on("operator", "/api/admin/cash?period=month")).body;
  assert.equal(month.status, "available");
  assert.equal(month.duplicateRecords, 1, "the same gateway payment saved twice is counted once");
  assert.ok((await call.on("operator", "/api/admin/cash?period=today")).body.sources.internet.payments >= 1, "a payment at the very start of today counts today");
  await store.transaction((s) => {
    s.payments.push({ id: "unreadable", customerId: "cus-2", provider: "flutterwave", providerReference: "odd-1", amount: 1000, currency: "XAF", status: "paid", confirmedAt: "2026-13-01T00:00:00Z" },
      { id: "old-unreadable", customerId: "cus-3", provider: "mesomb", providerReference: "odd-2", amount: 1000, currency: "XAF", status: "paid", confirmedAt: "sometime last year" });
  });
  for (const role of ROLES) for (const period of ["today", "week", "month"]) await compare(role, `/api/admin/cash?period=${period}`);
  const flagged = (await call.on("owner", "/api/admin/cash?period=today")).body;
  assert.equal(flagged.status, "needs_review");
  assert.ok(flagged.invalidRecords >= 2, "times that can't be read are flagged whatever the period");

  // Newer payments are put first (as a purchase does): the database's order still matches.
  await store.transaction((s) => { s.payments.unshift({ id: "pay-newest", customerId: "cus-5", provider: "mesomb", providerReference: "REF-newest", status: "pending", payerPhone: "670199999", customerName: "Hélène Newest" }); });
  for (const q of ["", "hél", "newest"]) await compare("owner", records({ collection: "payments", q, pageSize: 3 }));
  assert.equal((await call.on("owner", records({ collection: "payments", pageSize: 1 }))).body.items[0].id, "pay-newest");
  for (const [key, n] of Object.entries(counted)) assert.ok(n > 10, `${key}: ${n} requests compared`);
}

// The audit log past its cap: housekeeping cuts it before the list reads it, so
// the page asked past the end is the last page of the log as cut, with its targets.
async function auditPastItsCap(t, store) {
  const call = await serve(t, store);
  await store.transaction((s) => {
    s.auditLogs = Array.from({ length: 1012 }, (_, i) => ({ id: `cap-${i}`, action: i % 2 ? "customer.updated" : "payment.refund_requested", actor: "owner1",
      at: new Date(+NOW - i * 60000).toISOString(), meta: i % 2 ? { customerId: `cus-${i % 14}` } : { paymentId: `pay-00${1 + ((i / 2) % 2)}` } }));
  });
  const fallbacks = store.stats.fullFallbacks;
  const targeted = await call.on("owner", records({ collection: "audit", page: 11, pageSize: 100 }));
  assert.equal(targeted.body.page, 10);
  assert.equal(targeted.body.total, 1000);
  assert.ok(targeted.body.items.every((a) => a.target), "every entry names its customer or payment");
  assert.deepEqual(targeted, await call.off("owner", records({ collection: "audit", page: 11, pageSize: 100 })));
  assert.equal(store.stats.fullFallbacks, fallbacks);
}

// The functions themselves, over many more queries than the routes take: the
// page the store finds against queryRecords on the whole state. For the
// readers each list answers, the voucher scope changes none of these lists.
async function listsAgainstWholeState(store) {
  const whole = await store.snapshot();
  let compared = 0;
  const check = async (params, contacts) => {
    const search = new URLSearchParams(params), query = parseRecordQuery(search);
    const steps = overviewLoads["/api/admin/records"](new URL(`http://admin.test/api/admin/records?${search}`), NOW);
    const partial = await store.read(steps);
    const expected = queryRecords(whole, query, { now: NOW, contacts }), actual = queryRecords(partial, query, { now: NOW, contacts });
    assert.deepEqual(actual, expected, JSON.stringify({ ...params, contacts }));
    if (contacts) for (const role of ["owner", "operator"]) assert.deepEqual(queryRecords(voucherReadState(whole, voucherAccess(role, { id: `u-${role}1` })), query, { now: NOW }), expected);
    compared++;
  };
  for (const q of [...SEARCHES, "b", "c", "e", "-", "0", "1", "2", "ref", "abc", "é", "ç", "ñ", "atangana", "jean-pierre", "spaced", " "]) {
    for (const status of ["", "paid", "pending", "failed", "expired", "cancelled", "refund-pending", "refunded", "processing", "PAID", "none"]) {
      await check({ collection: "payments", q, status, pageSize: "10" }, true);
    }
  }
  for (const pageSize of [1, 2, 3, 10, 25, 50, 100]) for (const page of [1, 2, 3, 13, 14, 66, 130, 131, 1000000]) await check({ collection: "payments", page: String(page), pageSize: String(pageSize) }, true);
  for (const q of ["", "o", "e", "1", "owner1", "system", "ghost", "admin.", "voucher", "10.0.", "zz-none"]) {
    for (const status of ["", "money", "store", "vouchers", "customers", "signins", "admin", "payment", "network", "home", "nothing"]) {
      for (const contacts of [true, false]) await check({ collection: "audit", q, status, pageSize: "13", page: "2" }, contacts);
    }
  }
  // A store page asked for is the page queryRecords would show.
  const listed = await store.read([{ rows: { payments: { $page: ownRowsPage({ collection: "payments", page: 3, pageSize: 4, q: "a", status: "paid" }) } } }]);
  assert.deepEqual({ ...listedPage(listed, "payments"), spec: undefined }, { spec: undefined, total: queryRecords(whole, { collection: "payments", q: "a", status: "paid" }).total, page: 3,
    pages: Math.ceil(queryRecords(whole, { collection: "payments", q: "a", status: "paid" }).total / 4) });
  assert.ok(compared > 400);
}

test("in memory: the overview pages answer as on the whole state, from their own rows", async (t) => {
  const store = createStore({ persistent: false });
  await store.transaction((s) => { Object.assign(s, overview()); });
  await listsAgainstWholeState(store);
  await oldAgainstNew(t, store);
  const cap = createStore({ persistent: false });
  await cap.transaction((s) => { Object.assign(s, overview()); });
  await auditPastItsCap(t, cap);
});

test("on PostgreSQL: the same, paged in the database with no rerun on the whole state", { skip }, async (t) => {
  t.after(wipe);
  // The search's superset rests on this: under the "C" collation lower()
  // lowers A-Z and nothing else, whatever the database's own locale.
  const { rows: [lowered] } = await pool.query(`SELECT lower(($1::text) COLLATE "C") AS text`, ["IK-Z İ K É ı"]);
  assert.equal(lowered.text, "ik-z İ K É ı");
  const store = createPostgresStore({ pool, initialState: blank });
  await store.transaction((s) => { Object.assign(s, overview()); });
  await listsAgainstWholeState(store);
  await oldAgainstNew(t, store);
  await wipe();
  await store.transaction((s) => { Object.assign(s, overview()); });
  await auditPastItsCap(t, store);
});

test("a paged collection is loaded by one step only", async () => {
  const store = createStore({ persistent: false });
  await store.transaction((s) => { Object.assign(s, overview()); });
  const page = { $page: { page: 1, pageSize: 5 } };
  await assert.rejects(store.read([{ rows: { payments: page } }, { rows: { payments: { id: ["pay-001"] } } }]), /paged/);
  await assert.rejects(store.read([{ rows: { payments: { id: ["pay-001"] } } }, { rows: { payments: page } }]), /paged/);
  await assert.rejects(store.read([{ rows: { payments: { $page: { page: 0, pageSize: 5 } } } }]), /page number/);
  await assert.rejects(store.read([{ rows: { payments: { $page: { page: 1, pageSize: 5, equals: { "status'": "paid" } } } } }]), /Invalid page field/);
});
