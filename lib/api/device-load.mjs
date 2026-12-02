// What a device action reads (#681, part of #617): connecting, approving,
// disconnecting, forgetting and replacing a device, and the router commands
// that carry them out.
//
// Every one of them works on one account: its bundles, its saved devices, its
// connection requests and the router commands for those. `find` says how the
// account is found (a sign-in session, a number, a connection request, a
// bundle's code); the steps after it load that account's rows. New log
// The security log is held whole: it is capped at 500 entries, and the routes
// that verify the owner count failed attempts in it by account and by address.
// Other new log
// entries, rate-limit records and router commands are placed without the rest
// of their collections (lib/store-selection.mjs); a router command whose id is
// already held by a row that was not loaded reruns on the whole state.
import { isLoaded } from "../store-selection.mjs";
import { normalizeCameroonPhone } from "../../shared-app/cameroon-phone.js";

const OWN = Object.freeze(["vouchers", "wifiDeviceGrants", "wifiPairingRequests", "payments", "dashboardSessions", "wifiAppAssociations",
  "customerPasskeyChallenges", "customerAccessChallenges"]);
// The wrong-code limits these routes count.
const LIMITS = Object.freeze(["pairing_code", "voucher_connect"]);
const present = (values) => [...new Set(values.filter((value) => value !== undefined && value !== null && value !== ""))];

// The accounts named by what was found: a session's, a request's, a bundle's, a saved device's.
const accounts = (s) => { const held = (key) => (isLoaded(s, key) && Array.isArray(s[key]) ? s[key] : []);
  return { rows: { customers: { id: present(["dashboardSessions", "wifiPairingRequests", "vouchers", "wifiDeviceGrants"].flatMap((key) => held(key).map((row) => row.customerId))) } } }; };

// Locks. A transaction that loads only some rows runs beside other
// transactions unless it names a scope (lib/postgres-store.mjs), so every
// device action takes the lock of the account it works on, found the same
// way as its rows: the key every customer route uses (`customer:<number>`),
// or, for a voucher's holder with no number, one made from its id. `keys`
// adds others (a voucher code being started).
export const deviceLock = (find = {}, { first = [], keys = [] } = {}) => ({
  scopeFrom: [{ rows: find }, ...first, accounts],
  scope: (s) => [...new Set([...keys, ...(isLoaded(s, "customers") ? s.customers : []).map((c) => (c.phone ? `customer:${normalizeCameroonPhone(c.phone)}` : `customer-id:${c.id}`))])],
});

export function deviceLoad(find = {}, { first = [] } = {}) {
  return [
    { rows: { ...find, bundles: true, events: { id: [] }, securityEvents: true, auditLogs: { id: [] }, securityAlerts: { id: [] }, rateLimitEvents: { scope: LIMITS } },
      settings: ["networkSetup", "catalogue", "bundleOverrides"] },
    ...first,
    accounts,
    (s) => { const customerId = s.customers.map((c) => c.id); return { rows: Object.fromEntries(OWN.map((key) => [key, { customerId }])) }; },
    // Their bundles' payments, and the router commands for their bundles' devices.
    (s) => ({ rows: { payments: { id: present(s.vouchers.map((v) => v.paymentId)) }, routerCommands: { "device.voucherId": s.vouchers.map((v) => v.id) } } }),
    // The shared usage read, each bundle's own commands, and the commands their requests and saved devices wait on.
    (s) => ({ rows: { routerCommands: { id: present(["router:sync_usage:global",
      ...s.vouchers.flatMap((v) => [`router:sync_voucher:${v.id}`, `router:disconnect_voucher:${v.id}`, `router:sync_speed:${v.id}`]),
      ...s.wifiPairingRequests.flatMap((p) => [p.commandId, p.disconnectCommandId, `router:connect_wifi_device:${p.id}`]),
      ...s.wifiDeviceGrants.flatMap((g) => [g.revocationCommandId, ...(g.expiries || []).map((e) => e.commandId)])]) } } }),
    (s) => ({ rows: { routerCommands: { customerId: s.customers.map((c) => c.id) } } }),
  ];
}
