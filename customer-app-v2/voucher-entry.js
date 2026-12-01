import { sessionStore } from "./compat.js";
import { withWifiHint } from "./hotspot-path.js";
import { getPreferredLanguage } from "/shared/i18n.js";
import { localize } from "/shared/ui/dom.js";

document.documentElement.lang = getPreferredLanguage();
localize(document, document.documentElement.lang);
const input = document.getElementById("voucherCode"), fragment = new URLSearchParams(location.hash.slice(1));
input.value = sessionStore.get("ndahi-voucher-entry") || fragment.get("voucher") || "";
sessionStore.remove("ndahi-voucher-entry");
if (fragment.has("voucher")) { try { history.replaceState(null, "", location.pathname + location.search); } catch (_) { /* Optional browser history. */ } }
for (const [id, path] of [["voucherBack", "/hotspot"], ["voucherGift", "/claim.html"], ["voucherSignIn", "/login"]]) {
  document.getElementById(id).href = withWifiHint(path);
}
function carryCode(path, key) {
  const code = input.value.trim(), target = new URL(withWifiHint(path), location.origin);
  // A fragment stays on this device and is removed on arrival if storage is blocked.
  if (code && !sessionStore.set(key, code)) target.hash = new URLSearchParams({ voucher: code }).toString();
  if (!code) sessionStore.remove(key);
  location.assign(target.pathname + target.search + target.hash);
}
document.getElementById("voucherEntryForm").addEventListener("submit", (event) => {
  event.preventDefault();
  carryCode("/login?voucher=1", "ndahi-voucher-entry");
});
document.getElementById("voucherGift").addEventListener("click", (event) => {
  event.preventDefault();
  carryCode("/claim.html", "ndahi-claim-code");
});
