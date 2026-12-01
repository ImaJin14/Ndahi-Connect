import { randomUUID, randomBytes } from "node:crypto";
import { seal, unseal, allowedEndpoint } from "./network-secrets.mjs";
import { RouterRest, routerPlan, routerTables } from "./network-router.mjs";
import { sharingRulesPlan, sharingTables } from "./sharing-rules.mjs";
import { inspectPurchaseNetwork } from "./purchase-network-diagnostics.mjs";
import { pairingEnabled } from "./wifi-pairing.mjs";
import { approvalPolicy, approveDevice } from "./wifi-approval.mjs";
import { slotRefusal, noteSlotsExceeded } from "./device-slots.mjs";
import { enqueueRouterCommand } from "./router-queue.mjs";

const active = new Set(["queued", "running", "awaiting_confirmation", "confirming", "rolling_back", "recovery_required"]);
const safeJob = ({ secret, ...job }) => job;
const safeConnection = ({ secret, ...connection }) => connection;
// A router job either sets up the HotSpot topology or applies the Personal
// Unlimited sharing rules (#335); both run through the same backup, watchdog,
// read-back and confirmation.
const plannerFor = (job) => job.planKind === "sharing" ? (config, discovery, options) => sharingRulesPlan(discovery, { ...options, ipv6: config?.ipv6 === true }) : routerPlan;
export class SimulatedRouter {
  constructor() {
    this.tables = Object.fromEntries([...routerTables, ...sharingTables].map((p) => [p, []]));
    this.guards = new Set();
  }
  async discover() { return { model: "Simulated router", version: "7.20 (simulation)", identity: "Demo only", interfaces: [{ name: "ether1", running: true }, { name: "ether2", running: true }], guards: [...this.guards].map((id) => `ndahi-rollback-${id}`), tables: structuredClone(this.tables) }; }
  async backup(id) { return `simulation-${id}.backup`; }
  async arm(id, operations) { this.guards.add(id); this.before = structuredClone(this.tables); this.operations = operations; }
  async applyOperation(op) {
    const rows = this.tables[op.path], row = op.action === "update" && rows.find((v) => v[".id"] === op.id);
    const at = op.placeBefore ? rows.findIndex((v) => v[".id"] === op.placeBefore) : -1;
    if (row) Object.assign(row, op.values); else rows.splice(at < 0 ? rows.length : at, 0, { ".id": `*${randomUUID()}`, ...op.values });
  }
  async pending(id) { return this.guards.has(id); }
  async confirm(id) { this.guards.delete(id); }
  async rollback(id) { if (this.before) this.tables = this.before; this.guards.delete(id); }
}

export function createNetworkSetup({ store, env, now = () => new Date(), routerFactory, omadaFactory, purchaseLookup }) {
  const running = new Map(), simulated = new SimulatedRouter();
  const timestamp = () => now().toISOString();
  const record = (s, actor, action, meta = {}) => {
    s.auditLogs ??= [];
    s.auditLogs.unshift({ id: randomUUID(), action: `network.setup.${action}`, actor, at: timestamp(), meta });
    s.auditLogs = s.auditLogs.slice(0, 1000);
  };
  const settings = (s) => s.networkSetup ??= { connections: {} };
  // Network setup reads only its settings and jobs (#283).
  const setupState = () => store.snapshot({ only: ["networkSetupJobs"], settings: ["networkSetup"] });
  const jobs = (s) => s.networkSetupJobs ??= [];
  const standalone = "This site runs standalone access points (OMADA_MODE=standalone). Set OMADA_MODE=live to use an Omada controller.";
  const connectionFor = async (kind) => {
    if (kind === "omada" && env.OMADA_MODE === "standalone") throw Error(standalone);
    const s = await setupState(), c = s.networkSetup?.connections?.[kind];
    if (!c) throw Error("Save a connection before discovering devices.");
    return c;
  };
  const adapterFor = (c) => {
    if (c.mode === "simulation") {
      if (c.kind !== "router") throw Error("Omada simulation is unavailable.");
      return simulated;
    }
    const secret = unseal(c.secret, env);
    allowedEndpoint(secret.url, env);
    return c.kind === "router" ? (routerFactory?.(secret) || new RouterRest(secret)) : omadaFactory(secret);
  };
  const updateJob = (id, fn) => store.transaction((s) => { const j = jobs(s).find((v) => v.id === id); if (j) fn(j, s); });
  async function run(id) {
    let job, adapter;
    try {
      job = await store.transaction((s) => {
        const j = jobs(s).find((v) => v.id === id);
        if (!j || j.status !== "queued") return null;
        if (j.mode === "live" && env.NETWORK_PROVISIONING_ENABLED !== "true") { j.step = "Live provisioning is disabled. Enable it or cancel this queued job."; return null; }
        j.status = "running"; j.startedAt = timestamp(); j.step = "Checking current configuration";
        return structuredClone(j);
      });
      if (!job) return;
      const connection = await connectionFor(job.kind);
      if (connection.revision !== job.connectionRevision) throw Error("Connection changed. Create a new preview.");
      adapter = adapterFor(connection);
      const privateJob = unseal(job.secret, env);
      if (job.kind === "omada") {
        await adapter.apply(privateJob.plan, async (step) => updateJob(id, (j) => { j.step = step; }));
        await updateJob(id, (j, s) => { j.status = "completed"; j.step = "Controller change verified"; j.finishedAt = timestamp(); record(s, job.actor, "completed", { jobId: id }); });
        return;
      }
      const planner = plannerFor(job), plan = planner(privateJob.plan.config, await adapter.discover());
      if (plan.conflicts.length || plan.fingerprint !== privateJob.plan.fingerprint) throw Error("Router configuration changed after preview. Discover and review again.");
      if (!plan.operations.length) {
        await updateJob(id, (j) => { j.status = "completed"; j.step = "Configuration already matches"; }); return;
      }
      await updateJob(id, (j) => { j.step = "Saving encrypted backup on the router"; });
      const backup = await adapter.backup(id, privateJob.backupPassword);
      await updateJob(id, (j) => { j.backup = backup; j.step = "Arming automatic rollback"; j.guardAttempted = true; });
      await adapter.arm(id, plan.operations);
      await updateJob(id, (j) => { j.armedAt = timestamp(); j.confirmBefore = new Date(+now() + 8 * 60000).toISOString(); });
      for (let index = 0; index < plan.operations.length; index++) {
        await updateJob(id, (j) => { j.step = `Applying ${index + 1}/${plan.operations.length}: ${plan.operations[index].path}`; });
        await adapter.applyOperation(plan.operations[index]);
      }
      const verification = planner(plan.config, await adapter.discover(), { ignoreGuard: id });
      if (verification.conflicts.length || verification.operations.length) throw Error("Router read-back did not match the reviewed configuration.");
      await updateJob(id, (j, s) => { j.status = "awaiting_confirmation"; j.step = "Test Wi-Fi and internet access, then keep changes before the deadline"; record(s, job.actor, "applied", { jobId: id }); });
    } catch {
      // Never persist provider errors: those can contain credentials or raw payloads.
      if (job) await updateJob(id, (j, s) => {
        j.status = j.guardAttempted || j.kind === "omada" ? "recovery_required" : "failed";
        j.step = j.guardAttempted ? "Apply interrupted. Automatic rollback remains armed; refresh status or request rollback." : "Apply failed. Check connectivity and create a fresh preview.";
        record(s, job.actor, "failed", { jobId: id, status: j.status });
      });
    }
  }
  function launch(id) {
    if (!running.has(id)) running.set(id, run(id).catch(() => {}).finally(() => running.delete(id)));
  }
  async function handle(action, input, actor) {
    if (action === "assisted-connections") {
      if (typeof input.enabled !== "boolean") throw Error("Choose whether to enable or disable assisted connections.");
      const before = await setupState(), connection = before.networkSetup?.connections?.router;
      let currentSessions = [];
      if (input.enabled) {
        if (input.tested !== true || env.COVERAGE_ACCESS_ENABLED !== "true" || env.NETWORK_QUEUE_ENABLED === "false") throw Error("Verify pre-login portal access, enable Wi-Fi purchase access checks, and run the network worker before enabling assisted connections.");
        if (!before.networkSetup?.runtimeRouterEnabled || connection?.mode !== "live") throw Error("Activate the saved live router before enabling assisted connections.");
        if ((before.networkSetupJobs || []).some((job) => active.has(job.status))) throw Error("Resolve active provisioning jobs first.");
        const adapter = adapterFor(connection);
        const [servers, hosts, sessions, profiles] = await Promise.all(["ip/hotspot", "ip/hotspot/host", "ip/hotspot/active", "ip/hotspot/user/profile"].map((path) => adapter.request(path)));
        if (![servers, hosts, sessions, profiles].every(Array.isArray) || !servers.some((server) => server.name === "ndahi-hotspot" && ![true, "true", "yes"].includes(server.disabled))) throw Error("The live hotspot and guest/device readings must be available before enabling assisted connections.");
        if (!/^[a-fA-F0-9]{64}$/.test(env.NETWORK_CONFIG_KEY || "")) throw Error("A persistent network encryption key is required for private Wi-Fi credentials.");
        currentSessions = sessions;
      }
      const approvalRequired = await store.transaction((s) => {
        if (input.enabled && (settings(s).connections?.router?.revision !== connection.revision || !settings(s).runtimeRouterEnabled)) throw Error("Router settings changed. Verify setup again.");
        settings(s).assistedConnections = { enabled: input.enabled, revision: connection?.revision, verifiedAt: timestamp() };
        if (input.enabled) {
          const firstEnable = !settings(s).deviceApproval;
          settings(s).deviceApproval = { version: 1, revision: connection.revision, enabledAt: timestamp() };
          for (const voucher of s.vouchers.filter((v) => v.status === "active" && v.customerId)) {
            if (firstEnable) for (const row of currentSessions) if (row.user === voucher.code && row.server === "ndahi-hotspot" && /^(?:[A-F0-9]{2}:){5}[A-F0-9]{2}$/i.test(row["mac-address"] || "")) {
              // A Personal Unlimited bundle's sessions take its slots in the router's order; one over the
              // slots gets no approval (#595) and asks for access like any new device.
              if (!slotRefusal(s, voucher, row["mac-address"].toUpperCase())) approveDevice(s, voucher.customerId, { mac: row["mac-address"].toUpperCase(), voucherId: voucher.id }, now(), "existing_connection");
            }
            noteSlotsExceeded(s, voucher, now());
            enqueueRouterCommand(s, { action: "sync_voucher", targetId: voucher.id }, now);
            voucher.routerSyncStatus = "pending";
          }
        }
        if (!input.enabled) for (const request of s.wifiPairingRequests || []) if (["pending", "awaiting_code"].includes(request.status)) {
          request.status = "cancelled"; request.updatedAt = timestamp(); request.message = "New device approvals are paused. Contact the account owner.";
        }
        record(s, actor, "assisted_connections_changed", { enabled: input.enabled, revision: connection?.revision });
        return approvalPolicy(s);
      });
      return { enabled: input.enabled, approvalRequired };
    }
    if (action === "purchase-access") {
      const c = await connectionFor("router");
      if (c.mode !== "live") throw Error("Save a live router connection to inspect purchase access; simulation cannot check the physical Wi-Fi network.");
      return { report: await inspectPurchaseNetwork(adapterFor(c), env, { now, lookup: purchaseLookup }) };
    }
    if (action === "controller-status") {
      try {
        const c = await connectionFor("omada"), inventory = await adapterFor(c).discover();
        return { configured: true, mode: c.mode, connected: true, accessPoints: inventory.accessPoints };
      } catch { return { configured: false, connected: false, accessPoints: [], error: "Saved controller is unavailable. Review Network setup." }; }
    }
    if (action === "status") {
      const s = await setupState();
      for (const j of s.networkSetupJobs || []) if (j.status === "queued") launch(j.id);
      // A process restart must not replay an uncertain physical mutation.
      await store.transaction((s) => {
        for (const j of jobs(s)) if (["running", "confirming", "rolling_back"].includes(j.status) && !running.has(j.id) && +now() - Date.parse(j.startedAt || j.at) > 600000) {
          j.status = "recovery_required"; j.step = "Interrupted job. Inspect the device and use recovery before starting another job.";
        }
      });
      const latest = await setupState();
      return { assistedConnectionsEnabled: pairingEnabled(latest), deviceApprovalRequired: approvalPolicy(latest), runtimeRouterEnabled: latest.networkSetup?.runtimeRouterEnabled === true, omadaStandalone: env.OMADA_MODE === "standalone", simulationAllowed: env.NODE_ENV !== "production", enabled: env.NETWORK_PROVISIONING_ENABLED === "true", encryptionReady: /^[a-fA-F0-9]{64}$/.test(env.NETWORK_CONFIG_KEY || ""), allowedOrigins: String(env.NETWORK_ALLOWED_ORIGINS || "").split(",").filter(Boolean), connections: Object.values(latest.networkSetup?.connections || {}).map(safeConnection), jobs: (latest.networkSetupJobs || []).slice(-30).reverse().map(safeJob) };
    }
    if (action === "activate") {
      if (env.NETWORK_PROVISIONING_ENABLED !== "true" || input.tested !== true) throw Error("Enable live provisioning and verify the hotspot before activating voucher enforcement.");
      const c = await connectionFor("router");
      if (c.mode !== "live") throw Error("Simulation cannot enforce vouchers.");
      const adapter = adapterFor(c), discovery = await adapter.discover();
      if (!discovery.tables["ip/hotspot"].some((v) => v.name === "ndahi-hotspot" && v.disabled !== "true")) throw Error("The managed hotspot is not enabled.");
      const snapshot = await setupState();
      if ((snapshot.networkSetupJobs || []).some((j) => active.has(j.status))) throw Error("Resolve outstanding provisioning work before activation.");
      if (discovery.guards?.length) throw Error("Resolve the router rollback watchdogs before activating vouchers.");
      const confirmedSetup = (snapshot.networkSetupJobs || []).some((j) => j.kind === "router" && j.planKind !== "sharing" && j.mode === "live" && j.connectionRevision === c.revision && j.status === "completed");
      const existingHotspot = confirmedSetup ? null : await adapter.verifyExistingHotspot(discovery);
      await store.transaction((s) => {
        if (settings(s).connections.router.revision !== c.revision || jobs(s).some((j) => active.has(j.status))) throw Error("Resolve outstanding provisioning work before activation.");
        settings(s).runtimeRouterEnabled = true;
        const source = existingHotspot ? "existing" : "provisioned";
        settings(s).runtimeRouterActivation = { source, at: timestamp(), revision: c.revision, ...(existingHotspot || {}) };
        record(s, actor, "voucher_enforcement_activated", { revision: c.revision, source });
      });
      return { activated: true };
    }
    if (action === "connection") {
      const kind = input.kind;
      if (!["router", "omada"].includes(kind)) throw Error("Select a router or Omada connection.");
      if (kind === "omada" && env.OMADA_MODE === "standalone") throw Error(standalone);
      const mode = input.mode === "simulation" ? "simulation" : "live";
      if (mode === "simulation" && (env.NODE_ENV === "production" || kind !== "router")) throw Error("Simulation is only available for routers outside production.");
      const url = mode === "live" ? allowedEndpoint(String(input.url || ""), env) : "simulation";
      const previous = (await setupState()).networkSetup?.connections?.[kind];
      const old = previous?.secret && previous.url === url ? unseal(previous.secret, env) : {};
      const secret = { url };
      for (const field of kind === "router" ? ["username", "password"] : ["controllerId", "siteId", "clientId", "clientSecret", "wlanId"]) {
        secret[field] = String(input[field] || old[field] || "");
        if (mode === "live" && (!secret[field] || secret[field].length > 1024)) throw Error(`Enter ${field}.`);
      }
      const connection = { kind, mode, url, revision: randomUUID(), secret: seal(secret, env), updatedAt: timestamp() };
      const currentSettings = (await setupState()).networkSetup;
      if (kind === "router" && currentSettings?.runtimeRouterEnabled) {
        if (previous?.url !== url || mode !== "live" || old.username !== secret.username) throw Error("Active router replacement requires a scheduled migration. Only its password can be rotated here.");
        await adapterFor(connection).discover();
      }
      await store.transaction((s) => {
        if (jobs(s).some((j) => active.has(j.status))) throw Error("Resolve the active provisioning job before changing connections.");
        if (settings(s).connections[kind]?.revision !== previous?.revision || (kind === "router" && settings(s).runtimeRouterEnabled && !currentSettings?.runtimeRouterEnabled)) throw Error("Connection changed during this request. Reload and try again.");
        settings(s).connections[kind] = connection;
        for (const j of jobs(s)) if (j.status === "preview") j.status = "superseded";
        record(s, actor, "connection_saved", { kind, mode });
      });
      return { connection: safeConnection(connection) };
    }
    if (action === "discover") {
      const c = await connectionFor(input.kind), adapter = adapterFor(c);
      let discovery;
      try { discovery = await adapter.discover(); } catch { throw Error("Discovery failed. Check the management tunnel, certificate, credentials, and supported API version."); }
      // Router table reads can contain scripts or authentication fields. Only
      // expose the explicit inventory needed by the setup form.
      const safe = input.kind === "router" ? { model: discovery.model, version: discovery.version, identity: discovery.identity, interfaces: discovery.interfaces } : discovery;
      return { mode: c.mode, discovery: safe };
    }
    if (action === "preview") {
      // `plan: "sharing"` previews the Personal Unlimited sharing rules on the saved router (#335).
      const sharing = input.plan === "sharing";
      if (sharing && input.kind !== "router") throw Error("Sharing rules are applied to the router.");
      // IPv6 for Personal Unlimited (#443): only once ROUTER_IPV6_PERSONAL=on.
      if (input.ipv6 === true && (!sharing || env.ROUTER_IPV6_PERSONAL !== "on")) throw Error("IPv6 for Personal Unlimited needs the sharing plan and ROUTER_IPV6_PERSONAL=on on the API.");
      const c = await connectionFor(input.kind), adapter = adapterFor(c);
      const plan = c.kind === "router" ? (sharing ? sharingRulesPlan(await adapter.discover(), { ipv6: input.ipv6 === true }) : routerPlan(input.config, await adapter.discover())) : await adapter.preview(input.config);
      const publicPlan = c.kind === "router" ? plan : { ...plan, config: { ...plan.config, password: undefined }, before: undefined, payload: undefined };
      const job = { id: randomUUID(), kind: c.kind, ...(sharing ? { planKind: "sharing" } : {}), mode: c.mode, actor, at: timestamp(), expiresAt: new Date(+now() + 15 * 60000).toISOString(), status: "preview", connectionRevision: c.revision, plan: publicPlan,
        secret: seal({ plan, backupPassword: randomBytes(24).toString("base64url") }, env) };
      await store.transaction((s) => {
        if (settings(s).connections[c.kind]?.revision !== c.revision) throw Error("Connection changed; preview again.");
        if (jobs(s).some((j) => active.has(j.status))) throw Error("Resolve the active job before creating another preview.");
        for (const old of jobs(s)) if (old.status === "preview") old.status = "superseded";
        jobs(s).push(job); record(s, actor, "previewed", { jobId: job.id, ...(sharing ? { plan: "sharing" } : {}) });
      });
      return { job: safeJob(job) };
    }
    if (action === "apply") {
      const job = await store.transaction((s) => {
        const j = jobs(s).find((v) => v.id === input.jobId);
        if (!j) throw Error("Preview not found.");
        if (j.status !== "preview") return structuredClone(j); // duplicate submission never executes twice
        if (j.actor !== actor) throw Error("Create your own preview before applying changes.");
        if (j.mode === "live" && env.NETWORK_PROVISIONING_ENABLED !== "true") throw Error("Live provisioning is disabled on the server. Complete lab validation before enabling it.");
        if (Date.parse(j.expiresAt) <= +now() || j.plan.conflicts.length || input.reviewed !== true) throw Error("Review a fresh conflict-free preview before applying.");
        if (jobs(s).some((v) => v.id !== j.id && active.has(v.status))) throw Error("Another provisioning job is active.");
        j.status = "queued"; record(s, actor, "queued", { jobId: j.id }); return structuredClone(j);
      });
      launch(job.id); return { job: safeJob(job) };
    }
    if (action === "cancel") {
      await store.transaction((s) => {
        const j = jobs(s).find((v) => v.id === input.jobId);
        if (!j || !["preview", "queued"].includes(j.status)) throw Error("Only previews and queued jobs can be cancelled.");
        j.status = "cancelled"; j.step = "Cancelled before device changes"; j.finishedAt = timestamp();
        record(s, actor, "cancelled", { jobId: j.id });
      });
      return { job: safeJob((await setupState()).networkSetupJobs.find((j) => j.id === input.jobId)) };
    }
    if (action === "resolve") {
      if (input.recovered !== true) throw Error("Verify recovery on the equipment before resolving this job.");
      await store.transaction((s) => {
        const j = jobs(s).find((v) => v.id === input.jobId);
        if (!j || j.status !== "recovery_required" || running.has(j.id)) throw Error("Only interrupted jobs can be resolved manually.");
        j.status = "recovered_manually"; j.finishedAt = timestamp(); j.step = "Owner verified recovery on the equipment";
        record(s, actor, "manual_recovery", { jobId: j.id });
      });
      return { job: safeJob((await setupState()).networkSetupJobs.find((j) => j.id === input.jobId)) };
    }
    if (["confirm", "rollback", "refresh", "recovery"].includes(action)) {
      const s = await setupState(), job = s.networkSetupJobs?.find((v) => v.id === input.jobId);
      if (!job) throw Error("Job not found.");
      if (action === "recovery") {
        await store.transaction((s) => record(s, actor, "recovery_viewed", { jobId: job.id }));
        return { backup: job.backup, password: unseal(job.secret, env).backupPassword, instructions: "Download the named encrypted backup from RouterOS Files. Restore locally using WinBox if management access is lost. Restore reboots the router. Keep this password with the backup." };
      }
      const c = await connectionFor(job.kind), adapter = adapterFor(c);
      if (c.revision !== job.connectionRevision) throw Error("Job connection changed; use local recovery.");
      if (action === "refresh") {
        if (job.kind === "router" && job.guardAttempted && !["completed", "rolled_back"].includes(job.status)) {
          const pending = await adapter.pending(job.id);
          if (!pending) await updateJob(job.id, (j) => { j.status = "recovery_required"; j.step = "Watchdog is no longer armed. Verify the router locally, then run rollback to reconcile this job."; });
        }
        return { job: safeJob((await setupState()).networkSetupJobs.find((j) => j.id === job.id)) };
      }
      if (running.has(job.id)) throw Error("Job is still running. Wait for it to finish.");
      const lease = await store.transaction((s) => {
        const j = jobs(s).find((v) => v.id === job.id);
        if (action === "confirm" && (j.status !== "awaiting_confirmation" || Date.parse(j.confirmBefore) <= +now() || input.tested !== true)) throw Error("Confirmation window expired or testing is incomplete. Roll back and review again.");
        if (action === "rollback" && !["awaiting_confirmation", "recovery_required"].includes(j.status)) throw Error("This job is not eligible for rollback.");
        j.status = action === "confirm" ? "confirming" : "rolling_back"; return true;
      });
      if (lease) {
        const task = (async () => {
          try {
            if (action === "confirm") {
              if (!await adapter.pending(job.id)) throw Error("Rollback already ran.");
              const plan = plannerFor(job)(unseal(job.secret, env).plan.config, await adapter.discover(), { ignoreGuard: job.id });
              if (plan.conflicts.length || plan.operations.length) throw Error("Configuration drift detected.");
              await adapter.confirm(job.id);
            } else if (job.kind === "router") await adapter.rollback(job.id);
            else await adapter.rollback(unseal(job.secret, env).plan);
            await updateJob(job.id, (j, s) => { j.status = action === "confirm" ? "completed" : "rolled_back"; j.finishedAt = timestamp(); j.step = action === "confirm" ? "Changes kept" : "Rollback completed"; record(s, actor, action, { jobId: j.id }); });
          } catch {
            await updateJob(job.id, (j) => { j.status = "recovery_required"; j.step = "Recovery could not be verified. Inspect the device locally before retrying."; });
          }
        })();
        running.set(job.id, task);
        try { await task; } finally { running.delete(job.id); }
      }
      return { job: safeJob((await setupState()).networkSetupJobs.find((j) => j.id === job.id)) };
    }
    throw Error("Unknown network setup action.");
  }
  // The controller's clients and their access points (#344, #341), from a live
  // saved Omada connection only; null when there is none. Reads only the
  // saved connection, not the whole state.
  async function omadaClients() {
    if (env.OMADA_MODE === "standalone") return null;
    const s = store.read ? await store.read([{ settings: ["networkSetup"] }]) : await store.snapshot();
    const c = s.networkSetup?.connections?.omada;
    if (!c || c.mode !== "live") return null;
    const adapter = adapterFor(c);
    return typeof adapter.clients === "function" ? adapter.clients() : null;
  }
  return { handle, idle: () => Promise.all([...running.values()]), omadaClients };
}
