import { readRows } from "./store-selection.mjs";
import { voucherQrUrl } from "./voucher-qr.mjs";
import { createHmac } from "node:crypto";
import { hashSecret, safeEqual } from "./security.mjs";
import { linkedEmail } from "./email-state.mjs";
import { notificationPreferences } from "./notifications.mjs";
import { deliverEmail, emailVersion } from "./email-delivery.mjs";

// Regenerable only with the server pepper: durable retries store neither a raw
// mailbox code nor an unkeyed hash of it. The existing keyed verifier stays valid.
export function emailConfirmationCode(customerId, pending, pepper) {
  const bytes = createHmac("sha256", pepper)
    .update(
      JSON.stringify([
        "account-email-v1",
        customerId,
        pending.id,
        pending.email,
        pending.sessionId,
      ]),
    )
    .digest();
  return String(bytes.readUInt32BE(0) % 1000000).padStart(6, "0");
}
// The link a new address's mailbox opens to confirm it (PhoneEditProfile,
// #398; owner 26 Nov): the request's id and a keyed signature, regenerable only
// with the server pepper. It works once and expires with the request.
export function emailConfirmationLinkToken(customerId, pending, pepper) {
  const signature = createHmac("sha256", pepper)
    .update(JSON.stringify(["account-email-link-v1", customerId, pending.id, pending.email, pending.sessionId]))
    .digest("hex").slice(0, 40);
  return `${pending.id}.${signature}`;
}
// Combined edits must not become email-only confirmations on an older API.
// Legacy pending emails keep their original verifier; profile candidates use a
// distinct purpose so a rollback rejects their code instead of applying half.
export const emailConfirmationHash = (code, pepper, pending) =>
  hashSecret((pending?.profileChange ? "profile-edit:" : "") + code, pepper);

export function queueVoucherEmail(s, voucher) {
  voucher.emailDelivery ??= {
    status: voucher.emailStatus === "sent" ? "sent" : "pending",
    attempts: Number(voucher.emailAttempts || 0),
    ...(voucher.emailSentAt ? { sentAt: voucher.emailSentAt } : {}),
  };
  voucher.emailStatus = voucher.emailDelivery.status;
  if (
    !linkedEmail(s.customers.find((c) => c.id === voucher.customerId)) &&
    voucher.emailDelivery.status !== "sent"
  )
    voucher.emailStatus = voucher.emailDelivery.status = "needs_email";
}
const unavailable = (blocked, reason) => ({ blocked, reason });
export function createTransactionalEmailService({
  store,
  email,
  now = () => new Date(),
  pepper,
  previousPepper,
  planFor,
  timeoutMs = 10000,
}) {
  const configured = () => email.configured?.() !== false;
  function recipient(s, id, preference = "emailTransactions") {
    const c = s.customers.find((c) => c.id === id);
    if (!c || c.status === "suspended" || c.suspended)
      return unavailable("cancelled", "Account delivery is unavailable.");
    if (!notificationPreferences(s, "customer:" + id)[preference])
      return unavailable(
        "disabled",
        "This email channel is disabled in Account notification settings.",
      );
    const to = linkedEmail(c);
    return to
      ? { customer: c, to }
      : unavailable(
          "needs_email",
          "Link and confirm an account email in Account.",
        );
  }
  const runDelivery = (options) =>
    deliverEmail({ store, now, configured, timeoutMs, ...options });
  // What each email reads (#283), so its transactions load only that: the
  // customer with their email setting, and for a bundle its payment and the
  // bundles on sale (for the plan's name).
  const customerRows = (id) => ({ customers: { id: [id] }, notificationStates: { id: ["preferences:customer:" + id] } });
  const bundleRows = (id) => [{ rows: { vouchers: { id: [id] }, bundles: true } },
    (s) => s.vouchers[0] && { rows: { ...customerRows(s.vouchers[0].customerId), payments: { id: [s.vouchers[0].paymentId] } } }];
  // `customerId` is whose request it is; without it the whole state is searched.
  async function verification(id, customerId) {
    return runDelivery({
      ...(customerId ? { load: [{ rows: { customers: { id: [customerId] }, dashboardSessions: { customerId: [customerId] } } }] } : {}),
      key: "email-verification/" + id,
      locate: (s) =>
        s.customers.find((c) => c.pendingEmail?.id === id)?.pendingEmail
          ?.delivery,
      changed(s, row) {
        const p = s.customers.find(
          (c) => c.pendingEmail?.id === id,
        )?.pendingEmail;
        if (p) p.status = row.status === "failed" ? "unconfirmed" : row.status;
      },
      resolve(s) {
        const c = s.customers.find((c) => c.pendingEmail?.id === id),
          p = c?.pendingEmail;
        if (
          !p ||
          c.status === "suspended" ||
          c.suspended ||
          p.originalEmail !== (c.email || "") ||
          Date.parse(p.expiresAt) <= +now() ||
          p.attempts >= 5 ||
          // A link sent for an email typed when buying (#748) has no portal
          // session behind it: the buyer had none. Any other request needs
          // the session that asked for it to be still signed in.
          (p.origin !== "purchase" &&
            !s.dashboardSessions.some(
              (a) =>
                a.id === p.sessionId &&
                a.customerId === c.id &&
                Date.parse(a.expiresAt) > +now(),
            ))
        )
          return unavailable(
            "cancelled",
            "Request a new email confirmation code from Account.",
          );
        const secret = [pepper, previousPepper]
          .filter(Boolean)
          .find((secret) =>
            safeEqual(
              p.codeHash,
              emailConfirmationHash(emailConfirmationCode(c.id, p, secret), secret, p),
            ),
          );
        if (!secret)
          return unavailable(
            "cancelled",
            "Request a new email confirmation code from Account.",
          );
        return {
          version: emailVersion([c.id, p.id, p.email, p.sessionId]),
          message: p.method === "link"
            ? { to: p.email, token: emailConfirmationLinkToken(c.id, p, secret), requestId: p.id }
            : { to: p.email, code: emailConfirmationCode(c.id, p, secret), requestId: p.id },
        };
      },
      send: (message, deliveryKey) =>
        email.sendVerification({ ...message, deliveryKey }),
    });
  }
  async function welcome(id) {
    return runDelivery({
      load: [{ rows: customerRows(id) }],
      key: "account-welcome/" + id,
      locate: (s) => s.customers.find((c) => c.id === id)?.welcomeEmail,
      resolve(s) {
        const r = recipient(s, id);
        if (r.blocked) return r;
        const row = r.customer.welcomeEmail;
        return {
          version: emailVersion([id, r.to, row?.name]),
          message: { to: r.to, name: row?.name || "Customer", customerId: id },
        };
      },
      send: (message, deliveryKey) =>
        email.sendWelcome({ ...message, deliveryKey }),
    });
  }
  async function voucher(id) {
    return runDelivery({
      load: bundleRows(id),
      key: "voucher-confirmation/" + id,
      locate(s) {
        const v = s.vouchers.find((v) => v.id === id);
        if (!v) return;
        queueVoucherEmail(s, v);
        return v.emailDelivery;
      },
      changed(s, row) {
        const v = s.vouchers.find((v) => v.id === id);
        if (v) {
          v.emailStatus = row.status;
          v.emailAttempts = row.attempts || 0;
          v.emailSentAt = row.sentAt;
          v.emailLastError = row.lastError;
          v.emailNextAttemptAt = row.nextAttemptAt;
        }
      },
      resolve(s) {
        const v = s.vouchers.find((v) => v.id === id),
          p = s.payments.find((p) => p.id === v?.paymentId),
          r = recipient(s, v?.customerId);
        if (r.blocked) return r;
        // A voucher staff gave the account has no payment (#343; owner 26 Nov);
        // a Personal Unlimited one waits for its first connection.
        const given = Boolean(v?.givenAt) && !v.paymentId;
        if (
          !v ||
          (!given && (!p || p.status !== "paid" || p.customerId !== v.customerId || p.fulfillmentStatus === "needs_review")) ||
          !["active", "expired", "exhausted", ...(given ? ["available"] : [])].includes(v.status)
        )
          return unavailable(
            "cancelled",
            "Voucher email is no longer available. Use your portal for current status.",
          );
        const plan = (given && v.customTerms) || p?.planSnapshot || planFor(s, v.planId);
        if (!plan)
          return unavailable(
            "cancelled",
            "Package information is unavailable.",
          );
        // Freeze the issued document, rather than changing its provider payload when
        // usage or the live customer profile changes during a retry.
        v.emailDelivery.content ??= {
          customerId: v.customerId,
          customer: {
            name: r.customer.name || "Customer",
            phone: r.customer.phone,
          },
          payment: given ? { amount: 0, currency: "XAF", given: true } : { amount: p.amount, currency: p.currency },
          plan: structuredClone(plan),
          voucher: {
            id: v.id,
            qrRedemptionUrl: voucherQrUrl(v, r.customer, email.portalUrl),
            code: v.code,
            planId: v.planId,
            status: "active",
            deviceLimit: v.deviceLimit,
            accessMode: v.accessMode || "direct",
            expiresAt: v.expiresAt,
            activatedAt: v.activatedAt,
          },
        };
        const content = v.emailDelivery.content;
        if (
          content.customerId !== v.customerId ||
          content.voucher.code !== v.code ||
          content.voucher.activatedAt !== v.activatedAt ||
          content.voucher.expiresAt !== v.expiresAt
        ) {
          return unavailable(
            "cancelled",
            "The voucher allocation changed. Use your portal for current status.",
          );
        }
        // A staff resend (#344) is a delivery of its own: the provider dedupes
        // on the key, so each resend's number goes into it.
        const resend = Number(v.emailResends || 0);
        return {
          version: emailVersion(resend ? [r.to, content, resend] : [r.to, content]),
          message: {
            ...structuredClone(content),
            customer: { ...content.customer, email: r.to },
            ...(resend ? { resend } : {}),
          },
        };
      },
      send: ({ resend, ...message }, deliveryKey) =>
        email.sendVoucher({ ...message, deliveryKey: resend ? `${deliveryKey}/resend-${resend}` : deliveryKey }),
    });
  }
  async function activation(id) {
    return runDelivery({
      load: bundleRows(id),
      key: "subscription-activation/" + id,
      locate: (s) => s.vouchers.find((v) => v.id === id)?.activationEmail,
      resolve(s) {
        const v = s.vouchers.find((v) => v.id === id),
          p = s.payments.find((p) => p.id === v?.paymentId),
          r = recipient(s, v?.customerId);
        if (r.blocked) return r;
        if (
          !v ||
          v.status !== "active" ||
          p?.status !== "paid" ||
          p.customerId !== v.customerId ||
          !(Date.parse(v.expiresAt) > +now())
        )
          return unavailable(
            "cancelled",
            "This activation is no longer current.",
          );
        const plan = p.planSnapshot || planFor(s, v.planId);
        return {
          version: emailVersion([
            r.to,
            id,
            v.activatedAt,
            v.expiresAt,
            plan?.name,
          ]),
          message: {
            to: r.to,
            voucherId: id,
            planName: plan?.name || v.planId,
            activatedAt: v.activatedAt,
            expiresAt: v.expiresAt,
          },
        };
      },
      send: (message, deliveryKey) =>
        email.sendActivation({ ...message, deliveryKey }),
    });
  }
  let running;
  function run() {
    if (running) return running;
    running = (async () => {
      // Only customers and bundles with an email still to send (#283), the
      // bundles' customers and everyone's notification settings (recipient).
      const s = await readRows(store, [{ rows: { customers: { $match: "customerEmailDue" }, vouchers: { $match: "voucherEmailDue" } } },
        (s) => {
          const ids = [...new Set([...s.customers.map((c) => c.id), ...s.vouchers.map((v) => v.customerId)])];
          return { rows: { customers: { id: ids }, notificationStates: { id: ids.map((id) => "preferences:customer:" + id) } } };
        }]);
      const due = (row) =>
        row &&
        !["sent", "cancelled"].includes(row.status) &&
        (row.attempts || 0) < 5 &&
        !(Date.parse(row.nextAttemptAt) > +now()) &&
        !(row.status === "sending" && Date.parse(row.leaseUntil) > +now());
      const opted = (id) => !recipient(s, id).blocked;
      for (const c of s.customers
        .filter((c) => due(c.pendingEmail?.delivery))
        .slice(0, 25))
        await verification(c.pendingEmail.id, c.id);
      for (const c of s.customers
        .filter((c) => due(c.welcomeEmail) && opted(c.id))
        .slice(0, 25))
        await welcome(c.id);
      for (const v of s.vouchers
        .filter(
          (v) =>
            v.paymentId &&
            v.emailStatus !== "sent" &&
            (!v.emailDelivery || due(v.emailDelivery)) &&
            opted(v.customerId),
        )
        .slice(0, 25))
        await voucher(v.id);
      for (const v of s.vouchers
        .filter((v) => due(v.activationEmail) && opted(v.customerId))
        .slice(0, 25))
        await activation(v.id);
    })().finally(() => {
      running = undefined;
    });
    return running;
  }
  return { run, verification, voucher, welcome, activation };
}
