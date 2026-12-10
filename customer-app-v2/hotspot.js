import { funnelStep } from "./funnel.js";
import { resumeVoucherScanFromWifi } from "./voucher-qr-context.js";
import { customerDestination } from "./customer-destination.js";
import { fetchConnectivity } from "./connectivity.js";
import { withWifiHint } from "./hotspot-path.js";
import { ApiError, responseError, saveReturnPath, showError } from "./errors.js";
import { runButton } from "/shared/pending.js";
import { allSlotsInUse, wifiDeviceList } from "./wifi-devices.js";
import { requestJson, markReady, randomId, loadPasskeys } from "./compat.js";
import { mountDeviceControls } from "./device-controls.js";
import { wifiHint, startWifiRequest } from "./wifi-pairing.js";
import { fetchNetworkInfo } from "./network-status.js";
import { format } from "/shared/i18n.js";
import { currentLanguage, localize } from "/shared/ui/dom.js";
import { finishFacts } from "./wifi-finish.js";
import { escapeHtml } from "/shared/safe-html.js";
import * as promo from "./promo.js";

// Every message this page writes, in the customer's language (#760; strings in
// shared-app/i18n/wifi-connect.js).
const L = (key, values) => format(key, values || {}, currentLanguage());

// The page opens on a neutral check (#759, canvas: PhoneHotspot, state
// checking) and shows one screen only once the connectivity check decides
// which: the choices, the connect card, or none during a redirect.
const checking = document.getElementById("hotspotChecking");
if (checking) localize(checking, currentLanguage());
function reveal() {
  document.body.removeAttribute("data-hotspot-checking");
  if (checking) checking.hidden = true;
}

if (!resumeVoucherScanFromWifi(wifiHint())) {
// A live store offer shows here too, as the Promotions preview says (#345;
// owner, 27 Nov): the portal Home's countdown banner under the lede. The page
// works the same without it.
void (async () => {
  try {
    const data = await (await fetch(window.NDAHI_CONFIG.apiUrl + "/api/store/catalogue", { cache: "no-store" })).json();
    promo.setServerTime(data.serverTime);
    const offer = promo.announced(data);
    if (!offer || offer.status !== "live") return;
    const host = document.createElement("div");
    host.className = "portal-hotspot__promo";
    host.innerHTML = promo.banner(data, "hotspotPromoTitle");
    document.getElementById("hotspotLede")?.after(host);
    promo.tick(host, () => host.remove());
  } catch { /* no offer to show */ }
})();
const config = window.NDAHI_CONFIG, form = document.getElementById("hotspotLogin"),
  button = document.getElementById("connect"), message = document.getElementById("message"),
  devices = document.getElementById("wifiDevices"), params = new URLSearchParams(location.search);
let destination = new URL("/dashboard", location.origin), csrfToken = "", submitted = false, devicePoll, controlsMounted = false, watchedDisconnect;
destination = new URL(customerDestination(params.get("next")), location.origin);
// A PIN or passkey sign-in on NDAHI Wi-Fi asks first (#372, canvas:
// PhoneWifiConnected; owner: tap to connect). Other arrivals (after paying, a
// voucher, a renewal) still connect at once, as their paths are drawn.
const finishStep = params.get("step") === "finish";
// After the step, "You're online" (#372) shows once the network confirms this
// device, then Go to my home opens the destination.
const onlineUrl = () => new URL("/wifi-connected.html?next=" + encodeURIComponent(destination.pathname + destination.search + destination.hash), location.origin).href;
// The connection card's drawn words, in the customer's language (#760). The
// finish step (#372) puts its own words over them.
[["finishKicker", "wifiCardKicker"], ["finishTitle", "wifiCardTitle"], ["finishLede", "wifiCardLede"]].forEach(([drawn, key]) => {
  const node = document.querySelector(`#wifiConnect [data-finish-l="${drawn}"]`); if (node) node.textContent = L(key);
});
message.textContent = L("wifiCardPreparing"); button.textContent = L("wifiCardConnect"); document.getElementById("finishLater").textContent = L("wifiCardBack");


async function protectedConnect(proof = {}) {
  const hint = wifiHint();
  if (!hint) {
    message.textContent = L("wifiConnectIdentify");
    const link = document.createElement("a"); link.href = config.hotspotLoginUrl; link.textContent = L("wifiConnectOpenSignIn"); message.append(" ", link); return;
  }
  const account = await requestJson(config.apiUrl + "/api/account/dashboard", { credentials: "include", cache: "no-store" });
  if (account.response.status === 401) {
    const login = new URL("/login", location.origin); login.searchParams.set("mac", hint.mac); login.searchParams.set("address", hint.address);
    saveReturnPath(destination.pathname + destination.search + destination.hash);
    location.replace(login.href); return;
  }
  if (!account.response.ok) throw responseError(account.response, account.body);
  csrfToken = account.body.csrfToken;
  const fragment = new URLSearchParams(location.hash.slice(1));
  let key = fragment.get("wifi_key");
  if (!/^[a-f0-9]{32,64}$/.test(key || "")) key = randomId();
  try { history.replaceState(null, "", location.pathname + location.search + "#wifi_key=" + key); } catch (_) {}
  const input = { ...hint, key, ...proof }, deadline = Date.now() + 120000;
  const call = async (path, payload, owned = false) => {
    const reply = await requestJson(config.apiUrl + path, { method: "POST", credentials: owned ? "include" : "omit", cache: "no-store",
      headers: { "content-type": "application/json", ...(owned ? { "x-csrf-token": csrfToken } : {}) }, body: JSON.stringify(payload) });
    if (!reply.response.ok) throw responseError(reply.response, reply.body);
    return reply.body;
  };
  let result;
  while (Date.now() < deadline) {
    try {
      result = await startWifiRequest((payload) => call("/api/account/device-management/connect", payload, true), input, (next) => {
        key = next;
        try { history.replaceState(null, "", location.pathname + location.search + "#wifi_key=" + key); } catch (_) {}
      });
      if (result.code === "HOTSPOT_PENDING") { result = null; message.textContent = L("wifiConnectPreparing"); await new Promise((resolve) => setTimeout(resolve, 2000)); continue; }
      break;
    }
    catch (error) {
      if (error.code === "DEVICE_REFRESH_REQUIRED") { message.textContent = L("wifiConnectRefreshing"); await new Promise((resolve) => setTimeout(resolve, 2000)); continue; }
      const replacement = error.code === "SINGLE_DEVICE_SLOT_OCCUPIED" && error.replacement;
      const single = error.code === "OWNER_VERIFICATION_REQUIRED" || Boolean(replacement);
      if (!single && error.code !== "DEVICE_APPROVAL_REQUIRED") throw error;
      message.textContent = single ? L("wifiConnectVerifyOwner") : L("wifiConnectNeedsApproval");
      const link = document.createElement("a"); link.href = "/pair?mac=" + encodeURIComponent(hint.mac) + "&address=" + encodeURIComponent(hint.address); link.textContent = L("wifiConnectRequestAccess");
      if (!single) message.append(" ", link);
      link.onclick = event => {
        event.preventDefault();
        void runButton(link, L("wifiConnectRequesting"), async () => {
          const payload = { key: input.key, mac: hint.mac, address: hint.address, protocol: 3 };
          const reply = await startWifiRequest(data => call("/api/account/device-management/pairing/request", data, true), payload, next => {
            input.key = key = next;
            try { history.replaceState(null, "", location.pathname + location.search + "#wifi_key=" + key); } catch (_) {}
          });
          location.assign("/pair?mac=" + encodeURIComponent(hint.mac) + "&address=" + encodeURIComponent(hint.address) + "#key=" + payload.key + "&request=" + encodeURIComponent(reply.request.id));
        }).catch(error => showError(message, error));
      };
      if (replacement && document.querySelector("#recoverWifiOwner")) document.querySelector("#recoverWifiOwner").remove();
      if (!document.querySelector("#recoverWifiOwner")) {
        const recovery = document.createElement("details"); recovery.id = "recoverWifiOwner";
        recovery.innerHTML = '<summary>' + escapeHtml(L("wifiConnectLostMain")) + '</summary><p>' + escapeHtml(L("wifiConnectLostMainBody")) + '</p><form><label>' + escapeHtml(L("wifiConnectPin")) + '<input name="pin" type="password" inputmode="numeric" pattern="[0-9]{4,6}" maxlength="6" autocomplete="current-password"></label><button type="submit">' + escapeHtml(L("wifiConnectRecoverPin")) + '</button><button type="button" data-recover-passkey>' + escapeHtml(L("wifiConnectRecoverPasskey")) + '</button><p data-recovery-message role="status"></p></form>';
        if (single) {
          recovery.open = true;
          recovery.querySelector("summary").textContent = L("wifiConnectVerifyDevice");
          recovery.querySelector("p").textContent = replacement
            ? L("wifiConnectReplaceBody", { name: replacement.name, ending: replacement.mac.slice(-5) })
            : L("wifiConnectSingleBody");
          recovery.querySelector("[type=submit]").textContent = replacement ? L("wifiConnectSwitch") : L("wifiConnectVerifyPin");
          recovery.querySelector("[data-recover-passkey]").textContent = L("wifiConnectPasskey");
        }
        message.after(recovery);
        const form = recovery.querySelector("form"), output = recovery.querySelector("[data-recovery-message]");
        const recover = async (usePasskey) => {
          const pin = form.elements.pin.value;
          try { await runButton(form.querySelector(usePasskey ? "[data-recover-passkey]" : '[type="submit"]'), L("wifiConnectVerifying"), async () => {
            const switchInput = replacement ? { replace: true, replacement: { mac: replacement.mac, sessionId: replacement.sessionId, startedAt: replacement.startedAt } } : {};
            let payload = { recover: true, pin, ...switchInput };
            if (usePasskey) {
              const challenge = await call("/api/account/device-management/connect/options", { ...input, ...switchInput }, true), browser = await loadPasskeys();
              payload = { recover: true, ...switchInput, challengeId: challenge.challengeId, response: await browser.startAuthentication({ optionsJSON: challenge.options }) };
            } else if (!/^\d{4,6}$/.test(pin)) throw Error(L("wifiConnectPinFormat"));
            await protectedConnect(payload); form.reset();
          }, { controls: Array.from(form.elements) }); } catch (error) { showError(output, error); }
        };
        form.onsubmit = (event) => { event.preventDefault(); void recover(false); };
        form.querySelector("[data-recover-passkey]").hidden = !account.body.customer.passkeys || !window.PublicKeyCredential;
        form.querySelector("[data-recover-passkey]").onclick = () => { void recover(true); };
      }
      return;
    }
  }
  if (!result) throw new ApiError(408, L("wifiConnectPrepTimeout"));
  let request = result.request;
  if (["pending", "awaiting_code", "awaiting_confirmation"].includes(request.status)) {
    location.replace("/pair?mac=" + encodeURIComponent(hint.mac) + "&address=" + encodeURIComponent(hint.address) + "#key=" + key + "&request=" + encodeURIComponent(request.id)); return;
  }
  while (Date.now() < deadline && request.status === "connecting") {
    message.textContent = request.connectionPhase === "disconnecting" ? request.message : L("wifiConnectRouterWait");
    await new Promise((resolve) => setTimeout(resolve, 2000));
    request = (await call("/api/wifi/pairing/status", { id: request.id, key })).request;
  }
  if (request.status !== "connected") {
    if (!["pending", "awaiting_code", "connecting"].includes(request.status)) { try { history.replaceState(null, "", location.pathname + location.search); } catch (_) {} }
    throw new ApiError(408, request.message || L("wifiConnectNotConfirmed"));
  }
  if ((!request.deviceCapabilities || request.deviceCapabilities.mainDeviceSupported !== false) && (request.firstDevice || proof.recover)) { destination.searchParams.set("main-device", hint.mac); destination.hash = "home"; }
  if (request.deviceCapabilities && request.deviceCapabilities.mainDeviceSupported === false) destination.searchParams.delete("main-device");
  location.replace(finishStep ? onlineUrl() : destination.href);
}

async function connect() {
  reveal();
  watchedDisconnect = undefined;
  if (submitted) return;
  try {
    await runButton(button, L("wifiConnectConnecting"), async () => {
      const deadline = Date.now() + 120000;
      const accessResult = await requestJson(config.apiUrl + "/api/purchase/access", { cache: "no-store" });
      if (!accessResult.response.ok) throw responseError(accessResult.response, accessResult.body);
      if (accessResult.body.allowed === false) { location.replace(destination.href); return; }
      const login = new URL(config.hotspotLoginUrl);
      if (login.protocol !== "https:" || login.pathname !== "/login" || login.username || login.password || login.search || login.hash) {
        throw new ApiError(503, L("wifiConnectUnavailable"));
      }
      const policy = await requestJson(config.apiUrl + "/api/wifi/pairing/config", { cache: "no-store", credentials: "omit" });
      if (!policy.response.ok) throw responseError(policy.response, policy.body);
      if (policy.body.approvalRequired) { await protectedConnect(); return; }
      while (Date.now() < deadline) {
        message.textContent = L("wifiConnectPreparingStay");
        let result;
        try {
          result = await requestJson(config.apiUrl + "/api/account/hotspot-credentials", {
            credentials: "include", cache: "no-store",
          }, Math.max(1, Math.min(15000, deadline - Date.now())));
        } catch (error) {
          if (error.name !== "TimeoutError" && error.name !== "TypeError") throw error;
          message.textContent = L("wifiConnectSlow");
          await new Promise((resolve) => setTimeout(resolve, 2000));
          continue;
        }
        if (result.response.status === 401) {
          saveReturnPath(destination.pathname + destination.search + destination.hash);
          location.replace("/login"); return;
        }
        if (result.response.status === 202 && result.body.code === "HOTSPOT_PENDING") {
          await new Promise((resolve) => setTimeout(resolve, 2000)); continue;
        }
        if (!result.response.ok) throw responseError(result.response, result.body);
        if (!/^NC-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(result.body.username) || result.body.password !== result.body.username) {
          throw new ApiError(503, L("wifiConnectUnavailable"));
        }
        if (Date.now() >= deadline || submitted) break;
        form.action = login.href;
        form.elements.username.value = result.body.username;
        form.elements.password.value = result.body.password;
        // After the step, the router returns to "You're online" (#372), which
        // shows only once the network confirms this device; then Go to my home.
        form.elements.dst.value = finishStep ? onlineUrl() : destination.href;
        submitted = true;
        message.textContent = L("wifiConnectActivating");
        HTMLFormElement.prototype.submit.call(form);
        return;
      }
      throw new ApiError(408, L("wifiConnectStillPreparing"));
    });
  } catch (error) {
    const actions = [{ label: L("wifiConnectTryAgain"), run: connect }];
    if (["QUOTA_EXHAUSTED", "BUNDLE_EXPIRED"].includes(error.code)) actions.unshift({ label: L("wifiConnectRenew"), run: () => location.assign("/dashboard#managePlan") });
    showError(message, error, { actions });
  }
}

async function refreshDevices(explain = false) {
  const result = await requestJson(config.apiUrl + "/api/account/wifi-devices", { credentials: "include", cache: "no-store" });
  if (!result.response.ok) throw responseError(result.response, result.body);
  csrfToken = result.body.csrfToken || "";
  if (explain && !allSlotsInUse(result.body)) return;
  devices.innerHTML = wifiDeviceList(result.body);
  const operation = watchedDisconnect && (result.body.disconnects || []).find((item) => item.id === watchedDisconnect);
  if (operation) message.textContent = operation.message;
  devices.hidden = false;
  if (!controlsMounted) {
    controlsMounted = true;
    const container = document.getElementById("deviceManagement");
    container.hidden = false;
    void mountDeviceControls({ container, call: async (path, options = {}) => {
      const reply = await requestJson(config.apiUrl + path, { credentials: "include", ...options,
        headers: { "content-type": "application/json", "x-csrf-token": csrfToken } });
      if (!reply.response.ok) throw responseError(reply.response, reply.body);
      return reply.body;
    }, onChanged: () => refreshDevices() });
  }
  if (explain) message.textContent = L("wifiConnectSlotsFull", { count: result.body.deviceLimit });
  clearTimeout(devicePoll);
  devicePoll = setTimeout(async () => {
    if (!document.hidden) {
      try { await refreshDevices(); } catch (_) { scheduleRefresh(); }
    } else scheduleRefresh();
  }, 5000);
}
function scheduleRefresh() {
  clearTimeout(devicePoll);
  devicePoll = setTimeout(() => { if (!document.hidden && !devices.hidden) refreshDevices().catch(scheduleRefresh); else scheduleRefresh(); }, 5000);
}
devices.onclick = async (event) => {
  if (event.target.closest("[data-refresh-wifi]")) {
    try { await refreshDevices(); } catch (error) { showError(message, error); }
    return;
  }
  const target = event.target.closest("button[data-wifi-device]");
  if (!target) return;
  try {
    await runButton(target, L("wifiConnectRequesting"), async () => {
      const result = await requestJson(config.apiUrl + "/api/account/wifi-devices/disconnect", {
        method: "POST", credentials: "include", headers: { "content-type": "application/json", "x-csrf-token": csrfToken },
        body: JSON.stringify({ mac: target.dataset.wifiDevice, sessionId: target.dataset.wifiSession, startedAt: target.dataset.wifiStarted, retainApproval: true }),
      });
      if (!result.response.ok) throw responseError(result.response, result.body);
      watchedDisconnect = result.body.operation && result.body.operation.id;
      devices.innerHTML = wifiDeviceList(result.body);
      message.textContent = L("wifiConnectDisconnectRequested");
      scheduleRefresh();
    });
  } catch (error) { showError(message, error); }
};
button.onclick = connect;
// Finish Wi-Fi sign-in (#372): this device, the bundle and what's left of it,
// and a Personal Unlimited bundle's device slots; Connect this device or Not now.
async function showFinish() {
  const dashboard = await requestJson(config.apiUrl + "/api/account/dashboard", { credentials: "include", cache: "no-store" });
  if (!dashboard.response.ok) throw responseError(dashboard.response, dashboard.body);
  const bundle = dashboard.body.activeBundle || null;
  let slots = null;
  if (bundle?.accessType === "personal_unlimited") {
    try {
      const devices = await requestJson(config.apiUrl + "/api/account/device-management", { credentials: "include", cache: "no-store" });
      if (devices.response.ok) slots = devices.body.slots || null;
    } catch (_) { /* The step still shows without its slots row. */ }
  }
  const lang = currentLanguage(), L = (key) => format(key, {}, lang), card = document.getElementById("wifiConnect"), facts = document.getElementById("finishFacts"), later = document.getElementById("finishLater");
  card.querySelectorAll("[data-finish-l]").forEach((node) => { node.textContent = L(node.dataset.finishL); });
  facts.innerHTML = finishFacts({ bundle, slots }); facts.hidden = !facts.children.length;
  message.textContent = ""; button.textContent = L("finishConnect");
  later.textContent = L("finishLater"); later.href = destination.pathname + destination.search + destination.hash;
  document.documentElement.lang = lang;
  document.body.setAttribute("data-wifi-finish", "");
  reveal();
}
// Hotspot landing: how to get online, each choice carrying this device's Wi-Fi details.
function showLanding(evidence) {
  const landing = document.getElementById("hotspotLanding");
  if (!landing) return false;
  const lang = currentLanguage(), L = (key) => format(key, {}, lang);
  localize(landing, lang);
  landing.querySelectorAll("[data-hotspot-link]").forEach((link) => { link.href = withWifiHint(link.dataset.hotspotLink); });
  if (evidence?.network?.state === "confirmed") document.getElementById("hotspotWifi").textContent = L("hotspotOnWifi");
  // The network's own state (public /api/status), with its dot, and the
  // hotspot's name in the lede when the owner has set one (#404).
  void fetchNetworkInfo(config.apiUrl).then(({ status, hotspotName }) => {
    document.getElementById("hotspotStatus").dataset.status = status;
    document.getElementById("hotspotStatusText").textContent = L(`hotspotStatus_${status}`);
    const name = hotspotName && (hotspotName[lang] || hotspotName.en);
    if (name) document.getElementById("hotspotLede").textContent = format("hotspotLedeNamed", { name }, lang);
  });
  reveal();
  document.body.setAttribute("data-hotspot-landing", "");
  landing.hidden = false;
  return true;
}
window.addEventListener("pageshow", () => {
  form.elements.username.value = ""; form.elements.password.value = ""; submitted = false;
});
document.addEventListener("visibilitychange", () => { if (!document.hidden && !devices.hidden) refreshDevices().catch(scheduleRefresh); });
if (params.has("router-error")) {
  markReady(); reveal();
  message.textContent = L("wifiConnectRouterRefused");
  refreshDevices(true).catch(() => {});
} else void (async () => {
  // Onboarding also arrives here after a paid account renewal. Complete only
  // necessary Wi-Fi work; an existing connection or an uncertain request path
  // goes to the dashboard without asserting internet success.
  try {
    const evidence = await fetchConnectivity(config.apiUrl);
    // Ready once the answer decides what shows (#759), not before.
    markReady();
    if (evidence.account.state !== "authenticated") {
      funnelStep("wifi_page");
      // A plain visit gets the landing's choices (canvas: PhoneHotspot); a
      // requested destination keeps today's direct sign-in.
      if (!params.has("next") && showLanding(evidence)) return;
      saveReturnPath(destination.pathname + destination.search + destination.hash);
      location.replace(withWifiHint("/login")); return;
    }
    if (!config.hotspotLoginUrl || evidence.network.state !== "confirmed" || evidence.hotspot.state === "authenticated" || !wifiHint()) { location.replace(destination.href); return; }
    // A claimed Personal Unlimited gift is intentionally still waiting for
    // its first connection. The server checks ownership and starts it during
    // the device request; this flag does not grant access by itself.
    const startingSavedBundle = ["claimed", "paid"].includes(params.get("start"));
    if (!startingSavedBundle && ["expired", "exhausted", "none"].includes(evidence.subscription.state)) {
      location.replace(destination.pathname === "/dashboard" && !destination.hash ? "/onboarding.html" : destination.href); return;
    }
    if (finishStep) await showFinish(); else await connect();
  } catch (error) {
    // The public landing is useful even when the account/network check fails.
    markReady();
    if (!params.has("next") && showLanding(null)) return;
    if (!wifiHint()) { location.replace(destination.href); return; }
    reveal();
    showError(message, error, { actions: [{ label: L("wifiConnectTryAgain"), run: connect }, { label: L("wifiConnectOpenDashboard"), run: () => location.replace(destination.href) }] });
  }
})();

}
