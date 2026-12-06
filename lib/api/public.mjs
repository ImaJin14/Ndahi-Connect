import { cardPaymentsEnabled } from "../card-payments.mjs";
import { authenticatorRetired } from "../authentication-migration.mjs";
import { hotspotNameView } from "../hotspot-name.mjs";
import { json } from "./http.mjs";
import { catalogue } from "./state.mjs";
import { NOT_HANDLED } from "./routing.mjs";
import { checkoutTiming } from "../billing.mjs";
import { paymentFeeRules, withPaymentQuotes } from "../payment-fees.mjs";
export function createPublicRoutes({
  mutate,
  paymentProviders,
  bootstrapMode,
  boundedHealthCheck,
  email,
  env,
  store,
  clock,
  coverage,
  readState,
  targetedReads,
}) {
  return async function (req, res, url) {
    if (req.method === "GET" && url.pathname === "/api/authentication-policy") {
      const retired = true;
      return json(res, 200, { version: 2, authenticatorRetired: retired,
        supportedCustomerMethods: ["pin", "passkey"],
        supportedAdminMethods: ["password", "passkey"],
        apiRevision: /^[a-f0-9]{40}$/.test(env.RENDER_GIT_COMMIT || "") ? env.RENDER_GIT_COMMIT : null });
    }
    if (req.method === "GET" && url.pathname === "/api/purchase/access") {
      return json(res, 200, coverage.access(req));
    }
    if (req.method === "GET" && url.pathname === "/api/plans") {
      const plansBody = (s) => ({
        // Each plan carries its price, Mobile Money fee and total per network (#297).
        plans: catalogue(s).map((plan) => withPaymentQuotes(plan, paymentFeeRules(env))),
        paymentProvider: paymentProviders[0] || null,
        checkoutWindowSeconds: checkoutTiming(env).pendingSeconds + checkoutTiming(env).graceSeconds,
        purchaseAccess: coverage?.access(req) || { allowed: true },
      });
      // The catalogue is the built-in plans plus custom bundles, chosen by the
      // catalogue switch (#332): read just those rows and that setting, with no
      // lock and no housekeeping (the housekeeping worker covers it).
      if (targetedReads) return json(res, 200, plansBody(await readState([{ rows: { bundles: true }, settings: ["catalogue"] }])));
      return mutate((s) => json(res, 200, plansBody(s)));
    }
    if (bootstrapMode && !url.pathname.startsWith("/api/admin/")) {
      if (req.method === "GET" && url.pathname === "/api/health") {
        try {
          await boundedHealthCheck();
          return json(res, 200, {
            status: "bootstrap",
            database: "ready",
            operational: false,
            capabilities: {
              plans: true,
              payments: paymentProviders.length > 0,
              emailDelivery: email.configured(),
              customerAccounts: true,
              administration: true,
              networkProvisioning: Boolean(
                env.MIKROTIK_API_URL && env.MIKROTIK_USER && env.MIKROTIK_PASSWORD,
              ),
            },
            message: "Deployment is running with capability-based setup controls.",
          });
        } catch (error) {
          return json(res, 503, { status: "unhealthy", database: "unavailable" });
        }
      }
      if (req.method === "GET" && url.pathname === "/api/status") {
        return json(res, 200, { service: "bootstrap", operational: false });
      }
    }
    if (req.method === "GET" && url.pathname === "/api/status") {
      const s = targetedReads ? await readState([{ settings: ["zone", "networkSetup"] }]) : await store.snapshot();
      return json(res, 200, {
        service: s.zone.status,
        zoneNotes: s.zone.notes || undefined,
        zone: s.zone?.id || "ndahi-wisp-main",
        coverage: "four buildings / approximately 300m radius",
        paymentMode: env.PAYMENT_MODE || "mock",
        paymentProviders,
        // Card payments through Flutterwave's card page (lib/card-payments.mjs).
        cardPayments: cardPaymentsEnabled(env),
        mikrotikMode: s.networkSetup?.runtimeRouterEnabled ? "live" : env.MIKROTIK_MODE || "mock",
        omadaMode: env.OMADA_MODE || "not-configured",
        ...(s.zone?.accountReconciliation?.summary ? { accountReconciliation: s.zone.accountReconciliation.summary } : {}),
        // The Wi-Fi page's "…to get online at <name>." (#404).
        ...(hotspotNameView(s.zone) ? { hotspotName: hotspotNameView(s.zone) } : {}),
      });
    }
    if (req.method === "GET" && url.pathname === "/api/health") {
      try {
        await boundedHealthCheck();
        return json(res, 200, {
          status: "ready",
          database: env.DATABASE_URL ? "postgresql" : "local",
          checkedAt: clock().toISOString(),
          stateVersion: "readable",
          // The commit this API runs (set by Render), so a deploy check can tell it is live (#319).
          ...(/^[0-9a-f]{7,40}$/.test(env.RENDER_GIT_COMMIT || "") ? { release: env.RENDER_GIT_COMMIT } : {}),
        });
      } catch {
        return json(res, 503, { status: "unhealthy", database: "unavailable" });
      }
    }
    return NOT_HANDLED;
  };
}
