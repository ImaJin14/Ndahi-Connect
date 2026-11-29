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
export const appendableCollections = Object.freeze(new Set(["routerCommands", "insightCounters", "notificationStates", "pointsLedger", "rateLimitEvents",
  "customers", "sessions", "dashboardSessions", "securityAlerts"]));

// Named row filters a targeted read can use instead of `{ field: [values] }`:
// `{ $match: name }`. Each has the SQL PostgreSQL runs on the row's `payload`
// and the same test in JavaScript (for the in-memory store); test/
// store-predicates-postgres.test.mjs checks they agree. A filter selects a
// superset of what its worker wants: the worker still applies its own exact
// conditions (times, attempts), which depend on its clock.
const unsettled = (path) => `COALESCE(payload #>> '{${path}}', '') NOT IN ('sent', 'cancelled')`;
const isObject = (path) => `jsonb_typeof(payload #> '{${path}}') = 'object'`;
const open = (row) => Boolean(row) && typeof row === "object" && !["sent", "cancelled"].includes(row.status);
export const predicates = Object.freeze({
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
  customerEmailDue: {
    sql: `(${isObject("pendingEmail,delivery")} AND ${unsettled("pendingEmail,delivery,status")})
      OR (${isObject("welcomeEmail")} AND ${unsettled("welcomeEmail,status")})`,
    test: (c) => open(c?.pendingEmail?.delivery) || open(c?.welcomeEmail),
  },
  // Bundles with a voucher or activation email still to send (transactional-email.mjs).
  voucherEmailDue: {
    sql: `(COALESCE(payload->>'paymentId', '') <> '' AND COALESCE(payload->>'emailStatus', '') <> 'sent'
        AND ${unsettled("emailDelivery,status")})
      OR (${isObject("activationEmail")} AND ${unsettled("activationEmail,status")})`,
    test: (v) => (Boolean(v?.paymentId) && v?.emailStatus !== "sent" && !["sent", "cancelled"].includes(v?.emailDelivery?.status)) ||
      open(v?.activationEmail),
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
  // Security alert emails not yet settled (security-alerts.mjs).
  securityAlertOpen: {
    sql: `COALESCE(payload->>'status', '') NOT IN ('sent', 'cancelled', 'skipped')`,
    test: (a) => !["sent", "cancelled", "skipped"].includes(a?.status),
  },
});
export function predicate(name) {
  if (!Object.hasOwn(predicates, name)) throw Error(`Unknown row filter ${name}`);
  return predicates[name];
}

// PostgreSQL's `payload->>'field' = ANY(values)` for one row.
function matches(row, field, wanted) {
  const value = field === "id" ? row?.id : row?.[field];
  if (value === undefined || value === null) return false;
  return wanted.has(typeof value === "object" ? JSON.stringify(value) : String(value));
}

// `steps` as for the PostgreSQL store's targeted read, applied to `full`.
// Rows keep their order within each step; a row an earlier step loaded is
// not loaded again. `collections` and `settings` are every state key of each kind.
export function selectSteps(full, steps, { blank, collections, settings }) {
  const state = blank(), loadedCollections = new Set(), loadedSettings = new Set(), seen = new Map();
  for (const key of [...collections, ...settings]) delete state[key];
  for (const step of [].concat(steps || [])) {
    const spec = typeof step === "function" ? step(state) : step;
    if (!spec) continue;
    for (const [key, filter] of Object.entries(spec.rows || {})) {
      if (!collections.includes(key)) throw Error(`Unknown collection ${key}`);
      if (!loadedCollections.has(key)) {
        loadedCollections.add(key);
        state[key] = [];
        seen.set(key, new Set());
      }
      let rows = Array.isArray(full[key]) ? full[key] : [];
      if (filter?.$match) rows = rows.filter((row) => predicate(filter.$match).test(row));
      else if (filter !== true) {
        const [[field, values]] = Object.entries(filter);
        const wanted = new Set((values || []).filter((v) => v !== undefined && v !== null && v !== "").map(String));
        rows = rows.filter((row) => matches(row, field, wanted));
      }
      for (const row of rows) {
        if (seen.get(key).has(row)) continue;
        seen.get(key).add(row);
        state[key].push(row);
      }
    }
    for (const key of spec.settings || []) {
      if (!settings.includes(key) || loadedSettings.has(key)) continue;
      loadedSettings.add(key);
      if (full[key] !== undefined) state[key] = full[key];
    }
  }
  return guardUnloaded(structuredClone(state),
    [...collections.filter((key) => !loadedCollections.has(key)), ...settings.filter((key) => !loadedSettings.has(key))]);
}

// A targeted transaction on the in-memory store (#283 step 3), with the same
// rules as PostgreSQL's (planChanges): the callback gets the selected rows,
// which are the working copy's own objects; anything it did not load raises
// `partial(reason)` when read; and `merge()` writes its changes back into the
// working copy, or raises `partial` when it cannot (a filtered collection
// gained a row, or something unloaded was written), so the store reruns the
// callback on the whole state.
export function targetedView(working, steps, { blank, collections, settings }, partial) {
  const state = blank(), loaded = new Map(), loadedSettings = new Set();
  for (const key of [...collections, ...settings]) delete state[key];
  for (const step of [].concat(steps || [])) {
    const spec = typeof step === "function" ? step(state) : step;
    if (!spec) continue;
    for (const [key, filter] of Object.entries(spec.rows || {})) {
      if (!collections.includes(key)) throw Error(`Unknown collection ${key}`);
      if (!loaded.has(key)) {
        loaded.set(key, { rows: [], filtered: false });
        state[key] = [];
      }
      const entry = loaded.get(key);
      let rows = Array.isArray(working[key]) ? working[key] : [];
      if (filter !== true) entry.filtered = true;
      if (filter?.$match) rows = rows.filter((row) => predicate(filter.$match).test(row));
      else if (filter !== true) {
        const [[field, values]] = Object.entries(filter);
        const wanted = new Set((values || []).filter((v) => v !== undefined && v !== null && v !== "").map(String));
        rows = rows.filter((row) => matches(row, field, wanted));
      }
      for (const row of rows) {
        if (entry.rows.includes(row)) continue;
        entry.rows.push(row);
        state[key].push(row);
      }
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
      const kept = new Set(), replaced = new Map(), appended = [];
      for (const row of now) {
        if (before.has(row)) { kept.add(row); continue; }
        const old = row?.id != null && byId.get(String(row.id));
        if (old && !replaced.has(old)) { replaced.set(old, row); continue; }
        if (!appendableCollections.has(key)) throw partial(`${key} gained a row`);
        appended.push(row);
      }
      working[key] = [...(working[key] || []).flatMap((row) => !before.has(row) ? [row] : replaced.has(row) ? [replaced.get(row)] : kept.has(row) ? [row] : []), ...appended];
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

// A targeted read where the store supports one; a store without `read` (a
// test double) answers with its snapshot.
export const readRows = (store, steps) => (store.read ? store.read(steps) : store.snapshot());
