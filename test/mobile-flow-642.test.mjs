import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

// Phone app map check (#642; canvas MobileFlow). The map draws how the phone
// screens connect; this reads each built screen for the links the map draws
// from it: the ways online from the Wi-Fi page, the five tabs, and the screens
// under each tab. The walks themselves are the browser journeys of each screen.

const file = (name) => readFile(new URL("../customer-app-v2/" + name, import.meta.url), "utf8");
const links = async (name, wanted) => { const text = await file(name); for (const [what, pattern] of wanted) assert.match(text, pattern, `${name}: ${what}`); };

test("getting online: the Wi-Fi page offers A to E, and sign-in leads to Forgot PIN and Claim a gift", async () => {
  await links("hotspot.html", [["A I have an account", /class="portal-hotspot__opt" href="\/login"/], ["B I have a code", /href="\/voucher-entry\.html"/], ["C Join a bundle", /href="\/pair"/],
    ["D I'm new (the referral step, then the first bundle)", /portal-hotspot__opt--new" href="\/referral\.html"/], ["E Shop as a guest", /href="https:\/\/store\.ndahiconnect\.net"/]]);
  await links("referral.js", [["the first bundle", /\/onboarding\.html/]]);
  await links("referral.html", [["I already have an account", /href="\/login"/]]);
  await links("invite.html", [["a friend's link leads to the first bundle", /href="\/onboarding\.html"/]]);
  await links("login.html", [["Forgot PIN", /href="\/forgot-pin"/], ["Claim a gift", /href="\/claim\.html"/]]);
  await links("wifi-connected.js", [["You're online opens Home", /onlineHome/]]);
});

test("signed in: five tabs, and each tab's screens open from it", async () => {
  // Home, Internet, Shop, Activity, Account.
  const nav = await file("portal-nav.js");
  assert.deepEqual([...new Set(Object.values(JSON.parse(nav.match(/const PANEL_TABS = (\{[^}]+\})/)[1].replace(/(\w+):/g, '"$1":'))))], ["home", "internet", "shop", "activity", "account"]);
  // Home: Device slots → Replace a device.
  await links("device-slots.js", [["Replace a device", /\/replace-device\.html/]]);
  // Internet: Buy a bundle, Payment rules, a saved voucher's printed slip.
  await links("portal-internet.js", [["Buy a bundle", /\/onboarding\.html/], ["Payment rules", /\/billing-terms\.html/], ["Buy for someone else", /\/gift\.html/]]);
  await links("voucher-ready.js", [["Printed slip", /\/voucher-print\.html#ids=/]]);
  // Shop: Product → Checkout → Order tracking; the Home starter kit → Book the install or Pay in 3.
  await links("portal-shop.js", [["Checkout and Order tracking", /#order|order/]]);
  await links("portal-kits.js", [["Pay in 3", /data-kit-pay="plan"/], ["Book the install", /install/i]]);
  // Activity: a payment's receipt and an order's tracking.
  await links("portal-activity.js", [["an order's tracking", /order/], ["a payment's receipt", /receipt/i]]);
  // Account: Rewards; Help → Payment rules.
  await links("portal-account.js", [["Rewards", /\/rewards\.html/], ["Payment rules", /billing-terms/]]);
  await links("help.html", [["Help → Payment rules", /billing-terms/]]);
});
