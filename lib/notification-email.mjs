import { createHash } from 'node:crypto';
import { customerNotificationViews, notificationRows, notificationItems, notificationPreferences } from './notifications.mjs';
import { readRows } from './store-selection.mjs';
import { deliveryId, recipientSubscriptions } from './notification-delivery.mjs';
import { deliverEmail, emailSettled, emailVersion } from './email-delivery.mjs';
import { linkedEmail } from './email-state.mjs';
import { newerUsageAllocation } from './usage-alerts.mjs';
import { usageNotificationId } from '../shared-app/data-usage.js';

const keyFor = (recipient, item) => 'notification-email:' + createHash('sha256').update(JSON.stringify([recipient, item.id, item.version])).digest('hex');
// Known-unavailable push falls back; provider acceptance is not a device receipt.
// Transaction/payment/security mail remains in its existing dedicated outboxes.
export function createNotificationEmailSender({ store, email, config, now = () => new Date(), timeoutMs = 10000 }) {
  // `items` is this customer's list when the caller has already built it.
  const candidate = (s, customerId, eventId, items) => {
    const c = s.customers.find(c => c.id === customerId), actor = 'customer:' + customerId;
    const prefs = notificationPreferences(s, actor), to = linkedEmail(c);
    if (!c || c.status === 'suspended' || c.suspended || !c.emailVerifiedAt || !to) return null;
    const item = (items || notificationItems(s, { type: 'customer', id: customerId }, now())).find(n => n.id === eventId && !n.read && !n.archived && Date.parse(n.updatedAt) >= +now() - 86400000);
    if (!item) return null;
    // A message from staff (#257) is emailed as well as shown in the app, when the
    // customer keeps service notices on.
    if (item.id.startsWith('message:')) return prefs.categories.service ? { item, to, staffMessage: true } : null;
    // Outage notices (#259) are emailed as well as pushed, under service updates.
    if (item.id.startsWith('outage')) return prefs.categories.service && item.category === 'service' ? { item, to, outage: true } : null;
    if (item.category !== 'usage' || !prefs.emailFallback || !prefs.categories.usage) return null;
    if (item.id.startsWith('usage:')) {
      const pair = s.vouchers.flatMap(v => Object.entries(v.usageAlerts || {}).map(([level, alert]) => ({ v, level, alert })))
        .find(({ v, level }) => v.customerId === customerId && usageNotificationId(v, level) === item.id);
      if (!pair || newerUsageAllocation(s, pair.v) || ['skipped', 'superseded', 'cancelled'].includes(pair.alert.status) ||
        c.activeVoucherId && c.activeVoucherId !== pair.v.id || pair.level !== '100' && (Date.parse(pair.v.lastUsageSyncAt || pair.alert.readingAt || pair.alert.at) < +now() - 120000 || Date.parse(pair.v.expiresAt) <= +now())) return null;
    } else if (!item.id.startsWith('bundle-expiring:') && !item.id.startsWith('bundle:') || item.pushEligible === false) return null;
    const subscriptions = recipientSubscriptions(s, actor);
    const savedPrefs = s.notificationStates.find(n => n.id === 'preferences:' + actor);
    const pushConsented = item.id.startsWith('usage:') ? savedPrefs?.pushEnabled !== false && prefs.usagePush : prefs.pushEnabled && prefs.usagePush;
    if (config.enabled && pushConsented && subscriptions.length) {
      const rows = subscriptions.map(sub => s.notificationStates.find(n => n.id === deliveryId(actor, item.id, sub)));
      if (rows.some(row => row?.status === 'sent') || !rows.every(row => ['failed', 'gone', 'cancelled'].includes(row?.status))) return null;
    }
    return { item, to };
  };
  let running;
  async function runOnce() {
    // Who could be emailed anything (#283), from what candidate() requires: a
    // message from staff in the last day, or email chosen as the fallback for
    // usage notices. An outage notice goes to everyone it reached who has a
    // confirmed address, so while one is a day old or less those customers are
    // read too. Most passes find no one and end here; the others read those
    // customers' own rows, never whole collections.
    const since = +now() - 86400000, recent = (at) => Date.parse(at) >= since;
    const notified = (s) => (s.outages || []).some(o => o.notify && o.showToCustomers && [o.createdAt, o.fixedAt, ...(o.updates || []).map(u => u?.at)].some(recent));
    const first = await readRows(store, [{ rows: { outages: true, customerMessages: true, notificationStates: { emailFallback: ['true'] } } },
      s => (notified(s) ? { rows: { customers: { $match: 'customerEmailConfirmed' } } } : null)]);
    const wanted = new Set([...(first.customerMessages || []).filter(m => recent(m.at)).map(m => m.customerId),
      ...(first.notificationStates || []).filter(n => n?.emailFallback === true && String(n.id).startsWith('preferences:customer:')).map(n => String(n.id).slice('preferences:customer:'.length)),
      ...(notified(first) ? first.customers.filter(c => c.emailVerifiedAt && linkedEmail(c)).map(c => c.id) : [])]);
    if (!wanted.size) return { sent: 0 };
    const snapshot = await readRows(store, notificationRows([...wanted]));
    const view = customerNotificationViews(snapshot); let sent = 0;
    for (const c of snapshot.customers) {
      if (!wanted.has(c.id)) continue;
      // candidate() needs a confirmed address, so no one else's list is built.
      // Each remaining list is built once, from that customer's records (#464).
      if (c.status === 'suspended' || c.suspended || !c.emailVerifiedAt || !linkedEmail(c)) continue;
      const actor = 'customer:' + c.id, own = view(c.id), list = notificationItems(own, { type: 'customer', id: c.id }, now());
      const items = list.filter(n => candidate(own, c.id, n.id, list)).slice(0, 10);
      for (const item of items) {
        const key = keyFor(actor, item);
        if (emailSettled(own.notificationStates.find(n => n.id === key), now())) continue;
        const result = await deliverEmail({ store, now, timeoutMs, key, load: notificationRows([c.id]),
          configured: () => email.configured?.() !== false && typeof email.sendAccountMessage === 'function',
          locate(s) {
            let row = s.notificationStates.find(n => n.id === key);
            if (!row) { row = { id: key, actor, notificationId: item.id, status: 'pending', attempts: 0 }; s.notificationStates.push(row); }
            return row;
          },
          resolve(s) {
            const current = candidate(s, c.id, item.id);
            if (!current || current.item.version !== item.version) return null;
            return { version: emailVersion([actor, current.to, item.id, item.version]), message: current.staffMessage
              ? { to: current.to, subject: 'A message from NDAHI Connect', lines: [current.item.body], path: '/dashboard#home' }
              : current.outage ? { to: current.to, subject: current.item.title, lines: [current.item.body], path: '/dashboard#home' }
              : { to: current.to,
              subject: 'NDAHI Connect bundle update', lines: [current.item.title, 'Open your portal for the latest balance and bundle status. Delivery does not confirm Wi-Fi or internet access.'], path: '/dashboard#bundles' } };
          },
          send: (message, deliveryKey) => email.sendAccountMessage({ ...message, deliveryKey }),
        });
        if (result.delivered) sent++;
      }
    }
    return { sent };
  }
  return () => running || (running = runOnce().finally(() => { running = undefined; }));
}
