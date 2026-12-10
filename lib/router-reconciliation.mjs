import { readRows } from "./store-selection.mjs";
import { randomUUID } from "node:crypto";
import { enqueueRouterCommand } from "./router-queue.mjs";
import { approvalPolicy } from "./wifi-approval.mjs";
import { hasSecondaryApprovals } from "./secondary-approval-expiry.mjs";
import { speedQueueTarget } from "./bundle-speed-policy.mjs";

const timestamp = (now) => now().toISOString();
const positive = (value, fallback, max) => {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? Math.min(number, max) : fallback;
};
// Dead-lettered commands are deliberately included here: reconciliation must
// not silently reset one back to "queued" every pass, which would erase its
// attempt history and suppress the one-time dead-letter alert (NET-003) on a
// problem that is still unresolved. An operator's explicit replay is what
// should give it a fresh cycle.
const inFlight = (s, id) => ["queued", "processing", "retry", "dead_letter"].includes(
  (s.routerCommands || []).find((c) => c?.id === id)?.status,
);
const record = (s, now, type, meta) => {
  s.events.unshift({ id: randomUUID(), type, at: timestamp(now), meta });
  s.events = s.events.slice(0, 500);
};

export function routerReconciliationConfig(env = {}) {
  return {
    enabled: env.NETWORK_RECONCILIATION_ENABLED === "true" ||
      (env.NETWORK_RECONCILIATION_ENABLED !== "false" &&
        env.NODE_ENV === "production" && env.BOOTSTRAP_MODE !== "true"),
    intervalMs: positive(env.NETWORK_RECONCILIATION_INTERVAL_SECONDS, 300, 86400) * 1000,
  };
}

// Router reads deliberately run outside the state transaction, mirroring the
// payment reconciler. Drift found against the app's own voucher/session
// status is repaired through the same durable, idempotent command queue used
// elsewhere (NET-001) rather than calling the router directly.
// How a bundle's speed limit stands on the router (#326), from readState's
// `speed` reading: a missing queue or a wrong limit is re-synced; a queue that
// another one above it shadows, hotspot traffic left to FastTrack, or uploads
// that never pass through the queue need the owner, so they are only reported.
const rate = (value) => {
  const match = /^(\d+(?:\.\d+)?)([kKMG]?)$/.exec(String(value || "").trim());
  return match ? Math.round(Number(match[1]) * ({ "": 1, k: 1e3, K: 1e3, M: 1e6, G: 1e9 }[match[2]])) : NaN;
};
export function speedFinding(v, speed) {
  const want = speedQueueTarget(v);
  if (!want.limited || !want.addresses.length) return null;
  const queue = (speed.queues || []).find((q) => q.voucherId === v.id && !q.disabled);
  if (!queue) return { issue: "speed_queue_missing", action: "sync_speed" };
  const [upload, download] = queue.maxLimit.split("/").map(rate);
  if (upload !== want.uploadBps || download !== want.downloadBps) return { issue: "speed_limit_mismatch", action: "sync_speed" };
  if (queue.shadowed) return { issue: "speed_queue_shadowed" };
  if (speed.fasttrack?.fasttrack && !speed.fasttrack.upload) return { issue: "speed_upload_fasttracked" };
  if (speed.fasttrack?.fasttrack && !speed.fasttrack.download) return { issue: "speed_download_fasttracked" };
  // Any connection carries some upload (TCP acknowledgements): none at all
  // beside a megabyte of download means uploads bypass the queue.
  if (want.uploadBps > 0 && queue.uploadBytes === 0 && queue.downloadBytes > 1e6) return { issue: "speed_upload_not_queued" };
  return null;
}

export function createRouterReconciler({ store, router, now = () => new Date(), requireScopedDisconnect = false, speedLimits = false }) {
  async function reconcileOnce() {
    if (typeof router.readState !== "function") return { skipped: true };
    const state = await router.readState(speedLimits ? { speed: true } : undefined);
    const routerVouchers = new Map((state?.vouchers || []).map((v) => [v.voucherId, v.enabled === true])),
      stalePolicies = new Set((state?.vouchers || []).filter((v) => v.sessionPolicyReady === false).map((v) => v.voucherId)),
      publicPolicies = new Set((state?.vouchers || []).filter((v) => v.approvalPolicyReady !== true).map((v) => v.voucherId)),
      // A Personal Unlimited voucher on an ordinary profile would escape the
      // sharing rules, and any other voucher on a Personal profile would be
      // restricted by them (#335). Only checked when the router reports it.
      personalPolicies = new Map((state?.vouchers || []).filter((v) => typeof v.personalPolicy === "boolean").map((v) => [v.voucherId, v.personalPolicy])),
      routerSessions = new Map((state?.sessions || []).map((x) => [x.deviceId, x.active === true]));
    // Only the bundles that can have an issue (#283 step 3): active ones, those
    // the router lists, and those whose last check found one, with their
    // commands. Any other bundle is neither active nor on the router, so its
    // check would find nothing. Sessions only in the legacy browser mode.
    const commandIds = (vouchers) => vouchers.flatMap((v) => [`router:sync_voucher:${v.id}`, `router:disconnect_voucher:${v.id}`, `router:sync_speed:${v.id}`]);
    const load = [
      // The application log (at most 500 rows) records issues found and resolved.
      { rows: { vouchers: { status: ["active"] }, events: true }, settings: ["networkSetup"] },
      { rows: { vouchers: { id: [...routerVouchers.keys(), ...personalPolicies.keys()] } } },
      { rows: { vouchers: { $match: "reconciliationIssue" } } },
      (s) => ({ rows: { routerCommands: { id: commandIds(s.vouchers) } } }),
      (s) => !requireScopedDisconnect && s.networkSetup?.runtimeRouterEnabled !== true && Array.isArray(state?.sessions)
        ? { rows: { sessions: true } } : null,
      (s) => s.sessions?.length ? { rows: { routerCommands: { id: s.sessions.map((x) => `router:disconnect_device:${x.deviceId}`) } } } : null,
    ];
    return store.transaction((s) => {
      let issues = 0;
      for (const v of s.vouchers.filter(v => v.accessMode !== "home" && !v.accessTransitionId)) {
        const wrongKind = personalPolicies.has(v.id) && personalPolicies.get(v.id) !== (v.accessType === "personal_unlimited"),
          shouldBeEnabled = v.status === "active",
          actuallyEnabled = routerVouchers.get(v.id) === true,
          issue = shouldBeEnabled && !actuallyEnabled ? "missing_on_router"
            : shouldBeEnabled && (stalePolicies.has(v.id) || wrongKind || approvalPolicy(s) && publicPolicies.has(v.id)) ? "session_policy_outdated"
            // A waiting bundle whose start the router is confirming (#747) may already be on it.
            : !shouldBeEnabled && actuallyEnabled && !(v.status === "available" && v.startPending) ? "still_enabled_on_router" : null;
        if (issue) {
          const action = ["missing_on_router", "session_policy_outdated"].includes(issue) ? "sync_voucher" : "disconnect_voucher";
          if (!inFlight(s, `router:${action}:${v.id}`)) enqueueRouterCommand(s, { action, targetId: v.id }, now);
        }
        // Speed limits (#326), only once the bundle itself is right on the router.
        const speed = !issue && shouldBeEnabled && speedLimits && state?.speed ? speedFinding(v, state.speed) : null;
        if (speed?.action && !inFlight(s, `router:${speed.action}:${v.id}`)) enqueueRouterCommand(s, { action: speed.action, targetId: v.id }, now);
        const finding = issue || speed?.issue || null;
        const previous = v.networkReconciliation?.issue || null;
        v.networkReconciliation = { checkedAt: timestamp(now), issue: finding };
        if (finding && finding !== previous) {
          issues++;
          record(s, now, "network.reconciliation_issue", { voucherId: v.id, issue: finding });
        } else if (!finding && previous) {
          record(s, now, "network.reconciliation_resolved", { voucherId: v.id });
        } else if (finding) issues++;
      }
      // Old browser UUIDs are not physical identities. In live mode presence
      // comes from usage/device readings, and only an explicit scoped request
      // may disconnect an observed session. Never retarget an old intent.
      const legacy = !requireScopedDisconnect && s.networkSetup?.runtimeRouterEnabled !== true;
      for (const x of (legacy && Array.isArray(state?.sessions) ? s.sessions : [])) {
        const shouldBeActive = x.status === "online",
          actuallyActive = routerSessions.get(x.deviceId) === true;
        if (shouldBeActive && !actuallyActive) {
          x.status = "inactive";
          x.disconnectedAt = timestamp(now);
          issues++;
          record(s, now, "network.reconciliation_issue", { deviceId: x.deviceId, issue: "session_not_on_router" });
        } else if (!shouldBeActive && actuallyActive) {
          issues++;
          if (!inFlight(s, `router:disconnect_device:${x.deviceId}`)) {
            enqueueRouterCommand(s, { action: "disconnect_device", targetId: x.deviceId }, now);
          }
        }
      }
      return { issues };
    }, { load });
  }
  let running;
  return function run() {
    if (running) return running;
    running = reconcileOnce().finally(() => { running = undefined; });
    return running;
  };
}

// Data quotas are only enforced across concurrent devices when usage is read
// regularly. Default to once a minute; 0 disables automatic reads.
export function routerUsageSyncConfig(env = {}) {
  return {
    enabled: env.NETWORK_USAGE_SYNC_SECONDS !== "0",
    intervalMs: positive(env.NETWORK_USAGE_SYNC_SECONDS, 60, 3600) * 1000,
  };
}

// A usage read is safe to repeat (it only reads), and while none succeeds no
// usage is counted and no quota is enforced. After it dead-letters (and alerts),
// it is tried again once this cool-down has passed; an operator can replay sooner.
export const usageReadCooldownMs = 15 * 60000;

// Queues a usage read only against a real router with active vouchers.
export function createUsageSyncScheduler({ store, env = {}, now = () => new Date() }) {
  const id = "router:sync_usage:global";
  const cooledDown = (s) => {
    const command = (s.routerCommands || []).find((c) => c?.id === id);
    return command?.status === "dead_letter" && Date.parse(command.deadLetteredAt) <= +now() - usageReadCooldownMs;
  };
  const due = (s) => (s.networkSetup?.runtimeRouterEnabled === true || (env.MIKROTIK_MODE === "live" && Boolean(env.MIKROTIK_API_URL))) &&
    (s.vouchers.some((v) => v.status === "active") || env.WIFI_SECONDARY_EXPIRY_ENABLED === "true" && hasSecondaryApprovals(s)) && (!inFlight(s, id) || cooledDown(s));
  // Only what `due` reads (#283): the network setup, the active bundles and
  // the usage-read job. It asks about saved approvals only where they expire
  // (WIFI_SECONDARY_EXPIRY_ENABLED) and no bundle is active; only then are the
  // approved devices read, with their customers and those customers' bundles.
  // Reading them on every pass meant the whole bundle history of every
  // customer with a saved device, twice a minute.
  const watched = (s) => env.WIFI_SECONDARY_EXPIRY_ENABLED === "true" && !s.vouchers.some((v) => v.status === "active");
  const reads = [
    { rows: { vouchers: { status: ["active"] }, routerCommands: { id: [id] } }, settings: ["networkSetup"] },
    (s) => (watched(s) ? { rows: { wifiDeviceGrants: { status: ["approved"] } } } : null),
    (s) => (watched(s) ? { rows: { customers: { id: s.wifiDeviceGrants.map((g) => g.customerId) },
      vouchers: { customerId: s.wifiDeviceGrants.map((g) => g.customerId) } } } : null),
    (s) => (watched(s) ? { rows: { vouchers: { id: s.wifiDeviceGrants.map((g) => g.voucherId) } } } : null),
  ];
  return async function schedule() {
    if (!due(await readRows(store, reads))) return { queued: false };
    // Queueing reads the same rows. Resuming after a dead letter also writes
    // the event log, which reruns it on the whole state.
    return store.transaction((s) => {
      if (!due(s)) return { queued: false };
      if (cooledDown(s)) record(s, now, "network.usage_read_resumed", { commandId: id });
      enqueueRouterCommand(s, { action: "sync_usage" }, now);
      return { queued: true };
    }, { load: reads });
  };
}
