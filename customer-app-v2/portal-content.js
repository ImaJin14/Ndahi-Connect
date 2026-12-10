import { escapeHtml as h } from "/shared/safe-html.js";
import { format } from "/shared/i18n.js";
import { currentLanguage } from "/shared/ui/dom.js";
import { activityDay, activityMethod } from "./portal-activity.js";
import { ICONS } from "/shared/ui/icons.js";

// ---------- Redesigned Home (kit markup; see docs/redesign/screens/PhoneHome and Main) ----------
const L = (key, values) => format(key, values || {}, currentLanguage());
const svg = (name) => `<svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${ICONS[name]}"/></svg>`;

// Phone: two tiles. Desktop: a card of four links.
export function homeQuickActions() {
  const links = [["/dashboard#redeem", "homeQuickVoucherLong"], ["/dashboard#devices", "connectDevice"], ["/dashboard#devices", "homeQuickAnotherDevice"], ["/help", "homeQuickHelp"]];
  return `<section class="home-quick" aria-labelledby="homeQuickTitle"><h2 id="homeQuickTitle" class="nd-h3 nd-wide-only">${h(L("homeQuickTitle"))}</h2>`
    + `<div class="nd-grid-2 nd-narrow-only"><a class="nd-tile" href="/dashboard#redeem">${svg("voucher")}${h(L("homeQuickVoucher"))}</a><a class="nd-tile" href="/dashboard#devices">${svg("internet")}${h(L("homeQuickAddDevice"))}</a></div>`
    + `<ul class="home-quick__list nd-wide-only">${links.map(([href, key]) => `<li><a class="home-quick__link" href="${href}">${h(L(key))}<span aria-hidden="true">→</span></a></li>`).join("")}</ul></section>`;
}

const ACTIVITY = {
  paid: ["homeActivityPaid", "success"],
  pending: ["homeActivityWaiting", "warning"],
  processing: ["homeActivityWaiting", "warning"],
  failed: ["homeActivityFailed", "danger"],
  expired: ["portalPay_expired", ""],
  cancelled: ["portalPay_cancelled", ""],
  canceled: ["portalPay_cancelled", ""],
  refunded: ["homeActivityRefunded", ""],
  "refund-pending": ["homeActivityRefundPending", ""],
};

// Desktop only: the three latest payments. Shop orders join in Phase 4.
export function homeRecentActivity(payments) {
  if (!payments || !payments.length) return "";
  const rows = payments.slice().sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, 3).map((payment) => {
    const entry = Object.prototype.hasOwnProperty.call(ACTIVITY, payment.status) ? ACTIVITY[payment.status] : null;
    const label = entry ? L(entry[0]) : (payment.status ? String(payment.status) : L("portalNotRecorded"));
    const tone = entry ? entry[1] : "";
    // The same day and provider words as Activity (#597): "29 Nov · MTN MoMo".
    const date = activityDay(payment.createdAt), method = payment.provider === "mock" ? payment.methodLabel || "Mobile Money" : activityMethod(payment.network);
    return `<div class="nd-row"><span class="nd-row__main"><span class="nd-row__title">${h(L("homeActivityBundle", { plan: (payment.plan && payment.plan.name) || payment.planId }))}</span><span class="nd-meta">${h(date)} · ${h(method)}</span></span><span class="nd-pill${tone ? " nd-pill--" + tone : ""}">${h(label)}</span></div>`;
  }).join("");
  return `<section class="home-activity nd-card nd-wide-only" aria-labelledby="homeActivityTitle"><div class="nd-section-head"><h2 id="homeActivityTitle" class="nd-h3">${h(L("homeActivityTitle"))}</h2><a class="nd-section-head__link" href="/dashboard#activity">${h(L("homeActivitySeeAll"))}</a></div>${rows}</section>`;
}

// Up to three products in stock from the store catalogue (phones show the first).
// Prices and names come from the catalogue; nothing is hard-coded.
export function homeShopItems(catalogue) {
  const lang = currentLanguage();
  const name = (value) => (value && typeof value === "object" ? value[lang] || value.en || "" : value || "");
  return (catalogue.products || []).filter((product) => product.available > 0).slice(0, 3).map((product) => {
    const price = product.price == null ? L("homePriceTbc") : `${Number(product.price).toLocaleString(lang === "fr" ? "fr-CM" : "en-CM")} FCFA`;
    // Photos come from the API by path; an older photo may be a data URL.
    const src = product.images && product.images[0] && typeof product.images[0].src === "string" ? product.images[0].src : "";
    const url = src.startsWith("/api/store/photos/") ? String(window.NDAHI_CONFIG.apiUrl).replace(/\/$/, "") + src : /^data:image\//.test(src) ? src : "";
    const image = url ? `<img src="${h(url)}" alt="" loading="lazy">` : svg("shop");
    return `<a class="nd-media-row home-shop__item" href="/dashboard#product/${encodeURIComponent(product.id)}"><span class="nd-thumb">${image}</span><span class="nd-media-row__body"><span class="nd-media-row__title">${h(name(product.name))}</span><span class="nd-meta nd-narrow-only">${h(L("homeShopMeta", { price }))}</span><span class="nd-meta nd-wide-only${product.available <= 2 ? " home-shop__few" : ""}">${h(L(product.available <= 2 ? "homeShopFew" : "homeShopStock", { price, count: product.available }))}</span></span><span class="nd-chevron" aria-hidden="true">›</span></a>`;
  }).join("");
}

// Edit profile (canvas: PhoneEditProfile, #398; owner 26 Nov). The number is
// read-only: it is how the customer signs in, and support changes it. A new
// email is confirmed by a link; the PIN (or a passkey) is asked after "Save
// changes", only when the email changes. An older code request keeps its form.
const maskedSignIn = (customer) => {
  const d = String(customer.phone || "").replace(/\D/g, "").replace(/^237(?=\d{9}$)/, "");
  return d.length === 9 ? `+237 ${d[0]}•• •• ${d.slice(5, 7)} ${d.slice(7)}` : customer.phoneE164 || customer.phone || "";
};
export function profileCard(customer) {
  const pending = customer.pendingEmail && Date.parse(customer.pendingEmail.expiresAt)>Date.now() ? customer.pendingEmail : null;
  const byLink = pending?.method === "link";
  const draft = customer.pendingProfile || customer;
  const support = `<a href="/help#support">${h(L("portalContactSupport"))}</a>`;
  return `<section class="surface full portal-profile" data-portal-view="account" id="emailAccount"><a class="portal-sub__back" href="/dashboard#account" aria-label="${h(L("portalBackAccount"))}">${svg("back")}</a><p class="eyebrow">Profile</p><h2>Your profile</h2><dl class="profile-facts"><dt>Full name</dt><dd>${h(customer.name || "Not set")}</dd><dt>Account number</dt><dd>${h(customer.phoneE164 || customer.phone)}</dd><dt>Email</dt><dd>${h(customer.email || "Not provided")}${customer.email ? customer.emailLinked ? " (confirmed)" : " (not confirmed)" : ""}</dd></dl><p>Your account number is your sign-in number and default for new payments. Existing receipts retain their recorded details.</p>
  ${pending && !byLink ? `<form id="confirmEmail"><p>Enter the confirmation code for <strong>${h(pending.email)}</strong>. It expires ${h(new Date(pending.expiresAt).toLocaleTimeString())}.${customer.pendingProfile ? " Your staged profile changes are applied together after confirmation." : ""}${["pending","sending"].includes(pending.status) ? " Your confirmation email is queued. Delivery may take a moment." : pending.status === "unconfirmed" ? " Delivery is uncertain; use the code if it arrives or request another after one minute." : ""}</p><label>Email confirmation code<input name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" required></label><button type="submit">Confirm email</button><button type="button" id="cancelProfileConfirmation" class="secondary-action">Cancel pending changes</button><div id="emailConfirmMessage" role="status" aria-live="polite"></div></form>` : ""}
  <details id="editProfile"><summary id="editProfileTitle">${h(L("portalEditProfile"))}</summary><form id="profileEdit" novalidate><label class="portal-profile__field">${h(L("profileFullName"))}<input name="name" autocomplete="name" maxlength="100" value="${h(draft.name || "")}" required></label>
  <div class="portal-profile__field"><label for="profileEmail">${h(L("profileEmail"))}</label><input id="profileEmail" name="email" type="email" autocomplete="email" maxlength="254" value="${h(draft.email || "")}" aria-describedby="profileEmailHint"><p class="portal-profile__hint" id="profileEmailHint">${h(L("profileEmailHint"))}</p>${customer.email && !customer.emailLinked && !pending ? `<label class="portal-profile__check"><input name="verifyEmail" type="checkbox">${h(L("profileVerifyEmail"))}</label>` : ""}<label class="portal-profile__check" id="profileEmailRemoval" hidden><input name="removeEmail" type="checkbox">${h(L("profileRemoveEmail"))}</label></div>
  <div class="portal-profile__field"><label for="profilePhone">${h(L("profilePhone"))}</label><input id="profilePhone" class="portal-profile__readonly" value="${h(maskedSignIn(customer))}" readonly aria-describedby="profilePhoneHint"><p class="portal-profile__hint" id="profilePhoneHint">${h(L("profilePhoneHint", { support: "\u0000" })).replace("\u0000", support)}</p></div>
  ${byLink && pending.origin !== "purchase" ? `<div class="portal-profile__saved" id="profileEditSaved" role="status" tabindex="-1">${h(L("profileSavedCheck", { email: pending.email }))}</div>` : ""}<div class="portal-profile__saved" id="profileEditMessage" role="status" aria-live="polite"></div>
  <button type="submit" class="nd-btn nd-btn--block">${h(L("profileSaveChanges"))}</button></form></details>
  <dialog id="profilePinDialog" class="portal-pin-dialog" aria-labelledby="profilePinTitle"><form id="profilePinForm"><h2 id="profilePinTitle">${h(L("profilePinTitle"))}</h2><p id="profilePinLede"></p><label>${h(L("profilePinLabel"))}<input name="pin" type="password" inputmode="numeric" pattern="[0-9]{4,6}" maxlength="6" autocomplete="current-password" required></label><p id="profilePinMessage" class="portal-pin-dialog__message" role="alert"></p><button type="submit" class="nd-btn nd-btn--block">${h(L("profilePinConfirm"))}</button>${customer.passkeys ? `<button type="button" id="profileEditPasskey" class="nd-btn nd-btn--secondary nd-btn--block">${h(L("profileUsePasskey"))}</button>` : ""}<button type="button" id="profilePinCancel" class="nd-btn nd-btn--quiet nd-btn--block">${h(L("profileCancel"))}</button></form></dialog></section>`;
}
// The Vouchers tab and its buttons (#761) live in voucher-history.js.
export { vouchersCard, voucherAction } from "./voucher-history.js";
