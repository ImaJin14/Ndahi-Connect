import { resumePausedBundles, expireUnstartedBonuses } from "../store-promotion-bonus.mjs";
import { expireUnusedCodes } from "../voucher-use-by.mjs";
import { isWaitingVoucher, waitingValidityHours } from "../waiting-terms.mjs";
import { expireUnstartedRewards, expireDuePoints } from "../rewards.mjs";
import { catalogueMode, unlimitedOnSale, isUnlimitedBundle, isRetiredBundle } from "../catalogue.mjs";
import { normalizeCameroonPhone, validCameroonPhone } from "../../shared-app/cameroon-phone.js";
import { wifiDeviceView } from "../wifi-devices.mjs";
import { randomUUID } from "node:crypto";
import { ip } from "./http.mjs";
import { activationCode } from "../security.mjs";
import { expireWifiPairings } from "../wifi-pairing.mjs";
import { join, dirname } from "node:path";
import { readFile, mkdir, writeFile, rename } from "node:fs/promises";
import { enforceVoucherQuota, enqueueRouterCommand } from "../router-queue.mjs";
import { selectOnly, selectSteps, isLoaded, targetedView, firstDifference, stateDifference } from "../store-selection.mjs";
import { normalizedCollections, normalizedSettings, PartialStateError } from "../postgres-store.mjs";
const selectionShape = {
  blank: () => blank(),
  collections: normalizedCollections.map(({ stateKey }) => stateKey),
  settings: normalizedSettings,
};
const GB = 1e9;
const legacyPlans = [
  ["plus", "Connect Plus", 3000, 15, 720, 1],
  ["connect20", "Connect 20", 4000, 20, 720, 2],
].map(([id, name, price, quotaGb, validityHours, deviceLimit]) => ({
  id,
  name,
  price,
  quotaGb,
  validityHours,
  deviceLimit,
  discontinued: true,
}));
const plans = [
  ["daily", "Daily", 250, 1, 24, 1],
  ["weekly", "Weekly", 1000, 5, 168, 1],
  ["monthly", "Monthly", 3000, 15, 720, 1],
  ["connect30", "Connect 30", 6000, 30, 720, 2],
  ["family", "Connect Family", 10000, 50, 720, 3],
  ["connect75", "Connect 75", 15000, 75, 720, 3],
  ["max", "Connect Max", 20000, 100, 720, 4],
  ["unlimited", "Unlimited Home", 30000, null, 720, 6],
].map(([id, name, price, quotaGb, validityHours, deviceLimit]) => ({
  id,
  name,
  price,
  quotaGb,
  validityHours,
  deviceLimit,
  ...(id === "unlimited" ? { fairUse: true } : {}),
}));
const blank = () => ({
    customers: [],
    payments: [],
    vouchers: [],
    sessions: [],
    dashboardSessions: [],
    adminSessions: [],
    adminUsers: [],
    adminPasskeyChallenges: [],
    customerPasskeyChallenges: [],
    customerMfaChallenges: [],
    customerAccessChallenges: [],
    wifiPairingRequests: [],
    wifiDeviceGrants: [],
    wifiAppAssociations: [],
    homeConnections: [],
    homeChallenges: [],
    homeOperations: [],
    homeUsageObservations: [],
    notificationStates: [],
    operationalIncidents: [],
    // Outage notices and the time given back (#259).
    outages: [],
    // Insights aggregates (#262): hourly devices online and daily funnel counts.
    insightCounters: [],
    // Rewards (#526): the points ledger, append-only.
    pointsLedger: [],
    // Referrals (#527).
    referrals: [],
    pinResetChallenges: [],
    adminLoginChallenges: [],
    otpChallenges: [],
    adminMfaChallenges: [],
    securityEvents: [],
    securityAlerts: [],
    // Messages staff send from Customers (#257): in-app notification and email.
    customerMessages: [],
    auditLogs: [],
    bundles: [],
    bundleOverrides: {},
    events: [],
    providerEvents: [],
    routerCommands: [],
    networkSetupJobs: [],
    rateLimitEvents: [],
    adminProfile: { mfaEnabled: false },
    zone: { id: "ndahi-wisp-main", status: "online", notes: "" },
  }),
  ensureState = (state) => {
    for (const [key, value] of Object.entries(blank())) {
      if (Array.isArray(value) && isLoaded(state, key) && !Array.isArray(state[key])) state[key] = [];
    }
    if (isLoaded(state, "bundleOverrides")) state.bundleOverrides ??= {};
    if (isLoaded(state, "adminProfile")) state.adminProfile ??= { mfaEnabled: false };
    if (isLoaded(state, "zone")) state.zone ??= { id: "ndahi-wisp-main", status: "online", notes: "" };
    return state;
  },
  phone = normalizeCameroonPhone,
  phoneOk = validCameroonPhone;
const log = (s, type, meta = {}) => {
    s.events.unshift({
      id: randomUUID(),
      type,
      meta,
      at: new Date().toISOString(),
    });
    s.events = s.events.slice(0, 500);
  },
  sec = (s, type, req, meta = {}) => {
    s.securityEvents.unshift({
      id: randomUUID(),
      type,
      ip: ip(req),
      meta,
      at: new Date().toISOString(),
    });
    s.securityEvents = s.securityEvents.slice(0, 500);
  };
const audit = (s, action, req, meta = {}) => {
  s.auditLogs.unshift({
    id: randomUUID(),
    action,
    actor: req.adminActor || "system",
    ip: ip(req),
    meta,
    at: new Date().toISOString(),
  });
  s.auditLogs = s.auditLogs.slice(0, 1000);
};
// What is on sale (#332): today's fixed-data plans while the catalogue switch
// is "legacy" (the default), only published Unlimited bundles once the owner
// switches it to "unlimited". findPlan below still finds every plan ever sold,
// so a bundle already bought keeps its terms either way.
const catalogue = (s) => catalogueMode(s) === "unlimited"
  ? unlimitedOnSale(s)
  : [...plans, ...s.bundles.filter((plan) => !isUnlimitedBundle(plan))].filter((plan) =>
    !isRetiredBundle(plan) && !["unpublished", "draft"].includes(plan.status));
// Staff may issue a non-retired Unlimited voucher before customer sales are
// switched on, or use an unpublished bundle for a direct gift. Once the
// switch is on, earlier fixed-data plans remain archived for good.
const issuableCatalogue = (s) => (catalogueMode(s) === "unlimited"
  ? s.bundles.filter(isUnlimitedBundle)
  : [...plans, ...s.bundles]).filter((plan) => !isRetiredBundle(plan));
const issuablePlan = (s, id) => issuableCatalogue(s).find((plan) => plan.id === id);
const findPlan = (s, id) => [...plans, ...legacyPlans, ...s.bundles].find((plan) => plan.id === id);
// Catalogue changes apply to new purchases. Existing allocations display their
// recorded purchase terms and the allowance/device limit actually issued.
// A custom bundle given by the owner (#421) carries its own terms and is in
// no catalogue: its plan is that snapshot.
const voucherPlan = (s, voucher) => (voucher?.customTerms ? structuredClone(voucher.customTerms) : findPlan(s, voucher?.planId));
const purchasedPlan = (s, voucher) => {
  if (voucher.customTerms) {
    const terms = structuredClone(voucher.customTerms);
    if (isWaitingVoucher(voucher) && waitingValidityHours(s, voucher) === null) terms.validityHours = null;
    return terms;
  }
  const current = findPlan(s, voucher.planId),
    payment = voucher.paymentId && s.payments.find((item) => item.id === voucher.paymentId && item.planId === voucher.planId),
    recorded = payment?.planSnapshot || payment?.receipt?.plan;
  if (!current && !recorded) return undefined;
  return {
    ...current,
    ...recorded,
    id: voucher.planId,
    ...(Number.isFinite(payment?.amount) ? { price: payment.amount }
      : Number.isFinite(voucher.faceValue) ? { price: voucher.faceValue } : {}),
    ...(voucher.quotaBytes === null ? { quotaGb: null }
      : Number.isFinite(voucher.quotaBytes) ? { quotaGb: voucher.quotaBytes / GB } : {}),
    ...(Number.isInteger(voucher.deviceLimit) ? { deviceLimit: voucher.deviceLimit } : {}),
    // Never present today's catalogue length as an older waiting gift's
    // purchased terms when its original snapshot cannot be verified.
    ...(isWaitingVoucher(voucher) && waitingValidityHours(s, voucher) === null ? { validityHours: null } : {}),
    ...(current?.discontinued ? { discontinued: true } : {}),
  };
};
const purchasablePlan = (s, id) => catalogue(s).find((plan) => plan.id === id);
const uniqueActivationCode = (s) => {
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = activationCode();
    if (!s.vouchers.some((voucher) => voucher.code === code)) return code;
  }
  throw new Error("Unable to allocate a unique activation code");
};
// `verifyTargeted` (tests; STORE_VERIFY_TARGETED=1 turns it on wherever a test
// doesn't say otherwise): each targeted transaction that did not fall back
// runs a second time on the whole state, and any difference in what it
// returned, threw or left in the state fails it. The whole-state run is the
// one kept. This catches what the guards cannot: a callback that searched a
// filtered collection for a row its load left out and carried on as if the
// row did not exist. A transaction's `tidy` option is the housekeeping its
// callback starts with, which the comparison allows for (stateDifference).
function createStore({ file = join(process.cwd(), "data", "db.json"), persistent = true, verifyTargeted: asked } = {}) {
  // A whole run under the variable says where each difference came from; a
  // test that asked for the check itself has the error.
  const wholeRun = asked === undefined && process.env.STORE_VERIFY_TARGETED === "1", verifyTargeted = asked ?? wholeRun;
  let state,
    q = Promise.resolve();
  async function load() {
    if (state) return state;
    state = blank();
    if (persistent) {
      try {
        state = { ...state, ...JSON.parse(await readFile(file, "utf8")) };
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
    }
    for (const [k, v] of Object.entries(blank())) {
      if (Array.isArray(v) && !Array.isArray(state[k])) state[k] = [];
    }
    state.bundleOverrides ??= {};
    for (const plan of plans) {
      if (state.bundleOverrides[plan.id]) {
        Object.assign(plan, state.bundleOverrides[plan.id]);
      }
    }
    return state;
  }
  async function persist(nextState) {
    if (!persistent) return;
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(nextState, null, 2), { mode: 0o600 });
    await rename(tmp, file);
  }
  // As on PostgreSQL: targeted transactions and their fallbacks (#283).
  const stats = { committed: 0, targeted: 0, fullFallbacks: 0, fallbackReasons: [], mismatches: [] };
  return {
    load,
    stats,
    // With `load`, the callback gets only the rows its steps select, as on
    // PostgreSQL; reading anything else, or a change that can't be saved from
    // those rows, reruns it on the whole state.
    transaction(fn, options) {
      // Where a mismatch came from: the caller's stack, taken before the queue.
      const calledFrom = wholeRun && options?.load ? Error().stack.split("\n").slice(2, 8).join("\n") : "";
      // One run on the rows `options.load` selects: what it returned or threw
      // and the state it left, or why it needs the whole state.
      async function onTargetedRows() {
        const working = structuredClone(await load());
        const view = targetedView(working, options.load, selectionShape, (reason) => new PartialStateError(reason));
        try {
          const value = await fn(view.state);
          view.merge();
          return { working, value };
        } catch (error) {
          const partial = view.unloadedRead() ? `${view.unloadedRead()} was not loaded` : error?.code === "STORE_PARTIAL_STATE" ? error.message : null;
          return partial ? { partial } : { working, error };
        }
      }
      // The same callback on the whole state, and where the two outcomes differ.
      async function onWholeState(targeted) {
        const base = await load(), whole = structuredClone(base);
        let expected, tidied = base;
        try { expected = { value: await fn(whole) }; } catch (error) { expected = { error }; }
        if (options.tidy) { tidied = structuredClone(base); await options.tidy(tidied); }
        const thrown = (error) => error && { message: error.message, status: error.status };
        const difference = expected.error || targeted.error ? firstDifference(thrown(expected.error), thrown(targeted.error), "thrown")
          : firstDifference(expected.value, targeted.value) || stateDifference({ whole, targeted: targeted.working, base, tidied });
        return { expected, whole, difference };
      }
      const out = q.then(async () => {
        if (options?.load) {
          let targeted = await onTargetedRows();
          if (!targeted.partial && !verifyTargeted) {
            if (targeted.error) throw targeted.error;
            await persist(targeted.working);
            state = targeted.working;
            stats.committed++;
            stats.targeted++;
            return targeted.value;
          }
          if (!targeted.partial) {
            let checked = await onWholeState(targeted);
            // A difference must repeat: two runs a moment apart can differ by
            // the clock alone (a wait rounded to the next second).
            if (checked.difference) {
              targeted = await onTargetedRows();
              if (!targeted.partial) checked = await onWholeState(targeted);
            }
            if (!targeted.partial) {
              if (checked.difference) {
                const mismatch = Object.assign(Error(`A targeted load changed the outcome of its transaction. ${checked.difference}`), { code: "STORE_TARGETED_MISMATCH" });
                stats.mismatches.push(mismatch.message);
                if (wholeRun) console.error(`[store-verify] ${mismatch.message}\n${calledFrom}`);
                throw mismatch;
              }
              if (checked.expected.error) throw checked.expected.error;
              await persist(checked.whole);
              state = checked.whole;
              stats.committed++;
              stats.targeted++;
              return checked.expected.value;
            }
          }
          stats.fullFallbacks++;
          stats.fallbackReasons.push(targeted.partial);
          if (stats.fallbackReasons.length > 50) stats.fallbackReasons.shift();
        }
        const working = structuredClone(await load());
        const value = await fn(working);
        await persist(working);
        state = working;
        stats.committed++;
        return value;
      });
      q = out.catch(() => {});
      return out;
    },
    // Reads select exactly what PostgreSQL would (#283), and anything they did
    // not load throws when read, so tests catch a read that forgot something.
    snapshot: async (options) => selectOnly(await load(), options, selectionShape),
    read: async (steps) => selectSteps(await load(), steps, selectionShape),
    photos: createPhotoStore(persistent && join(dirname(file), "store-photos.json")),
    backups: createBackupStore(persistent && join(dirname(file), "router-backups.json")),
  };
}
// Router configuration backups (#120), beside the state: in memory, or one
// JSON file locally. Newest first.
function createBackupStore(file) {
  let rows;
  async function all() {
    if (rows) return rows;
    rows = [];
    if (file) {
      try { rows = JSON.parse(await readFile(file, "utf8")); }
      catch (e) { if (e.code !== "ENOENT") throw e; }
    }
    return rows;
  }
  async function save() {
    if (!file) return;
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(rows), { mode: 0o600 });
    await rename(tmp, file);
  }
  const newest = (a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id < b.id ? 1 : -1);
  return {
    async put(backup) { (await all()).push(structuredClone(backup)); rows.sort(newest); await save(); },
    async list() { return (await all()).map(({ sealed: _sealed, ...rest }) => structuredClone(rest)); },
    async get(id) { return structuredClone((await all()).find((row) => row.id === id) || null); },
    async prune(keep) { rows = (await all()).slice(0, keep); await save(); },
  };
}
// Product photos live beside the state, never in it, named by the SHA-256 of
// their bytes (see device-store.mjs). In memory, or one JSON file locally.
function createPhotoStore(file) {
  let rows, writes = Promise.resolve();
  async function all() {
    if (rows) return rows;
    rows = new Map();
    if (file) {
      try { rows = new Map(Object.entries(JSON.parse(await readFile(file, "utf8")))); }
      catch (e) { if (e.code !== "ENOENT") throw e; }
    }
    return rows;
  }
  return {
    async put({ id, mime, bytes, data }, at = new Date()) {
      (await all()).set(id, { mime, bytes, data, at: at.toISOString() });
      if (!file) return;
      const write = async () => {
        await mkdir(dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify(Object.fromEntries(rows)), { mode: 0o600 });
        await rename(tmp, file);
      };
      await (writes = writes.then(write, write));
    },
    async get(id) {
      const row = (await all()).get(id);
      return row ? { mime: row.mime, data: row.data } : null;
    },
    async info(ids) {
      const found = await all();
      return ids.filter((id) => found.has(id)).map((id) => ({ id, mime: found.get(id).mime, bytes: found.get(id).bytes }));
    },
  };
}
// Housekeeping on whatever the transaction loaded. A targeted transaction
// (#283) tidies only the collections it loaded: each step runs only when its
// collection is loaded, and one that needs anything else (a router command, a
// store order) reruns the transaction on the whole state.
function clean(s, now) {
  const has = (key) => isLoaded(s, key);
  if (has("wifiPairingRequests")) expireWifiPairings(s, now);
  const cutoff = now - 600000,
    at = () => now;
  if (has("sessions")) for (const x of s.sessions) {
    if (x.status === "online" && +new Date(x.lastSeenAt) < cutoff) {
      x.status = "inactive";
      x.disconnectedAt = now.toISOString();
      enqueueRouterCommand(s, { action: "mark_inactive", targetId: x.id }, at);
    }
  }
  if (has("vouchers")) {
    for (const v of s.vouchers) {
      if (v.status === "active" && new Date(v.expiresAt) <= now) {
        v.status = "expired";
        enqueueRouterCommand(s, { action: "disconnect_voucher", targetId: v.id }, at);
        v.routerSyncStatus = "pending";
      }
      enforceVoucherQuota(s, v, at);
    }
    // A store promotion's free month not started within its window expires
    // (#423); one that has ended (expired, refunded or revoked) gives back the
    // bundles it paused (#302).
    expireUnstartedBonuses(s, now);
    // Codes made in Admin not used by their use-by date expire (owner, 26 Nov).
    expireUnusedCodes(s, now);
    // Rewards (#526): redeemed bundles not started in their window expire.
    expireUnstartedRewards(s, now);
    resumePausedBundles(s, now);
  }
  // Rewards (#526): points past their expiry are written off, oldest first.
  if (has("pointsLedger")) expireDuePoints(s, now);
  if (has("dashboardSessions")) s.dashboardSessions = s.dashboardSessions.filter((x) => new Date(x.expiresAt) > now);
  if (has("customerMfaChallenges")) s.customerMfaChallenges = s.customerMfaChallenges.filter((x) => Date.parse(x.expiresAt) > +now);
  if (has("customerAccessChallenges")) s.customerAccessChallenges = s.customerAccessChallenges.filter(
    (x) => !x.used && new Date(x.expiresAt) > now,
  );
  if (has("rateLimitEvents")) s.rateLimitEvents = s.rateLimitEvents.filter(
    (x) => new Date(x.at) > new Date(now.getTime() - 24 * 60 * 60_000),
  );
  if (has("adminSessions")) s.adminSessions = s.adminSessions.filter((x) => new Date(x.expiresAt) > now);
  // The capped logs (#283): a request that adds an entry without loading the
  // log cannot trim it, so whoever holds the whole log does (a partly loaded
  // one is never this long). Housekeeping loads them for this every ten minutes.
  for (const [key, cap] of logCaps) if (has(key) && s[key].length > cap) s[key] = s[key].slice(0, cap);
}
const logCaps = [["events", 500], ["securityEvents", 500], ["auditLogs", 1000]];
function view(v, s, includeCode = false) {
  const {emailDelivery: _emailDelivery, activationEmail: _activationEmail, ...publicVoucher} = v;
  const sessions = s.sessions.filter((x) => x.voucherId === v.id && x.status === "online"),
    remainingBytes = v.quotaBytes === null ? null : Math.max(0, v.quotaBytes - v.usedBytes);
  return {
    ...publicVoucher,
    ...(Array.isArray(v.wifiDevices) ? { wifiDevices: wifiDeviceView(s, v).devices, wifiDisconnects: wifiDeviceView(s, v).disconnects } : {}),
    code: includeCode ? v.code : undefined,
    plan: purchasedPlan(s, v),
    sessions,
    activeDevices: Array.isArray(v.wifiDevices) ? v.wifiDevices.length : sessions.length,
    remainingBytes,
    usagePercentage:
      v.quotaBytes === null ? null : Math.min(100, (v.usedBytes / v.quotaBytes) * 100),
    eligibleForReactivation: ["expired", "exhausted"].includes(v.status),
  };
}
const authEdgeScopes = Object.freeze({
  "/api/account/qr-connect/begin": "customer-auth",
  "/api/account/qr-connect/options": "customer-auth",
  "/api/account/qr-connect/verify": "customer-auth",
  "/api/account/home/register": "customer-auth",
  "/api/account/home/enroll": "customer-auth",
  "/api/account/home/confirm": "customer-auth",
  "/api/account/home/mode": "customer-auth",
  "/api/account/home/revoke": "customer-auth",
  "/api/account/home/retry": "customer-auth",
  "/api/account/home/options": "customer-auth",
  "/api/account/home/detect": "customer-auth",

  "/api/account/authentication-migration/options": "customer-auth",
  "/api/account/authentication-migration/confirm": "customer-auth",
  "/api/account/authentication-migration/pin/start": "customer-auth",
  "/api/account/authentication-migration/pin/confirm": "customer-auth",
  "/api/account/authentication-migration/pin/cancel": "customer-auth",
  "/api/account/passkeys/proof/options": "customer-auth",
  "/api/account/passkeys/options": "customer-auth",
  "/api/account/passkeys/verify": "customer-auth",
  "/api/account/passkeys/remove": "customer-auth",
  "/api/admin/authentication-migration/options": "admin-auth",
  "/api/admin/authentication-migration/confirm": "admin-auth",
  "/api/admin/authentication-migration/review": "admin-auth",
  "/api/admin/profile/proof/options": "admin-auth",
  "/api/admin/profile/passkeys/options": "admin-auth",
  "/api/admin/profile/passkeys/verify": "admin-auth",
  "/api/admin/profile/passkeys/remove": "admin-auth",
  "/api/admin/users": "admin-auth",
  "/api/admin/users/deactivate": "admin-auth",
  "/api/admin/customers/recovery": "admin-auth",

  "/api/account/security/mfa/replace": "customer-auth",
  "/api/account/security/mfa/resume": "customer-auth",
  "/api/account/security/mfa/options": "customer-auth",
  "/api/account/security/mfa/check": "customer-auth",
  "/api/account/security/recovery-codes/generate": "customer-auth",
  "/api/account/security/mfa/enroll": "customer-auth",
  "/api/account/security/mfa/confirm": "customer-auth",
  "/api/account/security/mfa/cancel": "customer-auth",
  "/api/wifi/pairing/request": "wifi-pairing",
  "/api/wifi/pairing/cancel": "wifi-pairing",
  "/api/wifi/pairing/redeem": "wifi-pairing",
  "/api/wifi/pairing/voucher": "wifi-pairing",
  "/api/account/device-management/voucher-save": "wifi-pairing",
  "/api/account/device-management/connect": "customer-auth",
  "/api/account/device-management/connect/options": "customer-auth",
  "/api/account/device-management/pairing/request": "wifi-pairing",
  "/api/account/device-management/pairing/code": "wifi-pairing",
  "/api/account/device-management/pairing/manual": "wifi-pairing",
  "/api/account/device-management/pairing/approve": "wifi-pairing",
  "/api/account/device-management/pairing/decline": "wifi-pairing",
  "/api/account/device-management/main": "customer-auth",
  "/api/account/device-management/main/options": "customer-auth",
  "/api/account/device-management/disconnect": "customer-auth",
  "/api/account/device-management/disconnect/options": "customer-auth",
  "/api/account/device-management/forget": "customer-auth",
  "/api/account/device-management/forget/options": "customer-auth",
  "/api/account/device-management/replace": "customer-auth",
  "/api/account/device-management/replace/options": "customer-auth",
  "/api/vouchers/redeem": "customer-auth",
  "/api/account/access/begin": "customer-auth",
  "/api/account/access/complete": "customer-auth",
  "/api/account/claim/check": "customer-auth",
  "/api/account/claim/complete": "customer-auth",
  "/api/account/setup/pin": "customer-auth",
  "/api/account/setup/checkout": "customer-auth",
  "/api/account/login/pin": "customer-auth",
  "/api/account/login/request-authenticator": "customer-auth",
  "/api/account/login/verify-authenticator": "customer-auth",
  "/api/account/passkey/options": "customer-auth",
  "/api/account/passkey/verify": "customer-auth",
  "/api/account/profile": "customer-auth",
  "/api/account/profile/options": "customer-auth",
  "/api/account/profile/phone/options": "customer-auth",
  "/api/account/profile/phone": "customer-auth",
  "/api/account/profile/email": "customer-auth",
  "/api/account/profile/email/options": "customer-auth",
  "/api/account/profile/email/confirm": "customer-auth",
  // Opened from the email link, without a session (#398).
  "/api/account/profile/email/confirm-link": "pin-reset",
  "/api/account/pin-reset/backup": "pin-reset",
  "/api/account/security/pin": "customer-auth",
  "/api/account/security/pin/options": "customer-auth",
  "/api/account/security/account-backup/generate": "customer-auth",
  "/api/account/security/account-backup/options": "customer-auth",
  "/api/account/pin-reset/request": "pin-reset",
  "/api/account/pin-reset/confirm": "pin-reset",
  "/api/admin/login": "admin-auth",
  "/api/admin/login/mfa": "admin-auth",
  "/api/admin/login/passkey": "admin-auth",
  "/api/admin/login/passkey-setup": "admin-auth",
  "/api/admin/passkey/options": "admin-auth",
  "/api/admin/passkey/verify": "admin-auth",
});
const customerCsrfPaths = Object.freeze({
  "/api/account/qr-connect/rotate": true,
  "/api/account/vouchers/print-preview": true,
  "/api/account/vouchers/print-pdf": true,
  "/api/account/home/enroll": true,
  "/api/account/home/confirm": true,
  "/api/account/home/mode": true,
  "/api/account/home/revoke": true,
  "/api/account/home/retry": true,
  "/api/account/home/options": true,
  "/api/account/home/detect": true,
  // Rewards (#526): spending points and starting a redeemed bundle.
  "/api/account/rewards/redeem": true,
  "/api/account/rewards/start": true,
  // Back from Flutterwave's card page with it closed (lib/card-payments.mjs).
  "/api/account/payments/card-return": true,
  "/api/account/payments/card-pass": true,

  "/api/account/authentication-migration/options": true,
  "/api/account/authentication-migration/confirm": true,
  "/api/account/authentication-migration/pin/start": true,
  "/api/account/authentication-migration/pin/confirm": true,
  "/api/account/authentication-migration/pin/cancel": true,
  "/api/account/passkeys/proof/options": true,

  "/api/account/security/mfa/replace": true,
  "/api/account/security/mfa/resume": true,
  "/api/account/security/mfa/options": true,
  "/api/account/security/mfa/check": true,
  "/api/account/device-management/current/identify": true,
  "/api/account/device-management/current/reset": true,
  "/api/account/device-management/nickname": true,
  "/api/account/device-management/connect": true,
  "/api/account/device-management/connect/options": true,
  "/api/account/device-management/pairing/request": true,
  "/api/account/device-management/pairing/code": true,
  "/api/account/device-management/pairing/manual": true,
  "/api/account/device-management/voucher-save": true,
  "/api/account/notifications": true,
  "/api/account/device-management/pairing/approve": true,
  "/api/account/device-management/pairing/decline": true,
  "/api/account/device-management/main": true,
  "/api/account/device-management/main/options": true,
  "/api/account/device-management/disconnect": true,
  "/api/account/device-management/disconnect/options": true,
  "/api/account/device-management/forget": true,
  "/api/account/device-management/forget/options": true,
  "/api/account/device-management/replace": true,
  "/api/account/device-management/replace/options": true,
  "/api/account/plan/purchase": true,
  "/api/account/gift/recipient": true,
  "/api/account/security/pin": true,
  "/api/account/security/pin/options": true,
  "/api/account/security/account-backup/generate": true,
  "/api/account/security/account-backup/options": true,
  "/api/account/profile/name": true,
  "/api/account/profile": true,
  "/api/account/profile/options": true,
  "/api/account/profile/phone/options": true,
  "/api/account/profile/phone": true,
  "/api/account/profile/email": true,
  "/api/account/profile/email/options": true,
  "/api/account/profile/email/confirm": true,
  "/api/account/payments/refund": true,
  "/api/account/payments/receipt-email": true,
  "/api/account/logout": true,
  "/api/account/security/mfa/enroll": true,
  "/api/account/security/mfa/confirm": true,
  "/api/account/security/mfa/cancel": true,
  "/api/account/passkeys/options": true,
  "/api/account/passkeys/verify": true,
  "/api/account/passkeys/rename": true,
  "/api/account/passkeys/remove": true,
  "/api/account/devices/disconnect": true,
  "/api/account/devices/connect": true,
  "/api/account/wifi-devices/disconnect": true,
  "/api/account/push/subscribe": true,
  "/api/account/push/unsubscribe": true,
  "/api/account/security/sessions/revoke": true,
  "/api/account/security/logout-everywhere": true,
  "/api/account/security/recovery-codes/generate": true,
});
export {
  GB,
  legacyPlans,
  plans,
  blank,
  ensureState,
  phone,
  phoneOk,
  log,
  sec,
  audit,
  catalogue,
  issuableCatalogue,
  issuablePlan,
  findPlan,
  purchasedPlan,
  purchasablePlan,
  voucherPlan,
  uniqueActivationCode,
  createStore,
  clean,
  logCaps,
  view,
  authEdgeScopes,
  customerCsrfPaths,
};
