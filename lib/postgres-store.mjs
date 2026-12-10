import pg from "pg";
import { inspectHomeDatabase } from "./home-database-readiness.mjs";
import { createHash, randomUUID } from "node:crypto";
import { timedStore } from "./server-timing.mjs";
import { predicate, guardUnloaded, isLoaded, appendableCollections, prependableCollections, pageSpec, pageMeta, containsText, listPage, checkPaged } from "./store-selection.mjs";
const { Pool } = pg;

const collections = [
  ['storeProducts', 'events', 'store_product'],
  ['storeCategories', 'events', 'store_category'],
  ['storeOrders', 'events', 'store_order'],
  ['storeMovements', 'events', 'store_movement'],
  ['storeOperations', 'events', 'store_operation'],
  ['storeKits', 'events', 'store_kit'],
  // Rewards (#526): the append-only points ledger.
  ['pointsLedger', 'events', 'points_ledger'],
  // Referrals (#527): one row per friend who arrived with a code.
  ['referrals', 'events', 'referral'],
  ["customers", "customers"], ["adminUsers", "admin_users"],
  ["bundles", "bundles"], ["payments", "payments"],
  ["vouchers", "vouchers"], ["sessions", "network_sessions"],
  ["dashboardSessions", "dashboard_sessions"],
  ["adminSessions", "admin_sessions"],
  ["adminPasskeyChallenges", "challenges", "admin_passkey"],
  ["customerPasskeyChallenges", "challenges", "customer_passkey"],
  ["customerMfaChallenges", "challenges", "customer_mfa"],
  ["customerAccessChallenges", "challenges", "customer_access"],
  ["wifiPairingRequests", "challenges", "wifi_pairing"],
  ["wifiDeviceGrants", "challenges", "wifi_device_grant"],
  ["wifiAppAssociations", "challenges", "wifi_app_association"],
  ["homeConnections", "events", "home_connection"],
  ["homeChallenges", "challenges", "home_enrollment"],
  ["homeOperations", "events", "home_operation"],
  ["homeUsageObservations", "events", "home_usage"],
  ["notificationStates", "events", "notification_state"],
  ["operationalIncidents", "events", "operational_incident"],
  ["pinResetChallenges", "challenges", "pin_reset"],
  ["adminLoginChallenges", "challenges", "admin_login"],
  ["otpChallenges", "challenges", "otp"],
  ["adminMfaChallenges", "challenges", "admin_mfa"],
  ["securityEvents", "events", "security"],
  ["securityAlerts", "events", "security_alert"],
  ["customerMessages", "events", "customer_message"],
  ["outages", "events", "outage"],
  ["insightCounters", "events", "insight_counter"],
  ["events", "events", "application"],
  ["providerEvents", "events", "provider"],
  ["routerCommands", "events", "router_command"],
  ["networkSetupJobs", "events", "network_setup_job"],
  ["rateLimitEvents", "events", "rate_limit"],
  ["auditLogs", "audit_logs"],
];
// resellerSettings: the one commission rate every reseller uses (#390).
// outageAreas: the site and area names the outage form offers (#385).
// receiptNumbers: each month's last short receipt number (#369).
// rewardsSettings: the points and referral programmes and the redeemable bundles (#526).
// networkUplink: which internet link is in use and since when, written when it switches (#119).
const settings = ["storeSettings", "bundleOverrides", "adminProfile", "zone", "networkSetup", "catalogue", "resellerSettings", "outageAreas", "receiptNumbers", "rewardsSettings", "networkUplink"];
const entityId = (item, kind, index) => String(item.id ?? `${kind}-${index}`);

// Every store transaction takes this lock: exclusively for ordinary transactions,
// shared for scoped ones. Scoped transactions additionally lock their scope keys
// in a separate two-key namespace, so unrelated scopes run concurrently.
export const storeLockId = 731904001;
const scopeLockNamespace = 7319;
const retryableCodes = new Set(["STORE_CONFLICT", "40001", "40P01", "23505"]);

export class StoreConflictError extends Error {
  constructor(table, ids) {
    super(`Concurrent update detected in ${table}`);
    this.code = "STORE_CONFLICT";
    this.table = table;
    this.ids = ids;
  }
}

export async function readNormalizedState(client, initialState) {
  return (await readTracked(client, initialState)).state;
}

// Generated, indexed columns a targeted read filters on. Any other field is
// matched on the payload, still within the table or its kind.
const indexedColumns = {
  customers: { phone: "phone" }, adminUsers: { username: "username" },
  payments: { customerId: "customer_id", providerReference: "provider_reference" },
  vouchers: { customerId: "customer_id", paymentId: "payment_id", code: "code" },
  sessions: { voucherId: "voucher_id" },
  dashboardSessions: { customerId: "customer_id", tokenHash: "token_hash" },
  adminSessions: { userId: "admin_user_id", tokenHash: "token_hash" },
};
const collectionIndex = new Map(collections.map(([key], index) => [key, index]));
function filterColumn(key, table, field) {
  if (field === "id") return "id";
  if (indexedColumns[key]?.[field]) return indexedColumns[key][field];
  if (table === "challenges" && field === "customerId") return "customer_id";
  // A field inside an object, such as a router command's `device.voucherId`.
  const path = field.split(".");
  if (path.length > 3 || path.some((part) => !/^[A-Za-z][A-Za-z0-9]{0,40}$/.test(part))) throw Error(`Invalid filter field ${field}`);
  return path.length > 1 ? `payload #>> '{${path.join(",")}}'` : `payload->>'${field}'`;
}

// A targeted read or transaction found it needs rows it did not load (or would
// write outside them). The store reruns the transaction on the full state.
export class PartialStateError extends Error {
  constructor(reason) {
    super(`Targeted state is incomplete: ${reason}`);
    this.code = "STORE_PARTIAL_STATE";
  }
}

// One query for the selected collections. `filters[key]` is `true` for every row,
// `{ field: [values] }` for the rows whose field matches one of the values, or
// `{ $match: name }` for a named filter (lib/store-selection.mjs).
async function queryRows(client, selected, filters) {
  const parts = [], params = [];
  for (const [[key, table, kind], index] of selected) {
    const where = [], filter = filters?.[key];
    if (kind) { params.push(kind); where.push(`kind = $${params.length}`); }
    if (filter?.$match) {
      // A filter that takes an argument (`at`) gets it as a bound value, never as text in the query.
      const named = predicate(filter.$match);
      if (typeof named.sql === "function") { params.push(String(filter.at ?? "")); where.push(`(${named.sql(`$${params.length}`)})`); }
      else where.push(`(${named.sql})`);
    }
    else if (filter && filter !== true) {
      const [[field, values]] = Object.entries(filter);
      params.push([...new Set((values || []).filter((v) => v !== undefined && v !== null && v !== "").map(String))]);
      where.push(`${filterColumn(key, table, field)} = ANY($${params.length}::text[])`);
    }
    parts.push(`SELECT ${index} AS c, id, ordinal, payload FROM ${table}${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`);
  }
  return parts.length ? (await client.query(`${parts.join(" UNION ALL ")} ORDER BY c, ordinal, id`, params)).rows : [];
}

// One page of a collection (`$page`, lib/store-selection.mjs; #683), counted
// and cut in the database. Without a search it is one statement, so the count
// and the page agree: one scan finds the matching rows' ids, and only the
// page's rows are read whole. `equals` is exact in SQL. A search is not:
// SQL's lower() follows the database's locale, JavaScript's toLowerCase()
// does not (the two differ on a dotted capital I, for one). So SQL keeps a
// superset (text of plain ASCII that contains `q` once A-Z are lowered, which
// lower() under the "C" collation does and nothing more, so exactly what
// JavaScript finds in it; and any other value that could match), JavaScript
// checks those rows' searched fields as the list always has, and only the
// page's rows are read whole. Those two reads are two statements, as a load's
// steps are. Both assume a UTF-8 database (char_length counts characters).
async function pageRows(client, [[, table, kind], index], spec) {
  // PostgreSQL text never holds a NUL (jsonb refuses one), so no stored row
  // equals or contains a value with one; nor can such a value be sent.
  if ([...Object.values(spec.equals), spec.contains?.q ?? ""].some((value) => value.includes("\u0000"))) return { meta: pageMeta(spec, 0), rows: [] };
  const params = [], bind = (value) => { params.push(value); return `$${params.length}`; }, where = [];
  const sameKind = kind ? ` AND r.kind = ${bind(kind)}` : "";
  if (kind) where.push("kind = $1");
  for (const [field, value] of Object.entries(spec.equals)) where.push(`payload->'${field}' = to_jsonb(${bind(value)}::text)`);
  const shape = (rows) => rows.map(({ id, ordinal, payload }) => ({ c: index, id, ordinal, payload }));
  if (!spec.contains) {
    const filter = where.length ? ` WHERE ${where.join(" AND ")}` : "", size = `${bind(spec.pageSize)}::int`, page = `${bind(spec.page)}::int`;
    const { rows } = await client.query(`WITH ids AS MATERIALIZED (SELECT id, ordinal FROM ${table}${filter}),
      matched AS (SELECT count(*)::int AS total FROM ids)
      SELECT matched.total, r.id, r.ordinal, r.payload FROM matched
      LEFT JOIN LATERAL (SELECT ids.id FROM ids ORDER BY ids.ordinal, ids.id
        LIMIT ${size} OFFSET (LEAST(${page}, GREATEST(1, CEIL(matched.total::numeric / ${size})::int)) - 1) * ${size}) cut ON true
      LEFT JOIN ${table} r ON r.id = cut.id${sameKind} ORDER BY r.ordinal, r.id`, params);
    return { meta: pageMeta(spec, rows[0].total), rows: shape(rows.filter((row) => row.id !== null)) };
  }
  const { fields, q } = spec.contains, text = bind(q);
  where.push(`(${fields.map((field) => `CASE jsonb_typeof(payload->'${field}')
    WHEN 'string' THEN octet_length(payload->>'${field}') <> char_length(payload->>'${field}')
      OR strpos(lower((payload->>'${field}') COLLATE "C"), ${text}) > 0
    WHEN 'null' THEN false ELSE payload ? '${field}' END`).join(" OR ")})`);
  const { rows: candidates } = await client.query(`SELECT id, ${fields.map((field, i) => `payload->'${field}' AS f${i}`).join(", ")}
    FROM ${table} WHERE ${where.join(" AND ")} ORDER BY ordinal, id`, params);
  const matched = candidates.filter((row) => containsText(fields.map((_, i) => row[`f${i}`]), q)), meta = pageMeta(spec, matched.length);
  const ids = matched.slice((meta.page - 1) * spec.pageSize, meta.page * spec.pageSize).map((row) => row.id);
  if (!ids.length) return { meta, rows: [] };
  const { rows } = await client.query(`SELECT id, ordinal, payload FROM ${table} WHERE id = ANY($1::text[])${kind ? " AND kind = $2" : ""} ORDER BY ordinal, id`,
    kind ? [ids, kind] : [ids]);
  return { meta, rows: shape(rows) };
}

// Reads the requested collections in one round trip and remembers each row's
// database id, ordinal and serialized payload so only changes are written back.
// Untracked reads (snapshots) skip that bookkeeping.
async function readTracked(client, initialState, only, { track = true, settings: wanted = [] } = {}) {
  const state = initialState(), tracked = new Map(), selected = collections
    .map((entry, index) => [entry, index])
    .filter(([[key]]) => !only || only.includes(key));
  const rows = await queryRows(client, selected);
  for (const [[key]] of selected) {
    state[key] = [];
    if (track) tracked.set(key, { rows: new Map(), identities: new WeakMap(), primitives: [] });
  }
  for (const { c, id, ordinal, payload } of rows) {
    const [key] = collections[c];
    state[key].push(payload);
    if (!track) continue;
    const entry = tracked.get(key);
    entry.rows.set(id, { ordinal, json: JSON.stringify(payload) });
    if (payload !== null && typeof payload === "object") entry.identities.set(payload, id);
    else entry.primitives.push({ id, json: JSON.stringify(payload) });
  }
  const settingRows = new Map();
  // With `only`, settings are read only when named (`settings`).
  if (only && wanted.length) {
    const { rows: values } = await client.query("SELECT key, value FROM app_settings WHERE key = ANY($1::text[])", [wanted.filter((key) => settings.includes(key))]);
    for (const { key, value } of values) state[key] = value;
  }
  if (!only) {
    const { rows: values } = await client.query("SELECT key, value FROM app_settings");
    for (const { key, value } of values) {
      if (!settings.includes(key)) continue;
      state[key] = value;
      if (track) settingRows.set(key, JSON.stringify(value));
    }
  }
  return { state, tracked, settingRows };
}

// Targeted load: steps run in order inside one database transaction. A step is
// `{ rows: { collection: true | { field: [values] } }, settings: [keys] }`, or a
// function of the state loaded so far returning one (or nothing). Collections that
// are not loaded stay empty and must stay empty; see planChanges.
async function readSteps(client, initialState, steps, { track = true, onUnloaded } = {}) {
  const state = initialState(), tracked = new Map(), settingRows = new Map(), seen = new Map(), placed = new Map(),
    loaded = { collections: new Set(), settings: new Set() }, paged = new Set();
  for (const step of [].concat(steps || [])) {
    const spec = typeof step === "function" ? step(state) : step;
    if (!spec) continue;
    const filters = spec.rows || {}, selected = Object.keys(filters).map((key) => {
      if (!collectionIndex.has(key)) throw Error(`Unknown collection ${key}`);
      return [collections[collectionIndex.get(key)], collectionIndex.get(key)];
    });
    for (const [[key]] of selected) {
      checkPaged(paged, loaded.collections, key, filters[key]);
      if (!loaded.collections.has(key)) {
        loaded.collections.add(key);
        state[key] = [];
        seen.set(key, new Set());
        placed.set(key, []);
        if (track) tracked.set(key, { rows: new Map(), identities: new WeakMap(), primitives: [], filtered: false });
      }
      // A filtered collection holds only some rows: see planChanges.
      if (track && filters[key] !== true) tracked.get(key).filtered = true;
    }
    // Collections that already held rows and gain more in this step.
    const merged = new Set(), rows = await queryRows(client, selected.filter(([[key]]) => !filters[key]?.$page), filters);
    for (const entry of selected.filter(([[key]]) => filters[key]?.$page)) {
      const key = entry[0][0], one = await pageRows(client, entry, pageSpec(filters[key].$page));
      rows.push(...one.rows);
      paged.add(key);
      listPage(state, key, one.meta);
    }
    for (const { c, id, ordinal, payload } of rows) {
      const [key] = collections[c];
      // A later step may select a row an earlier step already loaded.
      if (seen.get(key).has(id)) continue;
      seen.get(key).add(id);
      if (placed.get(key).length && placed.get(key).at(-1).ordinal >= ordinal) merged.add(key);
      placed.get(key).push({ id, ordinal, payload });
      state[key].push(payload);
      if (!track) continue;
      const entry = tracked.get(key);
      entry.rows.set(id, { ordinal, json: JSON.stringify(payload) });
      if (payload !== null && typeof payload === "object") entry.identities.set(payload, id);
      else entry.primitives.push({ id, json: JSON.stringify(payload) });
    }
    // Rows keep the collection's own order whichever step loaded them, as in
    // the whole state: code that takes the first match must find the same row.
    for (const key of merged) {
      state[key] = placed.get(key).sort((a, b) => a.ordinal - b.ordinal || byId(a, b)).map((row) => row.payload);
    }
    const keys = (spec.settings || []).filter((key) => settings.includes(key) && !loaded.settings.has(key));
    if (keys.length) {
      const { rows: values } = await client.query("SELECT key, value FROM app_settings WHERE key = ANY($1::text[])", [keys]);
      for (const { key, value } of values) {
        state[key] = value;
        if (track) settingRows.set(key, JSON.stringify(value));
      }
      for (const key of keys) loaded.settings.add(key);
    }
  }
  // In a transaction, reading anything not loaded reruns it on the whole
  // state (#283 step 3): an unloaded collection would otherwise read as empty.
  if (track) guardUnloaded(state, [...collections.map(([key]) => key).filter((key) => !loaded.collections.has(key)),
    ...settings.filter((key) => !loaded.settings.has(key))], (key) => { onUnloaded?.(key); return new PartialStateError(`${key} was not loaded`); });
  return { state, tracked, settingRows, loaded };
}

// Items keep their database id when they carry an id, are the same object that
// was read, or (for primitive payloads) match an unclaimed stored value.
function identify(items, entry, kind) {
  const seen = new Set(), unclaimed = [...entry.primitives];
  return items.map((item) => {
    let id;
    if (item !== null && typeof item === "object") {
      id = item.id != null ? String(item.id) : entry.identities.get(item) ?? `${kind}-${randomUUID()}`;
    } else {
      const json = JSON.stringify(item), index = unclaimed.findIndex((row) => row.json === json);
      id = index >= 0 ? unclaimed.splice(index, 1)[0].id : `${kind}-${randomUUID()}`;
    }
    if (seen.has(id)) throw new Error(`Duplicate ${kind} id ${id}`);
    seen.add(id);
    return { id, json: JSON.stringify(item), previous: entry.rows.get(id) };
  });
}

// Preserve existing ordinals and place new rows around them. Prepends take
// ordinals below the first retained row and appends above the last one, so the
// common unshift/push/slice patterns never rewrite unrelated rows.
function assignOrdinals(items) {
  const retained = items.flatMap((item, index) => (item.previous ? [index] : []));
  const renumber = () => items.forEach((item, index) => { item.ordinal = index; });
  if (!retained.length) return renumber();
  for (let i = 1; i < retained.length; i++) {
    if (items[retained[i]].previous.ordinal < items[retained[i - 1]].previous.ordinal) return renumber();
  }
  for (const index of retained) items[index].ordinal = items[index].previous.ordinal;
  const first = retained[0], last = retained.at(-1);
  for (let index = 0; index < first; index++) items[index].ordinal = items[first].ordinal - (first - index);
  for (let index = last + 1; index < items.length; index++) items[index].ordinal = items[last].ordinal + (index - last);
  for (let r = 0; r < retained.length - 1; r++) {
    const low = retained[r], high = retained[r + 1];
    if (high - low === 1) continue;
    const start = items[low].ordinal, room = items[high].ordinal - start - 1;
    if (room < high - low - 1) return renumber();
    for (let index = low + 1; index < high; index++) items[index].ordinal = start + (index - low);
  }
}

// `partial` describes a targeted load ({ loaded, initial }). Its unloaded
// collections and settings must be unchanged, a filtered collection cannot gain
// rows (their place among unloaded rows is unknown) and keeps every row's
// position. Anything else raises PartialStateError so the store reruns on the
// full state instead of losing or misplacing a write.
export function planChanges(tracked, settingRows, state, partial) {
  const plan = [];
  for (const [key, table, kind] of collections) {
    const entry = tracked.get(key);
    if (!entry) {
      // Still guarded means untouched; written although never loaded, only an
      // empty collection is no change.
      if (partial && isLoaded(state, key) && Array.isArray(state[key]) && state[key].length) throw new PartialStateError(`${key} was not loaded`);
      continue;
    }
    const items = identify(Array.isArray(state[key]) ? state[key] : [], entry, kind || key);
    // New rows of an appendable collection go after every row, and new entries
    // of a log before every row (applyChanges numbers them); anywhere else
    // their place among unloaded rows is unknown.
    const placed = appendableCollections.has(key) ? "append" : prependableCollections.has(key) ? "prepend" : null;
    if (entry.filtered) {
      if (items.some(({ previous }) => !previous) && !placed) throw new PartialStateError(`${key} gained a row`);
      for (const item of items) item.ordinal = item.previous ? item.previous.ordinal : null;
    } else assignOrdinals(items);
    const present = new Set(items.map(({ id }) => id));
    const deletes = [...entry.rows].filter(([id]) => !present.has(id))
      .map(([id, row]) => ({ id, prev: JSON.parse(row.json) }));
    const updates = items.filter(({ previous, json, ordinal }) =>
      previous && (previous.json !== json || previous.ordinal !== ordinal))
      .map(({ id, previous, json, ordinal }) => ({ id, ordinal, prev: JSON.parse(previous.json), next: JSON.parse(json) }));
    const inserts = items.filter(({ previous }) => !previous)
      .map(({ id, json, ordinal }) => ({ id, ordinal, next: JSON.parse(json), ...(ordinal === null ? { [placed]: true } : {}) }));
    if (deletes.length || updates.length || inserts.length) plan.push({ table, kind, deletes, updates, inserts });
  }
  const settingChanges = [];
  if (settingRows) {
    for (const key of settings) {
      if (partial && !partial.loaded.settings.has(key)) {
        if (isLoaded(state, key) && JSON.stringify(state[key] ?? null) !== JSON.stringify(partial.initial[key] ?? null)) throw new PartialStateError(`setting ${key} was not loaded`);
        continue;
      }
      const json = JSON.stringify(state[key] ?? null), previous = settingRows.get(key);
      // A loaded setting without a row reads as its default; writing that default back is no change.
      if (partial && previous === undefined && json === JSON.stringify(partial.initial[key] ?? null)) continue;
      if (previous !== json) settingChanges.push({ key, prev: previous, next: json });
    }
  }
  return { plan, settingChanges };
}

const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// Every write is guarded by the payload that was read. A row changed or created
// by another transaction raises StoreConflictError instead of being overwritten.
async function applyChanges(client, { plan, settingChanges }) {
  const scope = (kind, offset) => (kind ? ` AND t.kind = $${offset}` : "");
  const args = (rows, kind) => [JSON.stringify(rows.sort(byId)), ...(kind ? [kind] : [])];
  async function deleteRows(changes) {
    for (const { table, kind, deletes } of changes) {
      if (!deletes.length) continue;
      const { rows } = await client.query(
        `DELETE FROM ${table} t USING jsonb_to_recordset($1::jsonb) AS d(id text, prev jsonb)
         WHERE t.id = d.id AND t.payload = d.prev${scope(kind, 2)} RETURNING t.id`,
        args(deletes, kind),
      );
      if (rows.length === deletes.length) continue;
      // A row that is already gone is the intended outcome; a changed row is a conflict.
      const removed = new Set(rows.map(({ id }) => id)),
        missing = deletes.filter(({ id }) => !removed.has(id)).map(({ id }) => id),
        { rows: remaining } = await client.query(
          `SELECT id FROM ${table} t WHERE t.id = ANY($1::text[])${scope(kind, 2)}`,
          [missing, ...(kind ? [kind] : [])],
        );
      if (remaining.length) throw new StoreConflictError(table, remaining.map(({ id }) => id));
    }
  }
  async function updateRows(changes) {
    for (const { table, kind, updates } of changes) {
      if (!updates.length) continue;
      const { rows } = await client.query(
        `UPDATE ${table} t SET payload = u.next, ordinal = u.ordinal
         FROM jsonb_to_recordset($1::jsonb) AS u(id text, ordinal integer, prev jsonb, next jsonb)
         WHERE t.id = u.id AND t.payload = u.prev${scope(kind, 2)} RETURNING t.id`,
        args(updates, kind),
      );
      if (rows.length !== updates.length) {
        const done = new Set(rows.map(({ id }) => id));
        throw new StoreConflictError(table, updates.filter(({ id }) => !done.has(id)).map(({ id }) => id));
      }
    }
  }
  // ON DELETE RESTRICT is immediate even for a deferrable foreign key. Move
  // retained purchases/vouchers to their existing canonical customer before
  // retiring duplicate rows. Delete duplicates before normalizing the retained
  // phone, which may occupy a duplicate's unique value. All steps still share
  // the same transaction and optimistic payload guards.
  const customers = plan.filter(change => change.table === "customers"),
    dependents = plan.filter(change => change.table !== "customers");
  await deleteRows(dependents);
  await updateRows(dependents);
  await deleteRows(customers);
  await updateRows(customers);
  for (const { table, kind, inserts } of plan) {
    if (!inserts.length) continue;
    // Rows added to a partly loaded collection: if one turns out to be there
    // already, the load missed it (see below).
    const placed = new Set(inserts.filter((row) => row.append || row.prepend).map(({ id }) => id));
    // Rows appended to a partly loaded collection follow its last row.
    if (inserts.some((row) => row.append)) {
      const { rows: [{ next }] } = await client.query(
        `SELECT COALESCE(MAX(ordinal), -1) + 1 AS next FROM ${table}${kind ? " WHERE kind = $1" : ""}`, kind ? [kind] : []);
      let ordinal = Number(next);
      for (const row of inserts) if (row.append) { row.ordinal = ordinal++; delete row.append; }
    }
    // Entries added to a partly loaded log go before its first entry, newest first as given.
    if (inserts.some((row) => row.prepend)) {
      const { rows: [{ first }] } = await client.query(
        `SELECT COALESCE(MIN(ordinal), 0) AS first FROM ${table}${kind ? " WHERE kind = $1" : ""}`, kind ? [kind] : []);
      const added = inserts.filter((row) => row.prepend);
      let ordinal = Number(first) - added.length;
      for (const row of added) { row.ordinal = ordinal++; delete row.prepend; }
    }
    const { rows } = await client.query(
      kind
        ? `INSERT INTO ${table} (kind, id, ordinal, payload)
           SELECT $2, i.id, i.ordinal, i.next FROM jsonb_to_recordset($1::jsonb) AS i(id text, ordinal integer, next jsonb)
           ON CONFLICT DO NOTHING RETURNING id`
        : `INSERT INTO ${table} (id, ordinal, payload)
           SELECT i.id, i.ordinal, i.next FROM jsonb_to_recordset($1::jsonb) AS i(id text, ordinal integer, next jsonb)
           ON CONFLICT (id) DO NOTHING RETURNING id`,
      args(inserts, kind),
    );
    if (rows.length !== inserts.length) {
      const done = new Set(rows.map(({ id }) => id)), refused = inserts.filter(({ id }) => !done.has(id)).map(({ id }) => id);
      // A row the callback added because it did not find it among the rows it
      // loaded (a router command queued again under the id of an earlier one):
      // retrying on the same rows would refuse it every time. On the whole
      // state the callback finds the row and changes it instead.
      if (refused.some((id) => placed.has(id))) throw new PartialStateError(`${table} already holds ${refused.find((id) => placed.has(id))}`);
      throw new StoreConflictError(table, refused);
    }
  }
  for (const { key, prev, next } of settingChanges) {
    const { rowCount } = prev === undefined
      ? await client.query(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
         ON CONFLICT (key) DO NOTHING`,
        [key, next],
      )
      : await client.query(
        "UPDATE app_settings SET value = $2::jsonb, updated_at = NOW() WHERE key = $1 AND value = $3::jsonb",
        [key, next, prev],
      );
    if (!rowCount) throw new StoreConflictError("app_settings", [key]);
  }
}

// Full rewrite used by offline migration and rollback tooling only.
export async function replaceNormalizedState(client, state) {
  for (const table of [
    "network_sessions", "dashboard_sessions", "admin_sessions", "challenges",
    "vouchers", "payments", "events", "audit_logs", "bundles", "admin_users",
    "customers",
  ]) await client.query(`DELETE FROM ${table}`);
  for (const [key, table, kind] of collections) {
    const values = Array.isArray(state[key]) ? state[key] : [];
    for (let ordinal = 0; ordinal < values.length; ordinal++) {
      const item = values[ordinal], id = entityId(item, kind || key, ordinal);
      if (kind) {
        await client.query(
          `INSERT INTO ${table} (kind, id, ordinal, payload) VALUES ($1, $2, $3, $4::jsonb)`,
          [kind, id, ordinal, JSON.stringify(item)],
        );
      } else {
        await client.query(
          `INSERT INTO ${table} (id, ordinal, payload) VALUES ($1, $2, $3, $4::jsonb)`,
          [id, ordinal, JSON.stringify(item)],
        );
      }
    }
  }
  for (const key of settings) {
    await client.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [key, JSON.stringify(state[key] ?? null)],
    );
  }
}

const scopeLockKey = (key) => createHash("sha256").update(key).digest().readInt32BE(0);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createPostgresStore(
  { connectionString, initialState, ssl = true, pool: suppliedPool, maxAttempts = 10 },
) {
  const pool = suppliedPool || new Pool({
    connectionString,
    ssl: ssl ? { rejectUnauthorized: true } : false,
    max: 10,
  });
  // Keep readiness independent of busy request/worker connections and write locks.
  const healthPool = suppliedPool || new Pool({
    connectionString,
    ssl: ssl ? { rejectUnauthorized: true } : false,
    max: 1,
    connectionTimeoutMillis: 1500,
    statement_timeout: 1500,
    query_timeout: 2000,
  });
  const stats = { committed: 0, retried: 0, conflicts: 0, targeted: 0, fullFallbacks: 0 };
  // Every call builds its state from fresh rows, so the caller owns it outright:
  // no defensive copy and no change tracking are needed.
  // Store time counts toward the request's Server-Timing `db` (#283).
  const readOnly = (read) => timedStore(async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const state = await read(client);
      await client.query("COMMIT");
      return state;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  });
  // `only` limits the read to the named collections (others stay blank;
  // settings are skipped unless named in `settings`).
  const snapshot = ({ only, settings: wanted } = {}) =>
    readOnly(async (client) => (await readTracked(client, initialState, only, { track: false, settings: wanted })).state);
  // `inside` times the caller's code, which is not store time (Server-Timing, #283).
  async function attempt(fn, scope, scopeFrom, load, inside = (run) => run()) {
    const client = await pool.connect();
    // A read of something not loaded reruns the transaction on the whole
    // state, even if the callback caught the error it raised.
    let unloadedRead;
    try {
      await client.query("BEGIN");
      if (scope === undefined) {
        await client.query("SELECT pg_advisory_xact_lock($1)", [storeLockId]);
      } else {
        await client.query("SELECT pg_advisory_xact_lock_shared($1)", [storeLockId]);
        // `scopeFrom` names whole collections, or gives targeted steps (#283).
        const keys = typeof scope === "function"
          ? await scope((scopeFrom?.some((step) => typeof step !== "string")
            ? await readSteps(client, initialState, scopeFrom, { track: false })
            : await readTracked(client, initialState, scopeFrom, { track: false })).state)
          : scope;
        // Sorted acquisition prevents deadlocks between overlapping scopes.
        const locks = [...new Set((keys || []).filter(Boolean).map(String))].map(scopeLockKey).sort((a, b) => a - b);
        for (const lock of new Set(locks)) {
          await client.query("SELECT pg_advisory_xact_lock($1, $2)", [scopeLockNamespace, lock]);
        }
      }
      const { state, tracked, settingRows, loaded } = load
        ? await readSteps(client, initialState, load, { onUnloaded: (key) => { unloadedRead ??= key; } })
        : await readTracked(client, initialState);
      const result = await inside(() => fn(state));
      if (unloadedRead) throw new PartialStateError(`${unloadedRead} was not loaded`);
      await applyChanges(client, planChanges(tracked, settingRows, state, load ? { loaded, initial: initialState() } : undefined));
      await client.query("COMMIT");
      stats.committed++;
      if (load) stats.targeted++;
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw unloadedRead && error?.code !== "STORE_PARTIAL_STATE" ? new PartialStateError(`${unloadedRead} was not loaded`) : error;
    } finally { client.release(); }
  }
  async function runTransaction(fn, { scope, scopeFrom, load } = {}, inside) {
    if (load && scope === undefined) scope = [];
    for (let tries = 1; ; tries++) {
      try {
        return await attempt(fn, scope, scopeFrom, load, inside);
      } catch (error) {
        if (error.code === "STORE_PARTIAL_STATE" && load) {
          stats.fullFallbacks++;
          load = undefined;
          tries--;
          continue;
        }
        if (error.code === "STORE_CONFLICT") stats.conflicts++;
        if (scope === undefined || tries >= maxAttempts || !retryableCodes.has(error.code)) throw error;
        stats.retried++;
        // Every conflict means another transaction committed, so progress is
        // guaranteed; jittered exponential backoff spreads out hot-row retries.
        await pause(Math.random() * 5 * 2 ** Math.min(tries, 6));
      }
    }
  }
  return {
    load: snapshot,
    snapshot,
    // Read-only targeted read (steps as for a transaction's `load`) from one consistent snapshot.
    read: (steps) => readOnly(async (client) => (await readSteps(client, initialState, steps, { track: false })).state),
    stats,
    // Product photos, beside the state and never read with it: events rows of
    // kind store_photo (no collection loads that kind), named by the SHA-256
    // of their bytes. Storing one again refreshes when it was last uploaded,
    // which retention uses to keep photos for a product not yet saved.
    photos: {
      async put({ id, mime, bytes, data }, at = new Date()) {
        await pool.query(`INSERT INTO events (kind, id, ordinal, payload) VALUES ('store_photo', $1, 0, $2::jsonb)
          ON CONFLICT (kind, id) DO UPDATE SET payload = jsonb_set(events.payload, '{at}', EXCLUDED.payload->'at')`,
        [id, JSON.stringify({ mime, bytes, data, at: at.toISOString() })]);
      },
      async get(id) {
        const { rows } = await pool.query("SELECT payload->>'mime' AS mime, payload->>'data' AS data FROM events WHERE kind = 'store_photo' AND id = $1", [id]);
        return rows[0] || null;
      },
      async info(ids) {
        const { rows } = await pool.query("SELECT id, payload->>'mime' AS mime, (payload->>'bytes')::int AS bytes FROM events WHERE kind = 'store_photo' AND id = ANY($1::text[])", [ids]);
        return rows;
      },
    },
    // Router configuration backups (#120), beside the state like photos:
    // events rows of kind router_backup, sealed, newest first.
    backups: {
      async put(backup) {
        await pool.query("INSERT INTO events (kind, id, ordinal, payload) VALUES ('router_backup', $1, 0, $2::jsonb)", [backup.id, JSON.stringify(backup)]);
      },
      async list() {
        const { rows } = await pool.query("SELECT payload - 'sealed' AS payload FROM events WHERE kind = 'router_backup' ORDER BY payload->>'at' DESC, id DESC");
        return rows.map((row) => row.payload);
      },
      async get(id) {
        const { rows } = await pool.query("SELECT payload FROM events WHERE kind = 'router_backup' AND id = $1", [id]);
        return rows[0]?.payload || null;
      },
      async prune(keep) {
        await pool.query(`DELETE FROM events WHERE kind = 'router_backup' AND id NOT IN
          (SELECT id FROM events WHERE kind = 'router_backup' ORDER BY payload->>'at' DESC, id DESC LIMIT $1)`, [keep]);
      },
    },
    async homeSchemaReadiness() {
      const client = await healthPool.connect();
      try { return await inspectHomeDatabase(client); }
      finally { client.release(); }
    },
    async healthCheck() {
      const tables = [...new Set(collections.map(([, table]) => table)), "app_settings"];
      // Resolve every required relation and check SELECT privileges without reading rows.
      await healthPool.query(tables.map((table) => `SELECT 1 FROM ${table} WHERE false`).join(" UNION ALL "));
    },
    // Without a scope the transaction is serialized against all others. With a
    // scope (keys, or a function deriving keys from the collections in
    // scopeFrom) it runs concurrently with transactions on other scopes and is
    // retried on a write conflict, so its callback must be free of external
    // side effects.
    // With `load` (targeted steps, see readSteps) the callback sees only those
    // rows; it is scoped (default: no keys) and, if it needs or writes anything
    // else, rerun once on the full state. Use it only for callbacks whose reads
    // stay within what they load.
    // Locks, retries and saving count as store time; the callback does not (#283).
    transaction: (fn, options) => timedStore((inside) => runTransaction(fn, options, inside)),
    async close() {
      await pool.end();
      if (healthPool !== pool) await healthPool.end();
    },
  };
}

export const normalizedCollections = Object.freeze(collections.map(
  ([stateKey, table, kind]) => ({ stateKey, table, kind }),
));
// The state keys kept as one app_settings row each.
export const normalizedSettings = Object.freeze([...settings]);
