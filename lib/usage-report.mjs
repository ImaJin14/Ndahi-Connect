// Usage on Unlimited bundles (#621; owner, 29 Nov: customers see what they
// used, and so does the admin). Usage never limits an Unlimited bundle and
// never raises a warning: nothing here changes usedBytes, quotas or what a
// bundle allows. This keeps each device's share of a bundle and builds what
// the customer's and the admin's usage screens read.
import { dayOf } from "./usage-days.mjs";
import { registeredSlots } from "./device-slots.mjs";

const MAC = /^(?:[0-9A-F]{2}:){5}[0-9A-F]{2}$/, DAY = 864e5, MAX_DEVICES = 20, OTHER_FROM = 10e6;
const isHome = (v) => v?.accessMode === "home" || v?.accessType === "home_wisp_unlimited";
const bytes = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0);

// One reading's increase for one device. At most 20 devices are kept per
// bundle; further ones add to `other`. A Home WISP bundle keeps none: its only
// device is the home router, whose share is the bundle's total.
export function recordDeviceUsage(v, mac, increase) {
  const key = String(mac || "").toUpperCase();
  if (!v || isHome(v) || !MAC.test(key) || !(Number.isFinite(increase) && increase > 0)) return;
  const shares = { ...(v.deviceUsage || {}) };
  const slot = key in shares || Object.keys(shares).filter((k) => k !== "other").length < MAX_DEVICES ? key : "other";
  shares[slot] = bytes(shares[slot]) + increase;
  v.deviceUsage = shares;
}

// The Douala days from `from` to `to`, both included, oldest first.
function daysBetween(from, to) {
  const out = [], last = dayOf(to);
  for (let at = Date.parse(dayOf(from) + "T12:00:00Z"); out.length < 400; at += DAY) { const day = new Date(at).toISOString().slice(0, 10); if (day > last) break; out.push(day); }
  return out;
}
const tail = (mac) => mac.split(":").slice(-3).join(":");
const mask = (mac) => `••:••:••:${tail(mac)}`;

// A bundle's devices, largest first, never adding up to more than the bundle
// used; `otherBytes` is what no listed device accounts for, when 10 MB or more.
function deviceShares(s, v, { currentMac = null, admin = false } = {}) {
  const used = bytes(v.usedBytes);
  if (isHome(v)) return { devices: [], otherBytes: 0 };
  const grants = (s.wifiDeviceGrants || []).filter((g) => g.voucherId === v.id && g.customerId === v.customerId);
  // Registered, not occupied: a device that left NDAHI Wi-Fi was not removed.
  const slots = registeredSlots(s, v), nicknames = s.customers?.find((c) => c.id === v.customerId)?.deviceNicknames || {};
  let left = used;
  const devices = Object.entries(v.deviceUsage || {}).filter(([mac]) => MAC.test(mac)).sort((a, b) => bytes(b[1]) - bytes(a[1])).map(([mac, value]) => {
    const share = Math.min(bytes(value), left); left -= share;
    const grant = grants.find((g) => String(g.mac).toUpperCase() === mac), online = (v.wifiDevices || []).find((d) => String(d.mac).toUpperCase() === mac);
    return { name: nicknames[mac] || grant?.name || online?.name || null, ...(admin ? { mac: mask(mac) } : { macTail: tail(mac) }), slot: slots.indexOf(mac) + 1 || null,
      ...(admin ? {} : { current: Boolean(currentMac) && currentMac === mac }), removed: !slots.includes(mac),
      // When it was replaced or removed, for the admin's row "Tablet · replaced on 19 Nov" (#623).
      ...(admin && !slots.includes(mac) && grant?.revokedAt ? { removedAt: grant.revokedAt } : {}), bytes: share };
  });
  return { devices, otherBytes: left >= OTHER_FROM ? left : 0 };
}

// The bundle a usage screen is about: the running one, else the latest.
const shownBundle = (s, customerId) => {
  const mine = (s.vouchers || []).filter((v) => v.customerId === customerId && ["active", "expired", "exhausted", "disabled"].includes(v.status) && v.activatedAt);
  return mine.find((v) => v.status === "active") || mine.sort((a, b) => Date.parse(b.activatedAt) - Date.parse(a.activatedAt))[0] || null;
};
function bundleUsage(s, v, now, options) {
  const today = dayOf(now), last = v.status === "active" ? now : new Date(Math.min(+now, Date.parse(v.expiresAt) || +now));
  const days = daysBetween(v.activatedAt, last).map((date) => ({ date, bytes: bytes(v.usageDays?.[date]) }));
  return { voucherId: v.id, active: v.status === "active", since: v.activatedAt, usedBytes: bytes(v.usedBytes), todayBytes: bytes(v.usageDays?.[today]),
    yesterdayBytes: bytes(v.usageDays?.[dayOf(+now - DAY)]), days, ...deviceShares(s, v, options), home: isHome(v), observedAt: v.lastUsageSyncAt || null };
}

// GET /api/account/usage: the customer's own bundle only. `state` is what
// bundleStatus decided for the same bundle ("fresh", "stale", "unavailable"…).
export function customerUsage(s, customer, now, { currentMac = null, state = null } = {}) {
  const v = shownBundle(s, customer.id);
  if (!v) return { bundle: null };
  const { voucherId, ...rest } = bundleUsage(s, v, now, { currentMac });
  return { bundle: { id: voucherId, ...rest, state: state || (Number.isFinite(v.usedBytes) ? "stale" : "unavailable") } };
}

// GET /api/admin/customers/<id>/usage: the running bundle, the last 30 days
// across the customer's bundles, and every bundle's total.
export function adminCustomerUsage(s, customerId, now, { planName = () => null, codes = false } = {}) {
  const all = (s.vouchers || []).filter((v) => v.customerId === customerId && v.activatedAt), current = shownBundle(s, customerId);
  const today = dayOf(now), window = daysBetween(+now - 29 * DAY, now);
  const days = window.map((date) => {
    const used = all.map((v) => [v, bytes(v.usageDays?.[date])]).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
    // The bundle that was running that day: the one with usage, else the one whose dates cover it.
    const covering = used[0]?.[0] || all.find((v) => dayOf(v.activatedAt) <= date && (v.status === "active" || dayOf(v.expiresAt || v.activatedAt) >= date));
    return { date, bytes: used.reduce((sum, [, n]) => sum + n, 0), voucherId: covering?.id || null, current: Boolean(covering) && covering.id === current?.id && current.status === "active" };
  });
  return {
    bundle: current ? bundleUsage(s, current, now, { admin: true }) : null,
    todayBytes: all.reduce((sum, v) => sum + bytes(v.usageDays?.[today]), 0), last30Bytes: days.reduce((sum, d) => sum + d.bytes, 0),
    allTimeBytes: (s.vouchers || []).filter((v) => v.customerId === customerId).reduce((sum, v) => sum + bytes(v.usedBytes), 0), days,
    bundles: all.sort((a, b) => Date.parse(b.activatedAt) - Date.parse(a.activatedAt)).map((v) => ({ voucherId: v.id, name: planName(v) || v.planName || v.planId || null, from: v.activatedAt,
      to: v.status === "active" ? null : v.exhaustedAt || v.expiresAt || null, usedBytes: bytes(v.usedBytes), active: v.status === "active", voucher: codes ? v.code || null : null,
      // Started from a voucher code, not a payment (#623: "29 Oct – 5 Nov · voucher").
      fromVoucher: !v.paymentId })),
  };
}

// Insights (owners): the network per day, the period before for comparison,
// and the five customers who used the most. Only bundles active in the period
// are read (#283, #617): one that ended before it, or started after, is skipped.
export function networkUsage(s, { from, to }, { planName = () => null } = {}) {
  const start = Date.parse(from), end = Date.parse(to);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 92 * DAY) throw new RangeError("Choose a valid period of at most 92 days.");
  const rows = (s.insightCounters || []).filter((r) => r.type === "usage_daily"), within = (r, a, b) => { const at = Date.parse(r.at); return at >= a && at < b; };
  const firstDay = dayOf(start), lastDay = dayOf(end - 1), sum = (list) => list.reduce((n, r) => n + bytes(r.bytes), 0);
  const days = daysBetween(start, end - 1).map((date) => { const row = rows.find((r) => r.day === date); return { date, bytes: bytes(row?.bytes), homeBytes: bytes(row?.homeBytes) }; });
  const usage = new Map();
  for (const v of s.vouchers || []) {
    if (!v.activatedAt || Date.parse(v.activatedAt) >= end || (v.status !== "active" && Date.parse(v.exhaustedAt || v.expiresAt) < start)) continue;
    const used = Object.entries(v.usageDays || {}).filter(([day]) => day >= firstDay && day <= lastDay).reduce((n, [, value]) => n + bytes(value), 0);
    if (!used) continue;
    const key = v.customerId || `voucher:${v.id}`, entry = usage.get(key) || { customerId: v.customerId || null, name: null, plan: null, bytes: 0, latest: 0 };
    entry.bytes += used;
    if (Date.parse(v.activatedAt) >= entry.latest) { entry.latest = Date.parse(v.activatedAt); entry.plan = planName(v) || v.planName || null;
      // The bundle's own terms, for the row's second line ("Personal Unlimited · 7 days · 2 devices", #623).
      Object.assign(entry, { accessType: v.accessType || null, validityHours: Number(v.validityHours) || null, deviceSlots: v.deviceSlots ?? v.deviceLimit ?? null });
      // A code with no account shows by its code, as Live devices does.
      entry.name = v.customerId ? s.customers?.find((c) => c.id === v.customerId)?.name || null : v.code || null; }
    usage.set(key, entry);
  }
  const top = [...usage.values()].sort((a, b) => b.bytes - a.bytes).slice(0, 5).map(({ latest: _latest, ...row }) => row);
  return { days, totalBytes: sum(rows.filter((r) => within(r, start, end))), previousTotalBytes: sum(rows.filter((r) => within(r, start - (end - start), start))), top };
}
