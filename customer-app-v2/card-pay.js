// Card payments through Flutterwave's secure card page, beside Mobile Money
// (decisions.md, "Card payments through Flutterwave"; canvases PhoneBuyBundle
// method=card, PhoneBuyForOther, PhonePaymentFailed, PhoneReceipt, PhoneRenew).
//
// Card is offered only while the server quotes it: a plan's paymentQuotes.card
// carries its fee and total only while card payments are on. The card number
// is entered on Flutterwave's page, never here. The customer goes there in the
// same tab and comes back to `returnUrl`; Flutterwave adds status and tx_ref
// (our payment id) to it. What was sent is kept in this tab's sessionStorage
// so the page can pick the payment up again; the server decides whether it
// was paid.
import { escapeHtml as h } from "/shared/safe-html.js";
import { format } from "/shared/i18n.js";
import { currentLanguage } from "/shared/ui/dom.js";

export const CARD = "card";
export const CARD_ICON = "M2 6h20v12H2ZM2 10h20M6 15h4";
const L = (key, values) => format(key, values || {}, currentLanguage());
const KEY = "ndahi-card-checkout";
const MAX_AGE = 6 * 3600000;

// The card quote, when card is offered for these quotes.
export const cardQuote = (quotes) => (Number.isFinite(quotes?.card?.total) ? quotes.card : null);
export const isCard = (network) => network === CARD;

// "Card Payment Fee (3.5%)"; without a rate (a fixed fee) just its name.
export function cardFeeLabel(quote) {
  if (!Number.isFinite(quote?.percent)) return L("cardFeePlain");
  const percent = new Intl.NumberFormat(currentLanguage() === "fr" ? "fr-FR" : "en-US", { maximumFractionDigits: 4 }).format(quote.percent);
  return L("cardFee", { percent });
}

// Text with one amount in bold, escaped.
export const boldAmount = (key, amount, values = {}) =>
  h(L(key, { ...values, amount: "\u0000" })).replace("\u0000", `<strong>${h(amount)}</strong>`);
export const cardNoticeHtml = (amount) => boldAmount("cardNotice", amount);

// "Visa •••• 4242", or "Card" before Flutterwave has said which card paid.
export const cardName = (card) => (card?.last4 ? `${card.brand || L("cardChip")} •••• ${card.last4}` : L("cardChip"));

// Where Flutterwave sends the customer back: this page, as it is now, without
// a previous return's answer. The server accepts only our own sites.
export function cardReturnUrl(href = location.href) {
  const url = new URL(href);
  for (const name of ["status", "tx_ref", "transaction_id", "resp"]) url.searchParams.delete(name);
  url.searchParams.set("card", "1");
  url.hash = "";
  return url.href;
}

// Flutterwave's answer on the way back: our payment id and whether the page
// was closed. It decides nothing; the payment is checked with the server.
// The address is cleaned so a reload doesn't read it again.
export function takeCardReturn() {
  const params = new URLSearchParams(location.search);
  if (!params.has("card")) return null;
  const paymentId = params.get("tx_ref") || "", status = String(params.get("status") || "").toLowerCase();
  const url = new URL(location.href);
  for (const name of ["card", "status", "tx_ref", "transaction_id", "resp"]) url.searchParams.delete(name);
  try { history.replaceState(history.state, "", url.pathname + url.search + url.hash); } catch {}
  return { paymentId, cancelled: status === "cancelled" };
}

// The card checkout this tab sent, by kind (bundle, gift, order…).
export function rememberCardCheckout(kind, record) {
  try { sessionStorage.setItem(KEY, JSON.stringify({ ...record, kind, at: Date.now() })); } catch {}
}
export function savedCardCheckout(kind) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(KEY) || "null");
    if (saved?.kind === kind && Date.now() - saved.at < MAX_AGE && saved.paymentId) return saved;
  } catch {}
  return null;
}
export function forgetCardCheckout() { try { sessionStorage.removeItem(KEY); } catch {} }

// Goes to Flutterwave's page: https only.
export function openCardPage(url) {
  const destination = new URL(url);
  if (destination.protocol !== "https:") throw Error("Payment URL must use HTTPS");
  location.assign(destination.href);
}

// The card page was closed: the server checks with Flutterwave first, then
// closes the checkout so it can be tried again. A late payment still counts.
export const closeCardPage = (call, paymentId, { account = false, checkoutKey } = {}) =>
  call(`${account ? "/api/account" : "/api"}/payments/card-return`, {
    method: "POST", headers: checkoutKey ? { "x-checkout-key": checkoutKey } : {},
    body: JSON.stringify({ paymentId, status: "cancelled" }),
  });

// The wait screen's words (PhoneBuyBundle step=wait method=card).
export const cardWaitSteps = (amount) => [L("cardWait1"), L("cardWait2", { amount }), L("cardWait3")];
export const cardWaitTitle = () => L("cardWaitTitle");
export const cardWaitLine = (amount) => L("cardWaitLine", { amount });
export const cardReopenLabel = () => L("cardReopen");
