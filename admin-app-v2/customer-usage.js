// Customer → Usage (#623; canvas AdminCustomerDetail, Usage tab): what the
// customer's bundles used, from GET /api/admin/customers/<id>/usage (#621).
// Unlimited has no cap: this is to see, not to limit.
import { escapeHtml as h } from "/shared/safe-html.js";
import { format } from "/shared/i18n.js";
import { currentLanguage } from "/shared/ui/dom.js";
import { usageAmount } from "./usage-amount.js";

const L = (key, values) => format(key, values || {}, currentLanguage());
const locale = () => (currentLanguage() === "fr" ? "fr-FR" : "en-GB"), ZONE = "Africa/Douala";
const dayMonth = (at) => new Date(at).toLocaleDateString(locale(), { day: "numeric", month: "short", timeZone: ZONE });
const dateOf = (date) => new Date(date + "T12:00:00Z").toLocaleDateString(locale(), { day: "numeric", month: "short", timeZone: "UTC" });
// "Wed 18 Nov 18:03"
const dayTime = (at) => `${new Date(at).toLocaleDateString(locale(), { weekday: "short", day: "numeric", month: "short", timeZone: ZONE }).replace(",", "")} ${new Date(at).toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit", timeZone: ZONE })}`;
function age(at) {
  const minutes = Math.floor((Date.now() - Date.parse(at)) / 60000);
  if (!Number.isFinite(minutes)) return "";
  return minutes < 1 ? L("adminUsageNow") : minutes < 60 ? L("adminUsageMinutes", { count: minutes }) : L("adminUsageHours", { count: Math.floor(minutes / 60) });
}
const span = (b) => { const from = dayMonth(b.from), to = b.to ? dayMonth(b.to) : ""; return to && to !== from ? `${from} – ${to}` : from; };

// "Used this bundle" on Overview: "2.9 GB · 420 MB today".
export const usedThisBundle = (usage) => (usage?.bundle?.active ? `${usageAmount(usage.bundle.usedBytes)} · ${L("adminUsageTodayAmount", { amount: usageAmount(usage.todayBytes) })}` : "");

export function customerUsageMarkup(usage, { since } = {}) {
  const b = usage.bundle && usage.bundle.active ? usage.bundle : null, none = `<p class="nd-meta admin-usage__none">${h(L("adminUsageNone"))}</p>`;
  const figure = (value, label) => `<div class="nd-panel admin-usage__figure"><b>${h(value)}</b><span>${h(label)}</span></div>`;
  const figures = [figure(b ? usageAmount(b.usedBytes) : "—", b ? L("adminUsageThisBundleSince", { when: dayTime(b.since) }) : L("adminUsageThisBundle")),
    figure(usageAmount(usage.todayBytes), L("adminUsageToday")), figure(usageAmount(usage.last30Bytes), L("adminUsageLast30")),
    figure(usageAmount(usage.allTimeBytes), since ? L("adminUsageAllTimeSince", { date: dayMonth(since) }) : L("adminUsageAllTime"))].join("");
  // One bar per day: this bundle, earlier bundles, today, and a dotted stub where no bundle was running.
  const top = Math.max(1, ...usage.days.map((d) => d.bytes)), last = usage.days.length - 1, started = b ? dayMonth(b.since) : "";
  const title = (d, i) => `${i === last ? L("adminUsageTodayWord") : dateOf(d.date)} · ${d.voucherId ? usageAmount(d.bytes) : L("adminUsageNoBundleWord")}`;
  const label = `${L("adminUsageDaysLabel")}${b ? " " + L("adminUsageStarted", { date: started }) : ""} ${usage.days.map(title).join(", ")}`;
  const bars = usage.days.map((d, i) => `<span class="admin-usage__bar${!d.voucherId ? " admin-usage__bar--none" : i === last ? " admin-usage__bar--today" : d.current ? " admin-usage__bar--current" : " admin-usage__bar--earlier"}" title="${h(title(d, i))}"${d.voucherId ? ` data-bar="${Math.max(2, Math.round(d.bytes / top * 100))}"` : ""}></span>`).join("");
  const key = (cls, word) => `<span><span class="admin-usage__key ${cls}" aria-hidden="true"></span>${h(L(word))}</span>`;
  const any = usage.last30Bytes > 0;
  const days = `<section class="nd-panel admin-usage__days" aria-labelledby="customerUsageDays"><h2 class="admin-usage__h" id="customerUsageDays">${h(L("adminUsagePerDay"))}</h2>
    <p class="admin-usage__sub">${h([L("adminUsageLast30Douala"), b?.observedAt ? L("adminUsageFromRouter", { age: age(b.observedAt) }) : "", L("adminUsageNoCap")].filter(Boolean).join(" "))}</p>
    ${any ? `<div class="admin-usage__bars" role="img" aria-label="${h(label)}">${bars}</div><div class="admin-usage__axis"><span>${h(dateOf(usage.days[0].date))}</span><span>${h(L("adminUsageToday"))}</span></div>
    <p class="admin-usage__legend">${key("admin-usage__key--current", "adminUsageKeyThis")}${key("admin-usage__key--earlier", "adminUsageKeyEarlier")}${key("admin-usage__key--today", "adminUsageToday")}${key("admin-usage__key--none", "adminUsageKeyNone")}</p>` : none}</section>`;
  // Each device's share; a replaced or removed device keeps its row.
  const deviceRows = !b ? [] : b.home ? [[`<strong>${h(L("adminUsageHomeRouter"))}</strong>`, b.usedBytes]]
    : [...b.devices.map((d) => [`<strong>${h(d.name || L("adminUsageUnnamed"))}</strong> · ${d.removed ? h(d.removedAt ? L("adminUsageReplacedOn", { date: dayMonth(d.removedAt) }) : L("adminUsageReplaced")) : `<span class="admin-usage__mac">${h(d.mac)}</span>`}`, d.bytes]),
      ...(b.otherBytes > 0 ? [[`<strong>${h(L("adminUsageOther"))}</strong>`, b.otherBytes]] : [])];
  const devices = `<section class="nd-panel admin-usage__list" aria-labelledby="customerUsageDevices"><h2 class="admin-usage__h" id="customerUsageDevices">${h(L("adminUsageByDevice"))}</h2>
    ${deviceRows.length ? deviceRows.map(([name, bytes]) => `<div class="admin-row"><span>${name}</span><strong>${h(usageAmount(bytes))}</strong></div>`).join("") + `<p class="admin-usage__note">${h(L("adminUsageDeviceNote"))}</p>` : none}</section>`;
  const bundles = `<section class="nd-panel admin-usage__list" aria-labelledby="customerUsageBundles"><h2 class="admin-usage__h" id="customerUsageBundles">${h(L("adminUsageBundles"))}</h2>
    ${usage.bundles.length ? usage.bundles.map((x) => `<div class="admin-row"><span><strong>${h(x.name || "—")}</strong> · ${h(span(x))}${x.fromVoucher ? ` · ${h(L("adminUsageVoucher"))}` : ""}</span>${x.active
      ? `<span class="admin-usage__active"><strong>${h(L("adminUsageSoFar", { amount: usageAmount(x.usedBytes) }))}</strong><span class="admin-usage__pill">${h(L("adminUsageActive"))}</span></span>` : `<strong>${h(usageAmount(x.usedBytes))}</strong>`}</div>`).join("") : none}</section>`;
  return `<div class="admin-usage__figures">${figures}</div>${days}<div class="admin-usage__cols">${devices}${bundles}</div>`;
}
// Bar heights are set here: the admin's CSP refuses style attributes.
export function paintUsage(root) { root.querySelectorAll("[data-bar]").forEach((bar) => { bar.style.height = `${bar.dataset.bar}%`; }); }
