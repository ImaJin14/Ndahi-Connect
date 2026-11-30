import { requestJson } from "./compat.js";
import { fetchConnectivity } from "./connectivity.js";
import { withWifiHint } from "./hotspot-path.js";
import { wifiHint } from "./wifi-pairing.js";
import { purchaseVoucherDestination } from "./voucher-delivery.js";
import { consumeReturnPath } from "./errors.js";

import { paidConnectionDestination } from "./paid-connection-decision.js";

export async function paidConnectionPath(paymentId) {
  const fallback = purchaseVoucherDestination(paymentId), api = window.NDAHI_CONFIG.apiUrl;
  consumeReturnPath(null);
  try {
    const result = await requestJson(api + "/api/account/dashboard", { credentials: "include", cache: "no-store" });
    if (!result.response.ok) return fallback;
    const hint = wifiHint(), hotspotConfigured = Boolean(window.NDAHI_CONFIG.hotspotLoginUrl);
    let evidence, approvalRequired = false;
    if (hint && hotspotConfigured) {
      evidence = await fetchConnectivity(api);
      if (evidence.network?.state === "confirmed" && evidence.hotspot?.state !== "authenticated") {
        const policy = await requestJson(api + "/api/wifi/pairing/config", { cache: "no-store", credentials: "omit" });
        if (!policy.response.ok || typeof policy.body.approvalRequired !== "boolean") return fallback;
        approvalRequired = policy.body.approvalRequired;
      }
    }
    const destination = paidConnectionDestination({ paymentId, dashboard: result.body, evidence, hint, hotspotConfigured, approvalRequired });
    return destination.startsWith("/hotspot?") ? withWifiHint(destination) : destination;
  } catch (_) { return fallback; }
}
