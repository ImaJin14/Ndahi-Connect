import assert from "node:assert/strict";
import test from "node:test";
import argon2 from "argon2";
import { createServer, createStore } from "../server.mjs";
import { hashSecret } from "../lib/security.mjs";

// Reset PIN with a support code (#765): the customer page words each refusal of
// /api/admin/customers/recovery in English or French from its code. The route,
// its owner-only rule, audit and limits are unchanged; only the codes are new.
const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });

test("each refusal of a support code carries a code the page can word", { timeout: 60000 }, async (t) => {
  const secret = "reset-pin-765", admin = "http://admin.test", pin = [3, 5, 7, 9, 2, 4].join("");
  const pinHash = await argon2.hash(pin, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
  const store = createStore({ persistent: false });
  await store.transaction((s) => {
    for (const role of ["owner", "operator", "auditor", "reseller"]) {
      s.adminUsers.push({ id: role, username: role, displayName: role, role, active: true, passwordHash: pinHash, passkeys: [] });
      s.adminSessions.push({ userId: role, role, tokenHash: hashSecret(role, secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" });
    }
    s.customers.push({ id: "c-active", name: "Amina N.", phone: "670001245", pinHash: "hash", status: "active", createdAt: new Date().toISOString(), passkeys: [] },
      { id: "c-suspended", name: "Paul B.", phone: "670001246", pinHash: "hash", status: "suspended", createdAt: new Date().toISOString(), passkeys: [] });
  });
  const server = await listen(createServer({ store, validateConfig: false, env: { NODE_ENV: "test", ADMIN_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false",
    ADMIN_APP_URL: admin, ALLOWED_ADMIN_ORIGINS: admin, PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock",
    BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } }));
  t.after(() => close(server));
  const recover = async (as, input) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/customers/recovery`, { method: "POST",
      headers: { "content-type": "application/json", origin: admin, cookie: `admin_session=${as}`, "x-csrf-token": "csrf" },
      body: JSON.stringify({ customerId: "c-active", caseReference: "SUP-1210-014", reason: "Forgot PIN, ID card checked at the office.",
        verificationMethod: "in_person", confirmedIdentity: true, purpose: "pin", currentPassword: pin, ...input }) });
    return { status: response.status, body: await response.json() };
  };
  const codes = async () => (await store.snapshot()).pinResetChallenges.filter((c) => c.source === "support").length;

  // Only an owner: an operator is refused by the route before any proof; an
  // auditor or reseller already by the admin API's role gate (the page words any 403 the same).
  assert.deepEqual(await recover("operator", {}), { status: 403, body: { code: "OWNER_ONLY", error: "Only an owner can approve account recovery." } });
  for (const role of ["auditor", "reseller"]) assert.equal((await recover(role, {})).status, 403);
  assert.equal((await recover("owner", { customerId: "c-suspended" })).body.code, "CUSTOMER_NOT_ACTIVE");
  assert.equal((await recover("owner", { customerId: "nobody" })).body.code, "CUSTOMER_NOT_ACTIVE");
  // The case reference follows the server's rule (no spaces), as the form's pattern does.
  for (const bad of [{ caseReference: "SUP 1210" }, { reason: "too short" }, { confirmedIdentity: false }, { verificationMethod: "photo" }])
    assert.deepEqual(await recover("owner", bad).then((r) => [r.status, r.body.code]), [400, "RECOVERY_DETAILS_REQUIRED"]);
  assert.equal(await codes(), 0);

  // The right PIN issues one code, shown once; a second within a minute is refused.
  const issued = await recover("owner", {});
  assert.equal(issued.status, 200);
  assert.equal(typeof issued.body.recoveryCode, "string");
  assert.ok(Date.parse(issued.body.expiresAt) > Date.now());
  assert.deepEqual(await recover("owner", {}).then((r) => [r.status, r.body.code]), [429, "RECOVERY_CODE_RECENT"]);
  assert.equal(await codes(), 1);
  const s = await store.snapshot();
  assert.ok(s.auditLogs.some((a) => a.action === "customer.support_recovery.approved" && a.meta.caseReference === "SUP-1210-014"));
  assert.ok(!JSON.stringify(s.auditLogs).includes(issued.body.recoveryCode), "the code itself is never logged");

  // A wrong PIN is VERIFICATION_FAILED; five of them in 15 minutes lock recovery (before the proof's own lock).
  await store.transaction((state) => { state.customers.find((c) => c.id === "c-active").supportRecoveryIssuedAt = new Date(Date.now() - 120000).toISOString(); });
  const wrong = await recover("owner", { currentPassword: "000000" });
  assert.deepEqual([wrong.status, wrong.body.code], [400, "VERIFICATION_FAILED"]);
  await store.transaction((state) => { for (let i = 0; i < 4; i++) state.securityEvents.push({ type: "admin.recovery_verification.failed", at: new Date().toISOString(), meta: { userId: "owner", attemptedAt: new Date().toISOString() } }); });
  assert.deepEqual(await recover("owner", {}).then((r) => [r.status, r.body.code]), [429, "RECOVERY_ATTEMPTS_LIMIT"]);
  assert.equal(await codes(), 1);
});
