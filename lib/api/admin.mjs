import { storeReceipt, storeReceiptPdf, storeReceiptFilename } from "../store-receipt.mjs";
import { homeRoutersView } from "../home-reconcile.mjs";
import { homeCollections } from "../home.mjs";
import { createSettlementReporter } from "../provider-settlements.mjs";
import { createAdminStoreRoutes } from './admin-store.mjs';
import { createAdminHomeRoutes } from "./home.mjs";
import { createAdminRecoveryRoutes } from "./admin-recovery.mjs";
import { createAdminVouchersRoutes } from "./admin-vouchers.mjs";
import { createAdminOutageRoutes } from "./outages.mjs";
import { SERVICES } from "../service-health.mjs";
import { createAdminProfileRoutes } from "./admin-profile.mjs";
import { createNetworkRoutes, createNetworkPreflight } from "./network.mjs";
import { createBundlesRoutes } from "./bundles.mjs";
import { createCatalogueRoutes } from "./catalogue.mjs";
import { createAdminCustomersRoutes } from "./admin-customers.mjs";
import { createAdminPaymentsRoutes, createPaymentPreflight } from "./admin-payments.mjs";
import { createAdminResellersRoutes } from "./admin-resellers.mjs";
import { createReportingRoutes } from "./reporting.mjs";
import { createInsightsRoutes } from "./insights.mjs";
import { createAdminRewardsRoutes } from "./admin-rewards.mjs";
import { createRouterBackupRoutes, answerRouterBackups } from "./router-backups.mjs";
import { json, cookies, body } from "./http.mjs";
import { hashSecret, safeEqual } from "../security.mjs";
import { audit } from "./state.mjs";
import { paymentView } from "../billing.mjs";
import { NOT_HANDLED } from "./routing.mjs";
import { createAdminNotificationRoutes } from "./notifications.mjs";
import { authenticatorRetired } from "../authentication-migration.mjs";
import { adminRoles } from "../admin-sensitive-actions.mjs";
import { photoPath } from "../device-store.mjs";
import { overviewLoads } from "./admin-overview-loads.mjs";
const readOnlyPaths = new Set(["/api/admin/dashboard", "/api/admin/outages", "/api/admin/records", "/api/admin/export", "/api/admin/wifi-devices", "/api/admin/home", "/api/admin/home/readiness", "/api/admin/home/pilot-template", "/api/admin/resellers/ledger", "/api/admin/settlements", "/api/admin/insights"]);
const resellerReadPaths = new Set(["/api/admin/dashboard", "/api/admin/records", "/api/admin/export", "/api/admin/resellers/ledger"]);
const auditorReadPaths = new Set([...readOnlyPaths, "/api/admin/cash", "/api/admin/catalogue", "/api/admin/store"]);
const selfServicePaths = new Set([
  "/api/admin/profile/proof/options",
  "/api/admin/profile/passkeys/options",
  "/api/admin/profile/passkeys/verify",
  "/api/admin/profile/passkeys/remove",
  "/api/admin/profile/email",
  "/api/admin/profile/name",
  "/api/admin/profile/password",
  "/api/admin/profile/pin",
]);
// What the slowest admin pages read (#283 step 4), besides the session check.
const pageLoads = {
  // Outages: notices, the bundles they affect, router incidents and the area names.
  "/api/admin/outages": [{ rows: { outages: true, vouchers: true, operationalIncidents: true }, settings: ["outageAreas", "networkSetup"] }],
  // Bundles: the catalogue and how many orders and bundles use each one.
  "/api/admin/catalogue": [{ rows: { bundles: true, vouchers: true, payments: true, storeKits: true, storeOrders: true }, settings: ["catalogue", "networkSetup", "storeSettings"] }],
  // The record lists and Cash & settlements (#683): a function of the request.
  ...overviewLoads,
};
export function createAdminRoutes(context) {
  const { mutate, auth, adminSecret, env, clock, networkSetup, billing, store, routerProcessor, sessionRows, targetedReads } =
    context;
  const settlementReport = createSettlementReporter(context);
  const preflight = [createNetworkPreflight(context), createPaymentPreflight(context)];
  const routes = [
    createAdminHomeRoutes(context),
    createAdminStoreRoutes(context),
    createAdminNotificationRoutes(context),
    createAdminVouchersRoutes(context),
    createAdminOutageRoutes(context),
    createAdminResellersRoutes(context),
    createAdminProfileRoutes(context),
    createNetworkRoutes(context),
    createBundlesRoutes(context),
    createCatalogueRoutes(context),
    createAdminCustomersRoutes(context),
    createAdminRecoveryRoutes(context),
    createAdminPaymentsRoutes(context),
    createReportingRoutes(context),
    createInsightsRoutes(context),
    createAdminRewardsRoutes(context),
    createRouterBackupRoutes(context),
  ];
  return async function (req, res, url) {
    if (url.pathname.startsWith("/api/admin/")) {
      const effects = {},
        // Every page load (GET) runs concurrently with customer traffic and the
        // workers (#283 step 4): it writes at most this administrator's session
        // row and rows it re-checks on a conflict, so the session is its scope.
        // Changes (POST) stay serialized with everything else.
        readOnly = req.method === "GET" || req.method === "HEAD",
        // The slowest pages load only what they show (#283 step 4).
        page = readOnly && targetedReads && pageLoads[url.pathname],
        steps = typeof page === "function" ? page(url, clock()) : page,
        load = steps && [
          { rows: sessionRows(req, "adminSessions"), settings: ["zone"] },
          (s) => ({ rows: { adminUsers: { id: s.adminSessions.map((a) => a.userId) } } }),
          ...steps,
        ];
      // No session cookie: the same 401 without a full-state transaction, so
      // signed-out requests never queue behind (or hold up) other work.
      if (!cookies(req).admin_session) return json(res, 401, { error: "Admin session expired." });
      await mutate(async (s) => {
        const administrator = auth(req, s, "adminSessions");
        if (!administrator) {
          return json(res, 401, { error: "Admin session expired." });
        }
        const adminUser = s.adminUsers.find((item) => item.id === administrator.userId);
        const retired = authenticatorRetired(s), role = adminUser?.role || administrator.role;
        // Prepared revisions retain unbound legacy sessions until cutover, but
        // a deleted bound user or any revoked/unknown-role account never falls
        // back to an owner session. Cutover requires a real current account.
        const legacyNotificationRole = !retired && url.pathname === "/api/admin/notifications";
        if ((!adminUser && (retired || administrator.userId)) || adminUser?.active === false || (!adminRoles.has(role) && !legacyNotificationRole))
          return json(res, 401, { error: "Admin session expired. Sign in again." });
        administrator.tokenHash = hashSecret(cookies(req).admin_session, adminSecret);
        req.adminActor = adminUser?.username || "legacy-admin";
        if (
          (env.NODE_ENV === "production" || retired) &&
          req.method !== "GET" &&
          req.method !== "HEAD" &&
          (!administrator.csrfToken || !safeEqual(req.headers["x-csrf-token"] || "", administrator.csrfToken))
        ) {
          return json(res, 403, {
            error: "Security token expired. Refresh the page and try again.",
          });
        }
        administrator.lastSeenAt = clock().toISOString();
        // What each restricted role may read (#665). A reseller: their own vouchers and ledger. An auditor: everything
        // but customers' contacts and payments; each of those handlers answers an auditor without them.
        if (["reseller", "auditor"].includes(role) && req.method === "GET" &&
            !(role === "auditor" ? auditorReadPaths : resellerReadPaths).has(url.pathname) && !/^\/api\/admin\/vouchers\/[^/]+\/details$/.test(url.pathname) &&
            url.pathname !== "/api/admin/notifications") return json(res, 403, { error: "Your role does not permit this action." });
        const mutationAllowed =
            role === "owner" ||
            selfServicePaths.has(url.pathname) ||
            (role === "operator" &&
              !url.pathname.startsWith("/api/admin/profile/") &&
              !url.pathname.startsWith("/api/admin/users") &&
              !url.pathname.startsWith("/api/admin/resellers/")) ||
            (role === "reseller" &&
              (["/api/admin/vouchers/generate", "/api/admin/vouchers/print", "/api/admin/vouchers/print-preview", "/api/admin/vouchers/print-pdf"].includes(url.pathname) ||
                (req.method === "POST" && ["/api/admin/resellers/cash-sale", "/api/admin/resellers/stock-requests"].includes(url.pathname))));
        if (req.method !== "GET" && req.method !== "HEAD" && !mutationAllowed && url.pathname !== "/api/admin/notifications") {
          audit(s, "admin.authorization.denied", req, { role, path: url.pathname });
          return json(res, 403, { error: "Your role does not permit this action." });
        }

        // "Test connection" on Connections (#380): the check runs after this
        // transaction, so router and provider calls never hold the store.
        if (req.method === "POST" && url.pathname === "/api/admin/service-health/test") {
          if (!["owner", "operator"].includes(role)) return json(res, 403, { error: "Your role does not permit this action." });
          const service = (await body(req))?.service;
          if (!SERVICES.includes(service)) return json(res, 400, { error: "Choose a service to test." });
          effects.healthTest = service;
          return;
        }
        if (req.method === "GET" && url.pathname === "/api/admin/settlements") {
          if (!["owner", "operator", "auditor"].includes(role)) return json(res, 403, { error: "Your role does not permit financial reports." });
          effects.settlementReport = true;
          return;
        }
        for (const route of preflight) {
          if ((await route(req, res, url, { s, administrator, role, effects })) !== NOT_HANDLED)
            return;
        }
        const i = req.method === "POST" ? await body(req) : {};
        // Domain handlers share this authorized transaction. External work runs after commit.
        for (const route of routes) {
          if (
            (await route(req, res, url, { s, i, administrator, adminUser, role, effects })) !==
            NOT_HANDLED
          )
            return;
        }

        return json(res, 404, { error: "Not found." });
      }, readOnly ? { res, scope: [`admin-session:${cookies(req).admin_session || ""}`], ...(load ? { load } : {}) }
        : { res });
      if (effects.storeReceiptOrder) {
        const receipt = storeReceipt(effects.storeReceiptOrder), data = await storeReceiptPdf(effects.storeReceiptOrder);
        res.writeHead(200, { "content-type": "application/pdf", "content-disposition": `attachment; filename="${storeReceiptFilename(receipt)}"`, "cache-control": "no-store", "x-content-type-options": "nosniff" });
        return res.end(data);
      }
      // A product photo, stored once the upload's transaction has committed.
      if (effects.storePhoto) {
        const { id, mime, bytes } = effects.storePhoto;
        await store.photos.put(effects.storePhoto);
        res.setHeader("cache-control", "no-store");
        return json(res, 200, { photo: { id, mime, bytes, src: photoPath(id) } });
      }
      if (effects.routerBackups) return answerRouterBackups(res, context, effects.routerBackups);
      if (effects.settlementReport) {
        res.setHeader("cache-control", "no-store");
        return json(res, 200, await settlementReport());
      }
      if (effects.healthTest) {
        res.setHeader("cache-control", "no-store");
        const check = await context.serviceHealth.test(effects.healthTest);
        // "Test both links" (#119) reads the links again with the uplink.
        return json(res, 200, { check, ...(effects.healthTest === "uplink" ? { internet: context.serviceHealth.internet() } : {}) });
      }
      if (effects.storeRefundId) await context.storeCommerce.refund(effects.storeRefundId);
      if (effects.storeVerifyId) await context.storeCommerce.verify(effects.storeVerifyId);
      if (effects.homeWake) context.homeService.wake();
      if (effects.homeReconcile) {
        res.setHeader("cache-control", "no-store");
        const run = await context.homeService.reconcile({ trigger: "manual" });
        if (!run) return json(res, 409, { error: "Home WISP is off, so there's nothing to reconcile yet." });
        context.homeService.wake();
        return json(res, 200, { run, routers: homeRoutersView(await store.snapshot({ only: ["customers", "vouchers", ...homeCollections] }), clock()) });
      }
      if (effects.homeReadiness) {
        res.setHeader("cache-control", "no-store");
        return json(res, 200, await context.homeService.readiness());
      }
      if (effects.wakeRouter && env.NETWORK_QUEUE_ENABLED !== "false") routerProcessor.wake();
      if (effects.networkRequest) {
        res.setHeader("cache-control", "no-store");
        try {
          const result = await networkSetup.handle(
            effects.networkRequest.action,
            effects.networkRequest.input,
            effects.networkRequest.actor,
          );
          return json(res, effects.networkRequest.action === "apply" ? 202 : 200, result);
        } catch (error) {
          const safe =
            error instanceof TypeError ||
            error instanceof SyntaxError ||
            /decrypt|authenticate data|fetch failed/i.test(error.message)
              ? "Network setup failed. Check server configuration, credentials, and management connectivity."
              : error.message;
          return json(res, 400, { error: safe });
        }
      }
      if (effects.paymentCheckId) {
        const result = await billing.recheckPayment(effects.paymentCheckId, { support: true });
        await mutate((s) => audit(s, "payment.support_verification.completed", req, { paymentId: effects.paymentCheckId, outcome: result?.outcome || "checked" }));
        const payment = (await store.snapshot({ only: ["payments"] })).payments.find((p) => p.id === effects.paymentCheckId);
        return json(res, result?.outcome === "busy" ? 429 : 200, { payment: paymentView(payment), message: result?.outcome === "busy" ? "A provider check is already in progress or was requested recently. Wait before checking again." : "Provider check recorded. Review the payment and activation status." });
      }
      if (effects.refundPaymentId || effects.refundCheckId) {
        if (effects.refundPaymentId) await billing.submitRefund(effects.refundPaymentId);
        else await billing.recheckRefund(effects.refundCheckId);
        await mutate(() => {});
        const p = (await store.snapshot({ only: ["payments"] })).payments.find(
          (p) => p.id === (effects.refundPaymentId || effects.refundCheckId),
        );
        return json(res, 200, { payment: paymentView(p) });
      }
      if (effects.routerCommandId) {
        const result = await routerProcessor.process(effects.routerCommandId);
        if (result.retried) {
          return json(res, 502, {
            error: result.error || "MikroTik usage sync failed. It will retry automatically.",
          });
        }
        return json(res, 200, { readings: result.readings ?? 0, updated: result.updated ?? 0 });
      }
      return;
    }
    return NOT_HANDLED;
  };
}
