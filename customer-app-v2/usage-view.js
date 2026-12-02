// Usage on Unlimited bundles for customers (#622; owner, 29 Nov; canvas:
// PhoneHome, PhoneInternet → Usage, PhoneDevices, DesktopInternet). Unlimited
// means no cap: these screens only let the customer see what they used. The
// figures come from /api/account/usage and the bundle status (#621).
import { escapeHtml as h } from "/shared/safe-html.js";
import { format } from "/shared/i18n.js";
import { currentLanguage } from "/shared/ui/dom.js";

const L = (key, values) => format(key, values || {}, currentLanguage());
const fr = () => currentLanguage() === "fr", locale = () => (fr() ? "fr-FR" : "en-GB"), ZONE = "Africa/Douala";

// MB below 1 GB ("420 MB"), then GB with one decimal ("2.9 GB"); French "420 Mo", "2,9 Go".
export function usageAmount(bytes) {
  const value = Number(bytes);
  if (bytes == null || !Number.isFinite(value) || value < 0) return L("homeValueUnavailable");
  if (value < 1e9) return `${Math.round(value / 1e6)} ${fr() ? "Mo" : "MB"}`;
  return `${(Math.round(value / 1e8) / 10).toLocaleString(locale(), { minimumFractionDigits: 0, maximumFractionDigits: 1 })} ${fr() ? "Go" : "GB"}`;
}
const dayDate = (date) => new Date(date + "T12:00:00Z");
const weekday = (date) => dayDate(date).toLocaleDateString(locale(), { weekday: "short", timeZone: "UTC" }).replace(/\.$/, "");
const weekdayDate = (date) => `${weekday(date)} ${dayDate(date).getUTCDate()}`;
// "Wed 18 Nov", as the boards write a day.
const longDay = (at) => new Date(at).toLocaleDateString(locale(), { weekday: "short", day: "numeric", month: "short", timeZone: ZONE }).replace(",", "");
// "Updated 3 min ago": the reading's real age.
function updated(at) {
  const minutes = Math.floor((Date.now() - Date.parse(at)) / 60000);
  if (!Number.isFinite(minutes)) return "";
  return minutes < 1 ? L("usageUpdatedNow") : minutes < 60 ? L("usageUpdatedMinutes", { count: minutes }) : L("usageUpdatedHours", { count: Math.floor(minutes / 60) });
}
const known = (usage) => Boolean(usage) && usage.state !== "unavailable" && Number.isFinite(usage.usedBytes);

// Home (PhoneHome): under the bundle card's legend, "2.9 GB used so far · 420 MB today" and Usage ›.
// Only with a reading: `usedToday` is null until one is recorded.
export function usageStrip(bundle) {
  if (!bundle || !Number.isFinite(bundle.usedBytes) || bundle.usedToday == null || bundle.usage?.state === "unavailable") return "";
  return `<a class="home-usage nd-narrow-only" href="/dashboard#usage" data-usage-strip><span class="home-usage__text"><strong>${h(usageAmount(bundle.usedBytes))}</strong> ${h(L("usageSoFar"))} · ${h(L("usageTodayAmount", { amount: usageAmount(bundle.usedToday) }))}</span><span class="home-usage__go">${h(L("usageLink"))}</span></a>`;
}

// Internet → Bundles (PhoneInternet): "2.9 GB used so far" and See usage › on the active card.
export function usageCardLine(bundle) {
  if (!bundle || !Number.isFinite(bundle.usedBytes)) return "";
  return `<div class="portal-bundle__usage nd-narrow-only"><span><strong>${h(usageAmount(bundle.usedBytes))}</strong> ${h(L("usageSoFar"))}</span><a class="portal-bundle__see-usage" href="/dashboard#usage" data-see-usage>${h(L("usageSee"))}</a></div>`;
}

// One bar per day. Heights are set from data attributes after rendering (the
// page's CSP refuses style attributes). `limit` keeps the last days on narrow screens.
function dayBars(days, { tall, withDate = false, limit = 0 }) {
  const shown = limit && days.length > limit ? days.slice(-limit) : days, top = Math.max(1, ...shown.map((d) => d.bytes));
  const todayDate = shown.at(-1)?.date, crowded = shown.length > 7;
  const name = (d) => (d.date === todayDate ? L("usageToday") : withDate ? weekdayDate(d.date) : weekday(d.date));
  // Past seven days the values would run into each other: the largest day and today keep theirs; the label lists every day.
  const showValue = (d) => !crowded || d.date === todayDate || d.bytes === top;
  const label = L("usageDaysLabel", { list: shown.map((d) => `${d.date === todayDate ? L("usageTodayWord") : withDate ? weekdayDate(d.date) : weekday(d.date)} ${usageAmount(d.bytes)}`).join(", ") });
  return `<div class="usage-days${crowded ? " usage-days--crowded" : ""}" data-usage-days="${shown.length}"><div class="usage-days__bars" role="img" aria-label="${h(label)}">${shown.map((d) =>
    `<span class="usage-days__col"><span class="usage-days__value">${showValue(d) ? h(usageAmount(d.bytes)) : ""}</span><span class="usage-days__bar${d.date === todayDate ? " usage-days__bar--today" : ""}" data-bar="${Math.round(d.bytes / top * tall)}"></span></span>`).join("")}</div>
  <div class="usage-days__names" aria-hidden="true">${shown.map((d) => `<span class="${d.date === todayDate ? "usage-days__name usage-days__name--today" : "usage-days__name"}">${h(name(d))}</span>`).join("")}</div></div>`;
}
// Each device's share, largest first; "Other devices" last; a Home WISP bundle is one row, the home router.
function deviceRows(usage) {
  const total = Math.max(1, usage.usedBytes), rows = usage.home ? [[L("usageHomeRouter"), usage.usedBytes]]
    : [...usage.devices.map((d) => [d.name || L("usageUnnamed", { tail: d.macTail }), d.bytes]), ...(usage.otherBytes > 0 ? [[L("usageOther"), usage.otherBytes]] : [])];
  return rows.map(([name, bytes]) => `<div class="usage-device"><span class="usage-device__main"><strong>${h(name)}</strong><progress class="usage-device__bar" max="100" value="${Math.round(bytes / total * 100)}" aria-hidden="true"></progress></span><strong class="usage-device__value">${h(usageAmount(bytes))}</strong></div>`).join("");
}

// Internet → Usage on phones (PhoneInternet, Usage tab).
export function usagePanel(usage, plan) {
  const ok = known(usage), amount = (bytes) => (ok ? usageAmount(bytes) : L("homeValueUnavailable"));
  return `<section class="usage-card" aria-labelledby="usageBundle"><p class="usage-card__eyebrow" id="usageBundle">${h(L("usageThisBundle", { plan: plan || "" }).replace(/ · $/, ""))}</p>
    <p class="usage-card__figure"><span data-usage-total>${h(amount(usage?.usedBytes))}</span>${ok ? ` <span class="usage-card__since">${h(L("usageUsedSince", { day: longDay(usage.since) }))}</span>` : ""}</p>
    <div class="usage-card__tiles"><div class="usage-tile"><span>${h(L("usageToday"))}</span><strong>${h(amount(usage?.todayBytes))}</strong></div><div class="usage-tile"><span>${h(L("usageYesterday"))}</span><strong>${h(amount(usage?.yesterdayBytes))}</strong></div></div></section>
  ${ok ? `<section class="usage-section" aria-labelledby="usageDays"><div class="usage-section__head"><h2 class="usage-h" id="usageDays">${h(L("usageEachDay"))}</h2><span class="usage-updated">${h(usage.observedAt ? updated(usage.observedAt) : "")}</span></div>${dayBars(usage.days, { tall: 96, limit: 14 })}</section>
  <section class="usage-section" aria-labelledby="usageDevices"><h2 class="usage-h" id="usageDevices">${h(L("usageByDevice"))}</h2>${deviceRows(usage)}</section>` : ""}
  <p class="usage-note">${h(L("usageNote"))}</p>`;
}

// Desktop Internet (DesktopInternet): "Your usage, this bundle" beside "By device".
export function usageDesktop(usage) {
  const ok = known(usage), amount = (bytes) => (ok ? usageAmount(bytes) : L("homeValueUnavailable"));
  return `<section class="usage-desk usage-desk--main" aria-labelledby="usageDeskTitle"><div class="usage-desk__head"><h2 class="usage-desk__h" id="usageDeskTitle">${h(L("usageYours"))}</h2><span class="usage-desk__updated">${h(ok && usage.observedAt ? updated(usage.observedAt) : "")}</span></div>
    <div class="usage-desk__tiles"><div class="usage-desk__tile"><span>${h(L("usageThisBundleShort"))}</span><strong>${h(amount(usage?.usedBytes))}</strong>${ok ? `<span>${h(L("usageSince", { day: longDay(usage.since) }))}</span>` : ""}</div>
      <div class="usage-desk__tile"><span>${h(L("usageToday"))}</span><strong>${h(amount(usage?.todayBytes))}</strong></div><div class="usage-desk__tile"><span>${h(L("usageYesterday"))}</span><strong>${h(amount(usage?.yesterdayBytes))}</strong></div></div>
    ${ok ? dayBars(usage.days, { tall: 110, withDate: true }) : ""}<p class="usage-desk__note">${h(L("usageNote"))}</p></section>
  <section class="usage-desk usage-desk--devices" aria-labelledby="usageDeskDevices"><h2 class="usage-desk__h" id="usageDeskDevices">${h(L("usageByDeviceShort"))}</h2><p class="usage-desk__sub">${h(L("usageThisBundleShort"))}</p>${ok ? deviceRows(usage) : ""}<a class="usage-desk__manage" href="/dashboard#devices">${h(L("usageManage"))}</a></section>`;
}

// The page's two hosts: the phone tab and the desktop row. `usage` is the endpoint's bundle (or null).
export function usageHosts() {
  return `<section class="portal-usage full" data-portal-view="bundles" data-internet-group="usage" id="usagePanel" aria-label="${h(L("usageTab"))}"><div class="portal-usage__phone nd-narrow-only" data-usage-phone></div><div class="portal-usage__desk nd-wide-only" data-usage-desk></div></section>`;
}
function paint(root) {
  root.querySelectorAll("[data-bar]").forEach((bar) => { bar.style.height = `${Math.max(0, Number(bar.dataset.bar) || 0)}px`; });
  root.querySelectorAll("[data-usage-days]").forEach((chart) => { chart.style.setProperty("--usage-days", chart.dataset.usageDays); });
}
export function renderUsage(usage, plan) {
  const phone = document.querySelector("[data-usage-phone]"), desk = document.querySelector("[data-usage-desk]");
  if (phone) { phone.innerHTML = usagePanel(usage, plan); paint(phone); }
  if (desk) { desk.innerHTML = usageDesktop(usage); paint(desk); }
  // Bundle history (DesktopInternet): the active bundle's Used says "2.9 GB so far".
  const cell = document.querySelector("[data-usage-so-far]");
  if (cell && known(usage)) cell.textContent = L("usageSoFarShort", { amount: usageAmount(usage.usedBytes) });
  latest = usage;
  slotUsageLines(document);
}
// Device slots (PhoneDevices): "2.1 GB on this bundle" under a filled slot's status.
// A slot is matched by its Wi-Fi address's last three octets, as the slot shows them.
let latest = null;
export function slotUsageLines(root) {
  root.querySelectorAll("[data-slot-usage]").forEach((line) => {
    const device = known(latest) ? latest.devices.find((d) => d.macTail === line.dataset.slotUsage) : null;
    line.textContent = device ? L("usageOnBundle", { amount: usageAmount(device.bytes) }) : ""; line.hidden = !device;
  });
}
// Reads the customer's usage once for this rendering of the page. A bundle that isn't Unlimited keeps today's screens.
export async function mountUsage(call, { unlimited, plan }) {
  document.body.toggleAttribute("data-has-usage", Boolean(unlimited));
  if (!unlimited || !document.querySelector("[data-usage-phone], [data-usage-desk]")) return null;
  let usage = null;
  try { usage = (await call("/api/account/usage")).bundle; } catch (_) { usage = null; }
  renderUsage(usage && usage.active ? usage : null, plan);
  return usage;
}
