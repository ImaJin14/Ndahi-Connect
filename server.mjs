import { createVoucherQrRoutes } from "./lib/api/voucher-qr.mjs";
import { withTiming, serverTimingValue } from "./lib/server-timing.mjs";
import { createVoucherPrintRoutes } from "./lib/api/voucher-print.mjs";
import { createStoreRoutes } from './lib/api/store.mjs';
import { createHomeRoutes } from "./lib/api/home.mjs";
import { createServices } from "./lib/api/services.mjs";
import { NOT_HANDLED } from "./lib/api/routing.mjs";
import { createMiddleware } from "./lib/api/middleware.mjs";
import { createPerformanceRoutes } from "./lib/api/performance.mjs";
import { createConnectivityRoutes } from "./lib/api/connectivity.mjs";
import { createPublicRoutes } from "./lib/api/public.mjs";
import { createPublicOutageRoutes } from "./lib/api/outages.mjs";
import { createPaymentRoutes } from "./lib/api/payments.mjs";
import { createVoucherRoutes } from "./lib/api/vouchers.mjs";
import { createCustomerAuthRoutes } from "./lib/api/customer-auth.mjs";
import { createAccountRoutes } from "./lib/api/account.mjs";
import { createRewardsRoutes } from "./lib/api/rewards.mjs";
import { pointsSweepDue } from "./lib/rewards.mjs";
import { createRouterBackupScheduler } from "./lib/router-backup.mjs";
import { createAuthenticatorManagementRoutes } from "./lib/api/authenticator-management.mjs";
import { createDeviceManagementRoutes } from "./lib/api/device-management.mjs";
import { createWifiPairingRoutes } from "./lib/api/wifi-pairing.mjs";
import { createAccountNotificationRoutes } from "./lib/api/notifications.mjs";
import { deliverActivityPush } from "./lib/notifications.mjs";
import { createNotificationEmailSender } from "./lib/notification-email.mjs";
import { createAccountToolsRoutes } from "./lib/api/account-tools.mjs";
import { createAccountRecoveryRoutes } from "./lib/api/account-recovery.mjs";
import { createAccountEmailRoutes } from "./lib/api/account-email.mjs";
import { createAdminAuthRoutes } from "./lib/api/admin-auth.mjs";
import { createAdminRoutes } from "./lib/api/admin.mjs";
import { json, resolveClientIp, routeLabel } from "./lib/api/http.mjs";
import { reconciliationConfig, createPaymentReconciler } from "./lib/payment-reconciliation.mjs";
import { usageAlertConfig, createUsageAlertSender } from "./lib/usage-alerts.mjs";
import {
  routerReconciliationConfig,
  createRouterReconciler,
  routerUsageSyncConfig,
  createUsageSyncScheduler,
} from "./lib/router-reconciliation.mjs";
import http from "node:http";
import { databaseDiagnostic } from "./lib/database-diagnostics.mjs";
import { randomUUID } from "node:crypto";
import { createLogger, errorFields } from "./lib/logger.mjs";
import { withCorrelation } from "./lib/correlation.mjs";
import { fileURLToPath } from "node:url";
import { normalize } from "node:path";
import { assertProductionConfig } from "./lib/config.mjs";
import { devicePlacesEnabled } from "./lib/device-places.mjs";
export {
  plans,
  blank,
  ensureState,
  createStore,
  authEdgeScopes,
  customerCsrfPaths,
} from "./lib/api/state.mjs";
export { resolveClientIp } from "./lib/api/http.mjs";
export function createHandler(opts = {}) {
  const context = createServices(opts);
  const {
    env,
    billing,
    securityAlerts,
    webhookProcessor,
    store,
    pays,
    clock,
    networkSetup,
    routerProcessor,
    positiveInteger,
    router,
    logger,
  } = context;
  const routes = [
    createMiddleware(context),
    createPerformanceRoutes(context),
    createPublicRoutes(context),
    createPublicOutageRoutes(context),
    createConnectivityRoutes(context),
    createStoreRoutes(context),
    createPaymentRoutes(context),
    createVoucherRoutes(context),
    createVoucherQrRoutes(context),
    createCustomerAuthRoutes(context),
    createAuthenticatorManagementRoutes(context),
    createHomeRoutes(context),
    // Rewards (#526) before the account routes, which answer every other /api/account/ path.
    createRewardsRoutes(context),
    createAccountRoutes(context),
    createDeviceManagementRoutes(context),
    createWifiPairingRoutes(context),
    createAccountNotificationRoutes(context),
    createVoucherPrintRoutes(context),
    createAccountToolsRoutes(context),
    createAccountEmailRoutes(context),
    createAccountRecoveryRoutes(context),
    createAdminAuthRoutes(context),
    createAdminRoutes(context),
  ];
  async function api(req, res, url) {
    for (const route of routes) if ((await route(req, res, url)) !== NOT_HANDLED) return;
    return json(res, 404, { error: "Not found." });
  }

  // Routine probes would drown out request logs; failures are still logged.
  const quietRoutes = new Set(["/api/health", "/api/metrics"]);
  // Each request starts a new customer operation; work it triggers inherits its IDs.
  const handler = (req, res) => {
    req.requestId = randomUUID();
    res.setHeader("x-request-id", req.requestId);
    // Server-Timing (#283): store time and the rest, added as the headers go out.
    const started = performance.now(), writeHead = res.writeHead;
    res.writeHead = function (...args) {
      if (!this.headersSent) this.setHeader("server-timing", serverTimingValue(performance.now() - started));
      return writeHead.apply(this, args);
    };
    return withTiming(() => withCorrelation({ requestId: req.requestId, correlationId: req.requestId }, () => handle(req, res)));
  };
  const handle = async (req, res) => {
    const started = performance.now();
    let requestPath = "";
    try {
      req.clientIp = resolveClientIp(req, env);
      const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
      requestPath = url.pathname;
      if (url.pathname.startsWith("/api/")) return await api(req, res, url);
      return json(res, 404, {
        error: "The API server does not serve application pages.",
      });
    } catch (e) {
      if (!["Request too large", "Invalid JSON"].includes(e.message)) {
        logger.error("http.unhandled_error", { route: routeLabel(requestPath), ...errorFields(e) });
      }
      if (!res.headersSent) {
        json(res, e.message === "Request too large" ? 413 : 400, {
          error: e.message,
        });
      } else res.end();
    } finally {
      const durationMs = performance.now() - started,
        status = res.statusCode || 200;
      context.performanceMetrics.observe(requestPath, status, durationMs / 1000);
      if (status >= 400 || !quietRoutes.has(requestPath)) {
        logger[status >= 500 ? "error" : "info"]("http.request", {
          method: req.method,
          route: routeLabel(requestPath),
          status,
          durationMs: Math.round(durationMs * 10) / 10,
        });
      }
    }
  };
  handler.homeService = context.homeService;
  handler.homeWorkerEnabled = env.NDAHI_HOME_ENABLED === "true" || env.NDAHI_HOME_DRAIN_ENABLED === "true";
  handler.billing = billing;
  handler.transactionalEmails = context.transactionalEmails;
  handler.serviceMonitor = context.serviceMonitor;
  // Connections' checks (#380): every minute in production, or when
  // SERVICE_HEALTH_ENABLED=true; tests call the checks themselves.
  handler.serviceHealth = context.serviceHealth;
  handler.serviceHealthEnabled = env.SERVICE_HEALTH_ENABLED === "true" || (env.SERVICE_HEALTH_ENABLED !== "false" && env.NODE_ENV === "production");
  // Where devices are (#344, #341): every minute once the owner sets
  // DEVICE_PLACES_ENABLED=true for the on-site check.
  handler.devicePlaces = context.devicePlaces;
  handler.devicePlacesEnabled = devicePlacesEnabled(env);
  handler.metricsRegistry = context.performanceMetrics.registry;
  handler.monitoringEnabled = context.serviceMetrics.enabled;
  handler.logger = logger;
  handler.billingEnabled = env.BILLING_WORKER_ENABLED !== "false";
  handler.securityAlerts = securityAlerts;
  handler.securityAlertsEnabled = env.SECURITY_ALERTS_ENABLED !== "false";
  handler.webhookProcessor = webhookProcessor;
  handler.webhookReplayEnabled = env.PAYMENT_WEBHOOK_REPLAY_ENABLED !== "false";
  handler.reconciliationConfig = reconciliationConfig(env);
  handler.reconcilePayments = createPaymentReconciler({
    store,
    payments: pays,
    now: clock,
    ...handler.reconciliationConfig,
  });
  handler.networkSetup = networkSetup;
  handler.networkSetupEnabled = Boolean(env.NETWORK_CONFIG_KEY);
  handler.routerProcessor = routerProcessor;
  handler.routerQueueEnabled = env.NETWORK_QUEUE_ENABLED !== "false";
  handler.routerQueueIntervalMs = positiveInteger(env.NETWORK_QUEUE_INTERVAL_SECONDS, 15) * 1000;
  handler.routerReconciliationConfig = routerReconciliationConfig(env);
  handler.reconcileRouter = createRouterReconciler({ store, router, now: clock, requireScopedDisconnect: env.MIKROTIK_MODE === "live",
    // Speed limits are checked on the router only when NDAHI manages them (#326).
    speedLimits: env.ROUTER_SPEED_LIMITS === "on" });
  // The daily router configuration backup (#120): checked hourly beside
  // reconciliation; ROUTER_BACKUP_HOURS=0 turns it off.
  handler.scheduleRouterBackup = createRouterBackupScheduler({ store, env, now: clock });
  handler.routerUsageSyncConfig = routerUsageSyncConfig(env);
  handler.scheduleUsageSync = createUsageSyncScheduler({ store, env, now: clock });
  handler.usageAlertConfig = usageAlertConfig(env);
  const usageSender = createUsageAlertSender({ store, config: handler.usageAlertConfig, now: clock, logger });
  const fallbackSender = createNotificationEmailSender({ store, email: context.email, config: handler.usageAlertConfig, now: clock });
  // One run at a time: a run that outlasts the 15-second timer is joined, not
  // started again beside itself (#464).
  let notifying;
  handler.sendUsageAlerts = () => notifying ??= (async () => {
    const [usage, activity] = await Promise.allSettled([usageSender(), deliverActivityPush({ store, config: handler.usageAlertConfig, now: clock })]);
    if (activity.status === "rejected") logger.error("notification.activity_failed", { errorName: activity.reason?.name });
    await fallbackSender().catch(error => logger.error("notification.fallback_failed", { errorName: error?.name }));
    if (usage.status === "rejected") throw usage.reason;
    return usage.value;
  })().finally(() => { notifying = undefined; });
  handler.storeCommerce = context.storeCommerce;
  // Expiry, quota cut-off and stale-session housekeeping used to ride on every
  // request, including public catalogue reads. Requests that now load only their
  // own rows tidy only those rows, so this keeps a floor under the rest whatever
  // the traffic. Scoped: it runs beside customer transactions, not ahead of them.
  handler.housekeepingEnabled = context.targetedReads && env.HOUSEKEEPING_WORKER_ENABLED !== "false";
  handler.housekeepingIntervalMs = positiveInteger(env.HOUSEKEEPING_INTERVAL_SECONDS, 30) * 1000;
  // Only the rows housekeeping could change (#283 step 3): sessions online,
  // bundles active, unused or paused (with the free bundles they were paused
  // for), pairings waiting, sign-in sessions and challenges, recent rate-limit
  // records, and the points ledger when its hourly sweep is due. Anything else
  // it needs (a router command to queue) reruns it on the whole state.
  // Every ten minutes it also holds the three capped logs, to trim what the
  // requests that add entries without loading them could not.
  let logsTrimmedAt = 0;
  const logTrimDue = () => +clock() - logsTrimmedAt >= 600000 && Boolean(logsTrimmedAt = +clock());
  const housekeepingLoad = () => [
    // Bundles: only those that are due (#682), not every active and unused one. Five
    // seconds ahead of the clock, so one that falls due while this runs is not left a pass.
    { rows: { sessions: { status: ["online"] }, vouchers: { $match: "bundleDue", at: new Date(+clock() + 5000).toISOString() },
      wifiPairingRequests: { status: ["pending", "awaiting_code", "awaiting_confirmation", "connecting"] },
      dashboardSessions: true, adminSessions: true, customerMfaChallenges: true, customerAccessChallenges: true, rateLimitEvents: true,
      ...(pointsSweepDue(clock()) ? { pointsLedger: true } : {}),
      ...(logTrimDue() ? { events: true, securityEvents: true, auditLogs: true } : {}) }, settings: ["networkSetup", "catalogue"] },
    (s) => ({ rows: { vouchers: { id: s.vouchers.filter((v) => v.status === "paused" && v.pausedFor).map((v) => v.pausedFor.voucherId) },
      customers: { id: s.wifiPairingRequests.map((p) => p.customerId) }, routerCommands: { id: s.wifiPairingRequests.map((p) => p.commandId) } } }),
    (s) => ({ rows: { vouchers: { customerId: s.wifiPairingRequests.map((p) => p.customerId) } } }),
  ];
  handler.housekeeping = () => context.mutate(() => {}, { scope: [], load: housekeepingLoad() });
  return handler;
}

export const createServer = (opts) => {
  const handler = createHandler(opts),
    server = http.createServer(handler);
  let timer,
    webhookTimer,
    routerTimer,
    routerReconciliationTimer,
    usageSyncTimer,
    usageAlertTimer,
    billingTimer,
    securityAlertsTimer,
    networkSetupTimer,
    monitorTimer,
    healthTimer,
    placesTimer,
    housekeepingTimer,
    routerBackupTimer,
    storeTimer;
  const runBilling = () =>
    Promise.all([handler.billing.run(), handler.transactionalEmails.run()]).catch((error) => {
      handler.logger.error("billing.worker_failed", databaseDiagnostic(error));
    });
  const runSecurityAlerts = () =>
    handler.securityAlerts.run().catch((error) => {
      handler.logger.error("security_alerts.worker_failed", databaseDiagnostic(error));
    });
  const runWebhooks = () =>
    handler.webhookProcessor.run().catch((error) => {
      handler.logger.error("payment.webhook_worker_failed", databaseDiagnostic(error));
    });
  const run = () =>
    handler.reconcilePayments().catch((error) => {
      handler.logger.error("payment.reconciliation_failed", databaseDiagnostic(error));
    });
  const runHome = () => handler.homeService.run().catch(() => handler.logger.error("home.worker_failed"));
  let homeTimer;
  const runRouterQueue = () =>
    handler.routerProcessor.run().catch((error) => {
      handler.logger.error("network.command_worker_failed", databaseDiagnostic(error));
    });
  const runRouterReconciliation = () =>
    handler.reconcileRouter().catch((error) => {
      handler.logger.error("network.reconciliation_failed", databaseDiagnostic(error));
    });
  const runUsageAlerts = () =>
    handler.sendUsageAlerts().catch((error) => {
      handler.logger.error("usage_alert.worker_failed", databaseDiagnostic(error));
    });
  const runUsageSync = () =>
    handler.scheduleUsageSync().catch((error) => {
      handler.logger.error("network.usage_sync_failed", databaseDiagnostic(error));
    });
  const resumeNetworkSetup = () =>
    handler.networkSetup.handle("status", {}, "system").catch(() => {
      handler.logger.error("network.setup_worker_failed");
    });
  server.on("listening", () => {
    if (handler.housekeepingEnabled) {
      housekeepingTimer = setInterval(() => {
        void handler.housekeeping().catch((error) => handler.logger.error("housekeeping.worker_failed", databaseDiagnostic(error)));
      }, handler.housekeepingIntervalMs);
      housekeepingTimer.unref();
    }
    storeTimer = setInterval(() => { void handler.storeCommerce.run().catch(error => handler.logger.error("store.worker_failed", databaseDiagnostic(error))); }, 15000);
    storeTimer.unref();
    if (handler.homeWorkerEnabled) {
      void runHome();
      homeTimer = setInterval(runHome, 5000);
      homeTimer.unref();
    }
    if (handler.monitoringEnabled) {
      void handler.serviceMonitor.run();
      monitorTimer = setInterval(() => handler.serviceMonitor.run(), 60000);
      monitorTimer.unref();
    }
    if (handler.serviceHealthEnabled) {
      void handler.serviceHealth.run();
      healthTimer = setInterval(() => handler.serviceHealth.run(), 60000);
      healthTimer.unref();
    }
    if (handler.devicePlacesEnabled) {
      placesTimer = setInterval(() => handler.devicePlaces.run(), 60000);
      placesTimer.unref();
    }
    if (handler.networkSetupEnabled) {
      void resumeNetworkSetup();
      networkSetupTimer = setInterval(resumeNetworkSetup, 30000);
      networkSetupTimer.unref();
    }
    if (handler.billingEnabled) {
      billingTimer = setInterval(runBilling, 30000);
      billingTimer.unref();
    }
    if (handler.securityAlertsEnabled) {
      securityAlertsTimer = setInterval(runSecurityAlerts, 30000);
      securityAlertsTimer.unref();
    }
    if (handler.webhookReplayEnabled) {
      void runWebhooks();
      webhookTimer = setInterval(runWebhooks, 30000);
      webhookTimer.unref();
    }
    if (handler.routerQueueEnabled) {
      void runRouterQueue();
      routerTimer = setInterval(runRouterQueue, handler.routerQueueIntervalMs);
      routerTimer.unref();
    }
    if (handler.routerQueueEnabled && handler.routerUsageSyncConfig.enabled) {
      void runUsageSync();
      usageSyncTimer = setInterval(runUsageSync, handler.routerUsageSyncConfig.intervalMs);
      usageSyncTimer.unref();
    }
    // The same durable worker also dispatches opted-in email fallback. It must
    // keep running when Web Push is unconfigured; each channel checks its own
    // configuration and consent before delivery.
    usageAlertTimer = setInterval(runUsageAlerts, 15000);
    usageAlertTimer.unref();
    if (handler.routerReconciliationConfig.enabled) {
      routerBackupTimer = setInterval(() => {
        void handler.scheduleRouterBackup().catch((error) => handler.logger.error("network.backup_schedule_failed", databaseDiagnostic(error)));
      }, 36e5);
      routerBackupTimer.unref();
      void runRouterReconciliation();
      routerReconciliationTimer = setInterval(
        runRouterReconciliation,
        handler.routerReconciliationConfig.intervalMs,
      );
      routerReconciliationTimer.unref();
    }
    if (!handler.reconciliationConfig.enabled) return;
    void run();
    timer = setInterval(run, handler.reconciliationConfig.intervalMs);
    timer.unref();
  });
  server.on("close", () => {
    clearInterval(housekeepingTimer);
    clearInterval(routerBackupTimer);
    clearInterval(storeTimer);
    clearInterval(networkSetupTimer);
    clearInterval(billingTimer);
    clearInterval(timer);
    clearInterval(webhookTimer);
    clearInterval(routerTimer);
    clearInterval(routerReconciliationTimer);
    clearInterval(homeTimer);
    clearInterval(usageSyncTimer);
    clearInterval(usageAlertTimer);
    clearInterval(securityAlertsTimer);
    clearInterval(monitorTimer);
    clearInterval(healthTimer);
    clearInterval(placesTimer);
  });
  return server;
};
const main = process.argv[1] && fileURLToPath(import.meta.url) === normalize(process.argv[1]);
if (main) {
  if (process.env.BOOTSTRAP_MODE !== "true") assertProductionConfig(process.env);
  const port = Number(process.env.PORT || process.env.API_PORT || 8082);
  const host = process.env.HOST || "0.0.0.0";
  createServer().listen(port, host, () =>
    createLogger({ service: "api", level: process.env.LOG_LEVEL }).info("api.listening", {
      host,
      port,
      node: process.version,
      commit: process.env.RENDER_GIT_COMMIT || "local",
      healthPath: "/api/health",
    }),
  );
}
