import { isLoaded } from "./store-selection.mjs";
import { recordUsageDay } from "./usage-days.mjs";
import { recordNetworkUsage } from "./insights-recording.mjs";
import { createHmac, randomUUID } from "node:crypto";
import { homeCompatibility } from "./home-compatibility.mjs";
import { doualaDay } from "./session-day.mjs";
import { waitingWindowOpen } from "./waiting-terms.mjs";

export const homeEnabled = env => env.NDAHI_HOME_ENABLED === "true";
export const homeCollections = ["homeConnections", "homeChallenges", "homeOperations", "homeUsageObservations"];
export function ensureHome(s) { for (const key of homeCollections) if (isLoaded(s, key)) s[key] ??= []; return s; }
export function homeError(code, message, status = 409) { return Object.assign(Error(message), { code, status }); }
export function homeSecret(id, key) {
  if (!key || key.length < 16) throw homeError("HOME_UNAVAILABLE", "Home access credentials are not configured.", 503);
  return createHmac("sha256", key).update(`ndahi-home-v1:${id}`).digest("hex");
}
export const currentHome = (s, customerId) => {
  const c = s.customers.find(c => c.id === customerId);
  return (s.homeConnections || []).find(h => h.id === c?.homeConnectionId && h.customerId === customerId && h.status === "linked");
};
export const usable = (v, now) => v && v.status === "active" && Date.parse(v.expiresAt) > +now &&
  (v.quotaBytes === null || Number.isSafeInteger(v.quotaBytes) && v.quotaBytes > (v.usedBytes || 0));
// Only Home WISP Unlimited goes through a home router (owner, 2 Dec): linking
// a router needs one on the account, running or bought and waiting for its
// router; no other bundle, older or archived ones included, links or uses a
// router. A linked router stays registered after the bundle ends; its access
// stops (expiry cut-off below) until the customer renews.
export const HOME_WISP_REQUIRED = "Registering a home router comes with Home WISP Unlimited. Buy it first, then register your router.";
export const homeWispBundle = (s, customerId, now) => (s.vouchers || []).find(v => v.customerId === customerId &&
  v.accessType === "home_wisp_unlimited" && ((v.status === "available" && waitingWindowOpen(v, now)) || usable(v, now)));
export function requireHomeWisp(s, customerId, now) {
  if (!homeWispBundle(s, customerId, now)) throw homeError("HOME_WISP_REQUIRED", HOME_WISP_REQUIRED, 403);
}
export function homeAudit(s, type, customerId, now, meta = {}) {
  ensureHome(s).homeUsageObservations.push({ id: randomUUID(), type, customerId, at: now.toISOString(), ...meta });
}
export function homePaymentFields(s, customer, requested, enabled) {
  const mode = requested ?? customer.accessModeIntent ?? "direct";
  if (!["home", "direct"].includes(mode)) throw homeError("HOME_INVALID_MODE", "Choose direct-device or Home router access.", 400);
  // Only Home WISP Unlimited goes through a router, and it is sold without
  // these fields: any other bundle is for the customer's own devices.
  return { accessMode: "direct" };
}
export function queueHome(s, kind, customerId, now, fields = {}) {
  ensureHome(s);
  const existing = s.homeOperations.find(o => o.kind === kind && o.customerId === customerId && o.voucherId === fields.voucherId &&
    ["queued", "processing", "retry"].includes(o.status));
  if (existing) return existing;
  if(kind === "refresh"){
    const prior=s.homeOperations.find(o=>o.kind===kind && o.customerId===customerId && o.voucherId===fields.voucherId);
    if(prior){Object.assign(prior,{status:"queued",attempts:0,nextAttemptAt:now.toISOString()});return prior;}
  }
  const operation = { id: randomUUID(), kind, customerId, status: "queued", phase: "revoke", attempts: 0,
    createdAt: now.toISOString(), nextAttemptAt: now.toISOString(), ...fields };
  s.homeOperations.push(operation);
  return operation;
}
export function reserveHomeLink(s, customerId, proof, challengeId, name, now) {
  ensureHome(s);
  const c = s.customers.find(c => c.id === customerId), challenge = s.homeChallenges.find(ch => ch.id === challengeId && ch.customerId === customerId);
  if (!c || c.suspended || c.status === "suspended") throw homeError("HOME_FORBIDDEN", "Account is unavailable.", 403);
  requireHomeWisp(s, customerId, now);
  if (!challenge || challenge.status !== "ready" || !(Date.parse(challenge.expiresAt) > +now) || proof.challengeId !== challengeId ||
      !/^(?:[A-F0-9]{2}:){5}[A-F0-9]{2}$/.test(proof.mac || "") || !proof.sessionId || !proof.hostId || !proof.address)
    throw homeError("HOME_PROOF_REQUIRED", "Complete this router's local sign-in challenge again.");
  if (s.homeConnections.some(h => h.mac === proof.mac && ["linked", "reserved", "retiring"].includes(h.status) && h.customerId !== customerId))
    throw homeError("HOME_ALREADY_LINKED", "This upstream connection is already linked to an account.");
  if (s.homeOperations.some(o => o.customerId === customerId && ["queued", "processing", "retry", "needs_review"].includes(o.status)))
    throw homeError("HOME_OPERATION_PENDING", "Finish or resolve the current router operation before linking again.");
  const old = currentHome(s, customerId);
  const link = { id: randomUUID(), customerId, mac: proof.mac, address: proof.address, hostId: proof.hostId,
    name: String(name || "Home router").replace(/[\u0000-\u001f]/g, "").slice(0, 80),
    routerRevision: challenge.routerRevision, generation: randomUUID(), verifiedAt: now.toISOString(), status: old ? "reserved" : "linked" };
  challenge.status = "consumed"; challenge.usedAt = now.toISOString(); challenge.mac = proof.mac;
  if (old && old.mac === proof.mac) {
    old.address = proof.address; old.verifiedAt = now.toISOString(); old.name = link.name;
    return old;
  }
  s.homeConnections.push(link);
  if (old) {
    old.status = "retiring";
    queueHome(s, "replace", customerId, now, { oldConnectionId: old.id, connectionId: link.id });
  } else { c.homeConnectionId = link.id; c.accessModeIntent = "home"; }
  homeAudit(s, old ? "router.replacement_requested" : "router.linked", customerId, now, { connectionId: link.id });
  return link;
}
export function requestHomeMode(s, customerId, voucherId, mode, now) {
  ensureHome(s);
  const c = s.customers.find(c => c.id === customerId), v = s.vouchers.find(v => v.id === voucherId && v.customerId === customerId);
  if (!c || c.suspended || c.status === "suspended") throw homeError("HOME_FORBIDDEN", "Account is unavailable.", 403);
  if (!["home", "direct"].includes(mode) || !usable(v, now)) throw homeError("HOME_BUNDLE_UNAVAILABLE", "Choose a bundle with data and validity remaining.");
  // An Unlimited bundle keeps its access type (#336): Personal Unlimited only
  // on its registered devices, Home WISP only through its registered router.
  if (v.accessType === "personal_unlimited" && mode === "home") throw homeError("HOME_BUNDLE_UNAVAILABLE", "Personal Unlimited works on your registered devices, not through a router.");
  if (v.accessType !== "home_wisp_unlimited" && mode === "home") throw homeError("HOME_BUNDLE_UNAVAILABLE", "Only Home WISP Unlimited works through a home router.");
  if (v.accessType === "home_wisp_unlimited" && mode === "direct") throw homeError("HOME_BUNDLE_UNAVAILABLE", "Home WISP Unlimited works only through your registered router.");
  if (v.accessTransitionId) return s.homeOperations.find(o => o.id === v.accessTransitionId);
  if(s.homeOperations.some(o=>o.customerId===customerId && ["queued","processing","retry"].includes(o.status)))
    throw homeError("HOME_OPERATION_PENDING","Wait for the current router operation to finish.");
  const link = currentHome(s, customerId);
  if (mode === "home" && !link) throw homeError("HOME_LINK_REQUIRED", "Link your Home router first.");
  if ((v.accessMode || "direct") === mode && (mode === "direct" ||
    v.homeConnectionId===link.id && v.homeGeneration===link.generation && v.homeStatus!=="revoked")) return null;
  const operation = queueHome(s, "mode", customerId, now, { voucherId, mode, connectionId: link?.id, generation: link?.generation });
  v.accessTransitionId = operation.id; v.routerSyncStatus = "pending";
  for (const p of s.wifiPairingRequests || []) if (p.customerId === customerId && ["connecting", "pending", "awaiting_code", "awaiting_confirmation"].includes(p.status)) {
    p.status = "cancelled"; p.updatedAt = now.toISOString(); p.message = "Access mode is changing.";
  }
  homeAudit(s, "mode.requested", customerId, now, { voucherId, mode });
  return operation;
}
// The accounting epoch NDAHI arms on the main router for this meter
// (lib/home-router.mjs). It lives in the router's memory, so a reboot clears it.
export const homeMeterEpoch = v => v.homeMeterId || v.homeGeneration;
const accountingReview = () => homeError("HOME_ACCOUNTING_REVIEW", "Home usage continuity needs review. Your payment and remaining recorded allowance are retained.");
// The main router restarted (#746): its in-memory accounting epoch is gone or
// different, on the same meter. Usage recorded so far is kept: from here,
// usedBytes = base + the router's counter, so the next readings count from
// this one. Counters the restart kept are counted as usual; what the router
// counted after the last reading and lost in the restart can't be, so the
// audit names that interval (at most one usage read). Never resets quota.
function rebaseHomeLedger(s, v, reading, now) {
  const ledger = v.homeAccounting, before = v.usedBytes || 0;
  const counted = reading.bytes >= ledger.raw ? Math.max(before, ledger.base + reading.bytes) : before;
  const base = counted - reading.bytes;
  if (!Number.isSafeInteger(ledger.base) || !Number.isSafeInteger(base) || base < 0) throw accountingReview();
  homeAudit(s, "accounting.epoch_rebased", v.customerId, now, {
    voucherId: v.id, generation: v.homeGeneration, meterId: homeMeterEpoch(v),
    previousEpoch: ledger.epoch ?? null, epoch: reading.epoch ?? null, previousRaw: ledger.raw, raw: reading.bytes,
    usedBytes: counted, quotaBytes: v.quotaBytes ?? null,
    // What may not have been counted: the router's usage between the last reading and the restart.
    uncountedFrom: v.lastUsageSyncAt || null, uncountedUntil: now.toISOString(), countersKept: reading.bytes >= ledger.raw,
  });
  Object.assign(ledger, { base, raw: reading.bytes, epoch: reading.epoch ?? null, rebasedAt: now.toISOString() });
}
export function applyHomeUsage(s, v, reading, now) {
  const ledger = v.homeAccounting;
  // A wrong generation, or a counter going backwards within one epoch, is
  // never explained by a restart: it waits for support review.
  if (!ledger || !reading || !Number.isSafeInteger(reading.bytes) || reading.bytes < 0 || reading.generation !== v.homeGeneration ||
      (reading.epoch === ledger.epoch && reading.bytes < ledger.raw))
    throw accountingReview();
  if (reading.epoch !== ledger.epoch) {
    // After a rebase the ledger holds the restarted router's unarmed epoch;
    // NDAHI's own authorization (or revocation) then sets this meter's epoch
    // on the same counters, which isn't another restart.
    if ((ledger.epoch ?? null) === null && reading.epoch === homeMeterEpoch(v) && reading.bytes >= ledger.raw) ledger.epoch = reading.epoch;
    else rebaseHomeLedger(s, v, reading, now);
  }
  const delta = reading.bytes - ledger.raw, before = v.usedBytes || 0;
  // "Used this week" on Home (#354): the day's share of the increase.
  v.usedBytes = Math.max(before, ledger.base + reading.bytes);
  recordUsageDay(v, v.usedBytes - before, now);
  // The network's day, and its Home WISP part (#621).
  recordNetworkUsage(s, v.usedBytes - before, now, { home: true });
  ledger.raw = reading.bytes; v.lastUsageSyncAt = now.toISOString();
  // Live devices (#381), read-only: today's data starts from the count at the
  // day's first reading, and the router is online since its session started
  // (or since NDAHI first saw it connected, when the reading has no start).
  const day = doualaDay(now);
  if (v.homeDay?.date !== day) v.homeDay = { date: day, bytes: before };
  if (reading.connected === true) v.homeOnlineSince = Number.isFinite(Date.parse(reading.startedAt)) ? reading.startedAt : v.homeOnlineSince || now.toISOString();
  else if (reading.connected === false) delete v.homeOnlineSince;
  if (delta) {
    ensureHome(s);
    const id=`usage:${v.id}:${v.homeGeneration}:${ledger.epoch}`;
    let observation=s.homeUsageObservations.find(o=>o.id===id);
    if(!observation){observation={id,type:"usage.high_water",customerId:v.customerId,voucherId:v.id,generation:v.homeGeneration,epoch:ledger.epoch};s.homeUsageObservations.push(observation);}
    Object.assign(observation,{raw:reading.bytes,usedBytes:v.usedBytes,at:now.toISOString()});
  }
  if (v.quotaBytes !== null && v.usedBytes >= v.quotaBytes) v.status = "exhausted";
  return delta;
}
export function homeView(s, customerId, now, enabled) {
  ensureHome(s);
  const c = s.customers.find(c => c.id === customerId), link = currentHome(s, customerId);
  const v = s.vouchers.filter(v => v.customerId === customerId).sort((a,b) => Date.parse(b.activatedAt || 0) - Date.parse(a.activatedAt || 0))[0];
  const pending = s.homeOperations.filter(o => o.customerId === customerId && o.status !== "processed").slice(-10);
  const age = v?.lastUsageSyncAt ? +now - Date.parse(v.lastUsageSyncAt) : Infinity;
  return { enabled, observedAt: now.toISOString(), compatibility: homeCompatibility, byteUnit: "GB", bytesPerGB: 1e9, usageIncludes: ["upload", "download"],
    accessMode: v?.accessMode || "direct", selectedMode: c?.accessModeIntent || "direct",
    link: link ? { id: link.id, name: link.name, identifierSuffix: link.mac.slice(-5), identifierTail: link.mac.slice(-8), verifiedAt: link.verifiedAt } : null,
    bundle: v ? { id: v.id, planId: v.planId, status: Date.parse(v.expiresAt) <= +now ? "expired" : v.status,
      quotaBytes: v.quotaBytes, usedBytes: v.usedBytes, remainingBytes: v.quotaBytes === null ? null : Math.max(0, v.quotaBytes - (v.usedBytes || 0)),
      expiresAt: v.expiresAt, lastUpdatedAt: v.lastUsageSyncAt || null, usageState: age >= 0 && age <= 60000 ? "fresh" : "stale",
      assignmentRequired: Boolean(link && (v.homeConnectionId!==link.id || v.homeGeneration!==link.generation || v.homeStatus==="revoked")),
      authorization: v.homeStatus || v.routerSyncStatus || "pending", eligible: usable(v, now), transition: Boolean(v.accessTransitionId) } : null,
    // Home WISP router (#351, canvas PhoneHomeRouter): the customer's Home WISP
    // Unlimited bundle (waiting for its router, or running), whether its router
    // shares now or sharing is paused while the entitlement can't be confirmed,
    // and the last automatic try. Earlier NDAHI Home bundles don't get it.
    homeWisp: (() => {
      const w = s.vouchers.filter(x => x.customerId === customerId && x.accessType === "home_wisp_unlimited" && (x.status === "available" || usable(x, now)))
        .sort((a, b) => Date.parse(b.activatedAt || b.createdAt || 0) - Date.parse(a.activatedAt || a.createdAt || 0))[0];
      if (!w) return null;
      const tries = pending.map(o => Date.parse(o.lastAttemptAt)).filter(Number.isFinite);
      return { id: w.id, waiting: w.status === "available", expiresAt: w.status === "active" ? w.expiresAt || null : null,
        sharing: link && w.status === "active" ? (w.homeStatus === "connected" ? "online" : "paused") : null,
        lastTryAt: tries.length ? new Date(Math.max(...tries)).toISOString() : null };
    })(),
    // No Home WISP running or waiting (owner, 2 Dec): a router can't be
    // registered, and a registered one stays but doesn't share. When the last
    // Home WISP bundle ended, its end date (canvas PhoneHomeRouter "ended").
    homeWispEndedAt: homeWispBundle(s, customerId, now) ? null : (() => {
      const ended = s.vouchers.filter(x => x.customerId === customerId && x.accessType === "home_wisp_unlimited" && x.expiresAt && Date.parse(x.expiresAt) <= +now)
        .map(x => x.expiresAt).sort().pop();
      return ended || null;
    })(),
    operations: pending.map(o => ({ id: o.id, kind: o.kind, status: o.status, attempts: o.attempts, code: o.errorCode || null,
      message: o.errorCode === "HOME_ACCOUNTING_REVIEW" ? "Accounting review required; do not pay again." : o.status === "retry" ? "Waiting for router synchronization. Do not pay again." : "Waiting for router confirmation." })) };
}
