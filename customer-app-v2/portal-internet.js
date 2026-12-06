// Redesigned Internet tab (canvas: PhoneInternet, DesktopInternet): the
// Bundles | Vouchers switch, the active bundle card with what can be bought
// next, and earlier bundles. The voucher code form and voucher history keep
// their v1 modules (restyled in portal-internet.css).
import { escapeHtml as h } from "/shared/safe-html.js";
import { format } from "/shared/i18n.js";
import { currentLanguage } from "/shared/ui/dom.js";
import { formatDataBalance } from "/shared/data-usage.js";
import { dataAmount } from "./data-amount.js";
// Data as every page writes it (#597); "Unlimited" and "Unavailable" keep their words.
const dataText = (bytes) => (bytes === null || !Number.isFinite(Number(bytes)) ? formatDataBalance(bytes) : dataAmount(bytes));
import { unlimitedLeft, unlimitedDay, isUnlimited, compactBytes as compact, bundleLength } from "./active-bundle.js";
import { usageCardLine } from "./usage-view.js";

const L = (key, values) => format(key, values || {}, currentLanguage());
const locale = () => (currentLanguage() === "fr" ? "fr" : "en-GB");
const day = (value) => {
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toLocaleDateString(locale(), { day: "numeric", month: "short", timeZone: "Africa/Douala" }) : "";
};
const left = (v) => (v.remainingBytes !== undefined ? v.remainingBytes : v.quotaBytes == null ? null : Math.max(0, v.quotaBytes - (v.usedBytes || 0)));
// "5 GB", "0.6 GB" as the boards write used data (#355).

// Phones show one group at a time; the address decides which (#bundles or #vouchers).
// With a running Unlimited bundle a third tab, Usage, sits between them (#622): Bundles · Usage · Vouchers.
// They are tabs (arrow keys and aria-selected, set in portal-nav.js); the address keeps the choice on reload.
export function internetSwitch({ usage = false } = {}) {
  const tab = (id, key) => `<a class="nd-segmented__option" role="tab" id="internetTab-${id}" href="/dashboard#${id}" data-internet-switch="${id}">${h(L(key))}</a>`;
  return `<nav class="nd-segmented portal-internet__switch full" role="tablist" data-portal-view="bundles" aria-label="${h(L("portalTitleInternet"))}">${tab("bundles", "portalInternetBundles")}${usage ? tab("usage", "usageTab") : ""}${tab("vouchers", "portalInternetVouchers")}</nav>`;
}

// The plan card (canvas): phones show "Active · plan", when it ends, data left
// and a meter, with the buy-next note below it; from 768px the card titles the
// plan and holds the note. The bundle's facts are in its history row.
export function internetBundle({ result, active, current, canPurchase, hotspot = false }) {
  // Not started yet (owner, 3 Dec; canvas PhoneInternet, state waiting).
  if (!active && result.bundleStatus?.bundle?.waiting === true) return waitingBundle(result);
  const plan = current && current.plan;
  const remaining = active ? left(active) : null, quota = active ? active.quotaBytes : null;
  const percent = active && quota ? Math.max(0, Math.min(100, Math.round((remaining / quota) * 100))) : 100;
  // A running Unlimited bundle (#355, #356; canvas PhoneInternet, DesktopInternet):
  // the time left, a bar of the time gone, its end as "Wed 25 Nov" and, from
  // 768px, its device slots; never data left. Its next bundle waits for its end.
  const unlimited = Boolean(active) && (isUnlimited(active) || isUnlimited(result.bundleStatus?.bundle));
  const slots = unlimited && result.bundleStatus?.bundle?.slots;
  const ends = active ? Date.parse(active.expiresAt) : NaN, started = active ? Date.parse(active.activatedAt) : NaN;
  const gone = Number.isFinite(started) && ends > started ? Math.min(100, Math.max(0, (Date.now() - started) / (ends - started) * 100)) : 0;
  const note = active ? `${h(L(unlimited ? "portalBuyNextLaterUnlimited" : "portalBuyNextLater"))} ` : result.subscriptionPurchaseAccess?.message ? `${h(result.subscriptionPurchaseAccess.message)} ` : "";
  const actions = canPurchase && plan && active?.accessMode !== "home"
    ? `<div class="plan-actions portal-internet__actions">${plan.discontinued || plan.onSale === false ? `<p class="error">${h(L("portalPlanDiscontinued"))}</p>` : `<a class="nd-btn nd-btn--secondary" href="/onboarding.html?action=renew&amp;plan=${h(plan.id)}">${h(L("portalRenewPlan"))}</a>`}<a class="nd-btn nd-btn--secondary" href="/onboarding.html?action=switch">${h(L("portalSwitchPlan"))}</a></div>`
    : active?.accessMode === "home" ? `<p><a class="admin-link" href="/home-router.html">${h(L("portalHomeRouterRenewal"))}</a></p>` : "";
  return `<section class="portal-internet__bundle full${actions ? " portal-internet__bundle--actions" : ""}" data-portal-view="bundles" data-internet-group="bundles" id="managePlan" aria-labelledby="internetBundleTitle">
  <div class="nd-card nd-card--forest nd-on-forest portal-bundle${unlimited ? " portal-bundle--time" : ""}">
    <div class="portal-bundle__head"><div class="portal-bundle__name"><p class="nd-eyebrow" id="internetBundleTitle"><span class="nd-narrow-only">${h(active && plan ? `${L("portalActive")} · ${plan.name}` : plan ? plan.name : L("portalNoActiveBundle"))}</span><span class="nd-wide-only">${h(L(active ? "activeBundle" : "portalNoActiveBundle"))}</span></p>${plan ? `<p class="portal-bundle__plan nd-wide-only">${h(plan.name)}</p>` : ""}</div>${active ? `<span class="portal-bundle__ends">${h(unlimited ? L("homeUnlEnds", { when: unlimitedDay(ends) }) : L("portalEndsOn", { date: day(active.expiresAt) }))}</span>` : ""}</div>
    ${unlimited ? `<p class="portal-bundle__amount portal-bundle__amount--time"><span data-time-left>${h(unlimitedLeft(ends - Date.now()))}</span> <span class="portal-bundle__unit">${h(L("homeUnlLeft"))}${slots ? `<span class="nd-wide-only"> · ${h(L("homeUnlSlots", { used: slots.used, total: slots.total }))}</span>` : ""}</span></p><progress class="nd-meter-bar portal-bundle__time" max="100" value="${gone.toFixed(1)}" aria-hidden="true"></progress>${usageCardLine(result.bundleStatus?.bundle)}`
    : active ? `<p class="portal-bundle__amount">${h(dataText(remaining))}${quota ? ` <span>${h(L("portalOfLeft", { total: dataText(quota) }))}</span>` : ""}</p>${quota ? `<progress class="nd-meter-bar" max="100" value="${percent}" aria-label="${h(L("portalDataLeftPercent", { percent }))}">${percent}%</progress>` : ""}` : `<p class="portal-bundle__empty">${h(L("portalChooseToConnect"))}</p>`}
    ${note ? `<p class="portal-bundle__note nd-wide-only">${note}<a href="/billing-terms.html">${h(L("portalPackageRules"))}</a></p>` : ""}
  </div>
  ${note ? `<p class="portal-internet__note nd-narrow-only" role="status">${note}<a href="/billing-terms.html">${h(L("portalWhy"))}</a></p>` : ""}
  ${active && hotspot ? `<div data-connect-active><button type="button" class="nd-btn nd-btn--block" data-start-waiting>${h(L("connectDevice"))}</button><p class="nd-meta portal-internet__wait-message" data-waiting-message role="status" hidden></p></div>` : ""}
  ${actions}
  <a class="nd-btn nd-btn--block portal-internet__see" href="/onboarding.html">${h(L("portalSeeBundles"))}</a>
  <a class="portal-internet__gift" href="/gift.html">${h(L("giftLink"))}<span aria-hidden="true">›</span></a>
  ${earlierBundles(result.vouchers || [], active)}
</section>`;
}

// A bundle bought or given that hasn't started (owner, 3 Dec; canvas
// PhoneInternet, state waiting): "Not started · plan", its length ready, when
// it starts and its device slots on the forest card; the buy-next note; then
// Connect this device in place of See bundles and prices (nothing can be
// bought meanwhile), Buy for someone else and earlier bundles.
function waitingBundle(result) {
  const v = result.bundleStatus.bundle, slots = Number(v.deviceSlots) || Number(v.devices?.limit) || 1, review = v.startAvailable === false;
  return `<section class="portal-internet__bundle full" data-portal-view="bundles" data-internet-group="bundles" id="managePlan" aria-labelledby="internetBundleTitle">
  <div class="nd-card nd-card--forest nd-on-forest portal-bundle portal-bundle--time portal-bundle--waiting">
    <div class="portal-bundle__head"><div class="portal-bundle__name"><p class="nd-eyebrow" id="internetBundleTitle">${h(L("portalWaitEyebrow", { plan: v.plan?.name || "" }))}</p></div></div>
    <p class="portal-bundle__amount portal-bundle__amount--time">${h(review ? L("homeValueUnavailable") : bundleLength(Number(v.validityHours ?? v.plan?.validityHours)))} ${review ? "" : `<span class="portal-bundle__unit">${h(L("homeWaitReady"))}</span>`}</p>
    ${review ? "" : `<p class="portal-bundle__starts">${h(L("portalWaitStarts", { slots: L(slots === 1 ? "homeWaitOneSlot" : "homeWaitSlots", { count: slots }) }))}</p>`}
  </div>
  <p class="portal-internet__note" role="status">${h(L(review ? "homeWaitReview" : "portalWaitNote"))} ${review ? "" : `<a href="/billing-terms.html">${h(L("portalWhy"))}</a>`}</p>
  ${review ? `<a class="nd-btn nd-btn--block" href="/help.html">${h(L("portalHelpSupport"))}</a>` : `<button type="button" class="nd-btn nd-btn--block" data-start-waiting>${h(L("connectDevice"))}</button>`}
  <p class="nd-meta portal-internet__wait-message" data-waiting-message role="status" hidden></p>
  <a class="portal-internet__gift" href="/gift.html">${h(L("giftLink"))}<span aria-hidden="true">›</span></a>
  ${earlierBundles(result.vouchers || [], null)}
</section>`;
}

// Earlier bundles (phones) and Bundle history (desktop table, the active
// bundle first): finished, expired or replaced vouchers, newest first.
const WORDS = { active: "portalStatusActive", expired: "portalStatusExpired", exhausted: "portalStatusFinished", revoked: "portalStatusRevoked", replaced: "portalStatusReplaced", renewed: "portalStatusRenewed", switched: "portalStatusSwitched", refunded: "portalStatusRefunded", suspended: "portalStatusSuspended" };
const dates = (v) => (v.expiresAt && day(v.expiresAt) !== day(v.activatedAt) ? `${day(v.activatedAt)} – ${day(v.expiresAt)}` : day(v.activatedAt));
function earlierBundles(vouchers, active) {
  const past = vouchers.filter((v) => v.id !== (active && active.id) && v.activatedAt && WORDS[v.status] && v.status !== "active")
    .sort((a, b) => Date.parse(b.activatedAt) - Date.parse(a.activatedAt)).slice(0, 5);
  const rows = [...(active ? [active] : []), ...past];
  if (!rows.length) return "";
  const used = (v) => (v.usedBytes != null ? compact(v.usedBytes) : "—");
  return `${past.length ? `<section class="portal-internet__history nd-narrow-only" aria-labelledby="earlierBundlesTitle"><h2 class="portal-internet__h" id="earlierBundlesTitle">${h(L("portalEarlierBundles"))}</h2>${past.map((v) => {
    const usedText = v.usedBytes != null ? L("portalUsed", { amount: compact(v.usedBytes) }) : "";
    return `<div class="nd-row portal-internet__row"><span class="nd-row__main"><strong class="nd-row__title">${h(v.plan?.name || v.planId)}</strong><span class="nd-meta">${h([dates(v), usedText].filter(Boolean).join(" · "))}</span></span><span class="nd-pill">${h(L(WORDS[v.status]))}</span></div>`;
  }).join("")}</section>` : ""}
  <section class="portal-internet__table nd-wide-only" aria-labelledby="bundleHistoryTitle"><h2 class="portal-internet__card-h" id="bundleHistoryTitle">${h(L("portalBundleHistory"))}</h2><table><thead><tr><th scope="col">${h(L("portalColBundle"))}</th><th scope="col">${h(L("portalColDates"))}</th><th scope="col">${h(L("portalColUsed"))}</th><th scope="col">${h(L("adminColStatus"))}</th></tr></thead><tbody>${rows.map((v) => `<tr><td><strong>${h(v.plan?.name || v.planId)}</strong></td><td>${h(dates(v))}</td><td${v === active && isUnlimited(v) ? " data-usage-so-far" : ""}>${h(used(v))}</td><td><span class="nd-pill${v.status === "active" ? " nd-pill--success" : ""}">${h(L(WORDS[v.status] || "portalStatusActive"))}</span></td></tr>`).join("")}</tbody></table></section>`;
}
