// A voucher code alone connects the device (#684; canvas: PhoneVoucher; owner, 2 Dec).
//
// Someone who bought a slip from a reseller types its code on NDAHI Wi-Fi and
// is connected, with no number and no PIN. Until they choose Save to my
// account, the voucher belongs to a holder: a record with no phone, no PIN and
// no way to sign in, tied to the one device the router verified and to a key
// that only that device's browser has. Saving moves the voucher and the device
// to the signed-in account and removes the holder. The proof to save is that
// key, or the code typed again on the same device (#767).
//
// The holder is kept among the customers because every part of device
// admission (the router's verification, slots, the connection queue, usage) is
// keyed by a customer id; `voucherHolder` marks it, and staff lists leave it
// out. Pure rules only: no I/O, nothing about HTTP.
//
// Off unless VOUCHER_CODE_CONNECT=on, so nothing changes on the site router
// until the owner's on-site tests (docs/operations/voucher-code-connect.md).
import { randomUUID } from "node:crypto";
import { hashSecret, normalizeActivationCode, safeEqual } from "./security.mjs";
import { isHomeWisp } from "./home-wisp.mjs";
import { startedByCustomer } from "./store-promotion-bonus.mjs";
import { expireUnusedCode } from "./voucher-use-by.mjs";
import { grantId, deviceGrant } from "./wifi-approval.mjs";
import { activeSubscription } from "./subscription-policy.mjs";

export const voucherConnectEnabled = (env = {}) => env.VOUCHER_CODE_CONNECT === "on";
export const isVoucherHolder = (customer) => Boolean(customer?.voucherHolder);

// Wrong codes in 15 minutes: per device, per address, and overall. Everyone on
// the HotSpot reaches the API from the site's one public address, so the
// address limit is the larger one (as for sign-in with a voucher). Codes are
// 8 characters from a 31-letter alphabet (about 8.5e11 codes): at the overall
// limit of 28,800 guesses a day, finding one of 10,000 unused codes would take
// about eight years on average.
export const VOUCHER_CONNECT_WINDOW_MS = 15 * 60 * 1000;
export const VOUCHER_CONNECT_LIMITS = { device: 5, address: 100, overall: 300 };
const SCOPE = "voucher_connect";
const recentWrong = (s, now) => (s.rateLimitEvents || []).filter((e) => e.scope === SCOPE && +now - Date.parse(e.at) < VOUCHER_CONNECT_WINDOW_MS);

// Which limit is reached, if any: "overall", "address" or "device".
export function voucherConnectLocked(s, { ip, mac }, now) {
  const wrong = recentWrong(s, now);
  if (wrong.length >= VOUCHER_CONNECT_LIMITS.overall) return "overall";
  if (ip && wrong.filter((e) => e.ip === ip).length >= VOUCHER_CONNECT_LIMITS.address) return "address";
  if (mac && wrong.filter((e) => e.mac === mac).length >= VOUCHER_CONNECT_LIMITS.device) return "device";
  return null;
}
export function recordWrongVoucherCode(s, { ip, mac }, now) {
  s.rateLimitEvents ??= [];
  s.rateLimitEvents.push({ id: randomUUID(), scope: SCOPE, ip: ip || "", mac: mac || "", at: new Date(now).toISOString() });
}

// The voucher this code may start with no account: unassigned stock that
// nobody holds. A code reserved for a number (a gift, #254) keeps its own path;
// a store promotion's free month is started by its account; Home WISP starts on
// its registered router. Returns the voucher or null, never why: a wrong code,
// a used one and a gift all read the same to the person typing.
export function unassignedVoucher(s, code, now) {
  const wanted = normalizeActivationCode(code);
  if (!wanted) return null;
  const v = s.vouchers.find((x) => safeEqual(x.code, wanted));
  expireUnusedCode(v, now);
  if (!v || v.status !== "available" || v.customerId || v.reservation || startedByCustomer(v) || isHomeWisp(v) ||
      v.accessMode === "home" || v.accessTransitionId) return null;
  return v;
}

// The holder of a code this device already started: the same device (the
// router's MAC). The code typed again on that device finds it in any browser,
// not only the one holding the key (#767): the code is the secret, and the
// MAC says which device. Anyone else with the code gets nothing.
export function holderFor(s, code, mac) {
  const wanted = normalizeActivationCode(code);
  const v = wanted && s.vouchers.find((x) => safeEqual(x.code, wanted));
  const holder = v?.customerId && s.customers.find((c) => c.id === v.customerId && isVoucherHolder(c));
  if (!holder || !mac || holder.voucherHolder.mac !== mac) return null;
  return { holder, voucher: v };
}

// Save to my account without this browser's key (#767): the code typed again
// on the device the voucher's approval names. The MAC is not secret (the
// HotSpot hands it to the page); the code is, so the route checks this as a
// guess, and anything else reads as a wrong code.
export function holderOnDevice(s, code, mac) {
  const held = holderFor(s, code, mac);
  return held && deviceGrant(s, held.holder.id, mac) ? held : null;
}
const keyMatches = (key, hash, pepper, previousPepper) => [pepper, previousPepper].filter(Boolean)
  .some((secret) => safeEqual(hash || "", hashSecret(String(key || ""), secret)));

// Starts the voucher for this device: a holder with no phone or PIN, and the
// bundle running from now with the validity it was issued with.
export function startForDevice(s, voucher, plan, { mac, key }, now, pepper) {
  const holder = { id: randomUUID(), phone: null, name: "", email: "", createdAt: now.toISOString(),
    voucherHolder: { voucherId: voucher.id, mac, keyHash: hashSecret(key, pepper), at: now.toISOString() } };
  s.customers.push(holder);
  Object.assign(voucher, { customerId: holder.id, status: "active", activatedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + (voucher.validityHours ?? plan.validityHours) * 36e5).toISOString(), routerSyncStatus: "pending" });
  return holder;
}

// The holder this browser's key belongs to (Save to my account).
export function holderByKey(s, key, pepper, previousPepper = "") {
  if (!/^[a-f0-9]{32,64}$/.test(String(key || ""))) return null;
  return s.customers.find((c) => isVoucherHolder(c) && keyMatches(key, c.voucherHolder.keyHash, pepper, previousPepper)) || null;
}

// Save to my account: the voucher and its device move to the account, and the
// holder is removed. An account with another bundle running keeps it: the
// voucher stays on the device, and nothing is lost.
export function saveHolderToAccount(s, holder, account, now) {
  if (account.status === "suspended" || account.suspended) return { status: 403, body: { error: "This account is suspended." } };
  const vouchers = s.vouchers.filter((v) => v.customerId === holder.id);
  const running = activeSubscription(s, account.id, now);
  if (running && vouchers.some((v) => v.status === "active")) return { status: 409, body: { code: "ACTIVE_BUNDLE_EXISTS",
    error: "Your account already has a bundle running. This voucher stays on this device; save it once that bundle ends." } };
  for (const v of vouchers) v.customerId = account.id;
  s.wifiDeviceGrants ??= [];
  for (const grant of s.wifiDeviceGrants.filter((g) => g.customerId === holder.id)) {
    // A grant's id is made from its customer and device.
    const id = grantId(account.id, grant.mac);
    s.wifiDeviceGrants = s.wifiDeviceGrants.filter((g) => g === grant || g.id !== id);
    Object.assign(grant, { id, customerId: account.id });
  }
  for (const p of s.wifiPairingRequests || []) if (p.customerId === holder.id) p.customerId = account.id;
  for (const c of s.routerCommands || []) if (c.customerId === holder.id) c.customerId = account.id;
  account.wifiFirstConnectedAt ||= holder.wifiFirstConnectedAt || now.toISOString();
  s.customers = s.customers.filter((c) => c.id !== holder.id);
  return { status: 200, body: { saved: true, voucherIds: vouchers.map((v) => v.id) }, vouchers };
}
