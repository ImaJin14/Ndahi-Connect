import { randomUUID } from "node:crypto";
import { body, json, ip } from "./http.mjs";
import { sec } from "./state.mjs";
import { hashSecret, safeEqual } from "../security.mjs";
import { normalizeEmail, validEmail, linkedEmail } from "../email-state.mjs";
import { retryBlockedReceipts } from "../billing.mjs";
import {
  profileProofOptions,
  verifyProfileProof,
  profileCredentialVersion,
} from "../profile-proof.mjs";
import { queueSecurityAlert } from "../security-alerts.mjs";
import {
  emailConfirmationCode,
  emailConfirmationHash,
  emailConfirmationLinkToken,
} from "../transactional-email.mjs";
import {
  profileEdit,
  profileVersion,
  profileOperation,
  recordProfileOperation,
  profilePhoneConflict,
  applyProfileFields,
  revokeProfileAuthority,
} from "../profile-edit.mjs";
import { NOT_HANDLED } from "./routing.mjs";
import { credentialPage, credentialLoad, phoneSpellings, alsoLocking, accountLock, pendingNumbers } from "./credential-load.mjs";
import { normalizeCameroonPhone } from "../../shared-app/cameroon-phone.js";

export function createAccountEmailRoutes({
  mutate,
  auth,
  clock,
  email,
  pepper,
  previousPepper,
  issueCustomerSession,
  customerRpID,
  customerOrigin,
  pinThrottle,
  recordPinFailure,
  clearPinFailures,
  sessionScope,
  targetedReads,
  customerScope,
}) {
  // Whoever holds the number a staged profile change moves to (profilePhoneConflict).
  const conflictStep = (s) => ({ rows: { customers: { phone: s.customers.flatMap((c) => phoneSpellings(c.pendingEmail?.profileChange?.phone)) } } });
  // The confirmed address replaces the old one (by code, or by the link the
  // new mailbox opened, #398): staged profile changes apply, receipts waiting
  // for an address go out, every portal session and recovery challenge ends,
  // and the previous address is told.
  function applyEmailConfirmation(s, c, p, req) {
    const oldPhone = c.phone;
    const previousEmail = linkedEmail(c);
    if (previousEmail && previousEmail !== p.email)
      queueSecurityAlert(
        s,
        {
          customerId: c.id,
          kind: "email_replaced",
          recipient: previousEmail,
          subject: "Your NDAHI Connect account email changed",
          lines: [
            "Your linked account email was replaced after credential and mailbox verification.",
            "If you did not make this change, contact NDAHI support immediately.",
          ],
        },
        clock(),
      );
    if (p.profileChange) {
      applyProfileFields(s, c, p.profileChange, req, clock());
      recordProfileOperation(
        c,
        { operationId: p.profileChange.operationId },
        { fingerprint: p.profileChange.fingerprint },
        "applied",
        clock(),
      );
    }
    c.email = p.email;
    c.emailVerifiedAt = clock().toISOString();
    c.emailVerificationRequired = false;
    // Receipts waiting for an email address go out on the next billing pass.
    retryBlockedReceipts(s, c.id);
    delete c.pendingEmail;
    c.welcomeEmail ??= {
      status: "pending",
      attempts: 0,
      name: c.name || "Customer",
    };
    const voucherIds = new Set(
      s.vouchers.filter((v) => v.customerId === c.id).map((v) => v.id),
    );
    for (const collection of [
      "pinResetChallenges",
      "customerPasskeyChallenges",
      "customerMfaChallenges",
      "otpChallenges",
      "customerAccessChallenges",
    ]) {
      s[collection] = s[collection].filter(
        (ch) =>
          ch.customerId !== c.id &&
          ch.phone !== c.phone &&
          ch.phone !== oldPhone &&
          !voucherIds.has(ch.voucherId),
      );
    }
    s.dashboardSessions = s.dashboardSessions.filter(
      (session) => session.customerId !== c.id,
    );
    sec(s, "customer.email_linked", req, { customerId: c.id });
    queueSecurityAlert(
      s,
      {
        customerId: c.id,
        kind: "email_linked",
        subject: "Your NDAHI Connect email is linked",
        lines: [
          "This address is now linked to your NDAHI Connect account for receipts, account notifications and PIN recovery.",
          "App feature updates continue automatically whether or not you have linked an email. Other portal sessions were signed out.",
        ],
      },
      clock(),
    );
  }
  return async (req, res, url) => {
    if (
      req.method !== "POST" ||
      ![
        "/api/account/profile",
        "/api/account/profile/options",
        "/api/account/profile/email",
        "/api/account/profile/email/options",
        "/api/account/profile/email/confirm",
        "/api/account/profile/email/confirm-link",
      ].includes(url.pathname)
    )
      return NOT_HANDLED;
    const input = await body(req);
    if (!input || typeof input !== "object" || Array.isArray(input))
      return json(res, 400, { error: "Enter valid profile details." });
    let address = normalizeEmail(input.email);
    const combined =
      url.pathname === "/api/account/profile" ||
      url.pathname === "/api/account/profile/options";
    // The link the new mailbox opened (#398): no portal session needed, since
    // the PIN was checked when the change was asked for and the link proves the
    // mailbox. It works once, and the customer then signs in again.
    if (url.pathname.endsWith("/confirm-link")) {
      const [id, signature] = String(input.token || "").split(".");
      // Only a well-formed id is looked up.
      const linkId = /^[0-9a-f-]{36}$/.test(id || "") ? id : "";
      return mutate(
        (s) => {
          const shaped = /^[0-9a-f-]{36}$/.test(id || "") && /^[0-9a-f]{40}$/.test(signature || "");
          const c = shaped && s.customers.find((c) => c.pendingEmail?.id === id),
            p = c?.pendingEmail;
          const expired = () => json(res, 400, { code: "LINK_EXPIRED", error: "This link has expired or was already used. Ask for a new one in Edit profile." });
          const valid = (customer, pending) => [pepper, previousPepper].filter(Boolean).some((secret) => safeEqual(`${id}.${signature}`, emailConfirmationLinkToken(customer.id, pending, secret)));
          // The same link again within its 30 minutes, after a reply was lost:
          // the change is already done, so say so rather than "expired".
          const done = shaped && !c && s.customers.find((x) => x.emailLinkConfirmed?.id === id);
          if (done) {
            const d = done.emailLinkConfirmed;
            if (Date.parse(d.at) > +clock() - 1800000 && done.email === d.email && valid(done, d))
              return json(res, 200, { emailLinked: true, email: done.email, signInAgain: true });
            return expired();
          }
          if (!c || p.method !== "link" || p.originalEmail !== (c.email || "") || !(Date.parse(p.expiresAt) > +clock()) || p.attempts >= 5) return expired();
          if (c.status === "suspended" || c.suspended) return json(res, 403, { error: "This account is suspended." });
          if (!valid(c, p)) {
            p.attempts++;
            return expired();
          }
          if (p.profileChange && (p.profileChange.originalVersion !== profileVersion(c) || p.profileChange.credentialVersion !== profileCredentialVersion(c)))
            return json(res, 409, { error: "Your profile or sign-in changed. Ask for a new link in Edit profile." });
          if (p.profileChange && profilePhoneConflict(s, c, p.profileChange.phone))
            return json(res, 409, { error: "That number cannot be used for this account. Ask for a new link in Edit profile." });
          // Every portal session ends, so the customer signs in again.
          applyEmailConfirmation(s, c, p, req);
          c.emailLinkConfirmed = { id: p.id, email: p.email, sessionId: p.sessionId, at: clock().toISOString() };
          return json(res, 200, { emailLinked: true, email: c.email, signInAgain: true });
        },
        // The customer the link belongs to, whoever holds a number it moves to, and what the change ends (#680).
        { res, ...(targetedReads ? { load: credentialLoad({ "pendingEmail.id": [linkId] }, { first: [() => ({ rows: { customers: { "emailLinkConfirmed.id": [linkId] } } }), conflictStep] }),
          // The lock of the account the link belongs to, and of a number it moves to.
          ...accountLock(customerScope, [{ rows: { customers: { "pendingEmail.id": [linkId] } } }, () => ({ rows: { customers: { "emailLinkConfirmed.id": [linkId] } } })], pendingNumbers) } : {}) },
      );
    }
    if (url.pathname.endsWith("/confirm")) {
      return mutate(
        (s) => {
          const a = auth(req, s, "dashboardSessions"),
            c = a && s.customers.find((c) => c.id === a.customerId),
            p = c?.pendingEmail;
          if (!c) return json(res, 401, { error: "Customer session expired." });
          if (c.status === "suspended" || c.suspended)
            return json(res, 403, { error: "This account is suspended." });
          if (
            !p ||
            p.sessionId !== a.id ||
            p.originalEmail !== (c.email || "") ||
            !(Date.parse(p.expiresAt) > +clock()) ||
            p.attempts >= 5
          ) {
            return json(res, 400, {
              error:
                "This email confirmation expired. Request a new code from this browser.",
            });
          }
          if (
            p.profileChange &&
            (p.profileChange.originalVersion !== profileVersion(c) ||
              p.profileChange.credentialVersion !== profileCredentialVersion(c))
          ) {
            return json(res, 409, {
              error:
                "Your profile or credentials changed. Request a new confirmation before saving.",
            });
          }
          p.attempts++;
          const code = String(input.code || "").trim();
          if (
            !/^\d{6}$/.test(code) ||
            !(
              safeEqual(p.codeHash, emailConfirmationHash(code, pepper, p)) ||
              (previousPepper &&
                safeEqual(
                  p.codeHash,
                  emailConfirmationHash(code, previousPepper, p),
                ))
            )
          ) {
            return json(res, 400, {
              error: "The email confirmation code is invalid.",
              attemptsRemaining: 5 - p.attempts,
            });
          }
          if (p.profileChange && profilePhoneConflict(s, c, p.profileChange.phone))
            return json(res, 409, {
              error:
                "That number cannot be used for this account. Request a new profile change.",
            });
          applyEmailConfirmation(s, c, p, req);
          return issueCustomerSession(s, c.id, res, req);
        },
        // The customer's own rows, and whoever holds a number the change moves to (#680).
        { res, ...alsoLocking(sessionScope?.(req, credentialPage({ first: [conflictStep] })), customerScope, pendingNumbers) },
      );
    }
    const job = await mutate(
      async (s) => {
        const a = auth(req, s, "dashboardSessions"),
          c = a && s.customers.find((c) => c.id === a.customerId);
        if (!c) return json(res, 401, { error: "Customer session expired." });
        if (c.status === "suspended" || c.suspended)
          return json(res, 403, { error: "This account is suspended." });
        let edit,
          proofType = "email_link",
          proofTarget = address;
        if (combined) {
          if (input.action === "cancel") {
            if (c.pendingEmail?.profileChange?.operationId) {
              const operation = c.profileOperations?.find(
                (op) => op.id === c.pendingEmail.profileChange.operationId,
              );
              if (operation) operation.status = "cancelled";
            }
            delete c.pendingEmail;
            return json(res, 200, { cancelled: true });
          }
          edit = profileEdit(c, input);
          if (edit.status) return json(res, edit.status, { error: edit.error });
          if (
            input.operationId !== undefined &&
            !/^[a-f0-9]{32}$/.test(input.operationId)
          )
            return json(res, 400, { error: "Choose a valid profile request." });
          const previous =
            input.operationId &&
            profileOperation(c, input.operationId, edit.fingerprint, clock());
          if (previous)
            return json(
              res,
              previous.status,
              previous.body || { error: previous.error },
            );
          if (
            input.expectedVersion !== undefined &&
            input.expectedVersion !== profileVersion(c)
          )
            return json(res, 409, {
              code: "PROFILE_CHANGED",
              error:
                "Your profile changed in another session. Reload it before saving.",
            });
          if (edit.phoneChanged && profilePhoneConflict(s, c, edit.phone))
            return json(res, 409, {
              error:
                "That number cannot be used for this account. Choose another number or contact support.",
            });
          address = edit.email;
          proofType = "profile_edit";
          proofTarget = edit.fingerprint;
          if (!edit.emailChanged && !edit.phoneChanged) {
            if (url.pathname.endsWith("/options"))
              return json(res, 400, {
                error: "No sensitive change needs passkey verification.",
              });
            if (c.pendingEmail?.profileChange) {
              const operation = c.profileOperations?.find(
                (op) => op.id === c.pendingEmail.profileChange.operationId,
              );
              if (operation) operation.status = "cancelled";
              delete c.pendingEmail;
            }
            c.name = edit.name;
            recordProfileOperation(c, input, edit, "applied", clock());
            sec(s, "customer.profile_changed", req, { customerId: c.id });
            return json(res, 200, {
              profileSaved: true,
              operationId: input.operationId,
              profileVersion: profileVersion(c),
            });
          }
        }
        const newMailbox = !combined || Boolean(edit.emailChanged && address);
        if (newMailbox && !validEmail(address))
          return json(res, 400, { error: "Enter a valid email address." });
        if (!combined && address === c.email && c.emailVerifiedAt)
          return json(res, 409, { error: "This email is already linked." });
        const failures = s.securityEvents.filter(
          (e) =>
            e.type === "customer.email_link.failed" &&
            Date.parse(e.meta?.attemptedAt || e.at) > +clock() - 900000 &&
            (e.meta?.customerId === c.id || e.ip === ip(req)),
        );
        if (failures.length >= 5)
          return json(res, 429, {
            error: "Too many verification attempts. Try again in 15 minutes.",
          });
        if (url.pathname.endsWith("/options")) {
          if (!c.passkeys?.length)
            return json(res, 400, {
              error: "Use your current PIN to link an email.",
            });
          return json(
            res,
            200,
            await profileProofOptions({
              s,
              customer: c,
              session: a,
              type: proofType,
              target: proofTarget,
              clock,
              rpID: customerRpID,
            }),
          );
        }
        if (
          newMailbox &&
          (!email.configured() || typeof email.sendVerification !== "function")
        )
          return json(res, 503, {
            error:
              "Email linking is temporarily unavailable. Your account and purchases remain available.",
          });
        const requests = s.securityEvents.filter(
          (e) =>
            e.type === "customer.email_link.requested" &&
            e.meta?.customerId === c.id &&
            Date.parse(e.meta.attemptedAt) > +clock() - 3600000,
        );
        if (
          newMailbox &&
          (requests.length >= 5 ||
            // The link sent for an email typed when buying (#748) doesn't make
            // the customer wait to correct that address.
            (c.pendingEmail?.origin !== "purchase" &&
              Date.parse(c.pendingEmail?.requestedAt) > +clock() - 60000))
        )
          return json(res, 429, {
            error: "Please wait before requesting another email code.",
          });
        const proof = await verifyProfileProof({
          s,
          customer: c,
          session: a,
          input,
          type: proofType,
          target: proofTarget,
          clock,
          rpID: customerRpID,
          origin: customerOrigin,
          pinThrottle,
        });
        if (proof.throttle)
          return json(res, 429, {
            error: "PIN verification is temporarily locked. Try again later.",
            ...proof.throttle,
          });
        if (!proof.verified) {
          sec(s, "customer.email_link.failed", req, {
            customerId: c.id,
            attemptedAt: clock().toISOString(),
          });
          return json(res, 401, {
            code: "VERIFICATION_FAILED",
            error: combined
              ? "Could not verify this profile change. Use your current PIN or passkey."
              : "Could not verify this email change. Use your current PIN or passkey.",
            ...recordPinFailure(s, c, req, c.phone),
          });
        }
        clearPinFailures(c);
        if (combined && !newMailbox) {
          const removing = edit.emailChanged && !address,
            previousEmail = linkedEmail(c);
          if (removing) {
            if (previousEmail)
              queueSecurityAlert(
                s,
                {
                  customerId: c.id,
                  kind: "email_removed",
                  recipient: previousEmail,
                  subject: "Your NDAHI Connect account email was removed",
                  lines: [
                    "Your account email and email PIN recovery were removed after credential verification. Contact support if this was not you.",
                  ],
                },
                clock(),
              );
            c.email = "";
            delete c.emailVerifiedAt;
            c.emailVerificationRequired = true;
          }
          const oldPhone = applyProfileFields(s, c, edit, req, clock());
          delete c.pendingEmail;
          recordProfileOperation(c, input, edit, "applied", clock());
          revokeProfileAuthority(s, c, oldPhone);
          return issueCustomerSession(s, c.id, res, req);
        }
        const id = randomUUID();
        const code = emailConfirmationCode(
          c.id,
          { id, email: address, sessionId: a.id },
          pepper,
        );
        const previousOperation = c.profileOperations?.find(
          (op) => op.id === c.pendingEmail?.profileChange?.operationId,
        );
        if (previousOperation) previousOperation.status = "cancelled";
        c.pendingEmail = {
          id,
          email: address,
          originalEmail: c.email || "",
          sessionId: a.id,
          codeHash: hashSecret(code, pepper),
          attempts: 0,
          requestedAt: clock().toISOString(),
          // A link (#398) lasts 30 minutes; a code 10.
          expiresAt: new Date(+clock() + (input.confirmBy === "link" ? 1800000 : 600000)).toISOString(),
          ...(input.confirmBy === "link" ? { method: "link" } : {}),
          status: "pending",
          delivery: { status: "pending", attempts: 0 },
        };
        if (combined) {
          c.pendingEmail.profileChange = {
            name: edit.name,
            phone: edit.phone,
            originalVersion: profileVersion(c),
            credentialVersion: profileCredentialVersion(c),
            operationId: input.operationId,
            fingerprint: edit.fingerprint,
          };
          c.pendingEmail.codeHash = emailConfirmationHash(
            code,
            pepper,
            c.pendingEmail,
          );
          recordProfileOperation(c, input, edit, "pending", clock());
        }
        sec(s, "customer.email_link.requested", req, {
          customerId: c.id,
          attemptedAt: clock().toISOString(),
        });
        return {
          customerId: c.id,
          id,
          email: address,
          expiresAt: c.pendingEmail.expiresAt,
        };
      },
      // The customer's own rows, and whoever holds the number asked for (#680).
      { res, ...alsoLocking(sessionScope?.(req, credentialPage({ first: [() => ({ rows: { customers: { phone: phoneSpellings(normalizeCameroonPhone(input.phone)) } } })], phones: [normalizeCameroonPhone(input.phone)] })), customerScope, () => [normalizeCameroonPhone(input.phone)]) },
    );
    if (!job) return;
    return json(res, 202, {
      verificationPending: true,
      email: job.email,
      expiresAt: job.expiresAt,
      delivery: "pending",
    });
  };
}
