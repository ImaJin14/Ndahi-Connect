import { accessTerms } from "../catalogue.mjs";
import { endCardPass } from "../card-pass-state.mjs";
import { startsOnFirstConnection, configureSlotRelease } from "../device-slots.mjs";
import { isHomeWisp, startHomeWisp } from "../home-wisp.mjs";
import { issueSpeedSnapshot } from "../bundle-speed-policy.mjs";
import { createStoreCommerce } from '../store-commerce.mjs';
import { storeOrderLink } from "../device-store.mjs";
import argon2 from "argon2";
import { recordCustomerSignIn, signInCookie } from "../sign-in-history.mjs";
import { createPerformanceMetrics } from "../performance.mjs";
import { assertProductionConfig, enabledPaymentProviders } from "../config.mjs";
import { createPostgresStore } from "../postgres-store.mjs";
import { wholeStateStore, readRows } from "../store-selection.mjs";
import { saveRouterBackup } from "../router-backup.mjs";
import {
  blank,
  createStore,
  ensureState,
  clean,
  sec,
  findPlan,
  log,
  view,
  purchasablePlan,
  uniqueActivationCode,
  GB,
  phone,
} from "./state.mjs";
import { paymentAdapters } from "../payments.mjs";
import { savedRouterAdapter } from "../network-runtime.mjs";
import { routerAdapter } from "../routeros.mjs";
import { omadaAdapter } from "../omada.mjs";
import { emailAdapter } from "../email.mjs";
import { createServiceHealth } from "../service-health.mjs";
import { recordUplinkHour, uplinkRowId } from "../insights-recording.mjs";
import { savedLinks } from "../internet-links.mjs";
import { secureToken, hashSecret, safeEqual } from "../security.mjs";
import { queueSecurityAlert, createSecurityAlertService } from "../security-alerts.mjs";
import { cookies, ip, json, cookie, deferResponse } from "./http.mjs";
import { randomUUID } from "node:crypto";
import { ensureReceipt, createBillingService, checkoutTiming } from "../billing.mjs";
import { enqueueRouterCommand, createRouterCommandProcessor } from "../router-queue.mjs";
import { notificationRows } from "../notifications.mjs";
import { createWebhookProcessor } from "../payment-webhooks.mjs";
import { databaseDiagnostic } from "../database-diagnostics.mjs";
import { createNetworkSetup } from "../network-setup.mjs";
import { createDevicePlaces } from "../device-places.mjs";
import { OmadaProvisioner } from "../network-omada.mjs";
import { createLogger, errorFields } from "../logger.mjs";
import { withCorrelation } from "../correlation.mjs";
import { createServiceMetrics, createServiceMonitor } from "../service-metrics.mjs";
import { createCoverageGuard } from "../coverage-access.mjs";
import { queueVoucherEmail, createTransactionalEmailService } from "../transactional-email.mjs";
import { activeSubscription } from "../subscription-policy.mjs";
import { createHomeService } from "../home-service.mjs";
import { queueHome } from "../home.mjs";
import { claimReservationsByPayment } from "../reservations.mjs";
import { giftVoucher, giftView } from "../gift-purchase.mjs";
import { earnForPayment } from "../rewards.mjs";
import { referralOnPayment, referralOutcome } from "../referrals.mjs";
import { linkPurchaseEmail } from "../purchase-email.mjs";
export function createServices(opts = {}) {
  const env = { ...process.env, ...opts.env },
    bootstrapMode = env.BOOTSTRAP_MODE === "true";
  if (opts.validateConfig !== false && !bootstrapMode) assertProductionConfig(env);
  // Departed devices release their Personal Unlimited slots (owner, 10 Dec;
  // docs/operations/departed-device-release.md). Off unless exactly "true".
  configureSlotRelease({ releaseDepartedDevices: env.WIFI_RELEASE_DEPARTED_DEVICES === "true" });
  const coverage = createCoverageGuard(env);
  const logger = opts.logger || createLogger({ service: "api", level: env.LOG_LEVEL });
  const performanceMetrics = opts.performanceMetrics || createPerformanceMetrics({
    enabled: env.PERFORMANCE_METRICS_ENABLED === "true",
    token: env.METRICS_BEARER_TOKEN || "",
  });
  const serviceMetrics = createServiceMetrics({ registry: performanceMetrics.registry, enabled: performanceMetrics.enabled });
  // STORE_TARGETED_READS=false (the rollback switch) turns every targeted
  // read and load into a whole-state one, for routes and workers alike.
  const store = (env.STORE_TARGETED_READS === "false" ? wholeStateStore : (x) => x)(
      opts.store ||
      (env.DATABASE_URL
        ? createPostgresStore({
            connectionString: env.DATABASE_URL,
            initialState: blank,
            ssl: env.DATABASE_SSL !== "false",
          })
        : createStore())),
    // Adapters record each dependency call's outcome for OBS-004 alerts.
    pays = Object.fromEntries(Object.entries(opts.payments || paymentAdapters(env))
      .map(([provider, adapter]) => [provider, serviceMetrics.instrument(adapter, "payment", provider)])),
    paymentProviders = enabledPaymentProviders(env).filter(
      (provider) =>
        provider === "mock" ||
        typeof pays[provider]?.configured !== "function" ||
        pays[provider].configured(),
    ),
    router = serviceMetrics.instrument(opts.router || savedRouterAdapter({ store, env, fallback: routerAdapter(env) }), "router"),
    omada = serviceMetrics.instrument(opts.omada || omadaAdapter(env), "omada"),
    // Connections' cards (#380): checked every minute and on "Test connection".
    serviceHealth = createServiceHealth({ store, env, omada, now: () => clock(), logger, fetcher: opts.routerFetch,
      // The internet moved to the backup, back to the main link, or stopped (#119): kept for
      // restarts and written to the audit log, where Home and Connections read it.
      recordSwitch: (tracked) => store.transaction((s) => {
        const link = tracked.links.find((l) => l.port === tracked.inUse) || null, main = tracked.links.find((l) => l.role === "main") || null;
        s.networkUplink = savedLinks(tracked);
        s.auditLogs.unshift({ id: randomUUID(), action: "network.uplink_switched", actor: "system", at: tracked.since,
          meta: { from: tracked.from, to: tracked.mode, link: link ? link.name : null, port: link ? link.port : null, mainLink: main ? main.name : null } });
      }, { load: [{ settings: ["networkUplink"] }] }),
      recordUplink: ({ hour, peakMbps, pingMs }) => {
        const id = uplinkRowId(hour);
        return store.transaction((s) => { recordUplinkHour(s, { peakMbps, pingMs }, new Date(hour)); }, { scope: [`insight:${id}`], load: [{ rows: { insightCounters: { id: [id] } } }] });
      } }),
    email = serviceHealth.watchEmail(serviceMetrics.instrument(opts.email || emailAdapter(env), "email")),
    clock = opts.now || (() => new Date()),
    customerSecret =
      env.CUSTOMER_SESSION_SECRET || env.SECRET_PEPPER || "development-customer-secret",
    previousCustomerSecret = env.CUSTOMER_SESSION_SECRET_PREVIOUS || "",
    adminSecret = env.ADMIN_SESSION_SECRET || env.SECRET_PEPPER || "development-admin-secret",
    previousAdminSecret = env.ADMIN_SESSION_SECRET_PREVIOUS || "",
    pepper = env.SECRET_PEPPER || "development-only-pepper",
    previousPepper = env.SECRET_PEPPER_PREVIOUS || "",
    adminBootstrapCredential =
      env.ADMIN_BOOTSTRAP_PIN ||
      env.ADMIN_PIN ||
      env.ADMIN_BOOTSTRAP_PASSWORD ||
      (env.NODE_ENV === "production" ? secureToken() : "2468"),
    generic = "Unable to verify those credentials. Check the details and try again.",
    customerOrigin = env.CUSTOMER_APP_URL || "http://localhost:8080",
    adminOrigins = new Set(
      String(env.ALLOWED_ADMIN_ORIGINS || env.ADMIN_APP_URL || "http://localhost:8081")
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean),
    ),
    secureCookies = env.SESSION_COOKIE_SECURE
      ? env.SESSION_COOKIE_SECURE !== "false"
      : env.NODE_ENV === "production",
    adminOrigin = env.ADMIN_APP_URL || "http://localhost:8081",
    rpID = env.WEBAUTHN_RP_ID || new URL(adminOrigin).hostname,
    rpName = env.WEBAUTHN_RP_NAME || "NDAHI Connect Admin",
    customerRpID = env.CUSTOMER_WEBAUTHN_RP_ID || new URL(customerOrigin).hostname,
    customerRpName = env.CUSTOMER_WEBAUTHN_RP_NAME || "NDAHI Connect";
  // The bootstrap owner password is kept only as an Argon2id hash, created on first use.
  let bootstrapHash;
  const verifyBootstrapCredential = async (value) => {
    bootstrapHash ??= argon2.hash(adminBootstrapCredential, { type: argon2.argon2id });
    return argon2.verify(await bootstrapHash, String(value || ""));
  };
  const positiveInteger = (value, fallback) => {
      const parsed = Number.parseInt(value, 10);
      return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
    },
    edgeWindowMs = positiveInteger(env.AUTH_EDGE_WINDOW_SECONDS, 900) * 1000,
    edgeLimits = {
      "wifi-pairing": positiveInteger(env.AUTH_EDGE_PAIRING_MAX, 600),
      "customer-auth": positiveInteger(env.AUTH_EDGE_CUSTOMER_MAX, 300),
      "pin-reset": positiveInteger(env.AUTH_EDGE_RESET_MAX, 20),
      "admin-auth": positiveInteger(env.AUTH_EDGE_ADMIN_MAX, 30),
    };
  // Targeted reads load only the rows a request uses instead of the whole state.
  // STORE_TARGETED_READS=false restores the original full-state paths everywhere.
  const targetedReads = env.STORE_TARGETED_READS !== "false";
  // Pass `scope` (customer keys) to run concurrently with other customers'
  // transactions; such callbacks may be retried, so any response they write must
  // go through `res`, which is buffered until the transaction commits.
  // `load` (targeted steps, see lib/postgres-store.mjs) gives the callback only
  // those rows. Housekeeping then covers only them: a change it would make
  // elsewhere (for example queueing a router command) reruns the whole
  // transaction on the full state, exactly as without `load`.
  // `tidy` is the housekeeping every callback starts with; the in-memory
  // store's check of targeted loads (STORE_VERIFY_TARGETED) allows for it.
  const tidy = (s) => { ensureState(s); clean(s, clock()); };
  const mutate = (fn, { res, scope, scopeFrom, load } = {}) => {
      const deferred = res && deferResponse(res);
      const targeted = targetedReads && load;
      const run = store.transaction(async (s) => {
        deferred?.reset();
        tidy(s);
        return fn(s);
      }, targeted ? { scope, scopeFrom, load, tidy } : scope === undefined ? undefined : { scope, scopeFrom });
      return deferred
        ? run.then((value) => { deferred.flush(); return value; }, (error) => { deferred.discard(); throw error; })
        : run;
    },
    // A consistent read of only the rows `steps` select (the whole state when
    // targeted reads are off or the store cannot select rows).
    readState = async (steps) => ensureState(targetedReads && store.read ? await store.read(steps) : await store.snapshot()),
    // The stored token hashes a session cookie can match (current and previous secret).
    sessionTokenHashes = (req, type = "dashboardSessions") => {
      const customer = type === "dashboardSessions",
        token = cookies(req)[customer ? "customer_session" : "admin_session"];
      if (!token) return [];
      const secret = customer ? customerSecret : adminSecret, previous = customer ? previousCustomerSecret : previousAdminSecret;
      return [hashSecret(token, secret), ...(previous ? [hashSecret(token, previous)] : [])];
    },
    sessionRows = (req, type = "dashboardSessions") => ({ [type]: { tokenHash: sessionTokenHashes(req, type) } }),
    customerScope = (value) => [`customer:${phone(value)}`],
    // Resolve the signed-in customer's scope from their session cookie: only
    // that session's row and its customer are read (#283).
    // With `page`, the transaction also loads only that page's rows (#283): the
    // session, its customer and, for that customer, the collections in `own`
    // (matched on customerId). `rows` adds whole or filtered collections to
    // that step, `settings` the settings read, and `then` further steps.
    sessionScope = (req, page) => ({
      scopeFrom: [{ rows: sessionRows(req) }, (s) => ({ rows: { customers: { id: s.dashboardSessions.map((x) => x.customerId) } } })],
      scope: (s) => {
        const session = auth(req, s, "dashboardSessions"),
          customer = session && s.customers.find((x) => x.id === session.customerId);
        return customer ? customerScope(customer.phone) : [];
      },
      ...(page && targetedReads ? { load: [
        { rows: sessionRows(req), settings: page.settings || [] },
        (s) => {
          const customerId = s.dashboardSessions.map((x) => x.customerId);
          return { rows: { customers: { id: customerId }, ...Object.fromEntries((page.own || []).map((key) => [key, { customerId }])), ...page.rows } };
        },
        ...(page.then || []),
      ] } : {}),
    }),
    // A customer's router commands, once their bundles and saved devices are
    // loaded: disconnections and connections of their bundles' devices, the
    // removals and expiries of their saved devices, and the shared usage read.
    deviceCommands = [
      (s) => ({ rows: { routerCommands: { "device.voucherId": s.vouchers.map((v) => v.id) } } }),
      (s) => ({ rows: { routerCommands: { id: ["router:sync_usage:global",
        ...s.wifiDeviceGrants.flatMap((g) => [g.revocationCommandId, ...(g.expiries || []).map((e) => e.commandId)])] } } }),
    ],
    // What each signed-in page reads.
    pages = {
      // Sign-in sessions and the customer's own recent sign-ins.
      security: { own: ["dashboardSessions"], then: [(s) => ({ rows: { securityEvents: { "meta.customerId": s.dashboardSessions.map((x) => x.customerId) } } })] },
      // Connected and saved devices, and this device's own connection.
      devices: { own: ["vouchers", "wifiDeviceGrants", "wifiPairingRequests"], settings: ["networkSetup"], then: deviceCommands },
      hotspot: { own: ["vouchers", "payments"], settings: ["networkSetup"], rows: { routerCommands: { id: ["router:sync_usage:global"] } } },
      // Device controls: the same, with the running bundle's plan and payment.
      deviceManagement: { own: ["vouchers", "wifiDeviceGrants", "wifiPairingRequests", "payments"], rows: { bundles: true }, settings: ["networkSetup"],
        then: [(s) => ({ rows: { payments: { id: s.vouchers.map((v) => v.paymentId) } } }), ...deviceCommands] },
      // The notification list: what lib/notifications.mjs says it reads.
      notifications: { then: notificationRows((s) => s.dashboardSessions.map((x) => x.customerId)) },
    },
    pinThrottle = (customer) => {
      if (!customer) return null;
      const now = clock(),
        lockedUntil = customer.pinLockedUntil && new Date(customer.pinLockedUntil),
        nextAttemptAt = customer.pinNextAttemptAt && new Date(customer.pinNextAttemptAt);
      if (lockedUntil && lockedUntil > now) {
        return {
          locked: true,
          retryAfterSeconds: Math.max(1, Math.ceil((lockedUntil - now) / 1000)),
        };
      }
      if (lockedUntil) {
        customer.pinFailedAttempts = 0;
        delete customer.pinLockedUntil;
        delete customer.pinNextAttemptAt;
      }
      if (nextAttemptAt && nextAttemptAt > now) {
        return {
          locked: false,
          retryAfterSeconds: Math.max(1, Math.ceil((nextAttemptAt - now) / 1000)),
        };
      }
      return null;
    },
    recordPinFailure = (s, customer, req, ph) => {
      if (!customer) {
        sec(s, "customer.pin.failed", req, { phone: ph });
        return { attemptsRemaining: 0 };
      }
      customer.pinFailedAttempts = Number(customer.pinFailedAttempts || 0) + 1;
      const attemptsRemaining = Math.max(0, 5 - customer.pinFailedAttempts);
      if (!attemptsRemaining) {
        const lockSeconds = positiveInteger(env.PIN_LOCK_SECONDS, 900);
        customer.pinLockedUntil = new Date(clock().getTime() + lockSeconds * 1000).toISOString();
        delete customer.pinNextAttemptAt;
        sec(s, "customer.pin.locked", req, {
          customerId: customer.id,
          severity: "high",
          lockedUntil: customer.pinLockedUntil,
        });
        queueSecurityAlert(
          s,
          {
            customerId: customer.id,
            kind: "pin_locked",
            subject: "Your NDAHI Connect PIN sign-in was temporarily locked",
            lines: [
              "Several incorrect PIN attempts locked PIN sign-in to your account for a short time.",
              "You can still sign in with a passkey or your authenticator app.",
            ],
          },
          clock(),
        );
        return { attemptsRemaining, locked: true, retryAfterSeconds: lockSeconds };
      }
      const delaySeconds = Math.min(
        positiveInteger(env.PIN_MAX_DELAY_SECONDS, 60),
        2 ** (customer.pinFailedAttempts - 1),
      );
      customer.pinNextAttemptAt = new Date(clock().getTime() + delaySeconds * 1000).toISOString();
      sec(s, "customer.pin.failed", req, {
        phone: ph,
        customerId: customer.id,
        attemptsRemaining,
        delaySeconds,
      });
      return { attemptsRemaining, locked: false, retryAfterSeconds: delaySeconds };
    },
    clearPinFailures = (customer) => {
      customer.pinFailedAttempts = 0;
      delete customer.pinNextAttemptAt;
      delete customer.pinLockedUntil;
    },
    matchesRotatingHash = (value, storedHash, currentSecret, previousSecret) =>
      safeEqual(storedHash, hashSecret(value, currentSecret)) ||
      (Boolean(previousSecret) && safeEqual(storedHash, hashSecret(value, previousSecret))),
    auth = (req, s, type) => {
      const customer = type === "dashboardSessions",
        name = customer ? "customer_session" : "admin_session",
        secret = customer ? customerSecret : adminSecret,
        previousSecret = customer ? previousCustomerSecret : previousAdminSecret,
        token = cookies(req)[name];
      if (!token) return;
      return s[type].find(
        (x) =>
          matchesRotatingHash(token, x.tokenHash, secret, previousSecret) &&
          new Date(x.expiresAt) > clock(),
      );
    },
    userAgentOf = (req) => String(req.headers?.["user-agent"] || "").slice(0, 200),
    issueCustomerSession = (s, customerId, res, req, { extraCookies = [], method, details = {} } = {}) => {
      const token = secureToken(),
        csrfToken = secureToken(),
        seconds = Number(env.CUSTOMER_SESSION_SECONDS || 1800),
        now = clock().toISOString(),
        expiresAt = new Date(clock().getTime() + seconds * 1000).toISOString();
      // Account changes also rotate sessions. Only authentication routes supply
      // a method; rotation keeps its existing security-change notice.
      if (method) {
        const browser = recordCustomerSignIn(s, customerId, req, method, clock(), pepper, previousPepper);
        extraCookies = [...extraCookies, cookie(signInCookie, browser, 31536000, secureCookies)];
      }
      s.dashboardSessions.push({
        id: randomUUID(),
        tokenHash: hashSecret(token, customerSecret),
        customerId,
        role: "customer",
        csrfToken,
        expiresAt,
        createdAt: now,
        lastSeenAt: now,
        ip: req ? ip(req) : undefined,
        userAgent: req ? userAgentOf(req) : undefined,
      });
      return json(
        res,
        200,
        { ...details, authenticated: true, expiresAt },
        {
          "set-cookie": extraCookies.length ? [cookie("customer_session", token, seconds, secureCookies), ...extraCookies] : cookie("customer_session", token, seconds, secureCookies),
        },
      );
    },
    refreshCustomerSession = (req, res, session) => {
      const token = cookies(req).customer_session;
      if (!token || !session) return;
      const seconds = Number(env.CUSTOMER_SESSION_SECONDS || 1800);
      session.tokenHash = hashSecret(token, customerSecret);
      session.expiresAt = new Date(clock().getTime() + seconds * 1000).toISOString();
      session.lastSeenAt = clock().toISOString();
      res.setHeader("set-cookie", cookie("customer_session", token, seconds, secureCookies));
    };
  function deliverVoucherEmail(s, voucher) { queueVoucherEmail(s, voucher); }
  const settlementResult = (status, body) => ({ status, body });
  // A confirmation's transaction may run its callback more than once (a retry
  // after another transaction committed first, #679): each payment's outcome is
  // counted in the metrics once per process.
  const counted = new Set();
  const countOnce = (key) => {
    if (counted.has(key)) return false;
    if (counted.size > 20000) counted.clear();
    counted.add(key);
    return true;
  };
  // Fulfillment, its router command and voucher email belong to the purchase operation,
  // whether settled by a webhook, a background recheck, or the mock confirmation.
  const settlePayment = (s, p, ref) =>
    withCorrelation({ correlationId: p?.correlationId }, () => settleWithinOperation(s, p, ref));
  async function settleWithinOperation(s, p, ref) {
    if (!p) return settlementResult(404, { error: "Payment not found." });
    // Retried webhooks re-run settlement; count a review outcome only the first time (OBS-005).
    const reviewFailure = (reason) => {
      if (p.fulfillmentStatus !== "needs_review" && countOnce(`review:${p.id}`)) serviceMetrics.fulfillmentFailed(reason);
      p.fulfillmentStatus = "needs_review";
    };
    if (["refunded", "refund-pending"].includes(p.status)) {
      return settlementResult(409, { error: "Refunded payments cannot be fulfilled again." });
    }
    const old = s.vouchers.find((v) => v.paymentId === p.id);
    if (old) {
      if (old.emailStatus !== "sent" && Number(old.emailAttempts || 0) < 5)
        await deliverVoucherEmail(s, old);
      return settlementResult(200, {
        idempotent: true,
        payment: { id: p.id, status: p.status },
        voucher: view(old, s),
        access: { code: old.code },
      });
    }
    if (ref && s.payments.some((x) => x.id !== p.id && x.providerReference === ref)) {
      return settlementResult(409, {
        error: "Duplicate provider transaction reference.",
      });
    }
    p.status = "paid";
    p.confirmedAt ||= clock().toISOString();
    if (ref) p.providerReference = ref;
    ensureReceipt(p, findPlan(s, p.planId), s);
    const c = s.customers.find((x) => x.id === p.customerId),
      plan = p.planSnapshot || purchasablePlan(s, p.planId);
    if (!c || !plan) {
      reviewFailure("missing_plan");
      p.failureReason = "Payment received; package activation needs support review.";
      return settlementResult(409, { error: p.failureReason });
    }
    if (c.status === "suspended" || c.suspended) {
      reviewFailure("suspended_account");
      p.failureReason = "Payment received. Account suspension requires support review before activation.";
      return settlementResult(409, { code: "ACCOUNT_SUSPENDED", error: p.failureReason });
    }
    // The email a signed-out buyer typed is linked now that the money is in
    // (#748): its confirmation link goes out at once, and this receipt goes to it.
    if (linkPurchaseEmail(s, p, c, { now: clock(), pepper }))
      log(s, "customer.purchase_email_linked", { customerId: c.id, paymentId: p.id });
    // Bought for someone else (#255): saved for the recipient, never started and
    // never the buyer's own bundle, so the buyer's active bundle does not matter.
    if (p.gift) {
      p.fulfillmentStatus = "fulfilled";
      const gift = giftVoucher(s, p, c, plan, clock(), uniqueActivationCode);
      log(s, "voucher.gift_purchased", { voucherId: gift.id, paymentId: p.id, outcome: p.gift.outcome });
      if (gift.customerId) deliverVoucherEmail(s, gift);
      return settlementResult(200, { payment: { id: p.id, status: p.status }, voucher: view(gift, s), access: { code: gift.code }, gift: giftView(p) });
    }
    // A legacy replacement ID is not permission to consume an active allowance.
    // Keep received money/receipt/reference, and leave both access and slots intact.
    const activeVoucher = activeSubscription(s, c.id, clock());
    if (activeVoucher) {
      reviewFailure("active_bundle");
      p.failureReason = "Payment received. Your existing bundle remains active; this payment needs support review. Do not pay again.";
      return settlementResult(409, {
        code: "ACTIVE_BUNDLE_EXISTS",
        error: p.failureReason,
      });
    }
    p.status = "paid";
    p.fulfillmentStatus = "fulfilled";
    p.confirmedAt ||= clock().toISOString();
    if (ref) p.providerReference = ref;
    // A Personal Unlimited bundle waits for its first connection (#334; owner,
    // #333): bought now, started when the first device connects.
    const waits = startsOnFirstConnection(plan);
    const t = clock().getTime(),
      v = {
        id: randomUUID(),
        paymentId: p.id,
        customerId: c.id,
        planId: plan.id,
        code: uniqueActivationCode(s),
        status: waits ? "available" : "active",
        activatedAt: waits ? null : new Date(t).toISOString(),
        expiresAt: waits ? null : new Date(t + plan.validityHours * 36e5).toISOString(),
        ...(waits ? { startsOnFirstConnection: true, validityHours: plan.validityHours } : {}),
        quotaBytes: plan.quotaGb === null ? null : plan.quotaGb * GB,
        usedBytes: 0,
        // Home router access is for earlier plans; an Unlimited bundle follows its
        // own access type (Home WISP below, Personal on its devices; #336).
        ...(p.accessMode === "home" && !plan.accessType ? { accessMode: "home", homeConnectionId: p.homeConnectionId, homeGeneration: p.homeGeneration, homeStatus: "activation_pending" } : {}),
        deviceLimit: plan.deviceLimit,
        // The access terms bought with this payment (#333): device slots and
        // sharing for an Unlimited bundle, from the payment's snapshot.
        ...accessTerms(plan),
        // The speed bought with this payment (#263), never a later catalogue edit.
        speedSnapshot: issueSpeedSnapshot(p.planSnapshot || plan),
        emailStatus: "pending",
        emailAttempts: 0,
      };
    s.vouchers.unshift(v);
    log(s, "voucher.activated", { voucherId: v.id, plan: plan.name });
    // Rewards (#526): points on the bundle price, once per payment, while the programme is on.
    earnForPayment(s, p, plan, clock());
    // Referrals (#527): the friend's first bundle payment pays both, or is held for review.
    // The payer's done step says what became of the friend's code (#633). A code
    // refused at checkout because the number already had an account stays as recorded.
    const referralResult = referralOutcome(s, referralOnPayment(s, p, clock()));
    if (referralResult) p.referralOutcome = referralResult;
    logger.info("payment.settled", { paymentId: p.id, voucherId: v.id, provider: p.provider });
    const checkoutSeconds = (t - Date.parse(p.createdAt)) / 1000;
    if (Number.isFinite(checkoutSeconds) && countOnce(`fulfilled:${p.id}`)) serviceMetrics.fulfilled(checkoutSeconds);
    // The card pass ends first, so the device can sign in with its new bundle.
    endCardPass(s, p, clock);
    if (v.accessMode === "home") queueHome(s, "activate", c.id, clock(), { voucherId: v.id, connectionId: v.homeConnectionId, generation: v.homeGeneration, mode: "home" });
    else if (!waits) enqueueRouterCommand(s, { action: "sync_voucher", targetId: v.id }, clock);
    if (!waits) v.routerSyncStatus = "pending";
    // Home WISP starts on the customer's registered router, now if one is linked (#336).
    if (isHomeWisp(v)) startHomeWisp(s, c.id, clock());
    deliverVoucherEmail(s, v);
    v.activationEmail = { status: "pending", attempts: 0 };
    // Paying from a number with a reserved voucher, for that number's own
    // account, proves the number: the voucher is claimed and saved (#254).
    for (const claimed of claimReservationsByPayment(s, p, c, clock(), phone)) {
      s.auditLogs.unshift({ id: randomUUID(), action: "voucher.reservation_claimed", actor: "system", meta: { voucherId: claimed.id, customerId: c.id, how: "payment", paymentId: p.id }, at: clock().toISOString() });
    }
    return settlementResult(200, {
      payment: { id: p.id, status: p.status },
      voucher: view(v, s),
      access: {
        ssid: "NDAHI Connect",
        code: v.code,
        message: "Activation code created. Keep it private and enter it on the portal.",
      },
    });
  }
  async function complete(s, p, ref, res) {
    const response = await settlePayment(s, p, ref);
    return json(res, response.status, response.body);
  }
  const transactionalEmails = createTransactionalEmailService({ store, email, now: clock, pepper, previousPepper, planFor: findPlan });
  const billing = createBillingService({
    store,
    payments: pays,
    email,
    targeted: targetedReads,
    now: clock,
    planFor: findPlan,
    logger,
    timing: checkoutTiming(env),
    settle: (s, p, ref) => {
      clean(s, clock());
      return settlePayment(s, p, ref);
    },
  });
  const securityAlerts = createSecurityAlertService({ store, email, now: clock, logger });
  const webhookProcessor = createWebhookProcessor({
    store,
    payments: pays,
    now: clock,
    logger,
    targeted: targetedReads,
    settle: (s, p, ref) => {
      clean(s, clock());
      return settlePayment(s, p, ref);
    },
  });
  let healthProbe;
  const checkHealth = () => {
    // Coalesce concurrent probes, and never put readiness on the write queue.
    if (!healthProbe)
      healthProbe = Promise.resolve()
        .then(() => (store.healthCheck ? store.healthCheck() : store.snapshot()))
        .finally(() => {
          healthProbe = undefined;
        });
    return healthProbe;
  };
  let lastHealthFailure;
  const boundedHealthCheck = async () => {
    let timer;
    try {
      await Promise.race([
        checkHealth(),
        new Promise((_, reject) => {
          timer = setTimeout(
            () =>
              reject(Object.assign(Error("Health check timed out"), { code: "HEALTH_TIMEOUT" })),
            4000,
          );
        }),
      ]);
      lastHealthFailure = undefined;
      serviceMetrics.database(true);
    } catch (error) {
      serviceMetrics.database(false);
      // Emit only known diagnostic codes, never connection strings or SQL errors.
      const diagnostic = databaseDiagnostic(error),
        code = diagnostic.code;
      if (lastHealthFailure !== code) logger.error("api.readiness_failed", diagnostic);
      lastHealthFailure = code;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };
  const routerProcessor = createRouterCommandProcessor({
    pairingSecret: pepper,
    secondaryApprovalExpiry: env.WIFI_SECONDARY_EXPIRY_ENABLED === "true",
    // Bundle speed limits (#263) stay off until verified on the RB5009.
    speedLimits: env.ROUTER_SPEED_LIMITS === "on",
    // IPv6 for Personal Unlimited (#443) stays off until tested on site.
    ipv6Personal: env.ROUTER_IPV6_PERSONAL === "on",
    previousPairingSecret: previousPepper,
    store,
    router,
    requireScopedDisconnect: env.MIKROTIK_MODE === "live",
    now: clock,
    maxAttempts: positiveInteger(env.NETWORK_QUEUE_MAX_ATTEMPTS, 8),
    alertWebhookUrl: env.NETWORK_ALERT_WEBHOOK_URL || undefined,
    logger,
    metrics: serviceMetrics,
    // The daily configuration backup (#120), sealed with NETWORK_CONFIG_KEY.
    saveBackup: async (text) => {
      const setup = await readRows(store, [{ settings: ["networkSetup"] }]);
      return saveRouterBackup({ store, env, text, now: clock, revision: setup.networkSetup?.connections?.router?.revision || "" });
    },
  });
  const serviceMonitor = createServiceMonitor({
    store,
    metrics: serviceMetrics,
    omada,
    omadaLive: env.OMADA_MODE === "live" && env.NETWORK_OMADA_SOURCE !== "saved",
    bootstrapMode,
    logger,
  });
  const networkSetup = createNetworkSetup({
    store,
    env,
    now: clock,
    routerFactory: opts.networkRouterFactory,
    purchaseLookup: opts.networkPurchaseLookup,
    omadaFactory: (connection) =>
      opts.networkOmadaFactory?.(connection) ||
      new OmadaProvisioner(connection, {
        profile: env.OMADA_PROVISIONING_PROFILE
          ? JSON.parse(env.OMADA_PROVISIONING_PROFILE)
          : undefined,
      }),
  });
  // Where devices are, from the Omada controller (#344, #341); off unless DEVICE_PLACES_ENABLED=true.
  const devicePlaces = createDevicePlaces({ store, networkSetup, now: clock, logger });

  // A guest's short private link for store emails (#401): <store>/o/<token>.
  const orderLink = (order) => storeOrderLink(order, pepper, env.STORE_APP_URL || undefined);
  const storeCommerce = createStoreCommerce({ store, pays, clock, logger, email, orderLink });
  const homeService = createHomeService({ store, router, env, now: clock });
  return {
    homeService,
    storeCommerce,
    verifyBootstrapCredential,
    adminOrigin,
    adminOrigins,
    adminSecret,
    auth,
    billing,
    transactionalEmails,
    bootstrapMode,
    boundedHealthCheck,
    clearPinFailures,
    clock,
    complete,
    coverage,
    customerOrigin,
    customerRpID,
    customerRpName,
    customerScope,
    customerSecret,
    deliverVoucherEmail,
    edgeLimits,
    edgeWindowMs,
    email,
    env,
    generic,
    issueCustomerSession,
    logger,
    matchesRotatingHash,
    mutate,
    networkSetup,
    omada,
    paymentProviders,
    pays,
    pepper,
    performanceMetrics,
    pinThrottle,
    positiveInteger,
    previousAdminSecret,
    previousCustomerSecret,
    previousPepper,
    recordPinFailure,
    refreshCustomerSession,
    router,
    routerProcessor,
    rpID,
    rpName,
    secureCookies,
    sessionScope,
    pages,
    sessionRows,
    sessionTokenHashes,
    readState,
    targetedReads,
    securityAlerts,
    serviceMetrics,
    serviceMonitor,
    serviceHealth,
    devicePlaces,
    store,
    webhookProcessor,
  };
}
