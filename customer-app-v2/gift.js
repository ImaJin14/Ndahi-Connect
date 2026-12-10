import { speedText } from "../shared-app/bundle-speed.js";
import { openCardPageOnWifi } from "./card-pass.js";
import { funnelStep } from "./funnel.js";
// Buy a bundle for someone else's number (#255, canvas: PhoneBuyForOther).
// Step 1: their number (and name); the matching case shows under it. Step 2:
// the bundle and a note, paid with the buyer's own Mobile Money. The Unlimited
// catalogue is chosen with Buy a bundle's picker (owner, 2 Dec: How long?, How
// many devices? and the selected bundle, from buy-phone.js); any other
// catalogue is a list of cards. Step 3: approve
// on the phone; the page checks by itself. Done: what happened, the code and
// its QR to pass on. The recipient's stored details are never shown: the API
// says only which case applies.
import { requestJson } from "./compat.js";
import { responseError } from "./errors.js";
import { escapeHtml as h } from "/shared/safe-html.js";
import { format, getPreferredLanguage } from "/shared/i18n.js";
import { currentLanguage } from "/shared/ui/dom.js";
import { suggestedPaymentNetwork } from "/shared/cameroon-phone.js";
import { xaf, WALLET_NAMES, unlimitedCatalogue } from "./buy-desktop.js";
import { phoneChoices, phoneKindPlan, planForDuration, planForDevices, defaultPhonePlan, isHomePlan } from "./buy-phone.js";
import { CARD, CARD_ICON, boldAmount, cardFeeLabel, cardQuote, cardReturnUrl, closeCardPage, forgetCardCheckout, rememberCardCheckout, savedCardCheckout, takeCardReturn } from "./card-pay.js";

// The page follows the customer's language choice; gift.html is served as English (#364).
document.documentElement.lang = getPreferredLanguage();
const api = window.NDAHI_CONFIG.apiUrl, $ = (selector) => document.querySelector(selector);
const L = (key, values) => format(key, values || {}, currentLanguage());
const locale = () => (currentLanguage() === "fr" ? "fr-FR" : "en-GB");
const day = (at) => new Date(at).toLocaleDateString(locale(), { day: "numeric", month: "short" });
const masked = (phone) => {
  const d = String(phone || "").replace(/\D/g, "").replace(/^237(?=\d{9}$)/, "");
  // Kept on one line (no-break spaces).
  return d.length === 9 ? `${d[0]}••\u00a0••\u00a0${d.slice(5, 7)}\u00a0${d.slice(7)}` : "";
};
const STEPS = { who: "giftStep1", plan: "giftStep2", wait: "giftStep3", done: "giftStepDone" };
const METHODS = { mtn: "giftMtn", orange: "giftOrange" };
const state = { method: "", phone: "", name: "", case: null, endsAt: null, plans: [], plan: null, lastPersonal: null, note: "", csrf: "", buyer: null, payment: null, result: null, timer: 0 };
const picker = () => unlimitedCatalogue(state.plans);
// The catalogue's access types (#333): an Unlimited card reads "Unlimited · 7 days · 2 devices".
const PERSONAL = "personal_unlimited", HOME = "home_wisp_unlimited";

async function call(path, data) {
  const { response, body } = await requestJson(api + path, data === undefined ? { credentials: "include" } : {
    method: "POST", credentials: "include", headers: { "content-type": "application/json", "x-csrf-token": state.csrf }, body: JSON.stringify(data) });
  if (!response.ok) throw responseError(response, body);
  return body;
}

const who = () => state.name || masked(state.phone);
const duration = (hours) => hours % 24 === 0 && hours > 24 ? L("giftDays", { count: hours / 24 }) : L("giftHours", { count: hours });
const data = (plan) => plan.quotaGb === null ? L("giftUnlimited") : `${plan.quotaGb} GB`;
// An Unlimited bundle's card line, as drawn: "Unlimited · 24 h · 1 device",
// "Unlimited · 7 days · 2 devices"; Home WISP: "Unlimited · 30 days · household sharing".
function unlimitedDetail(plan) {
  const hours = Number(plan.validityHours), days = hours / 24;
  const length = hours <= 24 ? L("giftHoursShort", { count: hours }) : Number.isInteger(days) && days > 1 ? L("giftDays", { count: days }) : L("giftHours", { count: hours });
  const what = plan.accessType === HOME ? L("giftHousehold") : plan.deviceSlots === 1 ? L("giftOneDevice") : L("giftDevicesCount", { count: plan.deviceSlots });
  return [L("giftUnlimitedShort"), length, what].join(" · ");
}
const cardDetail = (p) => [PERSONAL, HOME].includes(p.accessType) ? unlimitedDetail(p) : [data(p), duration(p.validityHours), speed(p)].filter(Boolean).join(" · ");
// A bundle's speed limit, if it has one (#263).
const speed = (plan) => speedText(plan, { lang: currentLanguage(), devices: plan.deviceLimit });
// Pay with: the buyer's choice, else the network of their number. Card only while the server quotes it.
const cardOn = () => Boolean(cardQuote(state.plan?.paymentQuotes));
const network = () => (state.method === CARD && !cardOn() ? "" : state.method) || suggestedPaymentNetwork(state.buyer.phone) || "mtn";
const methods = () => `<fieldset class="gift__methods" id="giftMethods"><legend>${h(L("cardPayWith"))}</legend><div class="gift__methods-row">${
  [["mtn", WALLET_NAMES.mtn], ["orange", WALLET_NAMES.orange], ...(cardOn() ? [[CARD, L("cardChip")]] : [])].map(([id, label]) =>
    `<button type="button" class="gift__method" data-gift-method="${id}" aria-pressed="${network() === id}">${h(label)}</button>`).join("")}</div></fieldset>`;
// The bundle's price, Mobile Money fee and total for the buyer's network, from the
// server (#297): the plan's quote before paying, the payment's record after.
const quote = (plan) => { const q = plan?.paymentQuotes?.[network()]; return Number.isFinite(q?.total) ? q : null; };
const amounts = (payment) => Number.isFinite(payment?.fee) && Number.isFinite(payment?.total)
  ? { price: xaf(payment.amount), fee: xaf(payment.fee), total: xaf(payment.total) } : null;
const icon = (path, colour, size) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="${colour}" stroke-width="${size > 30 ? 1.8 : 2.4}" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"></path></svg>`;

// The one case that applies, under the number (the canvas shows all three as a design note).
function caseCard() {
  const c = state.case;
  if (!c) return "";
  if (c === "unavailable" || c === "self") return `<p class="gift__alert" role="alert">${h(L(c === "self" ? "giftSelf" : "giftUnavailable"))}</p>`;
  const [title, body] = c === "noAccount" ? [L("giftNoAccountTitle"), L("giftNoAccountBody")]
    : c === "hasAccount" ? [state.name ? L("giftHasAccountTitle", { name: state.name }) : L("giftHasAccountTitleAnon"), L("giftHasAccountBody")]
    : [state.name ? L("giftActiveTitle", { name: state.name, date: day(state.endsAt) }) : L("giftActiveTitleAnon", { date: day(state.endsAt) }), L("giftActiveBody")];
  return `<div class="gift__card gift__card--on" role="status"><span><strong>${h(title)}</strong><span>${h(body)}</span></span></div>`;
}

function show(step) {
  clearTimeout(state.timer);
  $("#giftStep").textContent = L(STEPS[step]);
  $("#giftBarTitle").textContent = L("giftTitle");
  $("#giftBack").setAttribute("aria-label", L("giftBack"));
  const body = $("#giftBody");
  if (step === "who") body.innerHTML = `<form class="gift__form" id="giftWho" novalidate><main class="gift__main">
      <h1 class="gift__h1" id="giftHeading">${h(L("giftWhoTitle"))}</h1>
      <div><label class="gift__label" for="giftPhone">${h(L("giftPhone"))}</label><input class="gift__input" id="giftPhone" name="phone" type="tel" inputmode="tel" autocomplete="off" placeholder="6XX XX XX XX" required value="${h(state.phone)}"></div>
      <div><label class="gift__label" for="giftName">${h(L("giftName"))} <span class="gift__label-note">${h(L("giftOptional"))}</span></label><input class="gift__input" id="giftName" name="name" autocomplete="off" value="${h(state.name)}"></div>
      <div id="giftCase">${caseCard()}</div>
    </main><div class="gift__foot"><button class="gift__btn" type="submit">${h(L("giftContinue"))}</button></div></form>`;
  if (step === "plan") {
    const net = network();
    const choose = picker() && state.plan
      ? `<div class="gift__picker" id="giftPicker">${phoneChoices(state.plans, state.plan, { forOther: true })}</div>`
      : `<div class="gift__plans" role="radiogroup" aria-labelledby="giftHeading">${state.plans.map((p) => `<button type="button" class="gift__card${p.id === state.plan?.id ? " gift__card--on" : ""}" role="radio" aria-checked="${p.id === state.plan?.id}" data-plan="${h(p.id)}">
        <span><strong class="gift__plan-name">${h(p.name)}</strong><span>${h(cardDetail(p))}</span></span><strong>${h(xaf(p.price))}</strong></button>`).join("")}</div>`;
    body.innerHTML = `<form class="gift__form" id="giftPlan" novalidate><main class="gift__main gift__main--plans${picker() ? " gift__main--picker" : ""}">
      <h1 class="gift__h1" id="giftHeading">${h(state.name ? L("giftPlanTitle", { name: state.name }) : L("giftPlanTitleAnon"))}</h1>
      ${choose}
      <div class="gift__note-field"><label class="gift__label" for="giftNote">${h(L("giftNote"))} <span class="gift__label-note">${h(L("giftOptional"))}</span></label><input class="gift__input" id="giftNote" name="note" maxlength="140" autocomplete="off" value="${h(state.note)}"></div>
      ${state.plan ? methods() : ""}
      <p class="gift__alert" id="giftError" role="alert" hidden></p>
    </main><div class="gift__foot">${state.plan ? costLine(net) : ""}<button class="gift__btn" type="submit"${state.plan ? "" : " disabled"}>${h(L(state.plan ? "giftPayNow" : "giftChoose"))}</button></div></form>`;
  }
  if (step === "wait" && state.payment?.network === CARD && state.payment.stillChecking) {
    // Back from the card page while Flutterwave's answer is unknown (#745; PhoneBuyForOther
    // cardResult=checking): never "not charged"; it keeps checking, and nothing here pays again.
    const paid = amounts(state.payment), reference = state.payment.reference || state.payment.providerReference || state.payment.id;
    body.innerHTML = `<main class="gift__main gift__main--center"><div class="gift__badge gift__badge--wait">${icon("M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM12 7v5l3 2", "currentColor", 38)}</div>
      <h1 class="gift__h1" id="giftHeading">${h(L("cardCheckingTitle"))}</h1><p class="gift__text">${boldAmount("cardCheckingLineGift", paid ? paid.total : xaf(state.payment.amount))}</p>
      <p class="gift__checking" role="status"><strong>${h(L("cardStillChecking"))}</strong></p>
      <p class="gift__ref">${h(L("phoneBuyReference"))} <strong>${h(reference)}</strong></p>
      <p class="gift__alert" id="giftError" role="alert" hidden></p></main>
    <div class="gift__foot"><button class="gift__btn" type="button" id="giftCheck">${h(L("giftCheck"))}</button><a class="gift__btn gift__btn--secondary" href="/help#payment">${h(L("cardPaymentHelp"))}</a></div>`;
  } else if (step === "wait" && state.payment?.network === CARD) {
    // By card: Flutterwave's page is (or was) open; this screen checks by itself.
    const paid = amounts(state.payment), line = paid ? boldAmount("cardWaitLineFee", paid.total, { fee: paid.fee }) : boldAmount("cardWaitLine", xaf(state.payment.amount));
    body.innerHTML = `<main class="gift__main gift__main--center"><div class="gift__badge gift__badge--wait">${icon(CARD_ICON, "currentColor", 38)}</div>
      <h1 class="gift__h1" id="giftHeading">${h(L("cardWaitTitle"))}</h1><p class="gift__text">${line}</p>
      <p class="gift__alert" id="giftError" role="alert" hidden></p></main>
    <div class="gift__foot"><button class="gift__btn" type="button" id="giftCheck">${h(L("giftCheck"))}</button><button class="gift__btn gift__btn--secondary" type="button" id="giftCardNot">${h(L("giftDidntGo"))}</button></div>`;
  } else if (step === "wait") {
    // The total actually requested, from the payment record; bold as on the canvas.
    const paid = amounts(state.payment), method = L(METHODS[state.payment?.network] || METHODS[network()]);
    const body2 = paid ? h(L("giftWaitBody", { method, total: "\u0000", fee: paid.fee })).replace("\u0000", `<strong>${h(paid.total)}</strong>`)
      : h(L("giftWaitBodyNoFee", { method, price: "\u0000" })).replace("\u0000", `<strong>${h(xaf(state.plan.price))}</strong>`);
    body.innerHTML = `<main class="gift__main gift__main--center"><div class="gift__badge gift__badge--wait">${icon("M5 2h14v20H5ZM10 18h4M12 7v4l2 2", "currentColor", 38)}</div>
      <h1 class="gift__h1" id="giftHeading">${h(L("giftWaitTitle"))}</h1><p class="gift__text">${body2}</p>
      <p class="gift__alert" id="giftError" role="alert" hidden></p></main>
    <div class="gift__foot"><button class="gift__btn" type="button" id="giftCheck">${h(L("giftCheck"))}</button><a class="gift__btn gift__btn--secondary" href="/help#payment">${h(L("giftDidntGo"))}</a></div>`;
  }
  if (step === "done") {
    // The code as on the slip and the board, without "NC-" (owner, #368); either form claims it.
    const g = state.result.gift, code = String(state.result.access.code || "").replace(/^NC-(?=[0-9A-Z]{4}-[0-9A-Z]{4}$)/, ""), name = who();
    const [title, text] = g.outcome === "reserved" ? [L("giftDoneReserved"), L("giftDoneReservedBody", { name, number: masked(g.recipientPhone), duration: duration(state.plan.validityHours) })]
      : g.outcome === "savedUntilEnd" ? [L("giftDoneUntilEnd", { name }), L("giftDoneUntilEndBody", { date: day(g.recipientBundleEndsAt) })]
      : [L("giftDoneSaved", { name }), L("giftDoneSavedBody")];
    body.innerHTML = `<main class="gift__main gift__main--done"><div class="gift__done-head"><span class="gift__badge gift__badge--sm">${icon("m5 12 5 5 9-10", "currentColor", 26)}</span>
        <h1 class="gift__h1 gift__h1--done" id="giftHeading">${h(title)}</h1></div>
      <p class="gift__text gift__text--left">${h(text)}</p>
      <section class="gift__voucher" aria-label="${h(L("giftVoucher"))}"><p class="gift__for">${h(L("giftFor", { name, plan: state.plan.name }))}</p>
        <p class="gift__code">${h(code)}</p>${g.qr ? `<img class="gift__qr" src="${h(g.qr)}" alt="${h(L("giftQrFor", { code }))}">` : ""}</section></main>
    <div class="gift__foot"><button class="gift__btn" type="button" id="giftShare">${h(L(g.outcome === "reserved" ? "giftShare" : "giftShareAnyway"))}</button><a class="gift__btn gift__btn--secondary" href="/dashboard#activity">${h(L("giftActivity"))}</a></div>`;
  }
  $("#giftBack").href = step === "plan" ? "/gift.html" : "/dashboard#internet";
  bind(step);
}

// Over Pay Now (canvas: PhoneBuyForOther, 24 Nov): Bundle Price, Mobile Payment
// Fee (2%) and Total to Pay from the server's quote (#297), then the wallet
// notice. A network whose fee isn't verified shows the price and says the fee
// appears in the operator prompt (#432).
function costLine(net) {
  if (net === CARD && cardOn()) {
    const q = cardQuote(state.plan.paymentQuotes);
    return `<div class="gift__cost" aria-label="${h(L("giftWhatPay"))}" role="group"><div class="gift__qrow"><span>${h(L("giftBundlePrice"))}</span><span>${h(xaf(q.price))}</span></div>
      <div class="gift__qrow"><span>${h(cardFeeLabel(q))}</span><span>${h(xaf(q.fee))}</span></div>
      <div class="gift__qrow gift__qrow--total"><strong>${h(L("giftTotalRow"))}</strong><strong>${h(xaf(q.total))}</strong></div></div>
    <p class="gift__notice" role="note">${boldAmount("cardNoticeShort", xaf(q.total))}</p>`;
  }
  const q = quote(state.plan), wallet = WALLET_NAMES[net] || L(METHODS[net]), amount = `<strong>${h(xaf(q ? q.total : state.plan.price))}</strong>`;
  const rows = q ? `<div class="gift__qrow"><span>${h(L("giftBundlePrice"))}</span><span>${h(xaf(q.price))}</span></div>
      <div class="gift__qrow"><span>${h(L("giftFeeRow"))}</span><span>${h(xaf(q.fee))}</span></div>
      <div class="gift__qrow gift__qrow--total"><strong>${h(L("giftTotalRow"))}</strong><strong>${h(xaf(q.total))}</strong></div>`
    : `<div class="gift__qrow"><span>${h(L("giftBundlePrice"))}</span><span>${h(xaf(state.plan.price))}</span></div>
      <p class="gift__fee-note">${h(L("giftFeeInPrompt"))}</p>`;
  return `<div class="gift__cost" aria-label="${h(L("giftWhatPay"))}" role="group">${rows}</div>
    <p class="gift__notice" role="note">${h(L(q ? "giftNotice" : "giftNoticeNoFee", { amount: "\u0000", wallet })).replace("\u0000", amount)}</p>`;
}

// Why a gift payment did not go through: a balance answer names the total that was asked.
function failedMessage(payment) {
  const code = payment?.failureCode;
  if (code === "card_cancelled") return L("cardCancelledBody");
  if (code === "card_declined" || payment?.network === CARD) return `${L("cardDeclinedBody")} ${L("cardNotCharged")}`;
  if (!["low_balance", "check_balance"].includes(code)) return L("giftPaymentFailed");
  const paid = amounts(payment), key = code === "check_balance" ? "giftPaymentCheckBalance" : "giftPaymentLowBalance";
  return paid ? L(key, paid) : L(key + "NoFee", { price: xaf(payment.amount) });
}
const fail = (error) => {
  const box = $("#giftError");
  if (!box) return;
  box.textContent = error && error.message ? error.message : L("giftFailed");
  box.hidden = false;
};

function bind(step) {
  if (step === "who") {
    const form = $("#giftWho");
    // The case is looked up once the number is complete, and again if it changes.
    let looked = "";
    const lookup = async () => {
      const value = form.elements.phone.value.trim(), digits = value.replace(/\D/g, "").replace(/^237(?=\d{9}$)/, "");
      if (digits.length !== 9 || digits === looked) return;
      looked = digits;
      try {
        const found = await call("/api/account/gift/recipient", { phone: value });
        Object.assign(state, { phone: value, case: found.case, endsAt: found.endsAt || null });
      } catch (error) { state.case = null; $("#giftCase").innerHTML = `<p class="gift__alert" role="alert">${h(error.message || L("giftFailed"))}</p>`; return; }
      $("#giftCase").innerHTML = caseCard();
    };
    form.elements.phone.addEventListener("input", () => { if (form.elements.phone.value.replace(/\D/g, "").length < 9) { state.case = null; looked = ""; $("#giftCase").innerHTML = ""; } else void lookup(); });
    form.elements.phone.addEventListener("change", () => void lookup());
    form.elements.name.addEventListener("input", () => { state.name = form.elements.name.value.trim(); $("#giftCase").innerHTML = caseCard(); });
    form.onsubmit = async (event) => {
      event.preventDefault();
      state.name = form.elements.name.value.trim();
      await lookup();
      if (["noAccount", "hasAccount", "activeBundle"].includes(state.case)) { show("plan"); $("#giftHeading").focus?.(); }
      else if (!state.case) $("#giftCase").innerHTML = `<p class="gift__alert" role="alert">${h(L("giftEnterNumber"))}</p>`;
    };
  }
  if (step === "plan") {
    const form = $("#giftPlan");
    form.querySelectorAll("[data-gift-method]").forEach((button) => { button.onclick = () => {
      state.note = form.elements.note.value;
      state.method = button.dataset.giftMethod;
      show("plan");
      $(`[data-gift-method="${state.method}"]`).focus();
    }; });
    form.querySelectorAll("[data-plan]").forEach((button) => { button.onclick = () => {
      state.note = form.elements.note.value;
      state.plan = state.plans.find((p) => p.id === button.dataset.plan);
      show("plan");
      $(`[data-plan="${CSS.escape(state.plan.id)}"]`).focus();
    }; });
    // The picker: a tab, a validity or a device count gives a bundle; the same control keeps focus.
    const choices = $("#giftPicker");
    if (choices) {
      choices.onclick = (event) => {
        const button = event.target.closest("[data-phone-kind], [data-phone-duration], [data-phone-devices]");
        if (!button || button.disabled) return;
        const { phoneKind: kind, phoneDuration: length, phoneDevices: devices } = button.dataset;
        const next = kind ? phoneKindPlan(state.plans, kind, state.lastPersonal) : length ? planForDuration(state.plans, length, state.plan.deviceSlots) : planForDevices(state.plans, state.plan, Number(devices));
        if (!next) return;
        state.note = form.elements.note.value;
        state.plan = next;
        if (!isHomePlan(next)) state.lastPersonal = next;
        show("plan");
        const [name, value] = kind ? ["kind", kind] : length ? ["duration", length] : ["devices", devices];
        $(`#giftPicker [data-phone-${name}="${CSS.escape(value)}"]`)?.focus();
      };
      // The tabs: one tab stop, and the arrow keys move the choice.
      choices.onkeydown = (event) => {
        const tabs = [...choices.querySelectorAll("[data-phone-kind]")], at = tabs.indexOf(document.activeElement);
        const move = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
        if (at < 0 || !move) return;
        event.preventDefault();
        tabs[(at + move + tabs.length) % tabs.length].click();
      };
    }
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (!state.plan) return;
      state.note = form.elements.note.value.trim();
      const button = form.querySelector("[type=submit]");
      button.disabled = true;
      try {
        const card = network() === CARD;
        const made = await call("/api/account/plan/purchase", { action: "gift", planId: state.plan.id, recipientPhone: state.phone, recipientName: state.name, note: state.note,
          ...(card ? { email: state.buyer.email || undefined, returnUrl: cardReturnUrl() } : { payerPhone: state.buyer.phone }),
          network: network(), requestKey: crypto.randomUUID().replaceAll("-", "") });
        state.payment = made.payment;
        funnelStep("payment_started");
        // By card: remembered for the way back, then Flutterwave's card page in this tab.
        const cardUrl = card && ["pending", "processing"].includes(made.payment.status) ? made.payment.cardCheckoutUrl || made.checkout?.url : "";
        if (cardUrl) {
          rememberCardCheckout("gift", { paymentId: made.payment.id, planId: state.plan.id, phone: state.phone, name: state.name, note: state.note,
            amount: made.payment.amount, fee: made.payment.fee, total: made.payment.total, url: cardUrl });
          state.payment = { ...made.payment, cardCheckoutUrl: cardUrl };
          show("wait");
          // On NDAHI Wi-Fi, after the device's short pass (card-pass.js); a refusal stays on the wait screen.
          await openCardPageOnWifi(cardUrl, (path, data) => call(path, data), { paymentId: made.payment.id, account: true }).catch((error) => { if (!error.cardPass) throw error; fail(error); });
          return;
        }
        // The provider can refuse straight away (for example, a low balance).
        if (["failed", "expired", "cancelled"].includes(made.payment.status)) { fail({ message: failedMessage(made.payment) }); button.disabled = false; return; }
        show("wait");
        poll();
      } catch (error) {
        // A card gift whose result is still being checked (#745): its screen, which keeps checking.
        if (error.code === "PAYMENT_STILL_CHECKING" && error.payment) { state.payment = error.payment; show("wait"); poll(); return; }
        fail(error.code === "PAYMENT_STILL_CHECKING" ? { message: L("cardStillChecking") } : error); button.disabled = false;
      }
    };
  }
  if (step === "wait") $("#giftCheck").onclick = () => void check(true);
  if (step === "wait" && $("#giftCardNot")) $("#giftCardNot").onclick = () => void cardNotThrough();
  if (step === "done") $("#giftShare").onclick = async (event) => {
    const button = event.currentTarget, code = state.result.access.code;
    const text = L("giftShareText", { plan: state.plan.name, code, url: `${location.origin}/login?claim=${encodeURIComponent(code)}` });
    try {
      if (navigator.share) { await navigator.share({ text }); button.textContent = L("giftShared"); }
      else { await navigator.clipboard.writeText(text); button.textContent = L("giftCopied"); }
    } catch (_) { /* Sharing was cancelled; the code stays on screen. */ }
  };
}

// The page checks the payment by itself; "Check status" checks now.
async function check(now) {
  try {
    const result = await call(`/api/account/payments/${encodeURIComponent(state.payment.id)}/status`);
    if (stillCheckingChanged(result.payment)) show("wait");
    if (result.payment.status === "paid" && result.access) { forgetCardCheckout(); funnelStep("paid"); state.result = result; show("done"); return true; }
    if (["failed", "expired", "cancelled"].includes(result.payment.status)) { cardEnded(result.payment); fail({ message: failedMessage(result.payment) }); return true; }
  } catch (error) { if (now) fail(error); }
  return false;
}
// A card payment that ended goes back to the bundle and Pay Now, with why.
function cardEnded(payment) {
  if (payment.network !== CARD) return;
  forgetCardCheckout();
  clearTimeout(state.timer);
  state.payment = null;
  show("plan");
}
// Whether a card payment started or stopped being "still checking" (#745): the
// wait screen is drawn again when it did.
function stillCheckingChanged(payment) {
  if (!state.payment || payment?.id !== state.payment.id || Boolean(payment.stillChecking) === Boolean(state.payment.stillChecking)) return false;
  state.payment = { ...state.payment, ...payment };
  return true;
}
// "Payment didn't go through?" by card: checked with Flutterwave, then closed so Pay Now can try again.
// An unknown answer keeps it "still checking" and the page keeps checking (#745). True once decided.
async function cardNotThrough() {
  try {
    const result = await call("/api/account/payments/card-return", { paymentId: state.payment.id, status: "cancelled" });
    if (result.payment.status === "paid") return check(true);
    if (["failed", "expired", "cancelled"].includes(result.payment.status)) { cardEnded(result.payment); fail({ message: failedMessage(result.payment) }); return true; }
    if (stillCheckingChanged(result.payment)) show("wait");
    if (result.payment.stillChecking) poll();
  } catch (error) { fail(error); }
  return false;
}
// Back from Flutterwave's card page: the gift this tab sent, checked again.
async function resumeCard() {
  const back = takeCardReturn(), saved = savedCardCheckout("gift");
  if (!saved || (back?.paymentId && back.paymentId !== saved.paymentId)) { if (back) forgetCardCheckout(); return false; }
  Object.assign(state, { phone: saved.phone, name: saved.name || "", note: saved.note || "", method: CARD, case: "noAccount",
    plan: state.plans.find((p) => p.id === saved.planId) || state.plan,
    payment: { id: saved.paymentId, network: CARD, amount: saved.amount, fee: saved.fee, total: saved.total, cardCheckoutUrl: saved.url } });
  show("wait");
  if (back?.cancelled) await cardNotThrough();
  else if (!(await check(true))) poll();
  return true;
}
function poll() {
  clearTimeout(state.timer);
  state.timer = setTimeout(async () => { if (!(await check(false))) poll(); }, 3000);
}

async function start() {
  try {
    const [dashboard, home] = await Promise.all([call("/api/account/dashboard"), call("/api/home/config").catch(() => ({ enabled: false }))]);
    // Every offer on sale is a card (owner, #364); Home WISP only while Home is on.
    Object.assign(state, { csrf: dashboard.csrfToken, buyer: dashboard.customer,
      plans: (dashboard.availablePlans || []).filter((p) => p.price > 0 && !p.discontinued && (p.accessType !== HOME || home.enabled === true)) });
    // The buyer's own plan is chosen to start with (the canvas has one chosen);
    // otherwise the picker's first choice, as on Buy a bundle (7 days, 2 devices).
    state.plan = state.plans.find((p) => p.id === dashboard.currentPlan?.plan?.id) || (picker() ? defaultPhonePlan(state.plans) : state.plans[0]) || null;
    state.lastPersonal = state.plan && !isHomePlan(state.plan) ? state.plan : null;
    if (await resumeCard()) return;
    show("who");
  } catch (error) {
    if (error.status === 401) { location.replace("/login?next=" + encodeURIComponent("/gift.html")); return; }
    $("#giftBody").innerHTML = `<main class="gift__main"><p class="gift__alert" role="alert">${h(error.message || L("giftFailed"))}</p></main>`;
  }
}
void start();
