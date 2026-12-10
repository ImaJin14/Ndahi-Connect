import { sessionStore, requestJson, randomId } from "./compat.js";
import { withWifiHint } from "./hotspot-path.js";
import "./qr-scan.js";
import { wifiHint } from "./wifi-pairing.js";
import { format, getPreferredLanguage } from "/shared/i18n.js";
import { localize } from "/shared/ui/dom.js";

// Use a voucher (canvas: PhoneVoucher). On NDAHI Wi-Fi the code alone
// connects this device (#684): Activate and connect, then You're connected
// with Save to my account. Where that is switched off, or off NDAHI Wi-Fi, the
// code is carried to Sign in as before (#636).
const lang = getPreferredLanguage(), L = (key, values) => format(key, values || {}, lang);
document.documentElement.lang = lang;
localize(document, lang);
const $ = (id) => document.getElementById(id), api = window.NDAHI_CONFIG.apiUrl;
const input = $("voucherCode"), fragment = new URLSearchParams(location.hash.slice(1)), query = new URLSearchParams(location.search);
input.value = sessionStore.get("ndahi-voucher-entry") || fragment.get("voucher") || "";
sessionStore.remove("ndahi-voucher-entry");
if (fragment.has("voucher")) { try { history.replaceState(null, "", location.pathname + location.search); } catch (_) { /* Optional browser history. */ } }
for (const [id, path] of [["voucherBack", "/hotspot"], ["voucherGift", "/claim.html"], ["voucherSignIn", "/login"]]) {
  $(id).href = withWifiHint(path);
}
function carryCode(path, key) {
  const code = input.value.trim(), target = new URL(withWifiHint(path), location.origin);
  // A fragment stays on this device and is removed on arrival if storage is blocked.
  if (code && !sessionStore.set(key, code)) target.hash = new URLSearchParams({ voucher: code }).toString();
  if (!code) sessionStore.remove(key);
  location.assign(target.pathname + target.search + target.hash);
}

// What this browser started with a code: its key (the proof for Save to my
// account), the code and this device's Wi-Fi details (the other proof, #767:
// the code typed again on the same device), and what the voucher gives. Kept
// in this browser only.
const SAVED = "ndahi-voucher-device";
const remembered = () => { try { return JSON.parse(localStorage.getItem(SAVED) || sessionStore.get(SAVED) || "null"); } catch (_) { return null; } };
function remember(value) {
  const text = JSON.stringify(value);
  try { localStorage.setItem(SAVED, text); } catch (_) { /* Session storage below. */ }
  sessionStore.set(SAVED, text);
}
function forget() {
  try { localStorage.removeItem(SAVED); } catch (_) { /* Nothing kept. */ }
  sessionStore.remove(SAVED);
}

const status = $("voucherStatus"), submit = $("voucherSubmit");
function say(text, quiet = false) {
  status.textContent = text || ""; status.hidden = !text;
  status.classList.toggle("voucher-entry__status--quiet", quiet);
  status.setAttribute("role", quiet ? "status" : "alert");
}
// No camera here, e.g. the Wi-Fi sign-in pop-up (qr-scan.js): stay and say so.
document.addEventListener("qrscanunavailable", (event) => { event.preventDefault(); say(event.detail.message, true); });
const post = (path, payload, credentials = "omit") => requestJson(api + path, { method: "POST", cache: "no-store", credentials,
  headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// "unlimited data for 7 days on 1 device", from what the voucher gives.
function terms(v) {
  const hours = Number(v.validityHours) || 0, devices = Number(v.deviceLimit) || 1;
  return { data: v.quotaBytes == null ? L("voucherDoneUnlimited") : L("voucherDoneGb", { amount: (v.quotaBytes / 1e9).toLocaleString(lang === "fr" ? "fr" : "en-GB", { maximumFractionDigits: 1 }) }),
    length: hours >= 48 && hours % 24 === 0 ? L("voucherDoneDays", { count: hours / 24 }) : hours === 24 ? L("voucherDoneDay") : L("voucherDoneHours", { count: hours }),
    devices: devices === 1 ? L("voucherDoneDevice") : L("voucherDoneDevices", { count: devices }) };
}
function showDone(voucher) {
  const line = $("voucherDoneLine"), code = document.createElement("strong");
  // As the slip prints it and Home shows it: without the NC- prefix.
  code.textContent = String(voucher.code || "").replace(/^NC-/i, "");
  line.replaceChildren(L("voucherDoneBefore"), code, L("voucherDoneAfter", terms(voucher)));
  $("voucherSave").href = "/login?next=" + encodeURIComponent("/voucher-entry.html?save=1");
  $("voucherEntering").hidden = true; $("voucherDone").hidden = false;
  document.title = L("voucherDoneTitle") + " — NDAHI Connect";
  $("voucherDoneTitle").focus({ preventScroll: true });
}

// Activate and connect: the same request until the router has prepared the
// bundle and queued this device, then its status until the router confirms.
async function activate(hint) {
  const kept = remembered(), code = input.value.trim(), device = { mac: hint.mac, address: hint.address };
  const key = kept && kept.entered === code && kept.key ? kept.key : randomId();
  remember({ key, entered: code, device });
  const payload = { code, mac: hint.mac, address: hint.address, key }, deadline = Date.now() + 120000;
  let request, voucher;
  say(L("voucherEntryPreparing"), true);
  while (Date.now() < deadline && !request) {
    const result = await post("/api/wifi/pairing/voucher", payload);
    if (result.response.status === 404 && result.body.code === "VOUCHER_CONNECT_OFF") return carryCode("/login?voucher=1", "ndahi-voucher-entry");
    if (result.response.status === 401) { forget(); return say(L("voucherEntryWrong")); }
    if (result.response.status === 429) return say(L("voucherEntryLocked"));
    if (!result.response.ok) return say(result.body.error || L("voucherEntryFailed"));
    voucher = result.body.voucher; request = result.body.request;
    if (!request) await wait(2000);
  }
  if (!request) return say(L("voucherEntrySlow"));
  remember({ key, entered: code, device, voucher });
  say(L("voucherEntryConnecting"), true);
  while (Date.now() < deadline && request.status === "connecting") {
    await wait(2000);
    const result = await post("/api/wifi/pairing/status", { id: request.id, key });
    if (result.response.ok) request = result.body.request;
    else if (result.response.status !== 429) return say(result.body.error || L("voucherEntryFailed"));
  }
  if (request.status !== "connected") return say(request.status === "connecting" ? L("voucherEntrySlow") : request.message || L("voucherEntryFailed"));
  say("");
  showDone(voucher);
}

let codeConnect = false;
$("voucherEntryForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const hint = wifiHint();
  if (!codeConnect || !hint) return carryCode("/login?voucher=1", "ndahi-voucher-entry");
  if (submit.disabled || !input.value.trim()) return;
  submit.disabled = true; input.readOnly = true;
  try { await activate(hint); } catch (_) { say(L("voucherEntryFailed")); }
  finally { submit.disabled = false; input.readOnly = false; }
});
$("voucherGift").addEventListener("click", (event) => {
  event.preventDefault();
  carryCode("/claim.html", "ndahi-claim-code");
});

// Save to my account: back here signed in, the voucher this browser started
// moves to the account, and the account's home opens. A browser that typed
// the code again on this device (another sign-in window, the browser app)
// saves it with that code and the device's Wi-Fi details (#767).
async function save() {
  const kept = remembered(), note = $("voucherSaveStatus");
  const tell = (text, quiet) => { note.textContent = text; note.hidden = !text; note.classList.toggle("voucher-entry__status--quiet", Boolean(quiet)); };
  if (kept && kept.voucher) showDone(kept.voucher);
  if (!kept || !kept.key) { say(L("voucherSaveMissing")); return; }
  tell(L("voucherSaveSaving"), true);
  try {
    const session = await requestJson(api + "/api/account/dashboard", { cache: "no-store", credentials: "include" });
    if (session.response.status === 401) { location.replace("/login?next=" + encodeURIComponent("/voucher-entry.html?save=1")); return; }
    const device = wifiHint() || kept.device, typed = kept.entered && device && device.mac && device.address ? { code: kept.entered, mac: device.mac, address: device.address } : {};
    const result = await requestJson(api + "/api/account/device-management/voucher-save", { method: "POST", cache: "no-store", credentials: "include",
      headers: { "content-type": "application/json", "x-csrf-token": session.body.csrfToken || "" }, body: JSON.stringify({ key: kept.key, ...typed }) });
    if (result.response.ok) { forget(); location.replace("/dashboard"); return; }
    if (result.response.status === 404) forget();
    const words = { ACTIVE_BUNDLE_EXISTS: "voucherSaveBusy", VOUCHER_CODE_WRONG: "voucherEntryWrong", VOUCHER_CODE_LOCKED: "voucherEntryLocked" }[result.body.code];
    tell(words ? L(words) : result.response.status === 404 ? L("voucherSaveMissing") : result.body.error || L("voucherSaveFailed"));
  } catch (_) { tell(L("voucherSaveFailed")); }
}

// The code path is offered only where the server says it is on and this
// device is on NDAHI Wi-Fi; otherwise the page reads as before.
void (async () => {
  if (query.get("save") === "1") { await save(); return; }
  if (!wifiHint()) return;
  try {
    const config = await requestJson(api + "/api/wifi/pairing/config", { cache: "no-store", credentials: "omit" });
    codeConnect = Boolean(config.response.ok && config.body.voucherConnect);
  } catch (_) { codeConnect = false; }
  if (!codeConnect) return;
  submit.textContent = L("voucherEntryActivate");
  $("voucherNote").textContent = L("voucherEntryOnce");
})();
