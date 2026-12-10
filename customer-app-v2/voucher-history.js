// Internet → Vouchers (owner, 10 Dec, #761; canvas PhoneInternet tab=vouchers,
// history some/none/saved/many, open qr/row): Enter a voucher code, the
// voucher in use (Show QR in the card, Print slip, Copy code, Download PDF),
// the saved ones not used yet, then the used ones, newest first, 6 a page. A
// used row opens to Copy code and Download PDF. With more than one page,
// All · Expired · Used up and Newer/Older. Every word in English and French;
// dates in the customer's language, in Douala time. From 768px (the
// responsive layout) desktop keeps "Got a voucher?" and Saved vouchers (#356,
// canvas DesktopInternet).
import { escapeHtml as h } from "/shared/safe-html.js";
import { vouchersTab, savedVoucherRows } from "/shared/voucher-history.js";
import { format } from "/shared/i18n.js";
import { currentLanguage } from "/shared/ui/dom.js";
import { runButton } from "/shared/pending.js";
import { downloadVoucherPdf } from "./voucher-delivery.js";
import { dataAmount } from "./data-amount.js";

const L = (key, values) => format(key, values || {}, currentLanguage());
const ZONE = "Africa/Douala";
const locale = () => (currentLanguage() === "fr" ? "fr-FR" : "en-GB");
const year = (at) => new Intl.DateTimeFormat("en-GB", { year: "numeric", timeZone: ZONE }).format(at);
// "29 Oct" / "29 oct.", with the year when it isn't this one ("20 Dec 2025").
export function voucherDay(value, now = Date.now()) {
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return "";
  return new Date(at).toLocaleDateString(locale(), { day: "numeric", month: "short", timeZone: ZONE, ...(year(at) === year(now) ? {} : { year: "numeric" }) });
}
// "NC-QF83-ZK4M" shows as "QF83-ZK4M", as on the slip; Copy code copies it whole.
const shown = (code) => String(code || "").replace(/^NC-(?=[0-9A-Z]{4}-[0-9A-Z]{4}$)/, "");
const unlimited = (v) => v.accessType === "personal_unlimited" || v.accessType === "home_wisp_unlimited" || v.quotaBytes === null || v.plan?.quotaGb === null;
function length(v) {
  const hours = Number(v.validityHours ?? v.plan?.validityHours), days = hours / 24;
  if (!Number.isFinite(hours) || hours <= 0) return "";
  return Number.isInteger(days) && days > 1 ? L("vreadyDays", { count: days }) : L(hours === 1 ? "vreadyOneHour" : "vreadyHours", { count: hours });
}
function devices(v) {
  if (v.accessType === "home_wisp_unlimited") return L("vreadyHousehold");
  const n = Number(v.deviceSlots ?? v.deviceLimit ?? v.plan?.deviceSlots ?? v.plan?.deviceLimit);
  return Number.isInteger(n) && n > 0 ? L(n === 1 ? "vreadyOneDevice" : "vreadyDevices", { count: n }) : "";
}
// The board's "Unlimited · 7 days · 1 device"; with its name, "Personal Unlimited · 7 days · 1 device".
function facts(v, { name = false } = {}) {
  const plan = v.plan?.name || v.planId || "";
  const amount = unlimited(v) ? (name && /unlimited|illimit/i.test(plan) ? "" : L("vreadyUnlimited")) : dataAmount(v.quotaBytes);
  return [name ? plan : "", amount, length(v), devices(v)].filter(Boolean).join(" · ");
}
const STATUS = { expired: "portalStatusExpired", exhausted: "vtabStatusUsedUp", replaced: "portalStatusReplaced", revoked: "portalStatusRevoked", renewed: "portalStatusRenewed", switched: "portalStatusSwitched", refunded: "portalStatusRefunded", suspended: "portalStatusSuspended", active: "portalStatusActive" };
const printHref = (id) => "/voucher-print.html#" + new URLSearchParams({ ids: JSON.stringify([id]), width: "58" });
const button = (attrs, key) => `<button type="button" class="portal-vouchers__btn" ${attrs}>${h(L(key))}</button>`;
const chevron = '<svg class="portal-vouchers__chev" width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';

// What the customer chose stays through refreshes: the filter, the page, the
// rows they opened and whether the QR is shown. QR images are kept per voucher.
const ui = { filter: "all", page: 1, open: new Set(), qr: false };
const qrImages = new Map();
let stopPrevious, latest = { vouchers: [], activeId: null };

export function vouchersCard() {
  return `<section class="surface full" data-portal-view="vouchers" data-internet-group="vouchers" id="voucherHistory">
  <a class="nd-btn nd-btn--block portal-vouchers__enter nd-narrow-only" href="/dashboard#redeem">${h(L("portalEnterVoucher"))}</a>
  <form class="portal-vouchers__got nd-wide-only" data-quick-redeem><h2>${h(L("portalGotVoucher"))}</h2><label><span>${h(L("portalVoucherCode"))}</span><input name="code" placeholder="XXXX-XXXX" autocapitalize="characters" spellcheck="false" required></label><button type="submit" class="nd-btn nd-btn--block">${h(L("portalActivate"))}</button><div role="status" aria-live="polite" data-quick-redeem-message></div></form>
  <div class="portal-vouchers__saved nd-wide-only"><h2 class="portal-vouchers__h">${h(L("portalSavedVouchers"))}</h2><div class="portal-saved" data-saved-list></div></div>
  <div class="portal-vouchers nd-narrow-only" data-voucher-tab></div>
</section>`;
}

// Saved vouchers on desktop (#356, canvas DesktopInternet; owner 27 Nov: as
// drawn): a code that can still be used opens on its voucher page (copy, print,
// QR); a used one just says so.
function savedList(vouchers) {
  const rows = savedVoucherRows(vouchers);
  if (!rows.length) return `<p class="portal-saved__none">${h(L("portalSavedNone"))}</p>`;
  return rows.map((v) => {
    const meta = v.displayStatus === "available" ? L("portalSavedNotUsed", { plan: v.plan?.name || v.planId }) : L("portalSavedRedeemed", { date: voucherDay(v.activatedAt) });
    const main = `<span class="portal-saved__main"><span class="portal-saved__code">${h(shown(v.code))}</span><span class="portal-saved__meta">${h(meta)}</span></span>`;
    return v.displayStatus === "available" || v.displayStatus === "active"
      ? `<a class="portal-saved__row" href="/voucher-ready.html?voucher=${h(encodeURIComponent(v.id))}">${main}<span class="portal-saved__open">${h(L("portalSavedOpen"))}</span></a>`
      : `<div class="portal-saved__row">${main}<span class="portal-saved__used">${h(L("portalSavedUsed"))}</span></div>`;
  }).join("");
}

function activeCard(v) {
  const code = shown(v.code), image = qrImages.get(v.id);
  return `<section class="portal-vouchers__card" aria-labelledby="activeVoucherTitle" data-voucher-id="${h(v.id)}">
  <div class="portal-vouchers__head"><h2 class="portal-vouchers__h2" id="activeVoucherTitle">${h(L("vtabActiveTitle"))}</h2><span class="portal-vouchers__pill portal-vouchers__pill--live">${h(L("vtabInUse"))}</span></div>
  <p class="portal-vouchers__code" data-voucher-code>${h(code)}</p>
  <p class="portal-vouchers__facts">${h(facts(v))}</p>
  <div class="portal-vouchers__qr" id="activeVoucherQr" data-voucher-qr${ui.qr ? "" : " hidden"}>
    <img class="portal-vouchers__qr-img" alt="${h(L("vtabQrAlt", { code }))}"${image ? ` src="${h(image.qrCode)}"` : " hidden"}>
    <p class="portal-vouchers__scan">${h(L("vtabScan"))}</p>
    <details class="portal-vouchers__replace" data-voucher-rotate${image?.canRotate ? "" : " hidden"}><summary>${h(L("vtabReplaceQr"))}</summary>
      <form class="portal-vouchers__rotate" data-rotate-form><p>${h(L("vtabReplaceText"))}</p><label>${h(L("vtabReplacePin"))}<input name="pin" type="password" inputmode="numeric" pattern="[0-9]{4,6}" maxlength="6" autocomplete="current-password" required></label><label class="portal-vouchers__check"><input name="confirm" type="checkbox" required> ${h(L("vtabReplaceConfirm"))}</label><button type="submit" class="portal-vouchers__btn">${h(L("vtabReplaceButton"))}</button><p class="portal-vouchers__msg" data-rotate-message role="status" aria-live="polite"></p></form>
    </details>
  </div>
  <div class="portal-vouchers__actions">
    ${button(`data-voucher-qr-toggle aria-controls="activeVoucherQr" aria-pressed="${ui.qr}"`, ui.qr ? "vtabHideQr" : "vtabShowQr")}
    <a class="portal-vouchers__btn" href="${h(printHref(v.id))}" data-print-voucher="${h(v.id)}">${h(L("vtabPrint"))}</a>
    ${button(`data-copy-voucher="${h(v.code)}"`, "vtabCopy")}
    ${button(`data-download-voucher="${h(v.id)}"`, "vtabPdf")}
  </div>
  <p class="portal-vouchers__msg" data-voucher-message role="status" aria-live="polite"></p>
</section>`;
}

function savedPart(saved) {
  if (saved.length === 1) return `<a class="portal-vouchers__saved-link" href="/voucher-ready.html?voucher=${h(encodeURIComponent(saved[0].id))}">${h(L("vtabSavedOne"))}<span aria-hidden="true">›</span></a>`;
  if (!saved.length) return "";
  return `<section class="portal-vouchers__saved-list" aria-labelledby="savedVouchersTitle"><h2 class="portal-vouchers__h2" id="savedVouchersTitle">${h(L("vtabSavedMany", { count: saved.length }))}</h2>${saved.map((v) =>
    `<a class="portal-vouchers__row portal-vouchers__row--saved" href="/voucher-ready.html?voucher=${h(encodeURIComponent(v.id))}"><span class="portal-vouchers__main"><span class="portal-vouchers__row-code">${h(shown(v.code))}</span><span class="portal-vouchers__meta">${h(L("portalSavedNotUsed", { plan: [v.plan?.name || v.planId, length(v)].filter(Boolean).join(" · ") }))}</span></span><span class="portal-vouchers__open">${h(L("portalSavedOpen"))} <span aria-hidden="true">›</span></span></a>`).join("")}</section>`;
}

function usedRow(v) {
  const ended = v.expiresAt && Date.parse(v.expiresAt) <= Date.now() ? L("vreadyEnded", { date: voucherDay(v.expiresAt) }) : "";
  const meta = v.activatedAt ? L("portalSavedRedeemed", { date: voucherDay(v.activatedAt) }) : [v.plan?.name || v.planId, length(v)].filter(Boolean).join(" · ");
  return `<details class="portal-vouchers__used-row" data-voucher-id="${h(v.id)}"${ui.open.has(v.id) ? " open" : ""}>
  <summary class="portal-vouchers__row"><span class="portal-vouchers__main"><span class="portal-vouchers__row-code">${h(v.code ? shown(v.code) : v.plan?.name || v.planId)}</span><span class="portal-vouchers__meta">${h(meta)}</span></span><span class="portal-vouchers__pill">${h(L(STATUS[v.displayStatus] || "portalSavedUsed"))}</span>${chevron}</summary>
  <div class="portal-vouchers__body">
    <p class="portal-vouchers__facts">${h([facts(v, { name: true }), ended].filter(Boolean).join(" · "))}</p>
    ${v.code ? `<div class="portal-vouchers__actions">${button(`data-copy-voucher="${h(v.code)}"`, "vtabCopy")}${button(`data-download-voucher="${h(v.id)}"`, "vtabPdf")}</div>
    <p class="portal-vouchers__note">${h(L("vtabNoRestart"))}</p>` : ""}
    <p class="portal-vouchers__msg" data-voucher-message role="status" aria-live="polite"></p>
  </div>
</details>`;
}

function usedPart(used) {
  if (!used.total) return "";
  const paged = used.total > used.pageSize;
  const filters = [["all", "vtabAll"], ["expired", "vtabExpired"], ["exhausted", "vtabUsedUp"]]
    .map(([id, key]) => `<button type="button" class="nd-segmented__option" data-voucher-filter="${id}" aria-pressed="${used.filter === id}">${h(L(key))}</button>`).join("");
  return `<section class="portal-vouchers__used" aria-labelledby="usedVouchersTitle"><h2 class="portal-vouchers__h2 portal-vouchers__used-title" id="usedVouchersTitle">${h(L("vtabUsedTitle"))}</h2>
  ${paged ? `<div class="nd-segmented portal-vouchers__filter" role="group" aria-label="${h(L("vtabShow"))}">${filters}</div>` : ""}
  ${used.items.length ? used.items.map(usedRow).join("") : `<p class="portal-vouchers__none">${h(L("vtabNoneHere"))}</p>`}
  ${paged ? `<nav class="portal-vouchers__pager" aria-label="${h(L("vtabPages"))}"><button type="button" class="portal-vouchers__btn" data-voucher-newer aria-label="${h(L("vtabNewer"))}"${used.page > 1 ? "" : " data-off disabled"}>‹ ${h(L("vtabNewer"))}</button><span class="portal-vouchers__page" data-voucher-page role="status">${h(L("vtabPage", { page: used.page, pages: used.pages }))}</span><button type="button" class="portal-vouchers__btn" data-voucher-older aria-label="${h(L("vtabOlder"))}"${used.page < used.pages ? "" : " data-off disabled"}>${h(L("vtabOlder"))} ›</button></nav>` : ""}
</section>`;
}

export function vouchersTabMarkup(model) {
  const list = savedPart(model.saved) + usedPart(model.used);
  const empty = !model.active && !list;
  return (model.active ? activeCard(model.active) : "")
    + (list ? `<div class="portal-vouchers__list">${list}</div>` : "")
    + (empty ? `<section class="portal-vouchers__empty" aria-labelledby="noVouchersTitle"><h2 class="portal-vouchers__h2" id="noVouchersTitle">${h(L("vtabEmptyTitle"))}</h2><p>${h(L("vtabEmptyText"))}</p></section>` : "");
}

export function mountVoucherHistory({ vouchers, activeId }) {
  stopPrevious?.();
  latest = { vouchers: vouchers || [], activeId };
  const root = document.getElementById("voucherHistory"); if (!root) return;
  const saved = root.querySelector("[data-saved-list]"), tab = root.querySelector("[data-voucher-tab]");
  let signature, savedSignature;
  function render(force = false) {
    if (saved) { const html = savedList(latest.vouchers); if (html !== savedSignature) { saved.innerHTML = html; savedSignature = html; } }
    const model = vouchersTab(latest.vouchers, { filter: ui.filter, page: ui.page, activeId: latest.activeId });
    ui.page = model.used.page;
    if (ui.qr && (!model.active || !qrImages.has(model.active.id))) ui.qr = false;
    const value = JSON.stringify([currentLanguage(), ui.filter, ui.page, model.active?.id, model.saved.map((v) => v.id), model.used.total, model.used.items.map((v) => [v.id, v.displayStatus])]);
    if (!force && value === signature) return;
    signature = value;
    tab.innerHTML = vouchersTabMarkup(model);
    tab.querySelectorAll("details[data-voucher-id]").forEach((row) => { row.ontoggle = () => { if (row.open) ui.open.add(row.dataset.voucherId); else ui.open.delete(row.dataset.voucherId); }; });
    const rotate = tab.querySelector("[data-rotate-form]");
    if (rotate && model.active) rotate.onsubmit = (event) => { event.preventDefault(); void rotateQr(rotate, model.active.id); };
  }
  latest.render = render;
  const refresh = () => { if (!document.hidden) render(); }; let timer;
  const pause = () => clearInterval(timer);
  const resume = () => { pause(); refresh(); timer = setInterval(refresh, 15000); };
  window.addEventListener("hashchange", refresh); document.addEventListener("visibilitychange", refresh);
  window.addEventListener("pagehide", pause); window.addEventListener("pageshow", resume);
  stopPrevious = () => { pause(); window.removeEventListener("hashchange", refresh); document.removeEventListener("visibilitychange", refresh); window.removeEventListener("pagehide", pause); window.removeEventListener("pageshow", resume); };
  resume();
  render(true);
}

async function fetchJson(path, options = {}) {
  const response = await fetch(window.NDAHI_CONFIG.apiUrl + path, { credentials: "include", cache: "no-store", ...options });
  const body = await response.json().catch(() => ({}));
  return { response, body };
}
const failure = (response, body = {}) => Object.assign(Error(
  body.code === "VERIFICATION_FAILED" ? L("vtabPinWrong") : body.code === "PIN_THROTTLED" || response.status === 429 ? L("vtabPinWait") : response.status === 401 ? L("vtabSignIn") : L("vtabFailed")), { shown: true });
const say = (target, error) => { if (target) target.textContent = error?.shown ? error.message : L("vtabFailed"); };

async function toggleQr(toggle) {
  const card = toggle.closest("[data-voucher-id]"), block = card.querySelector("[data-voucher-qr]"), message = card.querySelector("[data-voucher-message]"), id = card.dataset.voucherId;
  const show = (on) => { ui.qr = on; block.hidden = !on; toggle.setAttribute("aria-pressed", String(on)); toggle.textContent = L(on ? "vtabHideQr" : "vtabShowQr"); };
  if (ui.qr) return show(false);
  message.textContent = "";
  if (!qrImages.has(id)) {
    try {
      await runButton(toggle, L("vtabLoadingQr"), async () => {
        const { response, body } = await fetchJson("/api/account/vouchers/" + encodeURIComponent(id) + "/qr");
        // Signed out: say so; anything else: the QR didn't load, and the code works without it.
        if (!response.ok || !/^data:image\//.test(body.qrCode || "")) throw Object.assign(Error(L(response.status === 401 ? "vtabSignIn" : "vtabQrFailed")), { shown: true });
        qrImages.set(id, { qrCode: body.qrCode, canRotate: body.canRotate === true });
      });
    } catch (error) { say(message, error.shown ? error : { shown: true, message: L("vtabQrFailed") }); return; }
    const image = qrImages.get(id), img = block.querySelector("img");
    if (!image) return;
    img.src = image.qrCode; img.hidden = false;
    block.querySelector("[data-voucher-rotate]").hidden = !image.canRotate;
  }
  show(true);
}

async function rotateQr(form, id) {
  const output = form.querySelector("[data-rotate-message]"), submit = form.querySelector("button[type=submit]");
  output.textContent = "";
  try {
    await runButton(submit, L("vtabReplacing"), async () => {
      const account = await fetchJson("/api/account/dashboard");
      if (!account.response.ok) throw failure(account.response, account.body);
      const { response, body } = await fetchJson("/api/account/qr-connect/rotate", { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": account.body.csrfToken }, body: JSON.stringify({ voucherId: id, pin: form.elements.pin.value }) });
      if (!response.ok) throw failure(response, body);
      const refreshed = await fetchJson("/api/account/vouchers/" + encodeURIComponent(id) + "/qr");
      if (!refreshed.response.ok || !/^data:image\//.test(refreshed.body.qrCode || "")) { qrImages.delete(id); throw Object.assign(Error(L("vtabReplaceReload")), { shown: true }); }
      qrImages.set(id, { qrCode: refreshed.body.qrCode, canRotate: refreshed.body.canRotate === true });
      form.closest("[data-voucher-qr]").querySelector("img").src = refreshed.body.qrCode;
      form.reset(); output.textContent = L("vtabReplaced");
    }, { controls: Array.from(form.elements) });
  } catch (error) { say(output, error); }
  finally { form.elements.pin.value = ""; }
}

async function copyCode(control) {
  const message = control.closest("section, details").querySelector("[data-voucher-message]");
  message.textContent = "";
  let copied = false;
  await runButton(control, L("vtabCopying"), async () => {
    try { if (navigator.clipboard) { await navigator.clipboard.writeText(control.dataset.copyVoucher); copied = true; } } catch (_) {}
    if (!copied) {
      const input = document.createElement("textarea"); input.value = control.dataset.copyVoucher; input.setAttribute("readonly", "");
      input.style.position = "fixed"; input.style.opacity = "0"; document.body.appendChild(input); input.select();
      try { copied = document.execCommand("copy"); } catch (_) {} input.remove();
    }
  });
  // As on the saved voucher page (canvas PhoneVoucherReady): the button says Copied.
  if (copied) control.textContent = L("vtabCopied"); else message.textContent = L("vtabCopyFailed");
  control.focus();
}

async function downloadPdf(control) {
  const message = control.closest("section, details").querySelector("[data-voucher-message]");
  message.textContent = "";
  try {
    await runButton(control, L("vtabPdfBusy"), async () => {
      message.textContent = await downloadVoucherPdf({ api: window.NDAHI_CONFIG.apiUrl, id: control.dataset.downloadVoucher,
        words: { signIn: L("vtabSignIn"), unavailable: L("vtabFailed"), offered: L("vtabPdfOffered") } });
    });
  } catch (error) { message.textContent = error.message || L("vtabFailed"); }
}

// One handler for the tab's buttons, called from the dashboard's click handler.
export async function voucherAction(event) {
  const control = event.target.closest("#voucherHistory [data-voucher-qr-toggle], #voucherHistory [data-copy-voucher], #voucherHistory [data-download-voucher], #voucherHistory [data-voucher-filter], #voucherHistory [data-voucher-newer], #voucherHistory [data-voucher-older]");
  if (!control) return false;
  if (control.hasAttribute("data-voucher-qr-toggle")) await toggleQr(control);
  else if (control.hasAttribute("data-copy-voucher")) await copyCode(control);
  else if (control.hasAttribute("data-download-voucher")) await downloadPdf(control);
  else {
    const filter = control.dataset.voucherFilter, focus = filter ? `[data-voucher-filter="${filter}"]` : control.hasAttribute("data-voucher-newer") ? "[data-voucher-newer]" : "[data-voucher-older]";
    if (filter) { ui.filter = filter; ui.page = 1; } else ui.page += control.hasAttribute("data-voucher-newer") ? -1 : 1;
    ui.open.clear();
    latest.render?.(true);
    // Keep the place: the same control, or the page line when that end is reached.
    const tab = document.querySelector("#voucherHistory [data-voucher-tab]");
    const next = tab?.querySelector(`${focus}:not([data-off])`) || tab?.querySelector("[data-voucher-page]");
    if (next) { if (!next.matches("button")) next.tabIndex = -1; next.focus(); }
    tab?.querySelector(".portal-vouchers__used")?.scrollIntoView({ block: "nearest" });
  }
  return true;
}
