// Personal Unlimited device slots (#334; spec §3, decisions.md → "Unlimited
// catalogue and device locking"). Only bundles whose own terms say Personal
// Unlimited (`accessType`, carried from the purchase or gift snapshot, #333
// and #421) follow these rules; every other bundle keeps its own device rule
// ("Current customers keep their terms until their bundle ends").
//
// - A slot is a device approval bound to the MAC RouterOS observed during the
//   authenticated connection (wifi-approval.mjs); a MAC sent by a browser is
//   never trusted. A device counts against its bundle while approved, online
//   or not, and while its removal is still unconfirmed by the router: full
//   slots refuse a new device even if a registered one is offline.
// - Except when WIFI_RELEASE_DEPARTED_DEVICES=true (owner, 10 Dec): a device
//   the router has disconnected stops holding its slot (`departed` below), so
//   the next sign-in connects, whatever Wi-Fi address the phone comes back
//   with. Its approval stays: the same device reconnects without a new one.
//   The router's shared-users (= slots) still caps the devices online at once.
// - Replacing a device = removing one (owner-verified forget, or an admin
//   revoke), waiting for the router to confirm it is gone, then connecting the
//   new one. Removal never restarts or extends the bundle.
// - Time starts at the first connection (owner, #333): a Personal Unlimited
//   bundle waits unstarted after payment or a gift, and its first connection
//   (the code at the HotSpot, or a device's access request) starts it, from
//   the moment the router confirms it (#747).
import { randomUUID } from "node:crypto";
import { enqueueRouterCommand } from "./router-queue.mjs";
import { routerRevision } from "./device-identities.mjs";
import { invalidateAppDevice } from "./wifi-app-associations.mjs";
import { expireUnusedCode } from "./voucher-use-by.mjs";
import { isWaitingVoucher, waitingValidityHours, waitingWindowOpen } from "./waiting-terms.mjs";

const HOUR = 36e5;
export const isPersonalUnlimited = (v) => v?.accessType === "personal_unlimited";
// The bundle's terms make it wait for its first connection: a device's for
// Personal Unlimited, the registered router's for Home WISP (#336).
export const startsOnFirstConnection = (plan) => ["personal_unlimited", "home_wisp_unlimited"].includes(plan?.accessType);

// Departed devices release their slots (owner, 10 Dec). Off unless the API
// starts with WIFI_RELEASE_DEPARTED_DEVICES=true (lib/api/services.mjs).
let releaseDeparted = false;
export function configureSlotRelease({ releaseDepartedDevices = false } = {}) { releaseDeparted = releaseDepartedDevices === true; }
export const slotReleaseEnabled = () => releaseDeparted;

// How long after a device was last seen online a reading without it releases
// its slot. RouterOS has already waited its 2-minute keepalive before ending
// the session; this waits for one more complete reading, so a single odd one
// never frees a slot.
export const DEPARTED_AFTER_MS = 2 * 60 * 1000;
// A reading older than this says nothing about who is online now (as
// wifiReadingMaxAgeMs in wifi-devices.mjs, which imports this module).
const READING_MAX_AGE_MS = 2 * 60 * 1000;
const freshReading = (v, now) => {
  const at = Date.parse(v.wifiDevicesAt);
  return Number.isFinite(at) && +now - at <= READING_MAX_AGE_MS && at <= +now + 5000 ? at : null;
};
const online = (v, mac) => (v.wifiDevices || []).some((d) => String(d.mac || "").toUpperCase() === mac);
// When the device was last known on the bundle: online, or just approved.
const lastSeen = (g) => Math.max(Date.parse(g.lastSeenAt) || 0, Date.parse(g.approvedAt) || 0);

// The router has disconnected this approved device: a fresh complete reading
// of the bundle's sessions doesn't list it, and it was last seen online at
// least DEPARTED_AFTER_MS before that reading. A stale reading never releases.
export function departed(v, g, now = new Date()) {
  if (!releaseDeparted || g.status !== "approved") return false;
  const readAt = freshReading(v, now);
  return readAt !== null && !online(v, g.mac) && readAt - lastSeen(g) >= DEPARTED_AFTER_MS;
}
// The main device is released like any other (owner, 10 Dec: "release even
// it", since its address can change too): while the router has disconnected
// it from the running Personal Unlimited bundle, it isn't the main device
// (device-identities.mjs). Back online with the same address, it is again.
export function departedMain(s, customer, now = new Date()) {
  const main = customer?.wifiMainDevice;
  if (!releaseDeparted || !main) return false;
  const v = (s.vouchers || []).find((x) => x.customerId === customer.id && x.status === "active" && isPersonalUnlimited(x));
  const g = v && (s.wifiDeviceGrants || []).find((x) => x.customerId === customer.id && x.voucherId === v.id && x.mac === main.mac && x.routerRevision === main.routerRevision);
  return Boolean(g && departed(v, g, now));
}
// A pairing code connects the device itself while the bundle has a free slot
// (owner, 10 Dec), instead of waiting for the main device's approval.
export const pairingCodeConnects = (v) => releaseDeparted && isPersonalUnlimited(v);
// Missing from a fresh reading, or the reading is too old to tell, but not
// yet released: the slot frees within about two minutes if it stays away.
const leaving = (v, g, now) => releaseDeparted && g.status === "approved" && !departed(v, g, now) &&
  (freshReading(v, now) === null || !online(v, g.mac));

// This bundle's registered devices: approved on the current router, or
// removed but not yet confirmed gone by the router. Departed devices included.
const registered = (s, v) => {
  const revision = routerRevision(s);
  return (s.wifiDeviceGrants || []).filter((g) => g.customerId === v.customerId && g.voucherId === v.id && g.routerRevision === revision &&
    (g.status === "approved" || (g.revocationCommandId && !g.revocationConfirmedAt)));
};
export const registeredSlots = (s, v) => registered(s, v).map((g) => g.mac);
// Whether this grant counts against its bundle now.
export const holdsSlot = (v, g, now = new Date()) => !departed(v, g, now);

// The MACs holding this bundle's slots: registered, less any device the
// router has disconnected when departed devices release their slots.
export function occupiedSlots(s, v, now = new Date()) {
  return registered(s, v).filter((g) => holdsSlot(v, g, now)).map((g) => g.mac);
}

// Null when `mac` may take (or already holds) a slot; otherwise the refusal.
// `reserved` counts other devices already being connected to this bundle.
export function slotRefusal(s, v, mac, reserved = 0, now = new Date()) {
  if (!isPersonalUnlimited(v)) return null;
  const taken = occupiedSlots(s, v, now), mine = taken.includes(String(mac || "").toUpperCase());
  if (mine) return null;
  const slots = v.deviceSlots || v.deviceLimit || 1;
  if (taken.length + reserved < slots) return null;
  // A device that just left holds the slot it is about to release: the
  // connection waits for the next reading (clients retry this code) instead
  // of sending the customer to replace a device. `refresh` asks for that reading.
  const holders = registered(s, v).filter((g) => taken.includes(g.mac));
  if (holders.filter((g) => !leaving(v, g, now)).length + reserved < slots) return { status: 409, refresh: true, body: { code: "DEVICE_REFRESH_REQUIRED", slots,
    error: freshReading(v, now) === null ? "Refreshing connected devices. Wait a moment and try again."
      : "A device that left NDAHI Wi-Fi is releasing its slot. Wait a moment and try again." } };
  return { status: 409, body: { code: "DEVICE_SLOTS_FULL", slots, error: releaseDeparted
    ? (slots === 1 ? "This bundle's device slot is in use by a connected device. Replace the device to use this one."
      : `All ${slots} device slots are in use by connected devices. Replace a device to use this one.`)
    : slots === 1 ? "This bundle's device slot is in use, even when that device is offline. Replace the device to use this one."
      : `All ${slots} device slots are in use, even when a device is offline. Replace a device to use this one.` } };
}

// A bundle holding more devices than it has slots (#595): one note for staff
// per bundle and count, in the audit log. Nothing is removed automatically.
// The note names the bundle and the customer, never a Wi-Fi address.
export function noteSlotsExceeded(s, v, now) {
  if (!isPersonalUnlimited(v)) return false;
  const slots = v.deviceSlots || v.deviceLimit || 1, holding = occupiedSlots(s, v, now).length;
  if (holding <= slots) { delete v.slotsExceededNoted; return false; }
  if (v.slotsExceededNoted === holding) return false;
  v.slotsExceededNoted = holding;
  s.auditLogs ??= [];
  s.auditLogs.unshift({ id: randomUUID(), action: "voucher.device_slots_exceeded", actor: "system",
    meta: { voucherId: v.id, customerId: v.customerId || null, slots, holding }, at: new Date(now).toISOString() });
  return true;
}

// A bundle bought or given, waiting for its first connection.
export function waitingBundle(s, customerId, now = new Date()) {
  return s.vouchers.find((v) => v.customerId === customerId && isWaitingVoucher(v) && waitingWindowOpen(v, now) && v.accessType !== "home_wisp_unlimited");
}

// The first connection starts the bundle, once. Never a Home WISP bundle: only
// its registered router starts it (home-wisp.mjs).
//
// Its clock starts when the router confirms it (#747), not when it is asked
// for: this records the request (`startPending`) and asks the router to
// prepare the bundle (sync_voucher). The bundle stays waiting, with its full
// validity, until the router worker confirms it (confirmWaitingStart). A
// request made while one is pending changes nothing. After the router gave up
// (failWaitingStart), it is asked again only START_RETRY_MS later, so a phone
// retrying every few seconds doesn't resend it each time. Returns false when
// the bundle can't start now.
export const START_RETRY_MS = 10 * 60 * 1000;
export function startWaitingBundle(s, v, now, how) {
  if (!isWaitingVoucher(v) || v.accessType === "home_wisp_unlimited") return false;
  if (expireUnusedCode(v, now)) return false;
  if (!waitingWindowOpen(v, now)) return false;
  if (!v.startPending && Date.parse(v.startFailedAt) > +new Date(now) - START_RETRY_MS) return false;
  const at = new Date(now), hours = waitingValidityHours(s, v);
  if (hours === null) return false;
  // Record recovered terms when starting an older paid gift or kit.
  v.startsOnFirstConnection = true;
  v.validityHours = hours;
  if (!v.startPending) v.startPending = { requestedAt: at.toISOString(), how };
  enqueueRouterCommand(s, { action: "sync_voucher", targetId: v.id }, () => at);
  v.routerSyncStatus = "pending";
  return true;
}

// What the router is sent for a bundle whose start is pending: running, from
// the moment it is sent, with its full validity plus `slackMs` (the longest a
// router call and its confirmation can take). NDAHI's own expiry, from the
// confirmation, ends the bundle first; the router's guard is the backstop and
// must never cut it short. Changes only the copy given.
export function pendingStartPayload(copy, now, slackMs) {
  if (copy?.status !== "available" || !copy.startPending || !(copy.validityHours > 0)) return copy;
  const at = new Date(now);
  return Object.assign(copy, { status: "active", activatedAt: at.toISOString(),
    expiresAt: new Date(+at + copy.validityHours * HOUR + slackMs).toISOString() });
}

// The router confirmed the bundle (#747): its validity runs from now. Called by
// the router worker when sync_voucher succeeds; returns whether it started.
export function confirmWaitingStart(s, v, now) {
  if (v?.status !== "available" || !v.startPending || !(v.validityHours > 0)) return false;
  const at = new Date(now), { requestedAt, how } = v.startPending;
  v.status = "active";
  v.activatedAt = at.toISOString();
  v.expiresAt = new Date(+at + v.validityHours * HOUR).toISOString();
  v.startedBy = how;
  delete v.startBy;
  delete v.startPending;
  delete v.startFailedAt;
  s.auditLogs ??= [];
  s.auditLogs.unshift({ id: randomUUID(), action: "voucher.started_on_first_connection", actor: "system",
    meta: { voucherId: v.id, customerId: v.customerId, how, requestedAt, expiresAt: v.expiresAt }, at: at.toISOString() });
  return true;
}

// The router gave up on preparing it (dead letter): the bundle keeps waiting,
// unstarted and with its full validity, and the next connection asks again.
export function failWaitingStart(s, v, now, reason) {
  if (v?.status !== "available" || !v.startPending) return false;
  const at = new Date(now), { requestedAt, how } = v.startPending;
  delete v.startPending;
  v.startFailedAt = at.toISOString();
  s.auditLogs ??= [];
  s.auditLogs.unshift({ id: randomUUID(), action: "voucher.start_failed", actor: "system",
    meta: { voucherId: v.id, customerId: v.customerId, how, requestedAt, reason: String(reason || "").slice(0, 240) }, at: at.toISOString() });
  return true;
}

// Removes one device's slot: cancels its pending connection, revokes its
// approval and asks the router to remove its session, saved login and
// binding; the slot stays taken until the router confirms. Shared by the
// customer's verified "forget" and the admin's revoke. Returns
// { conflict } when a connection is being confirmed right now.
export function revokeDeviceGrant(s, customerId, grant, now, by) {
  const at = new Date(now).toISOString();
  const requests = (s.wifiPairingRequests || []).filter((p) => p.customerId === customerId && p.mac === grant.mac && ["pending", "awaiting_code", "connecting"].includes(p.status));
  if (requests.some((p) => (s.routerCommands || []).some((c) => c.id === p.commandId && c.status === "processing"))) return { conflict: true };
  for (const p of requests) {
    p.status = "cancelled"; p.updatedAt = at; p.message = "Saved device approval was removed. Request fresh access.";
    delete p.codeHash; delete p.codeNonce;
    const command = (s.routerCommands || []).find((c) => c.id === p.commandId);
    if (command && ["queued", "retry"].includes(command.status)) {
      command.status = "processed"; command.result = "cancelled"; command.processedAt = at; command.nextAttemptAt = null;
      delete command.leaseToken; delete command.leaseUntil;
    }
  }
  grant.status = "revoked"; grant.revokedAt = at;
  invalidateAppDevice(s, customerId, grant.mac, new Date(now));
  if (grant.routerRevision === routerRevision(s)) {
    const command = enqueueRouterCommand(s, { action: "revoke_wifi_device", targetId: randomUUID() }, () => new Date(now));
    grant.revocationCommandId = command.id;
    command.customerId = customerId; command.grantId = grant.id; command.routerRevision = grant.routerRevision;
  }
  // Shown on the customer's detail: how often a Personal Unlimited bundle's devices were replaced.
  const v = s.vouchers.find((x) => x.id === grant.voucherId);
  if (isPersonalUnlimited(v)) v.deviceReplacements = (v.deviceReplacements || 0) + 1;
  s.auditLogs ??= [];
  s.auditLogs.unshift({ id: randomUUID(), action: "voucher.device_slot_released", actor: by?.actor || "customer",
    meta: { customerId, voucherId: grant.voucherId || null, macSuffix: grant.mac.slice(-5), by: by?.kind || "customer" }, at });
  return { conflict: false, pending: Boolean(grant.revocationCommandId) };
}
