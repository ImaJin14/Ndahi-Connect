// What the admin overview pages read (#683, part of #617), as targeted loads
// (lib/postgres-store.mjs) added to the session check in lib/api/admin.mjs.
// Each page answers exactly as it does on the whole state
// (STORE_TARGETED_READS=false); docs/operations/admin-overview-reads.md lists
// the pages, and test/admin-overview-db-683.test.mjs holds the two together.
import { parseRecordQuery, queryRecords, ownRowsPage, RecordQueryError } from "../admin-records.mjs";
import { CASH_PERIODS, cashPeriodStart } from "../cash-collected.mjs";
import { logCaps } from "./state.mjs";

const DAY = 86400000;

// What the audit page's entries name, for its "On" column (auditTarget in
// lib/admin-records.mjs), read by id. Housekeeping cuts the log to its cap
// before the list reads it (clean, ./state.mjs), so the page is found in the
// log as cut. Whether the reader sees contacts changes what the search
// matches, so both pages are covered.
function auditTargets(s, query) {
  const cap = new Map(logCaps).get("auditLogs"), log = { auditLogs: s.auditLogs.length > cap ? s.auditLogs.slice(0, cap) : s.auditLogs };
  const ids = { storeProducts: new Set(), bundles: new Set(), customers: new Set(), payments: new Set(), vouchers: new Set(), storeOrders: new Set() };
  for (const contacts of [true, false]) {
    for (const { meta: m } of queryRecords(log, query, { contacts, raw: true }).items) {
      if (m === null || typeof m !== "object") continue;
      ids.storeProducts.add(m.productId).add(m.id);
      ids.bundles.add(m.bundleId).add(m.planId);
      ids.customers.add(m.customerId);
      ids.payments.add(m.paymentId);
      if (Array.isArray(m.voucherIds)) ids.vouchers.add(m.voucherIds[0]);
      ids.storeOrders.add(m.id);
    }
  }
  return Object.fromEntries(Object.entries(ids).map(([key, set]) => [key, { id: [...set] }]));
}

// The record lists that read only their own rows (GET /api/admin/records).
const recordLoads = {
  // Payments: searched, counted and paged in the database.
  payments: (query) => [{ rows: { payments: { $page: ownRowsPage(query) } } }],
  // The capped logs: the one log, filtered as before.
  security: () => [{ rows: { securityEvents: true } }],
  events: () => [{ rows: { events: true } }],
  // The audit log, the staff it names (Who) and what its page's entries were on (On).
  audit: (query) => [{ rows: { auditLogs: true, adminUsers: true } }, (s) => ({ rows: auditTargets(s, query) })],
};

// Whether a request is one of these pages, whatever STORE_TARGETED_READS says:
// none of them reads the voucher scope lib/api/reporting.mjs works out for the
// others (for the roles each answers, that scope leaves their rows as they are).
export const readsOwnRows = (url) => url.pathname === "/api/admin/cash"
  || (url.pathname === "/api/admin/records" && Object.hasOwn(recordLoads, url.searchParams.get("collection") || ""));

// Pathname → (url, now) → steps, or nothing for the whole state (a list not
// moved yet, or a query the route refuses).
export const overviewLoads = {
  "/api/admin/records": (url) => {
    let query;
    try { query = parseRecordQuery(url.searchParams); } catch (error) { if (error instanceof RecordQueryError) return null; throw error; }
    return Object.hasOwn(recordLoads, query.collection) ? recordLoads[query.collection](query) : null;
  },
  // Cash & settlements: the period's gateway payments, bundle and store, and
  // the staff, for the cash resellers handed over (cashReport). Asked from
  // three days before the period starts (see gatewayConfirmed in
  // lib/store-selection.mjs); a period only ever starts later as time passes,
  // so the report, which reads the clock a moment after this, needs no more.
  "/api/admin/cash": (url, now) => {
    const period = url.searchParams.get("period") || "week";
    if (!CASH_PERIODS.includes(period)) return null;
    const at = new Date(+cashPeriodStart(period, now) - 3 * DAY).toISOString();
    return [{ rows: { payments: { $match: "gatewayConfirmed", at }, storeOrders: { $match: "storeGatewayConfirmed", at }, adminUsers: true } }];
  },
};
