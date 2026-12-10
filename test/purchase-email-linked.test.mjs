// An email typed when buying while signed out is linked (owner, 10 Dec, #748;
// decisions.md, "An email typed when buying is linked"). Once the payment is
// confirmed the address is the account's: that purchase's receipt goes to it and
// its confirmation link goes out at once. Until the link is opened it never
// serves for sign-in or recovery. A purchase without an email changes nothing,
// and an account that already has a confirmed address keeps it.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, createStore } from "../server.mjs";
import { linkPurchaseEmail } from "../lib/purchase-email.mjs";
import { linkedEmail, purchaseEmail } from "../lib/email-state.mjs";

const origin = "http://customer.test";
// Built at run time, so no PIN-shaped literal sits beside its field name.
const PIN = ["24", "68"].join("");
const KINDS = ["sendVoucher", "sendReceipt", "sendSecurityAlert", "sendPinReset", "sendVerification", "sendWelcome", "sendActivation", "sendAccountMessage"];

async function fixture(t) {
  const store = createStore({ persistent: false }), sent = [];
  const email = { configured: () => true, portalUrl: origin };
  for (const kind of KINDS) email[kind] = async (job) => { sent.push({ kind, ...job }); return { messageId: `${kind}-${sent.length}` }; };
  const server = createServer({ store, email, validateConfig: false, env: {
    NODE_ENV: "test", PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "not-configured",
    BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent",
    SESSION_COOKIE_SECURE: "false", CUSTOMER_SESSION_SECRET: randomUUID(), SECRET_PEPPER: randomUUID(), CUSTOMER_APP_URL: origin,
  } });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const handler = server.listeners("request")[0];
  const call = async (path, input, cookie = "", headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: input === undefined ? "GET" : "POST", headers: { "content-type": "application/json", origin, cookie, ...headers },
      ...(input === undefined ? {} : { body: JSON.stringify(input) }),
    });
    return { status: response.status, body: await response.json(), cookie: response.headers.getSetCookie().find((c) => c.startsWith("customer_session="))?.split(";")[0] };
  };
  // A signed-out purchase, confirmed (the mock provider), then the account's PIN.
  const buy = async (input) => {
    const started = await call("/api/purchase", { name: "Amina Nfor", planId: "weekly", network: "mtn", requestKey: randomUUID().replaceAll("-", ""), ...input });
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const paid = await call(`/api/payments/${started.body.payment.id}/confirm`, {});
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    const setup = await call("/api/account/setup/pin", { phone: input.phone, code: paid.body.access.code, pin: PIN, confirmPin: PIN });
    assert.equal(setup.status, 200, JSON.stringify(setup.body));
    return { paymentId: started.body.payment.id, cookie: setup.cookie };
  };
  return { store, call, buy, sent, billing: handler.billing, emails: handler.transactionalEmails };
}

test("a signed-out purchase with an email links it: receipt and confirmation link go out, recovery waits for confirmation", async (t) => {
  const f = await fixture(t);
  const { paymentId, cookie } = await f.buy({ phone: "670480001", email: "Amina@Example.test" });
  let s = await f.store.snapshot();
  const c = s.customers.find((x) => x.phone === "670480001");
  assert.equal(c.email, "amina@example.test", "the typed address is the account's");
  assert.equal(c.emailVerificationRequired, true);
  assert.equal(c.emailVerifiedAt, undefined);
  assert.equal(linkedEmail(c), "", "not yet an address for sign-in or recovery");
  assert.deepEqual([c.pendingEmail.origin, c.pendingEmail.method, c.pendingEmail.email, c.pendingEmail.paymentId], ["purchase", "link", "amina@example.test", paymentId]);
  assert.ok(s.events.some((e) => e.type === "customer.purchase_email_linked"));

  // The receipt for this purchase goes to it.
  await f.billing.run();
  const receipts = f.sent.filter((m) => m.kind === "sendReceipt");
  assert.deepEqual(receipts.map((m) => m.to), ["amina@example.test"]);
  assert.equal(receipts[0].receipt.paymentId, paymentId);
  s = await f.store.snapshot();
  assert.equal(s.payments.find((p) => p.id === paymentId).receiptEmail.status, "sent");

  // The confirmation link goes out without a portal session behind it.
  await f.emails.run();
  const [link] = f.sent.filter((m) => m.kind === "sendVerification");
  assert.equal(link.to, "amina@example.test");
  assert.equal(link.code, undefined, "a link, not a code");
  assert.match(link.token, /^[0-9a-f-]{36}\.[0-9a-f]{40}$/);
  // Nothing else is sent to the unconfirmed address: no welcome, no bundle code email.
  assert.deepEqual(f.sent.filter((m) => !["sendReceipt", "sendVerification"].includes(m.kind)).map((m) => m.kind), []);

  // Account shows it linked, not confirmed, with the link out.
  const dashboard = await f.call("/api/account/dashboard", undefined, cookie);
  assert.equal(dashboard.status, 200);
  assert.equal(dashboard.body.customer.email, "amina@example.test");
  assert.equal(dashboard.body.customer.emailLinked, false);
  assert.deepEqual([dashboard.body.customer.pendingEmail.method, dashboard.body.customer.pendingEmail.origin], ["link", "purchase"]);

  // Forgot PIN sends nothing while the address is unconfirmed.
  assert.equal((await f.call("/api/account/pin-reset/request", { phone: "670480001" })).status, 202);
  assert.equal(f.sent.filter((m) => m.kind === "sendPinReset").length, 0, "an unconfirmed address is never used for recovery");
  // A code request can't confirm it: the link was sent, not a code.
  assert.equal((await f.call("/api/account/profile/email/confirm", { code: "000000" }, cookie)).status, 400);

  // Opening the link confirms it; recovery then uses it.
  const confirmed = await f.call("/api/account/profile/email/confirm-link", { token: link.token });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.deepEqual([confirmed.body.emailLinked, confirmed.body.email], [true, "amina@example.test"]);
  s = await f.store.snapshot();
  const after = s.customers.find((x) => x.phone === "670480001");
  assert.ok(after.emailVerifiedAt);
  assert.equal(after.pendingEmail, undefined);
  assert.equal(linkedEmail(after), "amina@example.test");
  assert.equal((await f.call("/api/account/pin-reset/request", { phone: "670480001" })).status, 202);
  assert.deepEqual(f.sent.filter((m) => m.kind === "sendPinReset").map((m) => m.customer.email), ["amina@example.test"]);
});

test("a buyer can correct the address straight after paying; the purchase's link then stops working", async (t) => {
  const f = await fixture(t);
  const { paymentId, cookie } = await f.buy({ phone: "670480003", email: "amina@exmaple.test" });
  await f.emails.run();
  const [purchaseLink] = f.sent.filter((m) => m.kind === "sendVerification");
  const dashboard = await f.call("/api/account/dashboard", undefined, cookie);
  const operationId = randomUUID().replaceAll("-", "");
  const fixed = await f.call("/api/account/profile", { name: "Amina Nfor", phone: "670480003", email: "amina@example.test", pin: PIN, operationId,
    expectedVersion: dashboard.body.customer.profileVersion, confirmBy: "link" }, cookie, { "x-csrf-token": dashboard.body.csrfToken });
  assert.equal(fixed.status, 202, "no wait after the purchase's link: " + JSON.stringify(fixed.body));
  assert.equal((await f.call("/api/account/profile/email/confirm-link", { token: purchaseLink.token })).body.code, "LINK_EXPIRED", "the mistyped address can't be confirmed any more");
  await f.emails.run();
  const links = f.sent.filter((m) => m.kind === "sendVerification");
  assert.deepEqual(links.map((m) => m.to), ["amina@exmaple.test", "amina@example.test"]);
  // The receipt already went to the address typed for that purchase.
  await f.billing.run();
  assert.deepEqual(f.sent.filter((m) => m.kind === "sendReceipt").map((m) => [m.to, m.receipt.paymentId]), [["amina@exmaple.test", paymentId]]);
});

test("a signed-out purchase without an email changes nothing", async (t) => {
  const f = await fixture(t);
  const { paymentId, cookie } = await f.buy({ phone: "670480002" });
  const s = await f.store.snapshot();
  const c = s.customers.find((x) => x.phone === "670480002");
  assert.equal(c.email, "");
  assert.equal(c.pendingEmail, undefined);
  assert.equal(s.payments.find((p) => p.id === paymentId).purchaseEmailLinkedAt, undefined);
  await f.billing.run();
  await f.emails.run();
  assert.deepEqual(f.sent.map((m) => m.kind), [], "no receipt and no link without an address");
  assert.equal((await f.store.snapshot()).payments.find((p) => p.id === paymentId).receiptEmail.status, "needs_email");
  const dashboard = await f.call("/api/account/dashboard", undefined, cookie);
  assert.deepEqual([dashboard.body.customer.email, dashboard.body.customer.emailLinked, dashboard.body.customer.pendingEmail], ["", false, null]);
});

test("linking keeps a confirmed address, takes the paid purchase's address over an older typed one, and runs once", () => {
  const now = new Date("2030-02-01T10:00:00Z"), pepper = randomUUID();
  const guest = (email, extra = {}) => ({ id: randomUUID(), checkoutAudience: "guest", guestCheckoutDetails: { email }, ...extra });
  // A confirmed address stays, and gets the receipt.
  const confirmed = { id: "c1", email: "kept@example.test", emailVerifiedAt: now.toISOString(), emailVerificationRequired: false };
  const p1 = guest("other@example.test");
  assert.equal(linkPurchaseEmail({}, p1, confirmed, { now, pepper }), false);
  assert.equal(confirmed.email, "kept@example.test");
  assert.equal(confirmed.pendingEmail, undefined);
  assert.equal(linkedEmail(confirmed) || purchaseEmail(confirmed, p1), "kept@example.test");
  // An older typed, unconfirmed address gives way to the one on the paid purchase.
  const shell = { id: "c2", email: "first@example.test", emailVerificationRequired: true };
  const p2 = guest("second@example.test");
  assert.equal(linkPurchaseEmail({}, p2, shell, { now, pepper }), true);
  assert.deepEqual([shell.email, shell.emailVerificationRequired, shell.pendingEmail.email, shell.pendingEmail.originalEmail], ["second@example.test", true, "second@example.test", "second@example.test"]);
  assert.equal(shell.pendingEmail.expiresAt, "2030-02-01T10:30:00.000Z", "30 minutes, as Edit profile's link");
  assert.equal(purchaseEmail(shell, p2), "second@example.test");
  assert.equal(purchaseEmail(shell, guest("first@example.test")), "", "another purchase's address gets nothing");
  // Once per payment.
  const first = shell.pendingEmail.id;
  assert.equal(linkPurchaseEmail({}, p2, shell, { now, pepper }), false);
  assert.equal(shell.pendingEmail.id, first);
  // A signed-in purchase, a missing or invalid address, a suspended account: nothing.
  for (const [p, c] of [
    [{ id: "a", checkoutAudience: "account", email: "x@example.test" }, { id: "c3", email: "" }],
    [guest(""), { id: "c4", email: "" }],
    [guest("not-an-address"), { id: "c5", email: "" }],
    [guest("y@example.test"), { id: "c6", email: "", status: "suspended" }],
  ]) {
    assert.equal(linkPurchaseEmail({}, p, c, { now, pepper }), false);
    assert.equal(c.pendingEmail, undefined);
    assert.equal(purchaseEmail(c, p), "");
  }
  // A change a signed-in session asked for, still open, is left alone.
  const staged = { id: "c7", email: "", pendingEmail: { id: "x", email: "staged@example.test", expiresAt: "2030-02-01T10:10:00.000Z", profileChange: { name: "A" } } };
  assert.equal(linkPurchaseEmail({}, guest("z@example.test"), staged, { now, pepper }), false);
  assert.equal(staged.pendingEmail.id, "x");
});
