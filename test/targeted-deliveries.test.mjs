// Email and push deliveries on their own rows (#283). Each delivery is three
// short transactions (claim, recheck, settle); on PostgreSQL and in memory
// they load only what they read, and the workers that pick them read only who
// could be sent something:
// - a voucher email, a security alert, a usage alert push, a staff message by
//   email and an activity push are delivered with no transaction on the whole state;
// - an email waiting for an address its customer never confirmed is not read
//   at all, and goes out once they confirm one;
// - with nobody to notify, the notification workers end after one small read.
import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import { createStore, blank } from "../server.mjs";
import { createPostgresStore } from "../lib/postgres-store.mjs";
import { createTransactionalEmailService } from "../lib/transactional-email.mjs";
import { createSecurityAlertService } from "../lib/security-alerts.mjs";
import { createUsageAlertSender } from "../lib/usage-alerts.mjs";
import { createNotificationEmailSender } from "../lib/notification-email.mjs";
import { deliverActivityPush } from "../lib/notifications.mjs";

const url = process.env.TEST_DATABASE_URL;
const pgSkip = url ? false : "TEST_DATABASE_URL is not set";
let admin, pool;
const schema = `ndahi_targeted_deliveries_${process.pid}`;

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

const start = new Date("2031-05-04T08:00:00Z"), at = (seconds) => new Date(+start + seconds * 1000).toISOString();
const subscription = { endpoint: "https://fcm.googleapis.com/fcm/send/device-one", keys: { p256dh: "B".repeat(87), auth: "a".repeat(22) } };
const bundle = (id, customerId, extra = {}) => ({ id, customerId, planId: "weekly", code: `NC-MAIL-${id.toUpperCase().padStart(4, "0")}`, status: "active", paymentId: `pay-${id}`,
  activatedAt: at(-3600), expiresAt: at(6 * 86400), quotaBytes: 5e9, usedBytes: 1e9, deviceLimit: 1, emailStatus: "pending", ...extra });
// c1 has a confirmed address; c2 typed one and never confirmed it; c3 has none.
const seed = () => ({
  customers: [{ id: "c1", phone: "650000201", name: "Reader", email: "reader@example.test", emailVerificationRequired: true, emailVerifiedAt: at(-86400), pushSubscriptions: [subscription] },
    { id: "c2", phone: "650000202", name: "Unconfirmed", email: "typed@example.test", emailVerificationRequired: true },
    { id: "c3", phone: "650000203", name: "No address", email: "", emailVerificationRequired: true }],
  vouchers: [bundle("v1", "c1"), bundle("v2", "c2", { emailStatus: "needs_email", emailDelivery: { status: "needs_email", attempts: 0 } }),
    bundle("v3", "c3", { emailStatus: "needs_email", emailDelivery: { status: "needs_email", attempts: 0 } })],
  payments: ["v1", "v2", "v3"].map((id, i) => ({ id: `pay-${id}`, customerId: `c${i + 1}`, planId: "weekly", status: "paid", amount: 1500, currency: "XAF", confirmedAt: at(-3700) })),
  events: Array.from({ length: 30 }, (_, i) => ({ id: `e${i}`, type: "noise", meta: {}, at: at(-i * 60) })),
  auditLogs: Array.from({ length: 30 }, (_, i) => ({ id: `a${i}`, action: "noise", actor: "system", at: at(-i * 60) })),
});
const stores = {
  memory: { skip: false, make: async () => {
    const store = createStore({ persistent: false });
    await store.transaction((s) => { Object.assign(s, structuredClone(seed())); });
    return store;
  } },
  postgres: { skip: pgSkip, make: async () => {
    await pool.query("TRUNCATE network_sessions, dashboard_sessions, challenges, vouchers, payments, events, audit_logs, customers, app_settings CASCADE");
    const store = createPostgresStore({ pool, initialState: blank });
    await store.transaction((s) => { Object.assign(s, structuredClone(seed())); });
    return store;
  } },
};
function services(store) {
  let now = start;
  const mail = [], pushed = [], clock = () => now;
  const email = { configured: () => true, portalUrl: "https://portal.test" };
  for (const kind of ["Voucher", "Activation", "Welcome", "Verification", "SecurityAlert", "AccountMessage"]) {
    email["send" + kind] = async (message) => { mail.push({ kind, to: message.to || message.customer?.email, key: message.deliveryKey }); return { messageId: `m${mail.length}` }; };
  }
  const config = { enabled: true, publicKey: "public", privateKey: "private", subject: "mailto:ops@example.test" };
  const send = async (target, payload) => { pushed.push({ endpoint: target.endpoint, ...JSON.parse(payload) }); };
  return { mail, pushed, clock, config, send, advance: (seconds) => { now = new Date(+now + seconds * 1000); },
    emails: createTransactionalEmailService({ store, email, now: clock, pepper: "p".repeat(32), planFor: () => ({ id: "weekly", name: "Weekly", price: 1500, quotaGb: 5, validityHours: 168, deviceLimit: 1 }) }),
    alerts: createSecurityAlertService({ store, email, now: clock }),
    usage: createUsageAlertSender({ store, config, now: clock, send }),
    fallback: createNotificationEmailSender({ store, email, config, now: clock }),
    activity: () => deliverActivityPush({ store, config, now: clock, send }) };
}

for (const [name, { skip, make }] of Object.entries(stores)) {
  test(`${name}: a voucher email and a security alert go out from their own rows; one waiting for an address is left unread`, { skip }, async () => {
    const store = await make(), f = services(store), before = { ...store.stats };
    await f.emails.run();
    assert.deepEqual(f.mail.map((m) => [m.kind, m.to]), [["Voucher", "reader@example.test"]]);
    let s = await store.snapshot();
    assert.deepEqual(s.vouchers.map((v) => v.emailStatus), ["sent", "needs_email", "needs_email"], "the two without a confirmed address are as they were");
    assert.equal(store.stats.fullFallbacks, before.fullFallbacks, "no transaction on the whole state");
    assert.equal(store.stats.targeted - before.targeted, 3, "the claim, the recheck and the settling");
    assert.equal(store.stats.committed - before.committed, 3, "and nothing at all for the two that wait");
    // The customer confirms the address they typed: their email goes out on the next pass.
    await store.transaction((s) => { s.customers.find((c) => c.id === "c2").emailVerifiedAt = at(10); });
    await f.emails.run();
    assert.deepEqual(f.mail.map((m) => m.to), ["reader@example.test", "typed@example.test"]);
    // A security alert reads the alert, its customer and their email setting.
    await store.transaction((s) => { s.securityAlerts.push({ id: "alert-1", type: "security_alert", customerId: "c1", kind: "pin_changed", subject: "Your PIN was changed", lines: ["If this was not you, contact support."],
      status: "pending", attempts: 0, at: at(0), nextAttemptAt: at(0) }); });
    await f.alerts.run();
    assert.deepEqual(f.mail.at(-1), { kind: "SecurityAlert", to: "reader@example.test", key: "security-alert/alert-1" });
    s = await store.snapshot();
    assert.equal(s.securityAlerts[0].status, "sent");
    assert.equal(store.stats.fullFallbacks, before.fullFallbacks);
    assert.deepEqual([s.events.length, s.auditLogs.length], [30, 30], "the logs no delivery loaded are untouched");
  });

  test(`${name}: the notification workers read only who could be sent something`, { skip }, async () => {
    const store = await make(), f = services(store), before = { ...store.stats };
    // Nobody has push on, a usage alert waiting, a recent message or email as their fallback.
    assert.deepEqual([await f.usage(), await f.activity(), await f.fallback()], [{ due: 0, sent: 0 }, { sent: 0 }, { sent: 0 }]);
    assert.equal(store.stats.committed, before.committed, "no transaction at all");
    // Staff write to c1, whose bundle also passes 90%: an email, a usage push and, with push on, an activity push.
    await store.transaction((s) => {
      const v = s.vouchers.find((x) => x.id === "v1");
      Object.assign(v, { usedBytes: 4.6e9, lastUsageSyncAt: at(0), usageAlerts: { 90: { at: at(0), readingAt: at(0), remainingBytes: 4e8, status: "pending", attempts: 0 } } });
      s.customerMessages.push({ id: "msg-1", customerId: "c1", body: "Maintenance tonight at 23:00.", at: at(0) }, { id: "msg-old", customerId: "c3", body: "Last week's note.", at: at(-8 * 86400) });
      s.notificationStates.push({ id: "preferences:customer:c1", actor: "customer:c1", pushEnabled: true, pushSince: at(-60) });
    });
    const sentUsage = await f.usage();
    assert.deepEqual(sentUsage, { due: 1, sent: 1 });
    assert.deepEqual(f.pushed.map((p) => [p.endpoint, p.title]), [[subscription.endpoint, "90% of your data used"]]);
    assert.equal((await store.snapshot()).vouchers.find((v) => v.id === "v1").usageAlerts["90"].status, "sent");
    assert.deepEqual(await f.fallback(), { sent: 1 });
    assert.deepEqual(f.mail.map((m) => [m.kind, m.to]), [["AccountMessage", "reader@example.test"]]);
    const activity = await f.activity();
    assert.ok(activity.sent >= 1, "the message is pushed as account activity");
    assert.ok(f.pushed.some((p) => p.tag === "activity-message:msg-1"));
    assert.equal(store.stats.fullFallbacks, before.fullFallbacks, "every delivery ran on its customer's rows");
    // Sent once: the next passes deliver nothing more.
    const again = [f.mail.length, f.pushed.length];
    await f.usage(); await f.fallback(); await f.activity();
    assert.deepEqual([f.mail.length, f.pushed.length], again);
  });

  test(`${name}: an outage notice is emailed to those it reached who have a confirmed address, without reading whole collections`, { skip }, async () => {
    const store = await make(), wide = [], watched = Object.create(store);
    // Any read of whole collections by the worker would come through here.
    watched.snapshot = (...args) => { wide.push(args); return store.snapshot(...args); };
    const f = services(watched);
    await store.transaction((s) => {
      s.outages.push({ id: "out-1", notify: true, showToCustomers: true, status: "live", area: "Bonamoussadi", message: { en: "Internet is down while we repair the link.", fr: "Internet est coupé." },
        updates: [], createdAt: at(-600), startedAt: at(-600) });
    });
    const before = { ...store.stats };
    assert.deepEqual(await f.fallback(), { sent: 1 }, "c1 has a confirmed address and a bundle that was running; c2 never confirmed theirs; c3 has none");
    assert.deepEqual(f.mail.map((m) => [m.kind, m.to]), [["AccountMessage", "reader@example.test"]]);
    assert.deepEqual(wide, [], "no snapshot of whole collections");
    assert.equal(store.stats.fullFallbacks, before.fullFallbacks);
    assert.equal(store.stats.committed - before.committed, 3, "the one delivery's claim, recheck and settling");
    assert.deepEqual(await f.fallback(), { sent: 0 }, "sent once");
    // A day and more after the notice nobody is read for it.
    f.advance(25 * 3600);
    const later = store.stats.committed;
    assert.deepEqual(await f.fallback(), { sent: 0 });
    assert.deepEqual([store.stats.committed, wide.length], [later, 0]);
  });

  test(`${name}: an administrator with push on is notified from what their list shows, not from whole collections`, { skip }, async () => {
    const store = await make(), f = services(store), device = { ...subscription, endpoint: "https://fcm.googleapis.com/fcm/send/owner-phone" };
    await store.transaction((s) => {
      s.adminUsers.push({ id: "staff-owner", username: "owner", displayName: "Owner", role: "owner", active: true }, { id: "staff-op", username: "operator", role: "operator", active: true });
      s.notificationStates.push({ id: "preferences:admin:staff-owner", actor: "admin:staff-owner", pushEnabled: true, pushSince: at(-60), subscriptions: [device] });
      // A payment to review and a command that failed for good, among payments and commands that are fine.
      s.payments.push({ id: "pay-review", customerId: "c3", planId: "weekly", status: "paid", amount: 1500, currency: "XAF", fulfillmentStatus: "needs_review", createdAt: at(-30), updatedAt: at(-30) });
      s.routerCommands.push({ id: "router:sync_voucher:v1", kind: "router_command", action: "sync_voucher", targetId: "v1", status: "dead_letter", attempts: 8, totalAttempts: 8, at: at(-50), lastAttemptAt: at(-40), deadLetteredAt: at(-40) },
        { id: "router:sync_voucher:v2", kind: "router_command", action: "sync_voucher", targetId: "v2", status: "processed", attempts: 1, totalAttempts: 1, at: at(-50), processedAt: at(-45) });
    });
    const before = { ...store.stats }, sent = await f.activity();
    assert.equal(sent.sent, 2, "the payment to review and the failed router work");
    assert.deepEqual(f.pushed.map((p) => [p.endpoint, p.tag]).sort(), [[device.endpoint, "activity-admin-payment:pay-review"], [device.endpoint, "activity-network:sync_voucher"]]);
    assert.ok(f.pushed.every((p) => p.body === "New administration activity. Open the admin app to review."));
    assert.equal(store.stats.fullFallbacks, before.fullFallbacks, "both deliveries ran on the rows the list reads");
    assert.equal(store.stats.targeted - before.targeted, 6);
    assert.deepEqual(await f.activity(), { sent: 0 }, "sent once");
    // The operator has push off: nothing is read or sent for them.
    assert.equal(f.pushed.length, 2);
  });
}
