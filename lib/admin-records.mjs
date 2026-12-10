import { observedWifiDevices, wifiReadingMaxAgeMs } from "./wifi-devices.mjs";
import { currentHome } from "./home.mjs";
import { maskPhone } from "./reservations.mjs";
import { occupiedSlots, holdsSlot } from "./device-slots.mjs";
import { paymentFeed, paymentFeedSearch, PAYMENT_GROUPS } from "./admin-payments-feed.mjs";
import { containsText, listedPage, pageSpec } from "./store-selection.mjs";
// Server-side filtering and pagination for administrator record lists (PERF-003).
// Pure functions over application state, so they are testable without a server.

export const maxPageSize = 100;
const defaultPageSize = 25;
// Customers filters (redesign AdminCustomers, #256): "Stale after" choices.
export const staleDayChoices = Object.freeze([7, 14, 30, 60, 90]);
export const customerActivityStates = Object.freeze(["active", "stale", "suspended"]);
const dayMs = 86400000;

const safeCustomer = ({
  pendingEmail: _pendingEmail,
  emailLinkConfirmed: _emailLinkConfirmed,
  authMigrationPending: _authMigrationPending,
  authMigrationIntent: _authMigrationIntent,
  totpSecret,
  pinHash: _pinHash,
  authMigration: _authMigration,
  wifiMainDevice: _wifiMainDevice,
  recoveryCodes: _recoveryCodes,
  accountBackupCodes: _accountBackupCodes,
  pushSubscriptions: _pushSubscriptions,
  authenticatorRecoveryPermit: _authenticatorRecoveryPermit,
  mfaCompletion: _mfaCompletion,
  mfaProofs: _mfaProofs,
  mfaCheck: _mfaCheck,
  passkeys = [],
  ...customer
}) => ({ ...customer, authenticatorEnrolled: Boolean(totpSecret), passkeys: passkeys.length });

// Lists are returned newest first. Collections that prepend new rows are already
// in that order; the others are appended to and are read in reverse.
// Staff sign-ins are on the admin app itself ("On: Admin", as drawn).
const SIGN_IN = /^admin\.(login|passkey_login|logout)\b/;
// A sign-in that finished a PIN step is one row, "Signed in with PIN +
// passkey" (as drawn): after the PIN, the session opens only once the passkey
// confirms it, so the PIN step it used is folded into that row. A PIN step no
// sign-in followed stays ("Entered PIN"). Copies, newest first in and out;
// the stored entries (and the CSV export) never change.
function signInMethods(entries) {
  const pin = new Map(), used = new Set(), marked = new Array(entries.length);
  for (let i = entries.length - 1; i >= 0; i--) {
    const a = entries[i], at = Date.parse(a.at), step = pin.get(a.actor);
    if (a.action === "admin.login.pin_verified") pin.set(a.actor, { at, index: i });
    if (a.action === "admin.login.succeeded" && step && Number.isFinite(at) && at - step.at <= 10 * 60000) {
      marked[i] = { ...a, method: "pin_passkey" };
      used.add(step.index);
      pin.delete(a.actor);
    } else marked[i] = a;
  }
  return marked.filter((_, i) => !used.has(i));
}

// What the Payments list searches: the payment's own fields.
const paymentSearch = Object.freeze(["id", "providerReference", "payerPhone", "customerName", "provider", "customerId"]);
export const recordSources = Object.freeze({
  wifiDevices: {
    items: (s, { now }) => observedWifiDevices(s, now),
    search: (d, lookup) => [d.name, d.mac, d.address, d.voucherId, lookup.customerPhone(d.customerId)],
    status: (d) => d.disconnect?.status || (d.fresh ? "connected" : "stale"),
    statuses: ["connected", "stale", "disconnecting", "retrying", "failed"],
    // The device list names the customer; the endpoint drops it for roles without contacts.
    present: (d, lookup) => (lookup ? { ...d, customerName: lookup.customerName(d.customerId) ?? null } : d),
  },
  customers: {
    // A voucher started with its code alone is held by a device, not a customer (#684), until it is saved to an account.
    items: (s) => s.customers.filter((c) => !c.voucherHolder).toReversed(),
    search: (c) => [c.name, c.phone, c.email, c.id],
    status: (c) => c.status || "active",
    statuses: ["active", "suspended"],
    // The list adds a summary; called without a lookup it is just the safe customer.
    present: (c, lookup) => ({ ...safeCustomer(c), ...(lookup ? { summary: lookup.customerSummary(c.id), activity: lookup.customerActivity(c.id) } : {}) }),
  },
  vouchers: {
    items: (s) => s.vouchers,
    // "Code, name or number" (canvas: AdminVouchers, #343): the customer's name and number, or the number a voucher is reserved for.
    search: (v, lookup) => [v.code, v.id, v.planId, v.paymentId, lookup.customerPhone(v.customerId), lookup.customerName(v.customerId), v.reservation?.phone],
    status: (v) => v.status,
    statuses: ["available", "active", "expired", "exhausted", "renewed", "switched", "revoked", "suspended", "refunded"],
    present: (v, lookup) => lookup.voucherView(v),
  },
  payments: {
    items: (s) => s.payments,
    search: (p) => paymentSearch.map((field) => p[field]),
    status: (p) => p.status,
    statuses: ["pending", "paid", "failed", "expired", "cancelled", "refund-pending", "refunded"],
    present: ({ requestKey: _requestKey, guestSetup: _guestSetup, ...p }) => p,
    // Searched, counted and paged in the database (#683): the same fields and
    // the payment's own status (ownRowsPage).
    own: { collection: "payments", search: paymentSearch, status: "status" },
  },
  // Bundle payments, store-order payments and reseller cash handoffs in one
  // list, newest first (lib/admin-payments-feed.mjs; #377, #386).
  allPayments: {
    items: (s) => paymentFeed(s),
    search: paymentFeedSearch,
    status: (row) => row.group,
    statuses: [...PAYMENT_GROUPS],
    present: (row) => row,
  },
  sessions: {
    items: (s) => s.sessions.toReversed(),
    search: (x) => [x.label, x.deviceId, x.voucherId],
    status: (x) => x.status,
    statuses: ["online", "inactive", "disconnected"],
    present: (x) => x,
  },
  events: {
    items: (s) => s.events,
    search: (e) => [e.type, JSON.stringify(e.meta ?? "")],
    present: (e) => e,
  },
  security: {
    items: (s) => s.securityEvents,
    search: (e) => [e.type, e.ip],
    present: (e) => e,
  },
  audit: {
    // Newest first whatever order entries were stored in (#232).
    items: (s) => signInMethods([...s.auditLogs].sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0))),
    search: (a, lookup) => [a.action, a.actor, ...(lookup?.contacts === false ? [] : [a.ip])],
    // The audit log's type chips filter on the action's area ("voucher.revoked" → "voucher").
    status: (a) => String(a.action || "").split(".")[0],
    statuses: ["admin", "bundle", "configuration", "customer", "device", "home", "integration", "network", "payment", "reseller", "store", "voucher", "wifi_device", "wifi_devices"],
    // The drawn chips (AdminAudit; owner, 25 Nov, #378): each covers one or
    // more areas. Network, Home WISP and setup actions show under Everything.
    groups: { money: ["payment", "reseller"], store: ["store"], vouchers: ["voucher"], customers: ["customer", "device", "wifi_device"], signins: ["admin"] },
    // Who and On as designed (AdminAudit): the actor's current role and name,
    // and what the action was on by name. Only owners and operators read the
    // log, and both already see these names; voucher codes are never shown.
    present: (a, lookup) => {
      const staff = lookup.staff(a.actor);
      // targetKind words the target on screen: "Admin", or "Bundle · 6•• •• 12 45".
      const target = SIGN_IN.test(a.action) ? null : lookup.auditTarget(a.meta);
      const entry = { ...a, actorRole: staff?.role || null, actorName: staff?.name || null,
        ...(SIGN_IN.test(a.action) ? { target: null, targetKind: "admin" } : target && typeof target === "object" ? { target: target.bundle, targetKind: "bundle" } : { target }) };
      // Without contacts: no address, and only the details that name no one (counts, states, formats).
      if (lookup.contacts === false) { const { ip: _ip, meta, ...rest } = entry; return { ...rest, meta: Object.fromEntries(Object.entries(meta || {}).filter(([key, value]) => AUDIT_PLAIN.has(key) && ["string", "number", "boolean"].includes(typeof value))) }; }
      return entry;
    },
  },
});

// The audit details an auditor may read: none of them names a customer, a number, an address or a payment.
const AUDIT_PLAIN = new Set(["quantity", "count", "from", "to", "status", "saleType", "orderAction", "method", "format", "mode", "role", "link", "port", "mainLink", "period", "skipped", "sent", "queued"]);

// When a used bundle stopped: quota cut-off, expiry, or for revoked, switched,
// renewed and refunded bundles (which record no stop time) the latest time they
// carry. Never later than now.
function bundleEndedAt(v, now) {
  const at = [v.exhaustedAt, v.expiresAt, v.updatedAt, v.activatedAt, v.createdAt].map(Date.parse).find(Number.isFinite);
  return Number.isFinite(at) ? Math.min(at, +now) : null;
}

// Each customer's activity, derived from voucher history (server task 1):
// active (a bundle now, or one ended within `staleDays`), stale (none for that
// long, or signed up and never bought) or suspended; plus whether a device is
// online now, when the last bundle ended and how many days ago that was.
export function customerActivity(s, { now = new Date(), staleDays = 30 } = {}) {
  const used = new Map(), online = new Set(), seen = new Map();
  // Online and last seen come from the router's device readings, not legacy
  // app sessions (which never establish a Wi-Fi connection): online when a
  // reading is fresh, last seen at the latest reading that listed a device.
  // (The readings themselves, without building each device's full view.)
  for (const v of s.vouchers) {
    if (v.status !== "active" || !v.customerId || !Array.isArray(v.wifiDevices) || !v.wifiDevices.length) continue;
    const at = Date.parse(v.wifiDevicesAt);
    if (!Number.isFinite(at)) continue;
    if (+now - at >= -5000 && +now - at <= wifiReadingMaxAgeMs) online.add(v.customerId);
    if (at > (seen.get(v.customerId) ?? -Infinity)) seen.set(v.customerId, Math.min(at, +now));
  }
  for (const v of s.vouchers) {
    if (!v.customerId || v.status === "available") continue;
    const entry = used.get(v.customerId) || { hasBundle: false, lastEndedAt: null };
    if (v.status === "active") entry.hasBundle = true;
    else {
      const ended = bundleEndedAt(v, now);
      if (ended !== null && (entry.lastEndedAt === null || ended > entry.lastEndedAt)) entry.lastEndedAt = ended;
    }
    used.set(v.customerId, entry);
  }
  const result = new Map();
  for (const c of s.customers) {
    const entry = used.get(c.id), joined = Date.parse(c.createdAt);
    const neverBought = !entry, hasBundle = Boolean(entry?.hasBundle);
    const since = hasBundle ? null : entry?.lastEndedAt ?? (Number.isFinite(joined) ? joined : null);
    const idleDays = since === null ? null : Math.max(0, Math.floor((+now - since) / dayMs));
    const suspended = c.status === "suspended" || c.suspended === true;
    const state = suspended ? "suspended" : neverBought || (!hasBundle && idleDays !== null && idleDays >= staleDays) ? "stale" : "active";
    result.set(c.id, {
      state, online: online.has(c.id), hasBundle, neverBought, idleDays,
      lastEndedAt: entry?.lastEndedAt != null ? new Date(entry.lastEndedAt).toISOString() : null,
      lastSeenAt: online.has(c.id) ? new Date(+now).toISOString() : seen.has(c.id) ? new Date(seen.get(c.id)).toISOString() : null,
      joinedAt: Number.isFinite(joined) ? new Date(joined).toISOString() : null,
    });
  }
  return result;
}

// The customer list's summary (admin Customers screen): the current bundle
// (active first, otherwise the newest), whether a payment is waiting, and how
// many store orders the customer has. Bundle fields come from the caller's
// voucher view, so codes and payment fields follow the caller's access.
const waitingToStart = (v) => v?.status === "available" && v.startsOnFirstConnection === true;
const bundleRank = (v) => (v.status === "active" ? 2 : waitingToStart(v) ? 1 : 0);
function customerSummaries(s) {
  const bundles = new Map(), waiting = new Set(), orders = new Map(), ended = new Map();
  for (const v of s.vouchers) {
    if (!v.customerId) continue;
    // The newest that ended, shown beside one still to start (owner, 3 Dec).
    if (["expired", "exhausted"].includes(v.status) && !ended.has(v.customerId)) ended.set(v.customerId, v);
    const current = bundles.get(v.customerId);
    // Vouchers are newest first, so the first one seen wins unless a later one
    // ranks higher: a running bundle, then one waiting for its first connection
    // (owner, 3 Dec: an ended gift must not hide the one still to start).
    if (!current || bundleRank(v) > bundleRank(current)) bundles.set(v.customerId, v);
  }
  for (const p of s.payments) if (p.customerId && p.status === "pending") waiting.add(p.customerId);
  for (const o of s.storeOrders || []) if (o.customerId) orders.set(o.customerId, (orders.get(o.customerId) || 0) + 1);
  return { bundles, waiting, orders, ended };
}

// Unlimited bundles carry their access type from their own terms (#333):
// the list shows time left and device slots (used / slots) for them, and the
// earlier bundles keep data left and their own device rule (#342).
// Time left is measured on the server's clock, so a phone's clock can't skew it.
// Customer detail's Devices tab (canvas: AdminCustomerDetail, #341): each
// device holding a Personal Unlimited slot, with its MAC masked to the last
// three octets, whether it is online (and where and since when, #344) or when
// it was last seen, and the replacements the customer made on this bundle.
const maskMac = (mac) => `••:••:••:${String(mac || "").toUpperCase().split(":").slice(-3).join(":")}`;
// A device the router has disconnected holds no slot once departed devices
// release theirs (device-slots.mjs): its row goes, and the slot shows free.
export function slotRows(s, v, now = new Date()) {
  const online = new Map((v.wifiDevices || []).map((d) => [String(d.mac || "").toUpperCase(), d]));
  return (s.wifiDeviceGrants || []).filter((g) => g.voucherId === v.id && g.customerId === v.customerId && (g.status === "approved" || (g.revocationCommandId && !g.revocationConfirmedAt)) && holdsSlot(v, g, now))
    .sort((a, b) => (Date.parse(a.approvedAt) || 0) - (Date.parse(b.approvedAt) || 0))
    .map((g) => {
      const live = g.status === "approved" && online.get(String(g.mac).toUpperCase());
      return { id: g.id, name: g.name || null, mac: maskMac(g.mac), online: Boolean(live), removing: g.status !== "approved",
        ...(live?.startedAt ? { since: live.startedAt } : {}), ...(live && g.place ? { place: g.place } : {}), ...(!live && g.lastSeenAt ? { lastSeenAt: g.lastSeenAt } : {}) };
    });
}
function slotReplacements(s, v) {
  const released = (s.auditLogs || []).filter((a) => a.action === "voucher.device_slot_released" && a.meta?.voucherId === v.id && a.meta?.by === "customer")
    .sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
  const last = released[0], grants = (s.wifiDeviceGrants || []).filter((g) => g.voucherId === v.id);
  const from = last && grants.find((g) => g.status !== "approved" && String(g.mac).endsWith(last.meta.macSuffix || "\u0000"));
  const to = last && grants.filter((g) => Date.parse(g.approvedAt) >= Date.parse(last.at)).sort((a, b) => Date.parse(a.approvedAt) - Date.parse(b.approvedAt))[0];
  return { count: released.length, ...(last ? { last: { at: last.at, from: from?.name || null, to: to?.name || null } } : {}) };
}
function bundleSummary(view, s, voucher, now) {
  const unlimited = Boolean(voucher?.accessType), ends = Date.parse(voucher?.expiresAt), personal = voucher?.accessType === "personal_unlimited";
  const home = unlimited && voucher.customerId ? currentHome(s, voucher.customerId) : null;
  return {
    ...(unlimited ? { accessType: voucher.accessType, deviceSlots: voucher.deviceSlots ?? voucher.deviceLimit ?? null, slotsUsed: occupiedSlots(s, voucher, now).length,
      validityHours: voucher.validityHours ?? view.plan?.validityHours ?? null,
      // The customer's Home WISP router (#336), as Customer detail shows it.
      homeRouter: home ? { registered: true, name: home.name || null, mac: maskMac(home.mac) } : { registered: false },
      ...(personal ? { slots: slotRows(s, voucher, now), replacements: slotReplacements(s, voucher) } : {}),
      ...(Number.isFinite(ends) ? { msLeft: Math.max(0, ends - +now) } : {}) } : {}),
    id: view.id,
    name: view.plan?.name ?? null,
    status: view.status,
    quotaBytes: view.quotaBytes ?? null,
    remainingBytes: view.remainingBytes ?? null,
    // Unlimited bundles show data used, not data left.
    usedBytes: view.usedBytes ?? null,
    expiresAt: view.expiresAt ?? null,
    activeDevices: view.activeDevices ?? 0,
    deviceLimit: view.deviceLimit ?? null,
    // Customer detail's overview (owner, 3 Dec): a bundle still to start says
    // so with its length; one that ended says when.
    ...(waitingToStart(voucher) ? { waiting: true, validityHours: voucher.validityHours ?? view.plan?.validityHours ?? null } : {}),
    ...(["expired", "exhausted"].includes(view.status) ? { endedAt: view.status === "exhausted" ? voucher?.exhaustedAt ?? null : voucher?.expiresAt ?? null } : {}),
  };
}

export class RecordQueryError extends Error {}

export function parseRecordQuery(params) {
  const collection = String(params.get("collection") || "");
  if (!Object.hasOwn(recordSources, collection)) throw new RecordQueryError("Unknown record collection.");
  const from = String(params.get("from") || ""), to = String(params.get("to") || "");
  const validDate = (v) => !v || /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v + "T00:00:00Z").toISOString().slice(0, 10) === v;
  if ((from || to) && collection !== "vouchers" || !validDate(from) || !validDate(to) || from && to && from > to) throw new RecordQueryError("Choose a valid voucher date range (UTC).");
  const integer = (name, fallback, min, max) => {
    const raw = params.get(name);
    if (raw === null || raw === "") return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new RecordQueryError(`${name} must be an integer from ${min} to ${max}.`);
    }
    return value;
  };
  const activity = String(params.get("activity") || "");
  if (activity && (collection !== "customers" || !customerActivityStates.includes(activity))) throw new RecordQueryError("Choose a customer filter: active, stale or suspended.");
  const staleDays = integer("staleDays", 30, 1, 365);
  if (!staleDayChoices.includes(staleDays)) throw new RecordQueryError(`staleDays must be one of ${staleDayChoices.join(", ")}.`);
  return {
    collection,
    ...(collection === "customers" ? { activity, staleDays } : {}),
    page: integer("page", 1, 1, 1e6),
    pageSize: integer("pageSize", defaultPageSize, 1, maxPageSize),
    q: String(params.get("q") || "").trim().toLowerCase().slice(0, 100),
    status: String(params.get("status") || "").slice(0, 40),
    ...(from || to ? { from, to } : {}),
  };
}

// The page a list whose rows are its own (`own` above) asks the store for
// (`$page`, lib/store-selection.mjs; #683): its search and status chip, exactly
// as queryRecords applies them to the whole state.
export function ownRowsPage({ collection, page = 1, pageSize = defaultPageSize, q = "", status = "" }) {
  const own = recordSources[collection]?.own;
  if (!own) return null;
  return pageSpec({ page, pageSize, equals: status ? { [own.status]: status } : {}, ...(q ? { contains: { fields: own.search, q } } : {}) });
}

// `raw` returns the page's entries as stored, without presenting them (a
// targeted load asks which rows the page names).
export function queryRecords(s, { collection, page = 1, pageSize = defaultPageSize, q = "", status = "", from = "", to = "", activity = "", staleDays = 30 }, { voucherView, voucherSearch, now = new Date(), contacts = true, raw = false } = {}) {
  const source = recordSources[collection];
  let phones, names, summaries, activities, staffByName, staffById;
  const staffName = (u) => u.displayName || u.username;
  const shortName = (name) => {
    const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
    return parts.length > 1 ? `${parts[0][0]}. ${parts.at(-1)}` : parts[0] || "";
  };
  const lookup = {
    contacts,
    staff(username) {
      staffByName ??= new Map((s.adminUsers || []).map((u) => [u.username, { role: u.role, name: staffName(u) }]));
      return staffByName.get(username) || null;
    },
    auditTarget(meta) {
      const m = meta || {};
      staffById ??= new Map((s.adminUsers || []).map((u) => [u.id, staffName(u)]));
      if (m.resellerId && staffById.has(m.resellerId)) return staffById.get(m.resellerId);
      if (m.userId && staffById.has(m.userId)) return staffById.get(m.userId);
      if (m.productId) { const p = (s.storeProducts || []).find((x) => x.id === m.productId); if (p?.name) return p.name; }
      if (m.bundleId || m.planId) { const b = (s.bundles || []).find((x) => x.id === (m.bundleId || m.planId)); if (b?.name && !m.customerId && !m.paymentId) return b.name; }
      // A reader without customers' contacts (an auditor, #665) is told an entry was about a customer or a payment, not whose.
      if (!contacts && (m.customerId || m.paymentId)) return null;
      if (m.customerId) { const c = s.customers.find((x) => x.id === m.customerId); const name = shortName(c?.name) || maskPhone(c?.phone); if (name) return name; }
      if (m.paymentId) { const p = s.payments.find((x) => x.id === m.paymentId); const phone = maskPhone(p?.payerPhone || p?.phone); if (phone) return p.planId || p.voucherId ? { bundle: phone } : phone; }
      // A voucher batch by its printed reference ("B-1110-03").
      if (Array.isArray(m.voucherIds) && m.voucherIds.length) { const v = (s.vouchers || []).find((x) => x.id === m.voucherIds[0]); if (v?.batchReference) return v.batchReference; }
      // Store actions name the order ("NS-2611-0088") or the product.
      if (m.id) {
        const o = (s.storeOrders || []).find((x) => x.id === m.id); if (o?.reference) return o.reference;
        const p = (s.storeProducts || []).find((x) => x.id === m.id); if (p?.name) return p.name;
      }
      return null;
    },
    customerPhone(id) {
      phones ??= new Map(s.customers.map((c) => [c.id, c.phone]));
      return phones.get(id);
    },
    customerName(id) {
      names ??= new Map(s.customers.map((c) => [c.id, c.name || ""]));
      return names.get(id);
    },
    voucherView: voucherView || ((v) => v),
    customerSummary(id) {
      summaries ??= customerSummaries(s);
      const voucher = summaries.bundles.get(id), last = waitingToStart(voucher) ? summaries.ended.get(id) : null;
      return { bundle: voucher ? bundleSummary(lookup.voucherView(voucher), s, voucher, now) : null,
        ...(last ? { lastBundle: { name: lookup.voucherView(last).plan?.name ?? null, endedAt: (last.status === "exhausted" ? last.exhaustedAt : last.expiresAt) ?? null } } : {}),
        paymentWaiting: summaries.waiting.has(id), storeOrders: summaries.orders.get(id) || 0 };
    },
    customerActivity(id) {
      activities ??= customerActivity(s, { now, staleDays });
      return activities.get(id) || null;
    },
  };
  // A page the store has already searched, counted and cut (#683): its rows are the page.
  const listed = source.own && listedPage(s, source.own.collection);
  if (listed) {
    if (JSON.stringify(listed.spec) !== JSON.stringify(ownRowsPage({ collection, page, pageSize, q, status }))) throw Error(`The ${collection} page loaded is not the one asked for`);
    return { collection, items: s[source.own.collection].map((item) => (raw ? item : source.present(item, lookup))), total: listed.total, page: listed.page, pageSize, pages: listed.pages,
      statuses: source.statuses || [] };
  }
  let items = source.items(s, { now });
  if (from || to) items = items.filter((v) => {
    const at = v.activatedAt || v.createdAt, date = String(at || "").slice(0, 10);
    return Number.isFinite(Date.parse(at)) && (!from || date >= from) && (!to || date <= to);
  });
  const group = status && source.groups && Object.hasOwn(source.groups, status) ? source.groups[status] : null;
  if (group) items = items.filter((item) => group.includes(source.status(item)));
  else if (status && source.status) items = items.filter((item) => source.status(item) === status);
  if (q) {
    items = items.filter((item) => containsText(collection === "vouchers" && voucherSearch ? voucherSearch(item, lookup) : source.search(item, lookup), q));
  }
  // Customers: a count per activity filter (for its chip), then the chosen one.
  let counts;
  if (collection === "customers") {
    counts = { all: items.length, active: 0, stale: 0, suspended: 0 };
    for (const c of items) counts[lookup.customerActivity(c.id).state]++;
    if (activity) items = items.filter((c) => lookup.customerActivity(c.id).state === activity);
  }
  const total = items.length, pages = Math.max(1, Math.ceil(total / pageSize)), current = Math.min(page, pages);
  return {
    collection,
    items: items.slice((current - 1) * pageSize, current * pageSize).map((item) => (raw ? item : source.present(item, lookup))),
    total,
    page: current,
    pageSize,
    pages,
    statuses: source.statuses || [],
    ...(counts ? { counts, staleDays } : {}),
  };
}

// Dashboard counters computed in one pass instead of one scan per metric.
export function dashboardTotals(s, { live = false, now = new Date() } = {}) {
  const vouchers = { active: 0, expired: 0, exhausted: 0 };
  const byPlan = new Map();
  for (const v of s.vouchers) {
    if (Object.hasOwn(vouchers, v.status)) vouchers[v.status]++;
    byPlan.set(v.planId, (byPlan.get(v.planId) || 0) + 1);
  }
  // Revenue is every bundle actually sold: settled online payments plus
  // admin-generated vouchers sold offline, counted once activated (resale
  // codes when a customer claims them) and dropped if revoked. Gifts are
  // tracked by count and face value only.
  const sales = {
    online: { bundles: 0, amount: 0 }, vouchers: { bundles: 0, amount: 0 },
    gifts: { bundles: 0, faceValue: 0 }, unclassified: { bundles: 0 },
  };
  for (const p of s.payments) if (p.status === "paid") { sales.online.bundles++; sales.online.amount += p.amount; }
  for (const v of s.vouchers) {
    if (v.paymentId || !v.generatedByAdmin) continue;
    if (!["sold", "gift"].includes(v.saleType)) { sales.unclassified.bundles++; continue; }
    if (!v.activatedAt || v.status === "revoked") continue;
    if (v.saleType === "sold") { sales.vouchers.bundles++; sales.vouchers.amount += v.saleAmount || 0; }
    else { sales.gifts.bundles++; sales.gifts.faceValue += v.faceValue || 0; }
  }
  let activeSessions = 0;
  if (live) activeSessions = observedWifiDevices(s, now).filter((d) => d.fresh).length;
  else for (const x of s.sessions) if (x.status === "online") activeSessions++;
  return { vouchers, byPlan, revenue: sales.online.amount + sales.vouchers.amount, sales, activeSessions };
}
