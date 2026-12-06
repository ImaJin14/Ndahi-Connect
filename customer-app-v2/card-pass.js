// The card payment pass (lib/card-payment-pass.mjs, owner 6 Dec 2026). On NDAHI
// Wi-Fi a device without a bundle reaches only this portal, so Flutterwave's
// card page could not load in the Wi-Fi sign-in pop-up. Before going there, a
// device the portal knows is on the Wi-Fi (its MAC and address, wifiHint) asks
// for a few minutes of HTTPS. The page still opens in this same tab, and
// Flutterwave brings the customer back to it.
import { format } from "/shared/i18n.js";
import { currentLanguage } from "/shared/ui/dom.js";
import { openCardPage } from "./card-pay.js";
import { wifiHint } from "./wifi-pairing.js";

const L = (key) => format(key, {}, currentLanguage());
// The pass is switched off (the operator lets the card page through another
// way), or the server doesn't see this device on NDAHI Wi-Fi: the page opens as before.
const OPEN_ANYWAY = new Set(["CARD_PASS_OFF", "OUTSIDE_COVERAGE"]);

// The words for a refused pass; the customer can still pay with Mobile Money.
export function cardPassMessage(error) {
  if (error?.code === "CARD_PASS_LIMIT") return L("cardPassLimit");
  if (["CARD_PASS_UNAVAILABLE", "CARD_PASS_ENDED", "CARD_PASS_OTHER_DEVICE", "CARD_PASS_CLOSED"].includes(error?.code)) return L("cardPassUnavailable");
  return L("cardPassRetry");
}

// `send(path, body, headers)` posts with the page's own session and CSRF token.
// `target`: { paymentId } or, for a shop order, { orderId }; `account` for a
// signed-in customer, otherwise the guest's `checkoutKey`.
export async function openCardPageOnWifi(url, send, { account = false, checkoutKey, ...target } = {}) {
  const destination = new URL(url);
  if (destination.protocol !== "https:") throw Error("Payment URL must use HTTPS");
  const hint = wifiHint();
  if (hint) {
    try {
      await send(`${account ? "/api/account" : "/api"}/payments/card-pass`, { ...target, mac: hint.mac, address: hint.address },
        checkoutKey ? { "x-checkout-key": checkoutKey } : {});
    } catch (error) {
      if (!OPEN_ANYWAY.has(error?.code)) throw Object.assign(Error(cardPassMessage(error)), { code: error?.code || "CARD_PASS_RETRY", cardPass: true });
    }
  }
  openCardPage(destination.href);
}
