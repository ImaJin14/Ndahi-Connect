// How to keep a phone's private Wi-Fi address the same for NDAHI (#649; canvas
// PhoneDevices and PhoneWifiConnected): the iPhone and Android steps, shown
// behind a tap on Device slots and on "You're online". A fixed private address
// is fine; one that changes at each connection looks like a new device.
import { escapeHtml as h } from "/shared/safe-html.js";
import { format } from "/shared/i18n.js";
import { currentLanguage } from "/shared/ui/dom.js";

const L = (key) => format(key, {}, currentLanguage());
const step = (name) => `<li><strong>${h(L(`private${name}Label`))}</strong> ${h(L(`private${name}Path`))} <strong>${h(L(`private${name}Choice`))}</strong> ${h(L(`private${name}Or`))}</li>`;
export const privateSteps = () => `<ul class="private-steps">${step("Iphone")}${step("Android")}</ul>`;
// "Asked to sign in again tomorrow?" on "You're online".
export const signInAgainHelp = () => `<details class="wifi-online__again"><summary>${h(L("onlineAgainTitle"))}</summary><p>${h(L("onlineAgainBody"))}</p>${privateSteps()}</details>`;
