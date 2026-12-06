// Card payments through Flutterwave's hosted card page, beside Mobile Money
// (decisions.md, "Card payments through Flutterwave", owner 6 Dec).
//
// Mobile Money keeps its provider (PAYMENT_MODE, MeSomb in production). A card
// payment always goes to Flutterwave (the mock adapter in local mock mode), as
// network "card". Card details are entered only on Flutterwave's page: NDAHI
// never receives a card number.
//
// Card is offered only while all of this holds:
//   - CARD_PAYMENTS=on on the API (off when unset);
//   - its fee rule, PAYMENT_FEE_CARD (lib/payment-fees.mjs syntax), is valid:
//     card has no operator prompt to show a fee in, so it is never sold with an
//     unknown fee;
//   - outside mock mode, FLW_SECRET_KEY and FLW_SECRET_HASH are set.
//
// Flutterwave charges what it is asked for, so a card payment asks for the
// total (price + card fee): `chargeAmount` on the payment. `amount` stays the
// price everywhere else (points, settlements, refunds).
import { parseFeeRule } from "./payment-fees.mjs";

export const CARD = "card";
export const MOBILE_MONEY_NETWORKS = Object.freeze(["mtn", "orange"]);

const mockMode = (env) => (env.PAYMENT_MODE || "mock") === "mock" && env.NODE_ENV !== "production";

export function cardPaymentsEnabled(env = process.env) {
  if (String(env.CARD_PAYMENTS || "").trim().toLowerCase() !== "on") return false;
  if (!parseFeeRule(env.PAYMENT_FEE_CARD)) return false;
  return mockMode(env) || Boolean(env.FLW_SECRET_KEY && env.FLW_SECRET_HASH);
}

// The provider that takes a payment on this network.
export function providerForNetwork(network, env = process.env) {
  if (network === CARD) return mockMode(env) ? "mock" : "flutterwave";
  if (mockMode(env) || (env.PAYMENT_MODE || "mock") === "mock") return "mock";
  return env.PAYMENT_MODE === "mesomb" ? "mesomb" : "flutterwave";
}

// The networks a checkout accepts now.
export const acceptedNetworks = (env = process.env) =>
  cardPaymentsEnabled(env) ? [...MOBILE_MONEY_NETWORKS, CARD] : [...MOBILE_MONEY_NETWORKS];

// Where Flutterwave sends the customer back to. Only an https address on one of
// our own sites (or localhost outside production), never one the request names
// freely: the return carries nothing the server trusts, but it must not become
// an open redirect.
export function cardReturnUrl(requested, env = process.env, fallbackBase = env.CUSTOMER_APP_URL) {
  const allowed = [env.CUSTOMER_APP_URL, env.STORE_APP_URL, env.API_URL].filter(Boolean).map((value) => {
    try { return new URL(value).origin; } catch { return null; }
  }).filter(Boolean);
  const local = env.NODE_ENV !== "production";
  try {
    const url = new URL(String(requested || ""));
    const localhost = local && url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
    if ((url.protocol === "https:" && allowed.includes(url.origin)) || localhost) return url.href;
  } catch { /* fall through */ }
  try { return fallbackBase ? new URL("/", fallbackBase).href : null; } catch { return null; }
}

// "Visa •••• 4242", from what Flutterwave reports about the card that paid.
export function cardDetails(raw) {
  const card = raw?.card;
  if (!card || typeof card !== "object") return null;
  const last4 = String(card.last_4digits ?? card.last4 ?? "").replace(/\D/g, "").slice(-4);
  const type = String(card.type ?? card.brand ?? "").trim();
  if (last4.length !== 4) return null;
  const brand = /visa/i.test(type) ? "Visa" : /master/i.test(type) ? "Mastercard" : /verve/i.test(type) ? "Verve"
    : /amex|american/i.test(type) ? "American Express" : type ? type.slice(0, 24) : "Card";
  const expiry = /^\d{2}\/\d{2,4}$/.test(String(card.expiry || "")) ? String(card.expiry) : null;
  return { brand, last4, ...(expiry ? { expiry } : {}) };
}

export const cardLabel = (card) => card?.last4 ? `${card.brand || "Card"} •••• ${card.last4}` : "Card";

// Records the card the provider reports once it has answered: the card that
// paid, or the one the bank declined, so "Card declined" can name it.
export function recordCardDetails(p, verified) {
  if (p?.network !== CARD || !verified?.card) return;
  p.card = verified.card;
}

// What the provider must report as charged: the total for a card, the price otherwise.
export const expectedCharge = (p) => Number.isFinite(p?.chargeAmount) ? p.chargeAmount : p?.amount;
