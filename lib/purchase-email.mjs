// An email typed when buying while signed out is linked to the account once
// that payment is confirmed (owner, 10 Dec, #748; decisions.md, "An email typed
// when buying is linked"). An account that already has a confirmed address
// keeps it. The confirmation link goes out at once, by the same delivery as
// Edit profile's link (transactional-email.mjs verification). No portal session
// is needed to send it, because the buyer has none yet. Opening it confirms the
// address (lib/api/account-email.mjs confirm-link). Until then the address gets
// that purchase's receipt (email-state.mjs purchaseEmail), and never serves for
// sign-in or recovery (linkedEmail).
import { randomUUID } from "node:crypto";
import { normalizeEmail, validEmail, linkedEmail } from "./email-state.mjs";
import { emailConfirmationCode, emailConfirmationHash } from "./transactional-email.mjs";

// As Edit profile's link: it works once, within 30 minutes (lib/email.mjs says so).
export const purchaseLinkMs = 1800000;

// Returns whether it linked the address. Runs inside the settlement transaction.
export function linkPurchaseEmail(s, p, c, { now, pepper }) {
  if (!p || !c || p.checkoutAudience !== "guest" || p.purchaseEmailLinkedAt) return false;
  const typed = normalizeEmail(p.guestCheckoutDetails?.email);
  if (!validEmail(typed) || linkedEmail(c) || c.status === "suspended" || c.suspended) return false;
  // A change a signed-in session asked for, still open, is never replaced.
  if (c.pendingEmail?.profileChange && Date.parse(c.pendingEmail.expiresAt) > +now) return false;
  const at = now.toISOString();
  p.purchaseEmailLinkedAt = at;
  if (normalizeEmail(c.email) !== typed) {
    c.email = typed;
    c.emailVerificationRequired = true;
    delete c.emailVerifiedAt;
  }
  const pending = {
    id: randomUUID(),
    email: typed,
    originalEmail: c.email,
    sessionId: null,
    origin: "purchase",
    paymentId: p.id,
    attempts: 0,
    requestedAt: at,
    expiresAt: new Date(+now + purchaseLinkMs).toISOString(),
    method: "link",
    status: "pending",
    delivery: { status: "pending", attempts: 0 },
  };
  pending.codeHash = emailConfirmationHash(emailConfirmationCode(c.id, pending, pepper), pepper, pending);
  c.pendingEmail = pending;
  return true;
}
