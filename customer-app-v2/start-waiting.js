// Connect this device (owner, 3 Dec; canvas PhoneHome and PhoneInternet,
// state waiting): a bundle bought or given waits for its first connection.
// On NDAHI Wi-Fi this device's connection starts it (the hotspot flow's device
// request, checked by the server); elsewhere it says how to join the Wi-Fi.
import { format } from "/shared/i18n.js";
import { currentLanguage } from "/shared/ui/dom.js";
import { fetchConnectivity } from "./connectivity.js";
import { withWifiHint } from "./hotspot-path.js";
import { wifiHint } from "./wifi-pairing.js";
import { routerLoginUrl } from "./wifi-completion.js";

const L = (key, values) => format(key, values || {}, currentLanguage());

export async function startWaitingHere(button, host, { connectivity = fetchConnectivity, go = (href) => location.assign(href) } = {}) {
  if (!button || button.getAttribute("aria-busy") === "true") return;
  button.setAttribute("aria-busy", "true");
  try {
    const hint = wifiHint(), login = routerLoginUrl(window.NDAHI_CONFIG.hotspotLoginUrl);
    let evidence;
    try { evidence = await connectivity(window.NDAHI_CONFIG.apiUrl); } catch (_) { /* Not confirmed: say how to join. */ }
    const inside = evidence?.network?.state === "confirmed";
    // The router's details for this device are known: connect it here.
    if (inside && hint && login) return go(withWifiHint("/hotspot?start=claimed&next=" + encodeURIComponent("/dashboard#home")));
    // On NDAHI Wi-Fi without them: the router's sign-in page sends them back.
    if (inside && login) return go(login.href);
    if (!host) return;
    host.textContent = `${L("scanWifiTitle")}. ${L("scanWifiStep1", { network: "NDAHI" })}.`;
    if (login) {
      const link = document.createElement("a");
      link.href = login.href; link.textContent = L("scanOpenWifi");
      host.append(" ", link);
    }
    host.hidden = false;
  } finally { button.removeAttribute("aria-busy"); }
}
