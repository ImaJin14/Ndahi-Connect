import { createHash, randomUUID } from "node:crypto";
import * as webPushModule from "web-push";
import { notificationTarget } from "../shared-app/notification-target.js";

// web-push 4 is an ES module with named exports only; 3.x had a CommonJS default.
const webPush = webPushModule.default ?? webPushModule;
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const subscriptionVersion = (subscription) => digest([subscription.endpoint, subscription.keys?.p256dh, subscription.keys?.auth]);
export const deliveryId = (recipient, eventId, subscription) => "delivery:" + digest([recipient, eventId, subscriptionVersion(subscription)]);
export function recipientSubscriptions(s, recipient) {
  const [type, ...parts] = recipient.split(":"), id = parts.join(":");
  if (type === "customer") {
    const customer = s.customers.find((c) => c.id === id);
    return customer && customer.status !== "suspended" && !customer.suspended ? customer.pushSubscriptions || [] : [];
  }
  const user = s.adminUsers.find((u) => u.id === id);
  return user && user.active !== false ? (s.notificationStates || []).find((n) => n.id === "preferences:" + recipient)?.subscriptions || [] : [];
}
// True when deliverNotification would change nothing for this subscription:
// this version was already sent, or another run holds the lease. A sent
// notification stays in the list for a day, so the 15-second scans skip it here
// rather than open a store transaction for it on every run (#464).
export function deliverySettled(s, recipient, eventId, version, subscription, now = new Date()) {
  const row = (s.notificationStates || []).find((n) => n.id === deliveryId(recipient, eventId, subscription));
  return Boolean(row) && (Date.parse(row.leaseUntil) > +now || row.version === version && row.status === "sent");
}
function removeSubscription(s, recipient, subscription) {
  const [type, ...parts] = recipient.split(":"), id = parts.join(":"), key = type === "customer" ? "pushSubscriptions" : "subscriptions";
  const holder = type === "customer" ? s.customers.find((c) => c.id === id) : s.notificationStates.find((n) => n.id === "preferences:" + recipient);
  if (holder) holder[key] = (holder[key] || []).filter((n) => subscriptionVersion(n) !== subscriptionVersion(subscription));
}

// Both activity and quota delivery use this durable, per-subscription lease.
// resolve must recheck authority, consent, source version and the subscription.
// No provider I/O runs while the store transaction is held.
// `load` is targeted steps covering what `resolve` reads (#283); the delivery's
// own record (and any from before fingerprints) is added to it here.
export async function deliverNotification({ store, recipient, eventId, version, subscription, resolve, config, load,
  now = () => new Date(), maxAttempts = 5, send = webPush.sendNotification.bind(webPush) }) {
  if (!config.enabled) return { status: "disabled", delivered: false };
  const id = deliveryId(recipient, eventId, subscription), token = randomUUID();
  // Sent or backing-off records from the pre-fingerprint activity worker.
  const legacyVersions = [
    digest([subscription.endpoint, { auth: subscription.keys?.auth, p256dh: subscription.keys?.p256dh }]),
    digest([subscription.endpoint, { p256dh: subscription.keys?.p256dh, auth: subscription.keys?.auth }]),
  ];
  const legacyIds = ["delivery:" + digest([recipient, eventId, subscription.endpoint]),
    ...legacyVersions.map(v => "delivery:" + digest([recipient, eventId, v]))];
  const options = load ? { load: [...load, { rows: { notificationStates: { id: [id, ...legacyIds] } } }] } : undefined;
  const current = (s) => {
    const event = resolve(s);
    const target = recipientSubscriptions(s, recipient).find((n) => subscriptionVersion(n) === subscriptionVersion(subscription));
    return event?.version === version && target ? { ...event, subscription: target } : null;
  };
  const claim = await store.transaction((s) => {
    s.notificationStates ??= [];
    let row = s.notificationStates.find((n) => n.id === id);
    if (!row) {
      const legacy = s.notificationStates.find((n) => legacyIds.includes(n.id) && n.version === version);
      if (legacy?.version === version) {
        if (Date.parse(legacy.leaseUntil) > +now()) return false;
        row = { ...legacy, id, notificationId: eventId };
        delete row.token; delete row.leaseUntil;
        if (row.attempts >= maxAttempts && row.status !== "sent") row.status = "failed";
        s.notificationStates.push(row);
      }
    }
    if (!current(s)) {
      if (row && !row.token && row.status !== "sent") row.status = "cancelled";
      return false;
    }
    if (Date.parse(row?.leaseUntil) > +now()) return false;
    if (row?.version === version && row.attempts >= maxAttempts && row.status !== "sent") {
      row.status = "failed"; delete row.token; delete row.leaseUntil; delete row.nextAttemptAt; return false;
    }
    if (row?.version === version && (["sent", "gone", "failed", "cancelled"].includes(row.status) || Date.parse(row.nextAttemptAt) > +now())) return false;
    if (!row) { row = { id, actor: recipient, notificationId: eventId }; s.notificationStates.push(row); }
    if (row.version !== version) { row.attempts = 0; delete row.nextAttemptAt; }
    Object.assign(row, { token, version, status: "sending", attempts: (row.attempts || 0) + 1, leaseUntil: new Date(+now() + 30000).toISOString() });
    return true;
  }, options);
  if (!claim) return { status: "skipped", delivered: false };
  // A revoked subscription/role/consent between planning and claiming must not
  // send. This second check also fences a superseded or expired lease.
  const event = await store.transaction((s) => {
    const row = s.notificationStates.find((n) => n.id === id);
    if (row?.token !== token || row.version !== version || !(Date.parse(row.leaseUntil) > +now())) return null;
    const value = current(s);
    if (!value) { row.status = "cancelled"; delete row.token; delete row.leaseUntil; }
    return value;
  }, options);
  if (!event) return { status: "cancelled", delivered: false };
  let status = "retry";
  try {
    const payload = { ...event.payload, url: notificationTarget(event.payload.url) || "/dashboard" };
    await send(event.subscription, JSON.stringify(payload), {
      vapidDetails: { subject: config.subject, publicKey: config.publicKey, privateKey: config.privateKey },
      TTL: event.ttl || 3600, urgency: "high", timeout: 10000, topic: digest([recipient, event.topicKey || eventId]).slice(0, 32),
    });
    status = "sent";
  } catch (error) { if ([404, 410].includes(error?.statusCode)) status = "gone"; }
  await store.transaction((s) => {
    const row = s.notificationStates.find((n) => n.id === id);
    if (row?.token !== token || row.version !== version) return;
    if (status === "gone") removeSubscription(s, recipient, event.subscription);
    row.status = status === "retry" && !current(s) ? "cancelled" : status === "retry" && row.attempts >= maxAttempts ? "failed" : status;
    if (row.status === "retry") row.nextAttemptAt = new Date(+now() + 60000 * 2 ** (row.attempts - 1)).toISOString();
    else delete row.nextAttemptAt;
    row.updatedAt = now().toISOString();
    delete row.token; delete row.leaseUntil;
  }, options);
  return { status, delivered: status === "sent" };
}
