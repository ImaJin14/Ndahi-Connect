import { ApiError, responseError, showError, saveReturnPath } from "./errors.js";
import { afterSignInPath, withWifiHint } from "./hotspot-path.js";
import { paidConnectionPath } from "./paid-connection.js";
import { applyNetworkStatus, fetchNetworkStatus } from "./network-status.js";
import { runButton } from "/shared/pending.js";
import { formValues, sessionStore, requestJson, loadPasskeys, markReady } from "./compat.js";
import { escapeHtml as h } from "/shared/safe-html.js";
import { completeSignIn } from "./sign-in-request.js";
import { migrateLegacyCheckout } from "./checkout-store.js";
import { wifiHint, startWifiRequest } from "./wifi-pairing.js";
import { mountPrivateMacAdvisory } from "./private-mac-advisory.js";
import { randomId } from "./compat.js";
import { mountThemeToggle } from "./portal-nav.js";
import { format } from "/shared/i18n.js";
import { currentLanguage } from "/shared/ui/dom.js";
import { savedVoucherScan } from "./voucher-qr-context.js";
import { funnelStep } from "./funnel.js";
// The page's words (canvas: PhoneLogin, #405) come from the shared strings.
// English unless French was chosen in Account, as on the dashboard; the HTML
// ships lang="en", so set it first (#762: the page was always English).
try { if (localStorage.getItem("ndahi-lang") === "fr") document.documentElement.lang = "fr"; } catch (_) { /* English */ }
const L = (key, values) => format(key, values || {}, currentLanguage());
document.querySelectorAll("[data-l]").forEach((node) => { node.textContent = L(node.dataset.l); });
document.querySelectorAll("[data-l-label]").forEach((node) => node.setAttribute("aria-label", L(node.dataset.lLabel)));

mountThemeToggle();
mountPrivateMacAdvisory();

migrateLegacyCheckout();
const api = window.NDAHI_CONFIG.apiUrl, $ = (selector) => document.querySelector(selector);
// A gift slip's QR opens /login?claim=<code> (#254); the claim page takes it from there.
const claimCode = new URLSearchParams(location.search).get("claim");
if (claimCode !== null) location.replace(withWifiHint("/claim.html" + (claimCode ? "?code=" + encodeURIComponent(claimCode) : "")));
$("#claimLink").href = withWifiHint("/claim.html");
$("#claimLink").addEventListener("click", () => {
  const code = $("#login").code.value.trim();
  if (code) {
    if (!sessionStore.set("ndahi-claim-code", code)) {
      const target = new URL($("#claimLink").href); target.hash = new URLSearchParams({ voucher: code }).toString();
      $("#claimLink").href = target.href;
    }
  } else sessionStore.remove("ndahi-claim-code");
});
let accessToken = "", accessMode = "", accountOnly = new URLSearchParams(location.search).get("account") === "1";
const connectionPayment = new URLSearchParams(location.search).get("connectionPayment");
const signedInDestination = (finishStep = false) => connectionPayment
  ? paidConnectionPath(connectionPayment) : afterSignInPath(accountOnly, { finishStep });
const runLogin = (button, text, task) => runButton(button, text, task, {
  controls: [$("#loginSubmit"), $("#changeDetails"), $("#customerPasskeyLogin")],
});
fetchNetworkStatus(api).then((status) => {
  applyNetworkStatus($(".network-state"), status);
  applyNetworkStatus($(".panel-network"), status);
});
const loginNotice = sessionStore.get("ndahi-login-notice");
if (loginNotice) {
  $("#message").textContent = loginNotice;
  sessionStore.remove("ndahi-login-notice");
}
function toggleSecret(inputSelector, buttonSelector) {
  const input = $(inputSelector), button = $(buttonSelector),
    show = input.type === "password";
  input.type = show ? "text" : "password";
  button.textContent = show ? L("signinHide") : L("signinShow");
  button.setAttribute("aria-pressed", String(show));
  input.focus();
}
$("#togglePin").onclick = () => toggleSecret("#customerPin", "#togglePin");
// Phase 6 (canvas: PhoneLogin): phone + PIN, or a passkey. "Use a voucher code"
// is the secondary path: phone + voucher, then the PIN (or a new one for a
// first voucher), with the main-device approval gate as before.
let loginMode = "pin";
function setMode(mode) {
  loginMode = mode;
  document.body.dataset.loginMode = mode;
  accessToken = ""; accessMode = "";
  showSetup("");
  const form = $("#login");
  form.phone.readOnly = false; form.code.readOnly = false;
  form.code.required = mode === "voucher";
  $("#credentialStep").hidden = mode === "voucher";
  $("#customerPin").required = mode === "pin";
  $("#pinLabel").textContent = L("signinPin");
  $("#customerPin").autocomplete = "current-password";
  $("#forgotPin").hidden = false;
  $("#confirmPinLabel").hidden = true; $("#confirmPin").required = false;
  $("#changeDetails").hidden = true;
  $("#customerPin").value = ""; $("#confirmPin").value = "";
  $("#loginSubmit").textContent = submitLabel();
  $("#message").textContent = "";
}
// Create your PIN (canvas: PhoneLogin, setup; #762): after a paid guest
// checkout ("checkout") or a voucher for an account with no PIN yet
// ("voucher"). The heading says so, the number (and code) are read-only, and
// the alternatives, Claim link and "New to NDAHI?" step aside.
let setupState = "";
function showSetup(state) {
  setupState = state;
  if (state) document.body.dataset.loginSetup = state; else delete document.body.dataset.loginSetup;
  $("#loginTitle").textContent = L(state ? "signinSetupTitle" : "signinTitle");
  $("#loginLede").textContent = L(state === "checkout" ? "signinSetupCheckoutLede" : state === "voucher" ? "signinSetupVoucherLede" : "signinLede");
}
function submitLabel() {
  if (setupState) return L("signinSetupSubmit");
  return loginMode === "pin" || accessToken ? L("signinSubmit") : L("signinContinue");
}
function showPinFields(creating) {
  $("#credentialStep").hidden = false;
  $("#customerPin").required = true;
  $("#pinLabel").textContent = creating ? L("signinCreatePin") : L("signinPin");
  $("#customerPin").autocomplete = creating ? "new-password" : "current-password";
  $("#forgotPin").hidden = creating;
  $("#confirmPinLabel").hidden = !creating;
  $("#confirmPin").required = creating;
}
$("#useVoucherCode").onclick = () => { setMode("voucher"); $("#login").code.focus(); };
$("#usePinSignIn").onclick = () => { setMode("pin"); $("#login").phone.focus(); };
setMode(new URLSearchParams(location.search).get("voucher") === "1" ? "voucher" : "pin");
const voucherFragment = new URLSearchParams(location.hash.slice(1));
const voucherEntry = sessionStore.get("ndahi-voucher-entry") || voucherFragment.get("voucher");
sessionStore.remove("ndahi-voucher-entry");
if (voucherEntry && loginMode === "voucher") $("#login").code.value = voucherEntry;
if (voucherFragment.has("voucher")) {
  voucherFragment.delete("voucher");
  try { history.replaceState(null, "", location.pathname + location.search + (voucherFragment.toString() ? "#" + voucherFragment : "")); } catch (_) { /* Optional browser history. */ }
}
$("#toggleConfirmPin").onclick = () => toggleSecret("#confirmPin", "#toggleConfirmPin");
async function call(path, data) {
  const { response, body: result } = await requestJson(api + path, { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
  if (!response.ok) throw responseError(response, result);
  return result;
}
function showAccountCredentials() {
  showSetup(accessMode === "setup" ? "voucher" : "");
  showPinFields(accessMode === "setup");
  $("#changeDetails").hidden = false;
  $("#customerPin").focus();
}
// After a paid guest checkout (/login?setup=checkout, &from=scan for a scan's
// purchase): the API's one-use, 10-minute grant (an HttpOnly cookie) says
// which payment and number. Without it, the setup has ended (or was used).
const pageQuery = new URLSearchParams(location.search);
const maskedPhone = (value) => {
  const digits = String(value || "").replace(/\D/g, "").replace(/^237(?=\d{9}$)/, "");
  return digits.length === 9 ? `${digits[0]}•• •• ${digits.slice(5, 7)} ${digits.slice(7)}` : "";
};
function showSetupEnded() {
  checkoutGrant = Promise.resolve(null);
  setMode("pin");
  $("#login").phone.value = "";
  document.body.dataset.setupEnded = "";
  const notice = $("#setupNotice");
  notice.querySelectorAll("[data-l]").forEach((node) => { node.textContent = L(node.dataset.l); });
  notice.hidden = false;
}
// Nothing reads a challenge saved by the old pages any more (#762): drop it.
sessionStore.remove("ndahi-login-challenge");
let checkoutGrant = null;
if (pageQuery.get("setup") === "checkout") {
  setMode("pin");
  showSetup("checkout");
  showPinFields(true);
  $("#login").phone.readOnly = true;
  $("#loginSubmit").textContent = submitLabel();
  checkoutGrant = requestJson(api + "/api/account/setup/checkout", { credentials: "include", cache: "no-store" }).then(({ response, body }) => {
    if (!response.ok) throw responseError(response, body);
    if (setupState === "checkout") $("#login").phone.value = maskedPhone(body.phone);
    return { paymentId: body.paymentId, phone: body.phone };
  }).catch((error) => {
    if (error instanceof ApiError && (error.status === 401 || error.status === 404 || error.code === "SETUP_ACCESS_EXPIRED")) { showSetupEnded(); return null; }
    showError($("#message"), error, { actions: [{ label: L("signinTryAgain"), run: () => location.reload() }] });
    return null;
  });
}
async function createCheckoutPin(input) {
  if (input.pin !== input.confirmPin) throw new ApiError(400, L("signinPinMismatch"));
  const grant = await checkoutGrant;
  if (!grant) return;
  try {
    await completeSignIn(api, "/api/account/setup/pin", { checkoutSetup: true, pin: input.pin, confirmPin: input.confirmPin }, grant.phone);
  } catch (error) {
    // Expired or already used (another tab): say so, never ask to pay again.
    if (error instanceof ApiError && error.status === 401) { showSetupEnded(); return; }
    throw error;
  }
  sessionStore.set("ndahi-email-setup-prompt", "1");
  // Signed up after paying; afterSignInPath counts every other sign-in.
  funnelStep("signed_in");
  const scanReturn = pageQuery.get("from") === "scan" && savedVoucherScan();
  location.replace(scanReturn ? withWifiHint("/voucher-connect.html") : await paidConnectionPath(grant.paymentId));
}
$("#login").onsubmit = async (event) => {
  event.preventDefault();
  const button = $("#loginSubmit");
  try {
    await runLogin(button, setupState ? L("signinSetupCreating") : loginMode === "pin" || accessToken ? "Signing in…" : "Checking…", async () => {
      $("#message").textContent = "";
      const input = formValues(event.target);
      if (setupState === "checkout") {
        await createCheckoutPin(input);
        return;
      }
      if (loginMode === "pin") {
        await completeSignIn(api, "/api/account/login/pin", { phone: input.phone, pin: input.pin }, input.phone);
        location.replace(await signedInDestination(true));
        return;
      }
      if (!accessToken) {
        const result = await call("/api/account/access/begin", {
          phone: input.phone, code: input.code,
        });
        accessToken = result.token;
        accessMode = result.mode;
        event.target.phone.readOnly = true;
        event.target.code.readOnly = true;
        if (result.deviceApprovalRequired && !accountOnly) {
          const hint = wifiHint(), gate = document.createElement("section");
          gate.id = "deviceAccessGate"; gate.className = "card";
          gate.innerHTML = '<h2>Request access from your main device</h2><p>This device will stay offline until your main device approves it and supplies a code.</p><button type="button" data-request-access>Request access</button><button type="button" data-account-signin>Sign in to account settings</button><p data-access-message role="status"></p>';
          event.target.hidden = true; event.target.after(gate);
          document.querySelectorAll(".alternative-actions,.login-alternatives").forEach((element) => { element.hidden = true; });
          const requestButton = gate.querySelector("[data-request-access]"); let key;
          requestButton.hidden = !hint;
          requestButton.onclick = async () => {
            try { await runButton(requestButton, "Requesting…", async () => {
              if (!key) key = randomId();
              const reply = await startWifiRequest((payload) => call("/api/wifi/pairing/request", payload), { phone: input.phone, code: input.code, key, mac: hint.mac, address: hint.address, protocol: 3 }, (next) => { key = next; });
              location.href = "/pair?mac=" + encodeURIComponent(hint.mac) + "&address=" + encodeURIComponent(hint.address) + "#key=" + key + "&request=" + encodeURIComponent(reply.request.id);
            }, { controls: Array.from(gate.querySelectorAll("button")) }); } catch (error) { showError(gate.querySelector("[data-access-message]"), error); }
          };
          gate.querySelector("[data-account-signin]").onclick = () => {
            accountOnly = true; saveReturnPath("/dashboard#account");
            try { const url = new URL(location.href); url.searchParams.set("account", "1"); history.replaceState(null, "", url.href); } catch (_) {}
            gate.remove(); event.target.hidden = false;
            document.querySelectorAll(".alternative-actions,.login-alternatives").forEach((element) => { element.hidden = false; });
            showAccountCredentials();
          };
          if (!hint) {
            gate.querySelector("[data-access-message]").textContent = "The Wi-Fi sign-in page did not identify this device. Open Wi-Fi sign-in again to request access. You do not need the account owner's PIN to request Wi-Fi access.";
            try {
              const target = new URL(window.NDAHI_CONFIG.hotspotLoginUrl);
              if (target.protocol === "https:" && !target.username && !target.password) {
                const link = document.createElement("a"); link.href = target.href; link.textContent = "Open Wi-Fi sign-in";
                gate.appendChild(link); link.focus();
              }
            } catch (_) { gate.querySelector("[data-account-signin]").focus(); }
          } else requestButton.focus();
        } else showAccountCredentials();
        return;
      }
      if (accessMode === "setup" && input.pin !== input.confirmPin) throw new ApiError(400, L("signinPinMismatch"));
      await completeSignIn(api, "/api/account/access/complete", {
        token: accessToken, pin: input.pin,
        ...(accessMode === "setup" ? { confirmPin: input.confirmPin } : {}),
      }, input.phone);
      location.replace(await signedInDestination());
    });
  } catch (error) {
    showError($("#message"), error);
  } finally {
    if (!button.disabled) button.textContent = submitLabel();
  }
};
$("#changeDetails").onclick = () => {
  setMode("voucher");
  $("#login").phone.focus();
};
$("#customerPasskeyLogin").onclick = async () => {
  const button = $("#customerPasskeyLogin"),
    phone = document.querySelector('[name="phone"]').value;
  if (!phone.trim()) {
    $("#message").textContent = "Enter your phone number before using a passkey.";
    document.querySelector('[name="phone"]').focus();
    return;
  }
  try {
    await runLogin(button, "Waiting for device…", async () => {
      $("#message").textContent = "";
      const passkeyBrowser = await loadPasskeys();
      const result = await call("/api/account/passkey/options", { phone });
      const credential = await passkeyBrowser.startAuthentication({
        optionsJSON: result.options,
      });
      await completeSignIn(api, "/api/account/passkey/verify", { challengeId: result.challengeId, response: credential }, phone);
      location.replace(await signedInDestination(true));
    });
  } catch (error) {
    showError($("#message"), error, {
      context: "passkey",
      actions: [
        { label: "Try passkey again", run: () => $("#customerPasskeyLogin").click() },
        { label: "Use your PIN", run: () => { setMode("pin"); document.querySelector("#customerPin").focus(); } },
      ],
    });
  }
};
// The button ships disabled so a slow captive-portal connection cannot submit
// the form natively (credentials in a GET URL) before this module has loaded.
$("#loginSubmit").disabled = false;
if (!window.PublicKeyCredential || !navigator.credentials) $("#customerPasskeyLogin").hidden = true;
markReady();

if (new URLSearchParams(location.search).get("payment") === "confirmed") {
  document.querySelector("#message").textContent = "Payment confirmed. Sign in with your account PIN to view your voucher and bundle.";
}
// "Forgot PIN?" takes the number already typed along (PhoneForgotPin, #399).
document.getElementById("forgotPin")?.addEventListener("click", () => {
  try { const phone = document.querySelector('#login [name="phone"]')?.value.trim(); if (phone) sessionStorage.setItem("ndahi-forgot-phone", phone); } catch {}
});
