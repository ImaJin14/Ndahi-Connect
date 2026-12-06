// The card payment pass as the payment records it (lib/card-payment-pass.mjs).
// `cardPass` on a payment: the device let out and until when. Once the payment
// is paid, declined or cancelled the router is asked once to end it now; the
// router's own guard ends it at `expiresAt` in any case.
import { enqueueRouterCommand } from "./router-queue.mjs";

// The router command that ends a payment's pass (settlement loads it by this id).
export const cardPassCommandId = (paymentId) => `router:revoke_card_pass:${paymentId}`;

export function endCardPass(s, p, now = () => new Date()) {
  if (!p?.cardPass || p.cardPass.endedAt) return false;
  p.cardPass.endedAt = now().toISOString();
  enqueueRouterCommand(s, { action: "revoke_card_pass", targetId: p.id }, now);
  return true;
}
