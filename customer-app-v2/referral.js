// Did a friend invite you? (#633, canvas: PhoneReferral). New customers who
// tap "I'm new" on the Wi-Fi page pass here before Buy a bundle and can type
// the code a friend sent them. Check asks the API (as the invitation page
// does); a valid code is saved on this device for the first checkout. Someone
// who already holds a valid saved code (a friend's link), and any visit while
// referrals are switched off, goes straight to Buy a bundle.
import { requestJson } from "./compat.js";
import { escapeHtml as h } from "/shared/safe-html.js";
import { format, getPreferredLanguage } from "/shared/i18n.js";
import { currentLanguage } from "/shared/ui/dom.js";

document.documentElement.lang = getPreferredLanguage();
const api = window.NDAHI_CONFIG.apiUrl, $ = (selector) => document.querySelector(selector);
const L = (key, values) => format(key, values || {}, currentLanguage());
const num = (n) => Number(n || 0).toLocaleString(currentLanguage() === "fr" ? "fr-FR" : "en-US").replace(/[   ]/g, " ");
const length = (hours) => (hours % 24 === 0 && hours >= 48 ? L("invDays", { count: hours / 24 }) : L("invHours", { count: hours }));
const KEY = "ndahi-referral", FORMAT = /^[A-Za-z]{1,8}-[A-Za-z0-9]{3}$/;
// The Wi-Fi details this device arrived with stay on every link onward.
const onward = (path) => path + location.search;
const saved = () => { try { return localStorage.getItem(KEY) || ""; } catch { return ""; } };
const save = (code) => { try { if (code) localStorage.setItem(KEY, code); else localStorage.removeItem(KEY); } catch { /* The code goes with this visit only. */ } };
const get = async (path) => { const { response, body } = await requestJson(api + path, { cache: "no-store" }); return response.ok ? body : null; };
const lookup = async (code) => (FORMAT.test(code) ? (await get(`/api/referrals/${encodeURIComponent(code)}`)) || { valid: false } : { valid: false });
let programme = { enabled: true }, state = "enter", invite = null;

function render() {
  const points = { points: num(programme.welcomePoints), friend: num(programme.referrerPoints) };
  $("#referralTop").textContent = L("rfTop");
  $("#referralBack").setAttribute("aria-label", L("rfBack"));
  $("#referralEyebrow").textContent = L("rfEyebrow");
  $("#referralTitle").textContent = L("rfTitle");
  $("#referralLead").textContent = programme.freeBundle ? L("rfLead", { ...points, bundle: length(programme.freeBundle.validityHours) }) : L("rfLeadPoints", points);
  $("#referralLabel").textContent = L("rfCodeLabel");
  $("#referralCheck").textContent = L("rfCheck");
  $("#referralHelp").textContent = L("rfHelp");
  const input = $("#referralCode");
  input.setAttribute("aria-invalid", String(state === "invalid"));
  input.dataset.state = state;
  $("#referralResult").innerHTML = state === "valid" ? `<div class="referral__valid" role="status" id="referralMessage" tabindex="-1"><span class="referral__tick" aria-hidden="true">✓</span><span><strong>${h(invite.firstName ? L("rfValidTitle", { name: invite.firstName }) : L("rfValidTitleFriend"))}</strong> ${h(L("rfValidLine", { points: num(invite.welcomePoints) }))}</span><button type="button" class="referral__remove" id="referralRemove">${h(L("rfRemove"))}</button></div>`
    : state === "invalid" ? `<p class="referral__invalid" role="alert" id="referralMessage" tabindex="-1"><strong>${h(L("rfInvalidTitle"))}</strong> ${h(L("rfInvalidLine"))}</p>` : "";
  $("#referralSteps").innerHTML = [L("rfStep1"), L("rfStep2", points), L("rfStep3")].map((line, i) => `<li><span class="referral__n">${i + 1}</span><span>${h(line)}</span></li>`).join("");
  $("#referralFine").textContent = L("rfFine");
  const buy = $("#referralBuy"), login = $("#referralLogin");
  buy.textContent = L(state === "valid" ? "rfValidBtn" : state === "invalid" ? "rfInvalidBtn" : "rfEnterBtn");
  buy.href = onward("/onboarding.html");
  login.textContent = L("rfHaveAccount");
  $("#referralBack").href = onward("/hotspot");
  const remove = $("#referralRemove");
  if (remove) remove.onclick = () => { save(""); invite = null; state = "enter"; input.value = ""; render(); input.focus(); };
  document.body.dataset.referralState = state;
}

async function check() {
  const input = $("#referralCode"), button = $("#referralCheck"), code = input.value.trim().toUpperCase();
  if (!code) { input.focus(); return; }
  button.disabled = true;
  try { invite = await lookup(code); } catch { invite = { valid: false }; }
  button.disabled = false;
  state = invite.valid ? "valid" : "invalid";
  if (invite.valid) { save(invite.code); input.value = invite.code; } else save("");
  render();
  // Focus goes to the message, so it is read out and seen.
  $("#referralMessage")?.focus();
}

async function start() {
  const kept = saved();
  let known = null;
  try { [programme, known] = await Promise.all([get("/api/referrals").then((answer) => answer || { enabled: true }), kept ? lookup(kept) : null]); } catch { /* The step still shows; Check says what it finds. */ }
  // A friend's link already gave a valid code, or codes aren't taken now: on to Buy a bundle.
  if (known?.valid || programme.enabled === false) { if (kept && !known?.valid) save(""); location.replace(onward("/onboarding.html")); return; }
  if (kept) save("");
  render();
  $("#referral").hidden = false;
  $("#referralForm").onsubmit = (event) => { event.preventDefault(); void check(); };
  $("#referralCode").oninput = () => { if (state !== "enter") { state = "enter"; invite = null; save(""); const at = $("#referralCode").selectionStart; render(); $("#referralCode").setSelectionRange(at, at); } };
}
start();
