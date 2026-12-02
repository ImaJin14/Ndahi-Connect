// What a change to a customer's sign-in or contact details reads (#680, part of #617).
//
// These routes share one shape: the signed-in customer, the failure counts
// kept in the security log, their sign-in sessions, and the challenges a
// change ends. A challenge is ended when it belongs to the customer, to one of
// their numbers (the old one and the new one), or to one of their bundles
// (revokeCustomerCredentials, revokeProfileAuthority and the email and number
// changes all filter on those three), so all three are loaded.
// New log entries, alerts and sessions are placed without the rest of their
// collections (lib/store-selection.mjs).
export const CHALLENGE_COLLECTIONS = Object.freeze(["customerPasskeyChallenges", "customerMfaChallenges", "otpChallenges", "pinResetChallenges", "customerAccessChallenges"]);
// The failed and requested attempts each route counts before it acts.
const COUNTED_EVENTS = Object.freeze(["customer.phone_change.failed", "customer.passkey_change.failed", "customer.email_link.failed", "customer.email_link.requested",
  "customer.credential_change.failed", "customer.backup_reset.failed"]);
// A number as it may be stored: the profile's conflict check compares numbers
// with their country prefix removed, so every stored spelling is looked up.
export const phoneSpellings = (number) => (number ? [number, `+237${number}`, `237${number}`, `00237${number}`] : []);
const every = (filter) => Object.fromEntries(CHALLENGE_COLLECTIONS.map((key) => [key, filter]));
const given = (values) => [...new Set(values.filter((value) => value !== undefined && value !== null && value !== ""))];

// The challenges tied to the loaded customers' numbers (and the numbers they
// are changing to), then to their bundles.
export const challengeSteps = (phones = []) => [
  (s) => ({ rows: every({ phone: given([...phones, ...s.customers.flatMap((c) => [c.phone, c.pendingEmail?.profileChange?.phone])]) }) }),
  (s) => ({ rows: every({ voucherId: s.vouchers.map((v) => v.id) }) }),
];

// Locks. A transaction that loads only some rows runs beside other
// transactions unless it names a scope, so each of these takes its account's
// lock (as every targeted customer route does), and the lock of any number it
// moves the account to: a sign-in or a purchase on that number waits for it.
// `base` is sessionScope's answer; `numbers(s)` gives the other numbers, from
// the rows the scope's own steps loaded.
export const alsoLocking = (base, customerScope, numbers = () => []) => (base?.scope ? {
  ...base,
  scope: async (s) => [...new Set([...(await base.scope(s)), ...numbers(s).filter(Boolean).flatMap((number) => customerScope(number))])],
} : base);
// The lock for accounts found without a session: `steps` find the customers.
export const accountLock = (customerScope, steps, numbers = () => []) => ({
  scopeFrom: steps,
  scope: (s) => [...new Set([...s.customers.flatMap((c) => (c.phone ? customerScope(c.phone) : [`customer-id:${c.id}`])),
    ...numbers(s).filter(Boolean).flatMap((number) => customerScope(number))])],
});
const pendingNumbers = (s) => s.customers.map((c) => c.pendingEmail?.profileChange?.phone);
export { pendingNumbers };

// A page for sessionScope (lib/api/services.mjs). `first` are steps that run
// once the session's customer is loaded: another customer to look up.
// `phones` are numbers the change moves to.
export const credentialPage = ({ first = [], phones = [] } = {}) => ({
  own: ["vouchers", "payments", "dashboardSessions", ...CHALLENGE_COLLECTIONS],
  rows: { securityEvents: { type: COUNTED_EVENTS }, events: { id: [] }, securityAlerts: { id: [] } },
  then: [...first, ...challengeSteps(phones)],
});

// The same rows for customers found some other way than by a session (the
// link a new mailbox opens): `find` is the first step's customer filter.
export const credentialLoad = (find, { first = [], phones = [] } = {}) => [
  { rows: { customers: find, securityEvents: { type: COUNTED_EVENTS }, events: { id: [] }, securityAlerts: { id: [] } } },
  ...first,
  (s) => {
    const customerId = s.customers.map((c) => c.id);
    return { rows: Object.fromEntries(["vouchers", "payments", "dashboardSessions", ...CHALLENGE_COLLECTIONS].map((key) => [key, { customerId }])) };
  },
  ...challengeSteps(phones),
];
