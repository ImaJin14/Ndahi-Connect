import test from "node:test";
import assert from "node:assert/strict";
import { authEdgeScopes, createServer, createStore, customerCsrfPaths, ensureState, plans, resolveClientIp } from "../server.mjs";
import { totpCode, totpSecret, totpUri, verifyTotp } from "../lib/security.mjs";
test("public Wi-Fi catalogue is complete", () => {
  assert.deepEqual(plans.map((p) => p.price), [
    250,
    1000,
    3000,
    6000,
    10000,
    15000,
    20000,
    30000,
  ]);
  assert.equal(plans.find((p) => p.id === "connect30").quotaGb, 30);
  assert.equal(plans.find((p) => p.id === "monthly").quotaGb, 15);
  assert.equal(plans.find((p) => p.id === "connect75").quotaGb, 75);
});
test("daily is one device and other plans have their intended limits", () => {
  assert.equal(plans.find((p) => p.id === "daily").deviceLimit, 1);
  assert.equal(plans.find((p) => p.id === "connect30").deviceLimit, 2);
  assert.equal(plans.find((p) => p.id === "family").deviceLimit, 3);
  assert.equal(plans.find((p) => p.id === "max").deviceLimit, 4);
  assert.equal(plans.find((p) => p.id === "unlimited").deviceLimit, 6);
});
test("all plans use direct hotspot voucher access", () => {
  assert.ok(plans.every((p) => !p.accessMode || p.accessMode === "hotspot"));
});
test("client IP resolution trusts only Render's protected client header", () => {
  const req = {
    headers: {
      "x-forwarded-for": "198.51.100.7, 10.0.0.1",
      "cf-connecting-ip": "203.0.113.9",
    },
    socket: { remoteAddress: "::ffff:127.0.0.1" },
  };
  assert.equal(resolveClientIp(req, {}), "127.0.0.1");
  assert.equal(resolveClientIp(req, { TRUST_PROXY: "render" }), "203.0.113.9");
  req.headers["cf-connecting-ip"] = "not-an-ip";
  assert.equal(resolveClientIp(req, { TRUST_PROXY: "render" }), "127.0.0.1");
});
test("edge limits cover every unauthenticated authentication flow", () => {
  assert.deepEqual(new Set(Object.values(authEdgeScopes)), new Set([
    "customer-auth", "pin-reset", "admin-auth", "wifi-pairing",
  ]));
  for (const path of [
    "/api/vouchers/redeem",
    "/api/account/access/begin",
    "/api/account/access/complete",
    "/api/account/setup/pin",
    "/api/account/login/pin",
    "/api/account/login/request-authenticator",
    "/api/account/login/verify-authenticator",
    "/api/account/passkey/options",
    "/api/account/passkey/verify",
    "/api/account/pin-reset/request",
    "/api/account/pin-reset/confirm",
    "/api/admin/login",
    "/api/admin/login/mfa",
    "/api/admin/passkey/options",
    "/api/admin/passkey/verify",
  ]) assert.ok(authEdgeScopes[path], `${path} must be edge-limited`);
});
test("customer CSRF inventory covers every session-authorized mutation", () => {
  assert.deepEqual(Object.keys(customerCsrfPaths).sort(), [

    "/api/account/authentication-migration/confirm",
    "/api/account/authentication-migration/options",
    "/api/account/authentication-migration/pin/cancel",
    "/api/account/authentication-migration/pin/confirm",
    "/api/account/authentication-migration/pin/start",

    "/api/account/device-management/connect",
    "/api/account/device-management/connect/options",
    "/api/account/device-management/current/identify",
    "/api/account/device-management/current/reset",
    "/api/account/device-management/disconnect",
    "/api/account/device-management/disconnect/options",
    "/api/account/device-management/forget",
    "/api/account/device-management/forget/options",
    "/api/account/device-management/main",
    "/api/account/device-management/main/options",
    "/api/account/device-management/nickname",
    "/api/account/device-management/pairing/approve",
    "/api/account/device-management/pairing/code",
    "/api/account/device-management/pairing/decline",
    "/api/account/device-management/pairing/manual",
    "/api/account/device-management/pairing/request",
    "/api/account/device-management/replace",
    "/api/account/device-management/replace/options",
    "/api/account/device-management/voucher-save",
    "/api/account/devices/connect",
    "/api/account/devices/disconnect",
    "/api/account/gift/recipient",
    "/api/account/home/confirm",
    "/api/account/home/detect",
    "/api/account/home/enroll",
    "/api/account/home/mode",
    "/api/account/home/options",
    "/api/account/home/retry",
    "/api/account/home/revoke",
    "/api/account/logout",
    "/api/account/notifications",
    "/api/account/passkeys/options",
    "/api/account/passkeys/proof/options",
    "/api/account/passkeys/remove",
    "/api/account/passkeys/rename",
    "/api/account/passkeys/verify",
    "/api/account/payments/card-pass",
    "/api/account/payments/card-return",
    "/api/account/payments/receipt-email",
    "/api/account/payments/refund",
    "/api/account/plan/purchase",
    "/api/account/profile",
    "/api/account/profile/email",
    "/api/account/profile/email/confirm",
    "/api/account/profile/email/options",
    "/api/account/profile/name",
    "/api/account/profile/options",
    "/api/account/profile/phone",
    "/api/account/profile/phone/options",
    "/api/account/push/subscribe",
    "/api/account/push/unsubscribe",
    "/api/account/qr-connect/rotate",
    "/api/account/rewards/redeem",
    "/api/account/rewards/start",
    "/api/account/security/account-backup/generate",
    "/api/account/security/account-backup/options",
    "/api/account/security/logout-everywhere",
    "/api/account/security/mfa/cancel",
    "/api/account/security/mfa/check",
    "/api/account/security/mfa/confirm",
    "/api/account/security/mfa/enroll",
    "/api/account/security/mfa/options",
    "/api/account/security/mfa/replace",
    "/api/account/security/mfa/resume",
    "/api/account/security/pin",
    "/api/account/security/pin/options",
    "/api/account/security/recovery-codes/generate",
    "/api/account/security/sessions/revoke",
    "/api/account/vouchers/print-pdf",
    "/api/account/vouchers/print-preview",
    "/api/account/wifi-devices/disconnect",
  ]);
});
test("legacy persisted state gains passkey challenge collections", () => {
  const state = {};
  ensureState(state);
  assert.deepEqual(state.customerPasskeyChallenges, []);
  assert.deepEqual(state.adminPasskeyChallenges, []);
});
test("TOTP uses RFC-compatible six-digit authenticator codes", () => {
  const knownSecret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  assert.equal(totpCode(knownSecret, 59_000), "287082");
  assert.equal(verifyTotp(knownSecret, "287082", 59_000), true);
  assert.equal(verifyTotp(knownSecret, "000000", 59_000), false);
  // RFC 6238 Appendix B gives eight-digit SHA1 vectors; truncate to six digits.
  for (const [seconds, expected] of [[1111111109, "081804"], [1111111111, "050471"],
    [1234567890, "005924"], [2000000000, "279037"], [20000000000, "353130"]]) {
    assert.equal(totpCode(knownSecret, seconds * 1000), expected);
    assert.equal(verifyTotp(knownSecret, expected, seconds * 1000), true);
  }
  assert.equal(verifyTotp(knownSecret, "287082", 119_000), false);
  const generated = totpSecret();
  assert.match(generated, /^[A-Z2-7]{32}$/);
  assert.match(totpUri(generated), /^otpauth:\/\/totp\//);
});

test("bootstrap deployment exposes readiness and plans but blocks operational APIs", async (t) => {
  const server = createServer({
    store: createStore({ persistent: false }),
    validateConfig: false,
    env: { BOOTSTRAP_MODE: "true", CUSTOMER_APP_URL: "http://customer.test" },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`,
    health = await fetch(`${base}/api/health`),
    plansResponse = await fetch(`${base}/api/plans`),
    purchaseResponse = await fetch(`${base}/api/purchase`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        phone: "670000001", email: "customer@example.com",
        network: "mtn", planId: "daily",
      }),
    }),
    adminLogin = await fetch(`${base}/api/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: "2468" }),
    }),
    adminDashboard = await fetch(`${base}/api/admin/dashboard`, {
      headers: { cookie: adminLogin.headers.get("set-cookie").split(";")[0] },
    });
  assert.equal(health.status, 200);
  assert.equal((await health.json()).operational, false);
  assert.equal(plansResponse.status, 200);
  const plansBody = await plansResponse.json();
  assert.equal(plansBody.plans.length, plans.length);
  assert.equal(plansBody.paymentProvider, null);
  assert.equal(purchaseResponse.status, 503);
  assert.equal((await purchaseResponse.json()).operational, false);
  assert.equal(adminLogin.status, 200);
  assert.equal(adminDashboard.status, 200);
  assert.equal((await adminDashboard.json()).deployment.mode, "setup");
});

test("standalone access points count as ready Omada without a controller", async (t) => {
  const server = createServer({
    store: createStore({ persistent: false }),
    validateConfig: false,
    env: { BOOTSTRAP_MODE: "true", OMADA_MODE: "standalone", CUSTOMER_APP_URL: "http://customer.test" },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`,
    adminLogin = await fetch(`${base}/api/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: "2468" }),
    }),
    cookie = adminLogin.headers.get("set-cookie").split(";")[0],
    dashboard = await (await fetch(`${base}/api/admin/dashboard`, { headers: { cookie } })).json(),
    omada = await (await fetch(`${base}/api/admin/integrations/omada`, { headers: { cookie } })).json();
  assert.equal(dashboard.deployment.providers.omada, "standalone");
  assert.equal(dashboard.integrations.omada, "standalone");
  assert.equal(omada.mode, "standalone");
  assert.equal(omada.connected, false);
});

test("admin pin login authenticates directly without MFA challenges, and legacy MFA route returns 410", async (t) => {
  const server = createServer({
    store: createStore({ persistent: false }),
    validateConfig: false,
    env: {
      ADMIN_PIN: "9999",
      CUSTOMER_APP_URL: "http://customer.test",
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`,
    loginRes = await fetch(`${base}/api/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", pin: "9999" }),
    }),
    loginData = await loginRes.json();
  assert.equal(loginRes.status, 200);
  assert.match(loginRes.headers.get("set-cookie"), /admin_session=/);
  assert.equal(loginData.authenticated, true);
  assert.equal(loginData.mfaEnabled, false);
  const mfaRoute = await fetch(`${base}/api/admin/login/mfa`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ challengeId: "retired", mfaCode: "123456" }),
  });
  assert.equal(mfaRoute.status, 410);
  assert.equal((await mfaRoute.json()).code, "AUTHENTICATOR_RETIRED");
});

test("bootstrap mode allows Flutterwave checkout when payment credentials are ready", async (t) => {
  const server = createServer({
    store: createStore({ persistent: false }),
    validateConfig: false,
    payments: {
      flutterwave: {
        configured: () => true,
        createPayment: async () => ({ providerReference: "123456" }),
      },
    },
    env: {
      BOOTSTRAP_MODE: "true",
      PAYMENT_MODE: "live",
      CUSTOMER_APP_URL: "http://customer.test",
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`,
    response = await fetch(`${base}/api/purchase`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Customer", phone: "670000001", email: "customer@example.com",
        network: "mtn", planId: "daily",
      }),
    });
  assert.equal(response.status, 201);
  assert.equal((await response.json()).payment.provider, "flutterwave");
});

test("MeSomb checkout and webhook verification issue one voucher", async (t) => {
  const store = createStore({ persistent: false });
  const mesomb = {
    configured: () => true,
    createPayment: async () => ({
      providerReference: "mesomb-pending-1",
      status: "pending",
      authorizationMode: "mobile_money_prompt",
    }),
    handleWebhook: async () => ({
      eventId: "mesomb-event-1",
      paymentId: paymentId,
      transactionId: "mesomb-paid-1",
    }),
    verifyPayment: async (payment) => ({
      status: "paid",
      providerReference: "mesomb-paid-1",
      transactionReference: payment.id,
      amount: payment.amount,
      currency: payment.currency,
    }),
  };
  let paymentId;
  const server = createServer({
    store,
    validateConfig: false,
    payments: { mesomb },
    env: { PAYMENT_MODE: "mesomb", CUSTOMER_APP_URL: "http://customer.test" },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`,
    purchase = await fetch(`${base}/api/purchase`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Customer", phone: "670000001", email: "customer@example.com",
        network: "mtn", planId: "daily",
      }),
    }),
    created = await purchase.json();
  assert.equal(purchase.status, 201);
  assert.equal(created.payment.provider, "mesomb");
  assert.equal(created.checkout.provider, "mesomb");
  paymentId = created.payment.id;
  const webhook = () => fetch(`${base}/api/webhooks/mesomb`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-mesomb-webhook-signature": "verified-by-adapter",
    },
    body: JSON.stringify({ id: "mesomb-event-1" }),
  });
  const confirmed = await webhook(), confirmedBody = await confirmed.json();
  assert.equal(confirmed.status, 200);
  assert.equal(confirmedBody.payment.status, "paid");
  assert.match(confirmedBody.access.code, /^NC-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  const duplicate = await webhook();
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json()).idempotent, true);
  assert.equal((await store.snapshot()).vouchers.length, 1);
});

test("pending MeSomb status does not treat a missing voucher as an email record", async (t) => {
  const store = createStore({ persistent: false });
  const server = createServer({
    store,
    validateConfig: false,
    payments: {
      mesomb: {
        configured: () => true,
        createPayment: async () => ({ providerReference: "mesomb-pending-2" }),
        verifyPayment: async (payment) => ({
          status: "pending",
          providerReference: payment.providerReference,
          transactionReference: payment.id,
          amount: payment.amount,
          currency: payment.currency,
        }),
      },
    },
    env: { PAYMENT_MODE: "mesomb", CUSTOMER_APP_URL: "http://customer.test" },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`,
    purchase = await fetch(`${base}/api/purchase`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Customer", phone: "670000002", email: "pending@example.com",
        network: "orange", planId: "weekly",
        requestKey: "pending-status-check",
      }),
    }),
    created = await purchase.json(),
    status = await fetch(`${base}/api/payments/${created.payment.id}/status`, {
      headers: { "x-checkout-key": "pending-status-check" },
    }),
    result = await status.json();
  assert.equal(status.status, 200);
  assert.equal(result.payment.status, "pending");
  assert.equal("access" in result, false);
  assert.equal((await store.snapshot()).vouchers.length, 0);
});
