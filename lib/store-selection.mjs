// Targeted reads (#283): what a read loaded, and the same selection applied to
// a whole in-memory state, so tests on the in-memory store see exactly the rows
// and settings PostgreSQL would return.
//
// A collection or setting a read did not load is "unloaded". On PostgreSQL it
// reads as blank; here it throws, so a test catches a read that forgot to load
// something (in production that read would silently see nothing).

export const UNLOADED = Symbol.for("ndahi.store.unloaded");

export class UnloadedStateError extends Error {
  constructor(key) {
    super(`The store read did not load ${key}`);
    this.code = "STORE_UNLOADED";
    this.key = key;
  }
}

// Whether `key` is present in `state` (always, unless a targeted read left it out).
export const isLoaded = (state, key) => !state?.[UNLOADED]?.has(key);

// For the branch of a transaction that must look across rows its load left
// out (is this number another customer's? end every challenge for this
// number): asks for the whole state. On a targeted load it reads something
// that was not loaded, which reruns the transaction on the whole state (the
// guard below); on the whole state it does nothing. Call it before the
// branch's first cross-row read, never after deciding from partial rows (#680).
export function wholeState(state) {
  for (const key of state?.[UNLOADED] || []) return void state[key];
}

// Makes every key in `keys` throw when read (`error(key)`, by default an
// UnloadedStateError). Assigning one makes it an ordinary property again.
export function guardUnloaded(state, keys, error = (key) => new UnloadedStateError(key)) {
  const unloaded = new Set(keys);
  for (const key of unloaded) {
    Object.defineProperty(state, key, {
      configurable: true,
      enumerable: false,
      get() { throw error(key); },
      set(value) {
        unloaded.delete(key);
        Object.defineProperty(state, key, { value, writable: true, enumerable: true, configurable: true });
      },
    });
  }
  Object.defineProperty(state, UNLOADED, { value: unloaded, configurable: true });
  return state;
}

// Collections whose new rows always go at the end and whose order no code
// relies on (looked up by id or counted). A transaction that loaded only some
// of their rows may still add rows: they are appended after every existing
// row (#283 step 3). Any other collection that gains a row in a partial load
// reruns the transaction on the whole state, since its place is unknown.
// Customers, network sessions, sign-in sessions and security alerts joined in
// step 5: code only ever pushes them, so an append is exactly what a
// whole-state push does.
// Referrals joined for payment start (#677): attributeReferral only pushes
// them, and they are looked up by friend or referrer, never by place.
export const appendableCollections = Object.freeze(new Set(["routerCommands", "insightCounters", "notificationStates", "pointsLedger", "rateLimitEvents",
  "customers", "sessions", "dashboardSessions", "securityAlerts", "referrals",
  // Device actions (#681): connection requests, saved devices and remembered app devices are only ever pushed,
  // and are read by account, never by their place among other accounts' rows.
  "wifiPairingRequests", "wifiDeviceGrants", "wifiAppAssociations",
  // Payment confirmation (#679): a provider's event is saved once, under its own id, and found by that id.
  "providerEvents"]));

// The capped logs: new entries always go first (log, sec and audit unshift
// them) and readers take them newest first. A transaction that loaded only
// some of a log's entries, or none (`{ id: [] }`), may still add entries: they
// are placed before every existing one. It cannot trim the log to its cap,
// since it does not hold the oldest entries: transactions that load the whole
// log still do, and so does housekeeping (trimLogs in lib/api/state.mjs).
// Payments joined for payment start (#677): the one place a payment is made
// (reservePurchase) puts it first, and readers take a customer's newest first.
// Payments have no cap, so nothing is ever trimmed.
// Bundles joined for payment confirmation (#679): every place a bundle is made
// (a confirmed payment, a gift, a code made in Admin, a reward, a store
// promotion or kit) puts it first, and "the customer's latest bundle" is the
// first one found.
export const prependableCollections = Object.freeze(new Set(["events", "securityEvents", "auditLogs", "payments", "vouchers"]));

// Named row filters a targeted read can use instead of `{ field: [values] }`:
// `{ $match: name }`. Each has the SQL PostgreSQL runs on the row's `payload`
// and the same test in JavaScript (for the in-memory store); test/
// store-predicates-postgres.test.mjs checks they agree. A filter selects a
// superset of what its worker wants: the worker still applies its own exact
// conditions (times, attempts), which depend on its clock.
const unsettled = (path) => `COALESCE(payload #>> '{${path}}', '') NOT IN ('sent', 'cancelled')`;
const isObject = (path) => `jsonb_typeof(payload #> '{${path}}') = 'object'`;
const open = (row) => Boolean(row) && typeof row === "object" && !["sent", "cancelled"].includes(row.status);
const truthy = (field) => `(payload->'${field}' IS NOT NULL AND payload->'${field}' NOT IN ('null'::jsonb, 'false'::jsonb, '0'::jsonb, '""'::jsonb))`;
// An email that waits for its customer to have an address would otherwise be
// read on every pass for good: most customers never add one, or never confirm
// the one they typed. A recipient needs at least an address that is confirmed
// where confirmation is required (linkedEmail), so rows without that are left
// out until their customer has it. A filter's test gets the whole state as its
// second argument for conditions like this one.
const given = (value) => value !== undefined && value !== null && value !== "";
const hasEmail = (customer) => given(customer?.email) && (String(customer.emailVerificationRequired) !== "true" || given(customer.emailVerifiedAt));
const hasEmailSql = (payload) => `(COALESCE(${payload}->>'email', '') <> ''
  AND (COALESCE(${payload}->>'emailVerificationRequired', '') <> 'true' OR COALESCE(${payload}->>'emailVerifiedAt', '') <> ''))`;
// A stored time that housekeeping would act on by `at`: at or before it, or
// not a time it can compare (missing, null, or not in the ISO form every
// writer uses), which is left to the worker's own check. Compared as text,
// which orders ISO times in UTC; the SQL does the same under the "C" collation.
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const dueBy = (value, at) => value == null || typeof value !== "string" || !ISO_TIME.test(value) || value <= at;
const dueBySql = (path, at) => `(payload #>> '{${path}}' IS NULL OR jsonb_typeof(payload #> '{${path}}') <> 'string'
  OR payload #>> '{${path}}' !~ '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?Z$' OR (payload #>> '{${path}}') COLLATE "C" <= (${at})::text COLLATE "C")`;
// A payment a cash report counts or flags from the time `at` (cashCollected in
// lib/cash-collected.mjs; #683): taken through MeSomb or Flutterwave and
// confirmed, at or after `at` when its time is an ordinary UTC time compared as
// text, and whatever it says when it is not one (the report flags a time it
// cannot read). Every such time JavaScript reads, so a time this form passes
// over is never flagged; a day past its month's end (30 February) reads as a
// later date, which is why the caller asks from three days early. A superset:
// the report applies its own rules.
const GATEWAY_TIME = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]+)?Z$/;
const gatewayConfirmed = (p, at) => p !== null && typeof p === "object" && ["mesomb", "flutterwave"].includes(p.provider) && Boolean(p.confirmedAt)
  && (typeof p.confirmedAt !== "string" || !GATEWAY_TIME.test(p.confirmedAt) || p.confirmedAt >= at);
const gatewayConfirmedSql = (p, at) => `${p}->'provider' IN ('"mesomb"'::jsonb, '"flutterwave"'::jsonb)
  AND ${p}->'confirmedAt' IS NOT NULL AND ${p}->'confirmedAt' NOT IN ('null'::jsonb, 'false'::jsonb, '0'::jsonb, '""'::jsonb)
  AND (jsonb_typeof(${p}->'confirmedAt') <> 'string' OR ${p}->>'confirmedAt' !~ '${GATEWAY_TIME.source}'
    OR (${p}->>'confirmedAt') COLLATE "C" >= (${at})::text COLLATE "C")`;
export const predicates = Object.freeze({
  // The customers who hold a passkey with this credential id (#680): enrolling
  // a passkey checks nobody else has it. `{ $match: "passkeyHolder", at: "<credential id>" }`.
  passkeyHolder: {
    sql: (id) => `jsonb_typeof(payload->'passkeys') = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements(payload->'passkeys') key
      WHERE jsonb_typeof(key) = 'object' AND key->>'id' = (${id})::text)`,
    test: (c, _state, id) => Array.isArray(c?.passkeys) && c.passkeys.some((key) => key && typeof key === "object" && !Array.isArray(key) && key.id != null && typeof key.id !== "object" && String(key.id) === String(id)),
  },
  // Bundles housekeeping could change at the time `at` (clean, lib/api/state.mjs; #682):
  // every paused one (it resumes when the free bundle it waits for ends); an
  // active one that has reached its end or its data allowance; an unused one
  // whose promotion window, use-by date or reward window has passed. It takes
  // the time as its argument: `{ $match: "bundleDue", at: "<ISO time>" }`. A
  // superset: the worker applies its own exact conditions to what comes back.
  bundleDue: {
    sql: (at) => `payload->>'status' = 'paused'
      OR (payload->>'status' = 'active' AND (${dueBySql("expiresAt", at)}
        OR CASE WHEN jsonb_typeof(payload->'quotaBytes') = 'number' AND jsonb_typeof(payload->'usedBytes') = 'number'
          THEN (payload->>'usedBytes')::numeric >= (payload->>'quotaBytes')::numeric
          ELSE jsonb_typeof(payload->'quotaBytes') IS NOT NULL AND jsonb_typeof(payload->'quotaBytes') <> 'null' END))
      OR (payload->>'status' = 'available' AND ((payload #>> '{promotion,rule}' = 'customer_start' AND ${dueBySql("promotion,startBy", at)})
        OR (${truthy("useBy")} AND ${dueBySql("useBy", at)})
        OR (${truthy("reward")} AND ${dueBySql("reward,startBy", at)})))`,
    test: (v, _state, at) => {
      if (v?.status === "paused") return true;
      if (v?.status === "active") return dueBy(v.expiresAt, at) || (typeof v.quotaBytes === "number" && typeof v.usedBytes === "number"
        ? v.usedBytes >= v.quotaBytes : v.quotaBytes !== undefined && v.quotaBytes !== null);
      if (v?.status === "available") return (v.promotion?.rule === "customer_start" && dueBy(v.promotion.startBy, at)) ||
        (Boolean(v.useBy) && dueBy(v.useBy, at)) || (Boolean(v.reward) && dueBy(v.reward?.startBy, at));
      return false;
    },
  },
  // Payments billing.run looks at (billing.mjs): checkouts still open or failed,
  // payments needing review or a refund, and confirmed ones whose receipt email
  // isn't settled.
  billingDue: {
    sql: `payload->>'status' IN ('pending', 'processing', 'failed', 'expired', 'cancelled')
      OR payload->>'creationState' = 'reserved' OR payload->>'fulfillmentStatus' = 'needs_review'
      OR payload #>> '{refund,status}' IN ('requested', 'pending')
      OR ((payload->>'confirmedAt' IS NOT NULL OR payload->>'status' IN ('paid', 'refunded', 'refund-pending'))
        AND ${unsettled("receiptEmail,status")})`,
    test: (p) => ["pending", "processing", "failed", "expired", "cancelled"].includes(p?.status) ||
      p?.creationState === "reserved" || p?.fulfillmentStatus === "needs_review" || ["requested", "pending"].includes(p?.refund?.status) ||
      ((p?.confirmedAt != null || ["paid", "refunded", "refund-pending"].includes(p?.status)) && !["sent", "cancelled"].includes(p?.receiptEmail?.status)),
  },
  // Customers with an email-change link or a welcome email still to send (transactional-email.mjs).
  // The link goes to the address being confirmed; the welcome to the customer's own.
  customerEmailDue: {
    sql: `(${isObject("pendingEmail,delivery")} AND ${unsettled("pendingEmail,delivery,status")})
      OR (${isObject("welcomeEmail")} AND ${unsettled("welcomeEmail,status")} AND ${hasEmailSql("payload")})`,
    test: (c) => open(c?.pendingEmail?.delivery) || (open(c?.welcomeEmail) && hasEmail(c)),
  },
  // Bundles with a voucher or activation email still to send, whose customer
  // has an address to send it to (transactional-email.mjs).
  voucherEmailDue: {
    sql: `((COALESCE(payload->>'paymentId', '') <> '' AND COALESCE(payload->>'emailStatus', '') <> 'sent'
        AND ${unsettled("emailDelivery,status")})
      OR (${isObject("activationEmail")} AND ${unsettled("activationEmail,status")}))
      AND EXISTS (SELECT 1 FROM customers owner WHERE owner.id = vouchers.customer_id AND ${hasEmailSql("owner.payload")})`,
    test: (v, s) => ((Boolean(v?.paymentId) && v?.emailStatus !== "sent" && !["sent", "cancelled"].includes(v?.emailDelivery?.status)) ||
      open(v?.activationEmail)) && v?.customerId != null && (s?.customers || []).some((c) => String(c?.id) === String(v.customerId) && hasEmail(c)),
  },
  // Bundles with a usage alert waiting to be pushed (usage-alerts.mjs).
  usageAlertPending: {
    sql: `payload @? '$.usageAlerts.* ? (@.status == "pending")'`,
    test: (v) => Boolean(v?.usageAlerts) && typeof v.usageAlerts === "object" && Object.values(v.usageAlerts).some((a) => a?.status === "pending"),
  },
  // Bundles whose last router check found an issue (router-reconciliation.mjs).
  reconciliationIssue: {
    sql: `payload #>> '{networkReconciliation,issue}' IS NOT NULL`,
    test: (v) => v?.networkReconciliation?.issue != null,
  },
  // Customers with an address they have confirmed: who an outage notice can be
  // emailed to (notification-email.mjs).
  customerEmailConfirmed: {
    sql: `${truthy("email")} AND ${truthy("emailVerifiedAt")}`,
    test: (c) => Boolean(c?.email) && Boolean(c?.emailVerifiedAt),
  },
  // What an administrator's notification list shows of payments and router
  // commands (notifications.mjs): payments under review or with a refund, and
  // commands that failed for good, were replayed or were resolved by hand.
  // `truthy` is JavaScript's own test of a stored value.
  paymentNeedsStaff: {
    sql: `payload->>'fulfillmentStatus' = 'needs_review' OR ${truthy("refund")}`,
    test: (p) => p?.fulfillmentStatus === "needs_review" || Boolean(p?.refund),
  },
  commandNeedsStaff: {
    sql: `payload->>'status' IN ('dead_letter', 'resolved') OR ${truthy("replays")}`,
    test: (c) => ["dead_letter", "resolved"].includes(c?.status) || Boolean(c?.replays),
  },
  // Security alert emails not yet settled (security-alerts.mjs).
  securityAlertOpen: {
    sql: `COALESCE(payload->>'status', '') NOT IN ('sent', 'cancelled', 'skipped')`,
    test: (a) => !["sent", "cancelled", "skipped"].includes(a?.status),
  },
  // Cash & settlements (#683): the bundle payments and the store orders' payments
  // a report from `at` counts or flags (see gatewayConfirmed above).
  // `{ $match: "gatewayConfirmed", at: "<ISO time>" }`.
  gatewayConfirmed: {
    sql: (at) => gatewayConfirmedSql("payload", at),
    test: (p, _state, at) => gatewayConfirmed(p, at),
  },
  storeGatewayConfirmed: {
    sql: (at) => gatewayConfirmedSql("(payload->'payment')", at),
    test: (o, _state, at) => gatewayConfirmed(o?.payment, at),
  },
});
export function predicate(name) {
  if (!Object.hasOwn(predicates, name)) throw Error(`Unknown row filter ${name}`);
  return predicates[name];
}

// One page of a collection (#683): `{ $page: { page, pageSize, equals, contains } }`
// keeps the rows whose `equals` fields hold exactly those strings and, with
// `contains: { fields, q }`, one of whose fields, as text in lower case,
// contains `q` (given in lower case): the admin lists' own search (queryRecords
// in lib/admin-records.mjs). Of those it loads only the page asked for, in the
// collection's order, or the last page when the page asked for is past it.
// `listedPage(state, key)` then says which page that is, of how many, and how
// many rows matched. PostgreSQL counts and pages in the database (pageRows in
// lib/postgres-store.mjs). A paged collection is loaded by that one step only.
const PAGE_FIELD = /^[A-Za-z][A-Za-z0-9]{0,40}$/;
export function pageSpec({ page = 1, pageSize = 25, equals = {}, contains } = {}) {
  if (![page, pageSize].every((n) => Number.isSafeInteger(n) && n >= 1)) throw Error("A page needs a whole page number and size");
  for (const field of [...Object.keys(equals), ...(contains?.fields || [])]) if (!PAGE_FIELD.test(field)) throw Error(`Invalid page field ${field}`);
  return { page, pageSize, equals: Object.fromEntries(Object.entries(equals).map(([field, value]) => [field, String(value)])),
    ...(contains?.q ? { contains: { fields: [...contains.fields], q: String(contains.q) } } : {}) };
}
// The lists' search: one of the values, as text in lower case, contains `q`.
export const containsText = (values, q) => values.some((value) => value != null && String(value).toLowerCase().includes(q));
export const pageMatches = (row, spec) => Object.entries(spec.equals).every(([field, value]) => row?.[field] === value)
  && (!spec.contains || containsText(spec.contains.fields.map((field) => row?.[field]), spec.contains.q));
// Which page a list shows of `total` matching rows: the one asked for, or the last.
export function pageMeta(spec, total) {
  const pages = Math.max(1, Math.ceil(total / spec.pageSize));
  return { spec, total, page: Math.min(spec.page, pages), pages };
}
function pageOf(rows, spec) {
  const matched = rows.filter((row) => pageMatches(row, spec)), meta = pageMeta(spec, matched.length);
  return { meta, rows: matched.slice((meta.page - 1) * spec.pageSize, meta.page * spec.pageSize) };
}
// Where a state keeps what its paged collections hold: a property no copy,
// spread or comparison of the state sees.
const LISTED = Symbol.for("ndahi.store.listed");
export function listPage(state, key, meta) {
  if (!Object.hasOwn(state, LISTED)) Object.defineProperty(state, LISTED, { value: {}, configurable: true });
  state[LISTED][key] = meta;
}
export const listedPage = (state, key) => (state !== null && typeof state === "object" && Object.hasOwn(state, LISTED) && state[LISTED][key]) || null;
// A paged collection holds one page: no other step may add rows to it, nor page one already loaded.
export function checkPaged(paged, loaded, key, filter) {
  if (filter?.$page ? loaded.has(key) : paged.has(key)) throw Error(`${key} is paged: load it in one step only`);
}

// PostgreSQL's `payload->>'field' = ANY(values)` for one row.
function matches(row, field, wanted) {
  // `a.b` is the field `b` of the object `a` (PostgreSQL's payload #>> '{a,b}').
  const value = field.split(".").reduce((at, part) => (at !== null && typeof at === "object" && !Array.isArray(at) ? at[part] : undefined), row);
  if (value === undefined || value === null) return false;
  return wanted.has(typeof value === "object" ? JSON.stringify(value) : String(value));
}

// Rows a later step added to a collection go where the collection has them,
// as PostgreSQL's read orders them: code that takes the first match must find
// the same row whichever step loaded it.
function inOrder(rows, all) {
  const place = new Map((all || []).map((row, index) => [row, index]));
  return rows.sort((a, b) => place.get(a) - place.get(b));
}

// `steps` as for the PostgreSQL store's targeted read, applied to `full`.
// Rows keep the collection's order; a row an earlier step loaded is not
// loaded again. `collections` and `settings` are every state key of each kind.
export function selectSteps(full, steps, { blank, collections, settings }) {
  const state = blank(), loadedCollections = new Set(), loadedSettings = new Set(), seen = new Map(), listed = new Map();
  for (const key of [...collections, ...settings]) delete state[key];
  for (const step of [].concat(steps || [])) {
    const spec = typeof step === "function" ? step(state) : step;
    if (!spec) continue;
    for (const [key, filter] of Object.entries(spec.rows || {})) {
      if (!collections.includes(key)) throw Error(`Unknown collection ${key}`);
      checkPaged(listed, loadedCollections, key, filter);
      if (!loadedCollections.has(key)) {
        loadedCollections.add(key);
        state[key] = [];
        seen.set(key, new Set());
      }
      let rows = Array.isArray(full[key]) ? full[key] : [];
      if (filter?.$page) {
        const one = pageOf(rows, pageSpec(filter.$page));
        rows = one.rows;
        listed.set(key, one.meta);
      } else if (filter?.$match) rows = rows.filter((row) => predicate(filter.$match).test(row, full, filter.at));
      else if (filter !== true) {
        const [[field, values]] = Object.entries(filter);
        const wanted = new Set((values || []).filter((v) => v !== undefined && v !== null && v !== "").map(String));
        rows = rows.filter((row) => matches(row, field, wanted));
      }
      const held = state[key].length;
      for (const row of rows) {
        if (seen.get(key).has(row)) continue;
        seen.get(key).add(row);
        state[key].push(row);
      }
      if (held && state[key].length > held) inOrder(state[key], full[key]);
    }
    for (const key of spec.settings || []) {
      if (!settings.includes(key) || loadedSettings.has(key)) continue;
      loadedSettings.add(key);
      if (full[key] !== undefined) state[key] = full[key];
    }
  }
  const result = guardUnloaded(structuredClone(state),
    [...collections.filter((key) => !loadedCollections.has(key)), ...settings.filter((key) => !loadedSettings.has(key))]);
  for (const [key, meta] of listed) listPage(result, key, meta);
  return result;
}

// A targeted transaction on the in-memory store (#283 step 3), with the same
// rules as PostgreSQL's (planChanges): the callback gets the selected rows,
// which are the working copy's own objects; anything it did not load raises
// `partial(reason)` when read; and `merge()` writes its changes back into the
// working copy, or raises `partial` when it cannot (a filtered collection
// gained a row, or something unloaded was written), so the store reruns the
// callback on the whole state.
export function targetedView(working, steps, { blank, collections, settings }, partial) {
  const state = blank(), loaded = new Map(), loadedSettings = new Set(), paged = new Set();
  for (const key of [...collections, ...settings]) delete state[key];
  for (const step of [].concat(steps || [])) {
    const spec = typeof step === "function" ? step(state) : step;
    if (!spec) continue;
    for (const [key, filter] of Object.entries(spec.rows || {})) {
      if (!collections.includes(key)) throw Error(`Unknown collection ${key}`);
      checkPaged(paged, loaded, key, filter);
      if (!loaded.has(key)) {
        loaded.set(key, { rows: [], filtered: false });
        state[key] = [];
      }
      const entry = loaded.get(key);
      let rows = Array.isArray(working[key]) ? working[key] : [];
      if (filter !== true) entry.filtered = true;
      if (filter?.$page) {
        const one = pageOf(rows, pageSpec(filter.$page));
        rows = one.rows;
        paged.add(key);
        listPage(state, key, one.meta);
      } else if (filter?.$match) rows = rows.filter((row) => predicate(filter.$match).test(row, working, filter.at));
      else if (filter !== true) {
        const [[field, values]] = Object.entries(filter);
        const wanted = new Set((values || []).filter((v) => v !== undefined && v !== null && v !== "").map(String));
        rows = rows.filter((row) => matches(row, field, wanted));
      }
      const held = state[key].length;
      for (const row of rows) {
        if (entry.rows.includes(row)) continue;
        entry.rows.push(row);
        state[key].push(row);
      }
      if (held && state[key].length > held) inOrder(state[key], working[key]);
    }
    for (const key of spec.settings || []) {
      if (!settings.includes(key) || loadedSettings.has(key)) continue;
      loadedSettings.add(key);
      if (working[key] !== undefined) state[key] = working[key];
    }
  }
  const unloaded = [...collections.filter((key) => !loaded.has(key)), ...settings.filter((key) => !loadedSettings.has(key))];
  let unloadedRead;
  guardUnloaded(state, unloaded, (key) => { unloadedRead ??= key; return partial(`${key} was not loaded`); });
  function merge() {
    // Read although not loaded, even if the callback caught the error.
    if (unloadedRead) throw partial(`${unloadedRead} was not loaded`);
    for (const key of unloaded) {
      if (!isLoaded(state, key)) continue;
      // Written although never loaded: only an empty collection is no change.
      if (collections.includes(key) && Array.isArray(state[key]) && !state[key].length) continue;
      throw partial(`${key} was not loaded`);
    }
    for (const [key, { rows, filtered }] of loaded) {
      const now = Array.isArray(state[key]) ? state[key] : [];
      if (!filtered) { working[key] = now; continue; }
      // A filtered collection keeps its other rows and every row's place. A
      // new object with a loaded row's id replaces that row; any other new
      // row would need a place among rows that weren't loaded.
      const before = new Set(rows), byId = new Map(rows.filter((row) => row?.id != null).map((row) => [String(row.id), row]));
      const kept = new Set(), replaced = new Map(), added = [];
      for (const row of now) {
        if (before.has(row)) { kept.add(row); continue; }
        const old = row?.id != null && byId.get(String(row.id));
        if (old && !replaced.has(old)) { replaced.set(old, row); continue; }
        if (!appendableCollections.has(key) && !prependableCollections.has(key)) throw partial(`${key} gained a row`);
        added.push(row);
      }
      const rest = (working[key] || []).flatMap((row) => !before.has(row) ? [row] : replaced.has(row) ? [replaced.get(row)] : kept.has(row) ? [row] : []);
      // A row added under an id the collection already holds, in a row that was
      // not loaded: the callback would have changed that row had it seen it.
      // PostgreSQL refuses the insert; either way the whole state decides.
      const held = new Set((working[key] || []).filter((row) => !before.has(row) && row?.id != null).map((row) => String(row.id)));
      const again = added.find((row) => row?.id != null && held.has(String(row.id)));
      if (again) throw partial(`${key} already holds ${again.id}`);
      // New log entries go first, newest first as the callback left them; anything else goes last.
      working[key] = prependableCollections.has(key) ? [...added, ...rest] : [...rest, ...added];
    }
    for (const key of loadedSettings) {
      if (state[key] === undefined) delete working[key];
      else working[key] = state[key];
    }
  }
  return { state, merge, unloadedRead: () => unloadedRead };
}

// `snapshot({ only, settings })`: whole collections, and settings only when named.
export function selectOnly(full, { only, settings: wanted = [] } = {}, shape) {
  if (!only) return structuredClone(full);
  return selectSteps(full, [{ rows: Object.fromEntries(only.map((key) => [key, true])), settings: wanted }], shape);
}

// The same store with every targeted read and load widened to the whole state
// (STORE_TARGETED_READS=false). Transactions with `load` run unscoped, as
// they did before targeted loads.
export function wholeStateStore(store) {
  const whole = Object.create(store);
  whole.snapshot = () => store.snapshot();
  whole.load = () => store.snapshot();
  whole.read = () => store.snapshot();
  whole.transaction = (fn, options) => {
    if (!options?.load) return store.transaction(fn, options);
    const { load: _load, ...rest } = options;
    return store.transaction(fn, rest.scope?.length ? rest : undefined);
  };
  return whole;
}

// What two runs of one callback may differ in: what each run makes up (ids,
// tokens, codes, salted hashes) and the time it ran at. Made-up text is told
// by its look, wherever it sits in a string (a token inside a link): a UUID, a
// voucher code, or a long run that reads as random (digits with both cases, or
// a long hex digest). Names and ids that merely differ are differences.
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/;
const random = (run) => (/[0-9]/.test(run) && /[a-z]/.test(run) && /[A-Z]/.test(run)) || (/^[0-9a-f]{32,}$/.test(run) && /[0-9]/.test(run) && /[a-f]/.test(run));
// A salted PIN or backup-code hash: each run salts its own, and its two parts
// do not always read as random (one may hold no digit or no capital). Seen
// once account changes ran on targeted loads (#680).
const SALTED = /(\$argon2(?:id|i|d)\$v=\d+\$m=\d+,t=\d+,p=\d+)\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+/g;
const masked = (text) => text.replace(SALTED, (_, parameters) => `${parameters}<salted>`).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>")
  .replace(/[A-Za-z0-9+/_-]{20,}/g, (run) => (random(run) ? "<random>" : run)).replace(/\bNC-[A-Z0-9]{4}-[A-Z0-9]{4}\b/g, "<code>");
function madeUp(a, b) {
  if (a instanceof Date && b instanceof Date) return Math.abs(a - b) < 60000;
  if (typeof a === "number" && typeof b === "number") return a > 1e11 && b > 1e11 && Math.abs(a - b) < 60000;
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (ISO.test(a) && ISO.test(b)) return Math.abs(Date.parse(a) - Date.parse(b)) < 60000;
  if (/^\d{6}$/.test(a) && /^\d{6}$/.test(b)) return true;
  const shape = masked(a);
  return shape !== a && shape === masked(b);
}
const shown = (value) => { const text = JSON.stringify(value); return text === undefined ? String(value) : text.length > 120 ? `${text.slice(0, 120)}…` : text; };
// The first place two values differ ("path: whole-state value, targeted
// value"), or null when they match.
export function firstDifference(whole, targeted, path = "returned", depth = 0) {
  if (whole === targeted || madeUp(whole, targeted) || typeof whole === "function" || typeof targeted === "function" || depth > 40) return null;
  if (whole === null || targeted === null || typeof whole !== "object" || typeof targeted !== "object" || Array.isArray(whole) !== Array.isArray(targeted)) {
    return whole === undefined && targeted === undefined ? null : `${path}: ${shown(whole)} on the whole state, ${shown(targeted)} on the targeted load`;
  }
  if (Array.isArray(whole) && whole.length !== targeted.length) return `${path}: ${whole.length} items on the whole state, ${targeted.length} on the targeted load`;
  for (const key of new Set([...Object.keys(whole), ...Object.keys(targeted)])) {
    const difference = firstDifference(whole[key], targeted[key], `${path}.${key}`, depth + 1);
    if (difference) return difference;
  }
  return null;
}
// The first place the state a targeted transaction left (`targeted`) differs
// from the one the same callback left on the whole state (`whole`), both
// starting from `base`; null when they match. Used by the in-memory store's
// check that a load gives its callback everything it searches for
// (STORE_VERIFY_TARGETED, lib/api/state.mjs).
//
// Rows are matched by id, and rows each run added by their place among the
// added rows (their ids may be made up). One difference is expected and
// passed over: housekeeping. A request tidies only the rows it loaded, so the
// whole-state run also tidies rows outside the load; `tidied` is `base` after
// that housekeeping alone, and a row the targeted run left as it was and the
// whole-state run left as housekeeping leaves it is not a difference.
export function stateDifference({ whole, targeted, base, tidied = base }) {
  const same = (a, b) => firstDifference(a, b) === null;
  for (const key of new Set([...Object.keys(whole), ...Object.keys(targeted)])) {
    const w = whole[key], t = targeted[key];
    if (!Array.isArray(w) && !Array.isArray(t)) {
      if (!same(w, t) && !(same(w, tidied[key]) && same(t, base[key]))) return firstDifference(w, t, `state.${key}`);
      continue;
    }
    // A collection that is missing is an empty one.
    const rows = (value) => (Array.isArray(value) ? value : []), id = (row) => (row !== null && typeof row === "object" && row.id != null ? String(row.id) : null);
    const index = (value) => new Map(rows(value).filter((row) => id(row) !== null).map((row) => [id(row), row]));
    if ([w, t].some((value) => rows(value).some((row) => id(row) === null))) {
      // Rows without ids have only their place.
      if (!same(rows(w), rows(t)) && !(same(rows(w), rows(tidied[key])) && same(rows(t), rows(base[key])))) return firstDifference(rows(w), rows(t), `state.${key}`);
      continue;
    }
    const before = index(base[key]), tidy = index(tidied[key]), inWhole = index(w), inTargeted = index(t);
    for (const rowId of new Set([...inWhole.keys(), ...inTargeted.keys(), ...before.keys()])) {
      if (!before.has(rowId)) continue;
      const a = inWhole.get(rowId), b = inTargeted.get(rowId);
      if (same(a, b) || (same(a, tidy.get(rowId)) && same(b, before.get(rowId)))) continue;
      return firstDifference(a, b, `state.${key}[${rowId}]`);
    }
    // Rows either run added. Those housekeeping alone adds (a command to
    // disconnect a bundle that expired outside the load) are expected on the
    // whole state only; one both runs added is compared like any other row.
    const tidyAdded = new Set([...tidy.keys()].filter((rowId) => !before.has(rowId)));
    for (const rowId of tidyAdded) {
      if (!inWhole.has(rowId) || !inTargeted.has(rowId)) continue;
      const difference = firstDifference(inWhole.get(rowId), inTargeted.get(rowId), `state.${key}[${rowId}]`);
      if (difference) return difference;
    }
    const added = (value, other) => rows(value).filter((row) => !before.has(id(row)) && !(tidyAdded.has(id(row)) && (other.has(id(row)) || same(row, tidy.get(id(row))))));
    const difference = firstDifference(added(w, inTargeted), added(t, inWhole), `state.${key} (rows added)`);
    if (difference) return difference;
  }
  return null;
}

// A targeted read where the store supports one; a store without `read` (a
// test double) answers with its snapshot.
export const readRows = (store, steps) => (store.read ? store.read(steps) : store.snapshot());
