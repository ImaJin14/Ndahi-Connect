import { credentialPage } from "./credential-load.mjs";
import argon2 from "argon2";
import { randomUUID } from "node:crypto";
import { body, ip, json } from "./http.mjs";
import { phone, sec } from "./state.mjs";
import { secureToken, hashSecret } from "../security.mjs";
import { profileProofOptions, verifyProfileProof } from "../profile-proof.mjs";
import { revokeCustomerCredentials, validSecurityOperation, recordSecurityAction, securityActionStatus } from "../account-security.mjs";
import { queueSecurityAlert } from "../security-alerts.mjs";
import { NOT_HANDLED } from "./routing.mjs";
import { validCustomerPin } from "../pin-policy.mjs";

const hashing = { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 };
const dummy = argon2.hash("unused-account-backup-proof", hashing);
const validPin = (input) => validCustomerPin(input.newPin) && input.newPin === input.confirmPin;

export function createAccountRecoveryRoutes({ mutate, auth, clock, pepper, pinThrottle, recordPinFailure,
  clearPinFailures, customerRpID, customerOrigin, issueCustomerSession, sessionScope }) {
  return async (req, res, url) => {
    if (req.method === "GET" && url.pathname.startsWith("/api/account/security/actions/")) {
      return mutate(s => {
        const session = auth(req, s, "dashboardSessions"), customer = session && s.customers.find(c => c.id === session.customerId);
        res.setHeader("cache-control", "no-store");
        if (!customer) return json(res, 401, { error: "Customer session expired." });
        if (customer.status === "suspended") return json(res, 403, { error: "This account is suspended." });
        const id = url.pathname.slice("/api/account/security/actions/".length), receipt = /^[a-f0-9]{32}$/.test(id) && securityActionStatus(session, id, clock());
        return receipt ? json(res, 200, receipt) : json(res, 404, { error: "No completed change was found for this session." });
      }, { res, ...sessionScope?.(req, {}) });
    }
    const paths = ["/api/account/security/pin", "/api/account/security/pin/options", "/api/account/security/account-backup/generate", "/api/account/security/account-backup/options", "/api/account/pin-reset/backup"];
    if (req.method !== "POST" || !paths.includes(url.pathname)) return NOT_HANDLED;
    const input = await body(req), backupReset = url.pathname.endsWith("/pin-reset/backup"), changingPin = url.pathname.includes("/security/pin");
    if (!validSecurityOperation(input)) return json(res, 400, { error: "Start a fresh security action." });
    if ((backupReset || changingPin) && !validPin(input)) return json(res, 400, { error: "Enter matching PINs of 4 to 6 digits." });
    return mutate(async (s) => {
      const session = !backupReset && auth(req, s, "dashboardSessions"), customer = backupReset
        ? s.customers.find((c) => c.phone === phone(input.phone)) : session && s.customers.find((c) => c.id === session.customerId);
      const failures = s.securityEvents.filter((e) => e.type === (backupReset ? "customer.backup_reset.failed" : "customer.credential_change.failed") &&
        Date.parse(e.meta?.attemptedAt || e.at) > +clock() - 900000 && (e.ip === ip(req) || e.meta?.phone === phone(input.phone) || customer && e.meta?.customerId === customer.id));
      if (failures.length >= 5) return json(res, 429, { error: "Too many verification attempts. Try again in 15 minutes." });
      if (!backupReset && !customer) return json(res, 401, { error: "Customer session expired." });
      if (!backupReset && customer.status === "suspended") return json(res, 403, { error: "This account is suspended." });
      if (backupReset) {
        const codes = customer?.accountBackupCodes || [], candidate = String(input.backupCode || "").trim();
        let matched = null;
        // Fixed work for existing and unknown accounts; no plaintext backup code is stored.
        for (let index = 0; index < 5; index++) {
          const code = codes[index], verified = await argon2.verify(code?.hash || await dummy, candidate).catch(() => false);
          if (code && verified) matched = code;
        }
        if (!matched || customer?.status === "suspended") {
          sec(s, "customer.backup_reset.failed", req, { phone: phone(input.phone), attemptedAt: clock().toISOString() });
          return json(res, 401, { code: "VERIFICATION_FAILED", error: "Could not verify account recovery. Check the account number and account backup code." });
        }
        customer.pinHash = await argon2.hash(String(input.newPin), hashing);
        customer.pinUpdatedAt = clock().toISOString();
        clearPinFailures(customer);
        revokeCustomerCredentials(s, customer);
        sec(s, "customer.backup_reset.completed", req, { customerId: customer.id });
        queueSecurityAlert(s, { customerId: customer.id, kind: "pin_reset", subject: "Your NDAHI Connect PIN was recovered",
          lines: ["An account backup code was used to reset your PIN. Portal sessions and the previous backup-code set were revoked.", "Sign in with your new PIN and generate fresh account backup codes."] }, clock());
        return json(res, 200, { reset: true, message: "PIN reset. Sign in with your new PIN, then generate a fresh set of account backup codes." });
      }
      const type = changingPin ? "pin_change" : "account_backup", target = changingPin ? hashSecret(String(input.newPin), pepper) : "generate";
      if (url.pathname.endsWith("/options")) {
        if (!customer.passkeys?.length) return json(res, 400, { error: "Use your current PIN to verify this action." });
        return json(res, 200, await profileProofOptions({ s, customer, session, type, target, clock, rpID: customerRpID }));
      }
      const proof = await verifyProfileProof({ s, customer, session, input: { ...input, pin: input.currentPin }, type, target, clock,
        rpID: customerRpID, origin: customerOrigin, pinThrottle });
      if (proof.throttle) return json(res, 429, { error: "PIN verification is temporarily locked.", ...proof.throttle });
      if (!proof.verified) {
        sec(s, "customer.credential_change.failed", req, { customerId: customer.id, attemptedAt: clock().toISOString() });
        return json(res, 401, { code: "VERIFICATION_FAILED", error: "Could not verify this action. Use your current PIN or passkey.", ...(!input.response ? recordPinFailure(s, customer, req, customer.phone) : {}) });
      }
      clearPinFailures(customer);
      if (changingPin) {
        customer.pinHash = await argon2.hash(String(input.newPin), hashing);
        customer.pinUpdatedAt = clock().toISOString();
        // v2 (PhoneChangePin, #396; owner 26 Nov): other devices stay signed in
        // and the customer can sign them out from Signed-in devices. v1 still
        // signs them out, as its screen says.
        const keepSessions = input.keepOtherSessions === true;
        revokeCustomerCredentials(s, customer, { keepSessions });
        sec(s, "customer.pin_changed", req, { customerId: customer.id, otherSessionsKept: keepSessions });
        queueSecurityAlert(s, { customerId: customer.id, kind: "pin_changed", subject: "Your NDAHI Connect PIN changed",
          lines: [keepSessions
            ? "Your PIN was changed after credential verification. Your other signed-in devices stay signed in: sign them out in Account, Signed-in devices, if you don't recognise them."
            : "Your PIN was changed after credential verification. Other portal sessions and previous account backup codes were revoked.", "If you did not make this change, contact NDAHI support."] }, clock());
        if (keepSessions) {
          recordSecurityAction(session, input, "pin_change", clock());
          return json(res, 200, { changed: true, otherSessionsKept: true });
        }
        const result = issueCustomerSession(s, customer.id, res, req);
        recordSecurityAction(s.dashboardSessions.at(-1), input, "pin_change", clock());
        return result;
      }
      if (Date.parse(customer.backupCodesGeneratedAt) > +clock() - 60000) return json(res, 429, { error: "Please wait one minute before generating another backup-code set." });
      const codes = Array.from({ length: 5 }, () => `NC-REC-${secureToken(20)}`), records = [];
      for (const code of codes) records.push({ id: randomUUID(), hash: await argon2.hash(code, hashing) });
      customer.accountBackupCodes = records;
      customer.backupCodesGeneratedAt = clock().toISOString();
      recordSecurityAction(session, input, "backup_generate", clock());
      sec(s, "customer.backup_codes.generated", req, { customerId: customer.id });
      queueSecurityAlert(s, { customerId: customer.id, kind: "backup_codes_generated", subject: "Your NDAHI Connect account backup codes changed",
        lines: ["A new account backup-code set was generated. Any earlier set is invalid.", "Keep these account backup codes private and offline. They can reset your PIN without email."] }, clock());
      res.setHeader("cache-control", "no-store");
      return json(res, 200, { codes, generatedAt: customer.backupCodesGeneratedAt });
    // Signed in (a PIN change, new backup codes): the customer's own rows (#680). A reset
    // with a backup code starts from a number, with no session, and stays on the whole state.
    }, backupReset ? { res } : { res, ...sessionScope?.(req, credentialPage()) });
  };
}
