import { cashCollected, cashReport, CASH_PERIODS } from "../cash-collected.mjs";
import { bundlesSoldToday, doualaDayStart, paymentCounts, paymentFeed } from "../admin-payments-feed.mjs";
import { routerUptime } from "../insights-recording.mjs";
import { authenticatorRetired } from "../authentication-migration.mjs";
import { plans, issuableCatalogue, purchasedPlan } from "./state.mjs";
import { json } from "./http.mjs";
import { webhookSummary } from "../payment-webhooks.mjs";
import { reconciliationConfig } from "../payment-reconciliation.mjs";
import { routerReconciliationConfig } from "../router-reconciliation.mjs";
import { routerQueueSummary } from "../router-queue.mjs";
import { NOT_HANDLED } from "./routing.mjs";
import { dashboardTotals, parseRecordQuery, queryRecords, RecordQueryError } from "../admin-records.mjs";
import { readsOwnRows } from "./admin-overview-loads.mjs";
import { resellerLedgerSummary } from "../reseller-ledger.mjs";
import { voucherAccess, voucherReadState, voucherListView } from "../voucher-access.mjs";
import { adminWifiCustomers, adminWifiSummary, liveRouter } from "../wifi-devices.mjs";
import { slotReleaseEnabled } from "../device-slots.mjs";
export function createReportingRoutes({ env, clock, bootstrapMode, paymentProviders, email, serviceHealth }) {
  // Connections' cards (#380): the last check of each service. Roles without
  // payment access see the network ones only.
  const health = (s, all) => (serviceHealth ? serviceHealth.view(s).filter((c) => all || ["uplink", "router", "omada"].includes(c.id)) : []);
  return async function (req, res, url, { s, i, administrator, adminUser, role, effects }) {
    if (req.method !== "GET" || !["/api/admin/dashboard", "/api/admin/records", "/api/admin/export", "/api/admin/wifi-devices", "/api/admin/cash"].includes(url.pathname)) return NOT_HANDLED;
    const { authenticationMigrationReview: _migrationReview, authenticatorRetirement: _retirement,
      accountReconciliation: _privateAccountRepair, ...publicZone } = s.zone || {};
    const access = voucherAccess(role, adminUser, administrator),
      // The lists and the report that read only their own rows (#683) never
      // need the voucher scope, which reads every bundle and session.
      scoped = readsOwnRows(url) ? s : voucherReadState(s, access);
    const profile = {
      username: adminUser?.username || "legacy-admin", role,
      email: adminUser?.email || "", displayName: adminUser?.displayName || "",
      passkeys: adminUser?.passkeys?.length || 0,
      mfaEnabled: false,
      authenticatorRetired: true,
      passkeyList: (adminUser?.passkeys || []).map(({ id, label, createdAt, lastUsedAt }) => ({ id, label, createdAt, ...(lastUsedAt ? { lastUsedAt } : {}) })),
    };
    if (req.method === "GET" && url.pathname === "/api/admin/dashboard" && !access.contacts) {
      const catalog = [...plans, ...s.bundles], now = clock(),
        totals = dashboardTotals(scoped, { now, live: liveRouter(s, env) }),
        wifi = { ...adminWifiSummary(scoped, now), live: liveRouter(s, env) };
      return json(res, 200, {
        metrics: { customers: 0, activeCodes: totals.vouchers.active, activeSessions: totals.activeSessions,
          revenue: null, bundlesSold: 0, giftedBundles: 0, bundles: catalog.length,
          exhausted: totals.vouchers.exhausted, expired: totals.vouchers.expired,
          revenueToday: null, bundlesSoldToday: null, routerUptime: routerUptime(s, { now }) },
        wifi, recordTotals: { customers: 0, vouchers: scoped.vouchers.length, payments: 0, sessions: 0, auditLogs: 0 },
        paymentWebhooks: {}, paymentReconciliation: { enabled: false, issues: [] },
        networkReconciliation: { enabled: false, issues: [] }, networkCommands: { pending: 0, deadLetters: 0, commands: [] },
        administrators: [], bundles: catalog, issuableBundles: issuableCatalogue(s), usageByBundle: {},
        integrations: { mikrotik: wifi.live ? "live" : "mock", omada: "not-configured", payments: "restricted", email: "restricted" },
        // Connections is the network's, not a reseller's (#665).
        serviceHealth: role === "reseller" ? [] : health(s, false), internet: role === "reseller" ? null : serviceHealth?.internet?.() || null, staffSignIn: authenticatorRetired(s) ? "pin_passkey" : "pin",
        deployment: { mode: "operational", operational: true, providers: {} },
        profile,
        // Cash and settlements, which an auditor reads (#665): totals only, no customer and no payment.
        ...(role === "auditor" ? { cashReport: cashReport(s, now, { period: "week" }) } : {}),
        resellerLedger: resellerLedgerSummary(s, access),
        csrfToken: administrator.csrfToken, scopeKey: access.scopeKey, zone: publicZone,
      });
    }
    if (req.method === "GET" && url.pathname === "/api/admin/dashboard") {
      const catalog = [...plans, ...s.bundles],
        now = clock(), wifi = { ...adminWifiSummary(s, now), live: liveRouter(s, env) },
        totals = dashboardTotals(s, { live: wifi.live, now }),
        cash = cashCollected(s, now),
        // Admin home (#377): today's takings on the cash report's basis, and
        // payments waiting over ten minutes across the whole payments list.
        today = cashCollected(s, now, { since: doualaDayStart(now) });
      // Record lists are served page by page from /api/admin/records.
      return json(res, 200, {
        metrics: {
          customers: s.customers.filter((c) => !c.voucherHolder).length,
          activeCodes: totals.vouchers.active,
          activeSessions: wifi.live && wifi.unreadVouchers ? null : totals.activeSessions,
          revenue: cash.amount,
          bundlesSold: totals.sales.online.bundles + totals.sales.vouchers.bundles,
          giftedBundles: totals.sales.gifts.bundles,
          bundles: catalog.length,
          exhausted: totals.vouchers.exhausted,
          expired: totals.vouchers.expired,
          revenueToday: today.amount,
          // Payments (#386): today's takings by source, on the same basis.
          takingsToday: { bundles: today.sources ? today.sources.internet.amount : null, store: today.sources ? today.sources.store.amount : null },
          bundlesSoldToday: bundlesSoldToday(s, now),
          routerUptime: routerUptime(s, { now }),
        },
        payments: paymentCounts(paymentFeed(s), now),
        cashCollected: cash,
        // Cash and settlements (#379) opens on the last 7 days, as drawn.
        cashReport: cashReport(s, now, { period: "week" }),
        sales: totals.sales,
        wifi,
        usageByBundle: Object.fromEntries(catalog.map((p) => [p.name, totals.byPlan.get(p.id) || 0])),
        recordTotals: {
          customers: s.customers.filter((c) => !c.voucherHolder).length,
          vouchers: s.vouchers.length,
          payments: s.payments.length,
          sessions: s.sessions.length,
          auditLogs: s.auditLogs.length,
        },
        paymentWebhooks: webhookSummary(s),
        paymentReconciliation: {
          enabled: reconciliationConfig(env).enabled,
          issues: s.payments
            .filter((p) => p.reconciliation?.issues?.length)
            .map((p) => ({
              paymentId: p.id,
              provider: p.provider,
              ...p.reconciliation,
            })),
        },
        networkReconciliation: {
          enabled: routerReconciliationConfig(env).enabled,
          issues: s.vouchers
            .filter((v) => v.networkReconciliation?.issue)
            .map((v) => ({
              voucherId: v.id,
              ...v.networkReconciliation,
            })),
        },
        networkCommands: routerQueueSummary(s, { requireScopedDisconnect: liveRouter(s, env) }),
        administrators: s.adminUsers.map(
          ({ id, username, email, displayName, role: staffRole, active, passkeys = [], createdAt }) => ({
            id,
            username,
            // Staff sign-in emails are shown to owners, who manage staff.
            ...(role === "owner" && email ? { email } : {}),
            displayName,
            role: staffRole,
            active,
            passkeys: passkeys.length,
            createdAt,
          }),
        ),
        bundles: catalog,
        issuableBundles: issuableCatalogue(s),
        serviceHealth: health(s, true),
        // The internet links (#119): which one is in use, and each link's state.
        internet: serviceHealth?.internet?.() || null,
        // Staff sign-in (Admin security): PIN then a required passkey after the cutover.
        staffSignIn: authenticatorRetired(s) ? "pin_passkey" : "pin",
        integrations: {
          mikrotik: s.networkSetup?.runtimeRouterEnabled ? "live" : env.MIKROTIK_MODE || "mock",
          omada:
            s.networkSetup?.connections?.omada?.mode === "live"
              ? "live"
              : env.OMADA_MODE || "not-configured",
          payments: env.PAYMENT_MODE || "mock",
          email: env.EMAIL_MODE || "not-configured",
          // Bundle speed limits (#263) reach the router only once verified on site.
          speedLimits: env.ROUTER_SPEED_LIMITS === "on" ? "on" : "off",
        },
        deployment: {
          mode: bootstrapMode ? "setup" : "operational",
          operational: !bootstrapMode,
          providers: {
            [env.PAYMENT_MODE === "mesomb" ? "mesomb" : "flutterwave"]: paymentProviders.length > 0,
            mikrotik: Boolean(
              s.networkSetup?.runtimeRouterEnabled ||
              (env.MIKROTIK_API_URL && env.MIKROTIK_USER && env.MIKROTIK_PASSWORD),
            ),
            // A declared standalone site needs no controller to launch.
            omada: env.OMADA_MODE === "standalone" ? "standalone" : Boolean(
              s.networkSetup?.connections?.omada || (env.OMADA_API_URL && env.OMADA_API_TOKEN),
            ),
            email: email.configured(),
          },
        },
        profile,
        resellerLedger: resellerLedgerSummary(s, access),
        csrfToken: administrator.csrfToken,
        scopeKey: access.scopeKey,
        zone: publicZone,
      });
    }
    if (req.method === "GET" && url.pathname === "/api/admin/records") {
      let query;
      try {
        query = parseRecordQuery(url.searchParams);
      } catch (error) {
        if (error instanceof RecordQueryError) return json(res, 400, { error: error.message });
        throw error;
      }
      // Who reads which list (#665): a reseller only their own vouchers; an auditor vouchers, live devices and the
      // audit log, never customers or payments; owners and operators everything.
      const allowed = access.contacts ? null : role === "auditor" ? ["vouchers", "wifiDevices", "audit"] : ["vouchers"];
      if (allowed && !allowed.includes(query.collection)) {
        return json(res, 403, { error: "Your role does not permit this record collection." });
      }
      const result = queryRecords(query.collection === "audit" && !access.contacts ? s : scoped, query, { now: clock(), contacts: access.contacts,
        voucherView: (v) => voucherListView(scoped, v, access),
        // "Code, name or number" (canvas: AdminVouchers, #343): names and reserved numbers for roles that see contacts.
        voucherSearch: (v, lookup) => [v.id, v.planId, ...(access.codes ? [v.code] : []),
          ...(access.payments ? [v.paymentId, lookup.customerPhone(v.customerId)] : []),
          ...(access.contacts ? [lookup.customerName(v.customerId), v.reservation?.phone] : [])],
      });
      if (query.collection === "vouchers") result.scopeKey = access.scopeKey;
      if (!access.contacts && query.collection === "wifiDevices") result.items = result.items.map(({ id, voucherId, name, mac, address, sessionId, startedAt, syncedAt, fresh }) => ({ id, voucherId, name, mac, address, sessionId, startedAt, syncedAt, fresh }));
      return json(res, 200, result);
    }
    // Cash and settlements for one period (#379): owners and operators, who
    // see payments; the screen asks again when the period changes.
    if (req.method === "GET" && url.pathname === "/api/admin/cash") {
      // Auditors read the totals too (#665); the report names no customer and lists no payment.
      if (!access.contacts && role !== "auditor") return json(res, 403, { error: "Your role does not permit financial reports." });
      const period = url.searchParams.get("period") || "week";
      if (!CASH_PERIODS.includes(period)) return json(res, 400, { error: "Choose a period: today, week or month." });
      return json(res, 200, cashReport(s, clock(), { period }));
    }
    if (req.method === "GET" && url.pathname === "/api/admin/wifi-devices") {
      // Live devices are the network's, not a reseller's (#665).
      if (role === "reseller") return json(res, 403, { error: "Your role does not permit this action." });
      // Live devices asks for its rows too (?customers=1, #381); Home asks only for the counts.
      const now = clock(), rows = url.searchParams.get("customers") === "1"
        ? { customers: adminWifiCustomers(scoped, now, { names: access.contacts, codes: access.codes, planOf: (v) => purchasedPlan(scoped, v) }) } : {};
      // releaseDeparted: whether a device the router disconnected frees its slot
      // (WIFI_RELEASE_DEPARTED_DEVICES, #769); the pop-up's full-slots line says so.
      return json(res, 200, { ...adminWifiSummary(scoped, now), live: liveRouter(s, env), releaseDeparted: slotReleaseEnabled(), ...rows });
    }
    if (req.method === "GET" && url.pathname === "/api/admin/export" && url.searchParams.get("collection") === "customers") {
      // The Customers list as CSV (#256), with the same search and activity filter.
      // Customer phone numbers are contact data: owners and operators only.
      if (!access.contacts) return json(res, 403, { error: "Your role does not permit customer exports." });
      let query;
      try { query = parseRecordQuery(url.searchParams); }
      catch (error) { if (error instanceof RecordQueryError) return json(res, 400, { error: error.message }); throw error; }
      const cell = (value) => { let text = String(value ?? ""); if (/^[=+@\-\t\r]/.test(text)) text = "'" + text; return '"' + text.replaceAll('"', '""') + '"'; };
      const rows = ["name,phone,state,idleDays,lastBundleEnded,joined"];
      let page = 1, result;
      do {
        result = queryRecords(scoped, { ...query, page, pageSize: 100 }, { now: clock() });
        rows.push(...result.items.map((c) => [c.name, c.phone, c.activity?.state, c.activity?.hasBundle ? 0 : c.activity?.idleDays, c.activity?.lastEndedAt, c.activity?.joinedAt].map(cell).join(",")));
      } while (page++ < result.pages);
      res.writeHead(200, { "cache-control": "no-store", "content-type": "text/csv", "content-disposition": `attachment; filename="ndahi-customers${query.activity ? `-${query.activity}` : ""}.csv"` });
      return res.end(rows.join("\n"));
    }
    if (req.method === "GET" && url.pathname === "/api/admin/export") {
      // Use exactly the voucher list query/scope for CSV, including filters. A
      // page parameter never broadens the export to another reseller's stock.
      let query;
      try { query = parseRecordQuery(new URLSearchParams({ ...Object.fromEntries(url.searchParams), collection: "vouchers" })); }
      catch (error) { if (error instanceof RecordQueryError) return json(res, 400, { error: error.message }); throw error; }
      const rows = ["type,id,code,status,amount,createdAt"], csv = (cells) => cells.map((value) => {
        let text = String(value ?? "");
        if (/^[=+@\-\t\r]/.test(text)) text = "'" + text;
        return '"' + text.replaceAll('"', '""') + '"';
      }).join(",");
      if (access.payments && !url.searchParams.size) rows.push(...s.payments.map((x) => csv(["payment", x.id, "", x.status, x.amount, x.createdAt])));
      const options = { voucherView: (v) => voucherListView(scoped, v, access),
        voucherSearch: (v, lookup) => [v.id, v.planId, ...(access.codes ? [v.code] : []), ...(access.payments ? [v.paymentId, lookup.customerPhone(v.customerId)] : []),
          ...(access.contacts ? [lookup.customerName(v.customerId), v.reservation?.phone] : [])] };
      // Export all matching rows, rather than truncating to the first page.
      let page = 1, result;
      do {
        result = queryRecords(scoped, { ...query, page, pageSize: 100 }, options);
        rows.push(...result.items.map((v) => csv(["voucher", v.id, v.code, v.status, "", v.activatedAt])));
      } while (page++ < result.pages);
      res.writeHead(200, {
        "cache-control": "no-store",
        "content-type": "text/csv",
        "content-disposition": 'attachment; filename="ndahi-report.csv"',
      });
      return res.end(rows.join("\n"));
    }
    return NOT_HANDLED;
  };
}
