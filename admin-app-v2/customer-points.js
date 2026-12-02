// A customer's points for staff (#632; canvas AdminCustomerDetail): the Points
// strip on Overview and the Points tab — four figures, the history the
// customer sees in Rewards, the friends they invited and, for owners, Correct
// points. One answer (GET /api/admin/customers/<id>/points) feeds both.
import { escapeHtml as h } from "/shared/safe-html.js";
import { format } from "/shared/i18n.js";
import { currentLanguage } from "/shared/ui/dom.js";

const L = (key, values) => format(key, values || {}, currentLanguage());
const fr = () => currentLanguage() === "fr";
const num = (n) => Number(n || 0).toLocaleString(fr() ? "fr-FR" : "en-US").replace(/[\u00a0\u202f\u2009]/g, " ");
const MONTHS = { en: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
  fr: ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."] };
const ZONE = "Africa/Douala";
// The day in Douala, as the customer's Rewards writes it: "12 Nov", "12 Feb 2027", "Oct 2025".
const parts = (at) => { const [y, m, d] = new Date(at).toLocaleDateString("en-CA", { timeZone: ZONE }).split("-").map(Number); return { d, m: MONTHS[fr() ? "fr" : "en"][m - 1], y }; };
const day = (at) => { const p = parts(at); return `${p.d} ${p.m}`; };
const fullDay = (at) => { const p = parts(at); return `${p.d} ${p.m} ${p.y}`; };
const monthYear = (at) => { const p = parts(at); return `${p.m} ${p.y}`; };
const signed = (n) => (n > 0 ? `+${num(n)}` : `−${num(-n)}`);
const length = (hours) => (hours >= 48 && hours % 24 === 0 ? L("arDayCount", { count: hours / 24 }) : L("arHours", { count: hours }));
const devices = (n) => (n === 1 ? L("arDevice") : L("arDevices", { count: n }));
const terms = (b) => [length(b.validityHours), b.accessType === "home_wisp_unlimited" ? null : devices(b.deviceSlots || 1)].filter(Boolean).join(" · ");
const KINDS = { earned: "adminPtsKindEarned", referral: "adminPtsKindReferral", redeemed: "adminPtsKindRedeemed", expired: "adminPtsKindExpired", welcome: "adminPtsKindWelcome", refunded: "adminPtsKindRefunded", adjusted: "adminPtsKindAdjusted" };
// "18 Nov · 7 days · 2 devices", "12 Nov · 6•• •• 88 21", "1 Oct · earned Oct 2025", as the customer's history words them.
function historyLine(r) {
  const out = [day(r.at)];
  if (r.bundle && (r.kind === "earned" || r.kind === "redeemed") && r.bundle.validityHours) out.push(terms(r.bundle));
  if (r.kind === "referral" && r.friend) out.push(r.friend);
  if (r.kind === "expired" && r.earnedFrom) out.push(L("adminPtsEarnedIn", { month: monthYear(r.earnedFrom) }));
  if (r.kind === "welcome" && r.invitedBy?.name) out.push(L("adminPtsInvitedBy", { name: r.invitedBy.name }));
  if (r.kind === "adjusted" && r.reason) out.push(r.reason);
  return out.join(" · ");
}
const friendsOf = (d) => (d.referral?.friends || []).filter((f) => f.status === "joined" || f.status === "pending");
const joined = (d) => friendsOf(d).filter((f) => f.status === "joined").length;
const friendCount = (n) => L(n === 1 ? "adminPtsFriendJoined" : "adminPtsFriendsJoined", { count: num(n) });
const worth = (d) => L("adminPtsWorth", { amount: num(d.valueXaf) });

// Overview: the Points strip, or "Points are off."
export function pointsStripMarkup(d) {
  const head = `<div><h2 class="admin-points__eyebrow" id="customerPointsTitle">${h(L("adminTabPoints"))}</h2>`;
  if (!d.programme?.points) return `<section class="nd-panel admin-points__strip" aria-labelledby="customerPointsTitle" data-customer-points-strip>${head}<p class="admin-points__off">${h(L("adminPtsOff"))}</p></div></section>`;
  const cell = (label, value) => `<span><span class="admin-points__label">${h(label)}</span>${value}</span>`;
  return `<section class="nd-panel admin-points__strip" aria-labelledby="customerPointsTitle" data-customer-points-strip>${head}<p class="admin-points__balance">${h(num(d.balance))}</p></div>
  <div class="admin-points__facts">
    ${cell(L("adminPtsWorthLabel"), `<strong>${h(worth(d))}</strong>`)}
    ${cell(L("adminPtsExpiringNext"), `<strong>${h(d.nextExpiry ? L("adminPtsOnDate", { points: num(d.nextExpiry.points), date: fullDay(d.nextExpiry.at) }) : L("adminPtsNothingExpiring"))}</strong>`)}
    ${d.referral ? cell(L("adminPtsReferralCode"), `<strong class="admin-points__code">${h(d.referral.code)}</strong> · ${h(friendCount(joined(d)))}`) : ""}
  </div>
  <button type="button" class="nd-btn nd-btn--secondary admin-points__see" data-see-points>${h(L("adminPtsSee"))}</button></section>`;
}

// The Points tab.
export function pointsTabMarkup(d, { owner }) {
  if (!d.programme?.points) return `<p class="nd-meta admin-points__off">${h(L("adminPtsOff"))}</p>`;
  const friends = friendsOf(d), invited = friends.length - joined(d);
  const figure = (value, label) => `<div class="nd-panel admin-usage__figure"><b>${h(value)}</b><span>${h(label)}</span></div>`;
  const history = d.history.filter((r) => r.points !== 0).map((r) =>
    `<div class="admin-row"><span><strong class="admin-points__what">${h(L(KINDS[r.kind] || "adminPtsKindAdjusted"))}</strong><span class="admin-points__when">${h(historyLine(r))}</span></span><strong class="admin-points__pts${r.points < 0 ? " admin-points__pts--minus" : ""}">${h(signed(r.points))}</strong></div>`).join("");
  const friendRows = friends.map((f) => { const on = f.status === "joined";
    return `<div class="admin-row"><span><strong class="admin-points__what">${h(f.phone || "—")}</strong><span class="admin-points__when">${h(on ? L("adminPtsJoinedOn", { date: day(f.at) }) : L("adminPtsInvited"))}</span></span><strong class="admin-points__friend${on ? "" : " admin-points__friend--pending"}">${h(on ? signed(f.points ?? d.rules.referrerPoints) : L("adminPtsPending"))}</strong></div>`; }).join("");
  return `<div class="admin-usage__figures">
  ${figure(L(d.balance === 1 ? "adminPtsPoint" : "adminPtsPoints", { count: num(d.balance) }), L("adminPtsBalanceLabel", { worth: worth(d) }))}
  ${figure(num(d.nextExpiry?.points || 0), [d.nextExpiry ? L("adminPtsExpireOn", { date: fullDay(d.nextExpiry.at) }) : L("adminPtsNothingExpiring"), L("adminPtsLast", { months: d.rules.expiryMonths })].join(" · "))}
  ${figure(L(joined(d) === 1 ? "adminPtsFriend" : "adminPtsFriends", { count: num(joined(d)) }), d.referral ? [L("adminPtsJoinedWith", { code: d.referral.code }), invited ? L("adminPtsInvitedCount", { count: num(invited) }) : ""].filter(Boolean).join(" · ") : L("adminPtsReferralsOff"))}
  ${figure(num(d.redeemed.points), L(d.redeemed.bundles === 1 ? "adminPtsRedeemedOne" : "adminPtsRedeemed", { count: num(d.redeemed.bundles) }))}
</div>
<div class="admin-points__cols">
  <section class="nd-panel admin-points__list" aria-labelledby="customerPointsHistory">
    <div class="admin-points__head"><h2 class="admin-usage__h" id="customerPointsHistory">${h(L("adminPtsHistory"))}</h2>${owner ? `<a class="admin-points__ledger" href="/dashboard#rewards">${h(L("adminPtsLedger"))}</a>` : ""}</div>
    ${history || `<p class="nd-meta">${h(L("adminPtsNoHistory"))}</p>`}
    <p class="admin-points__note">${h(L("adminPtsHistoryNote"))}</p>
  </section>
  <div class="admin-points__side">
    <section class="nd-panel admin-points__list" aria-labelledby="customerPointsFriends">
      <h2 class="admin-usage__h admin-points__friends-h" id="customerPointsFriends">${h(L("adminPtsFriendsInvited"))}</h2>
      ${friendRows || `<p class="nd-meta">${h(L("adminPtsNoFriends"))}</p>`}
    </section>
    ${owner ? `<form class="nd-panel admin-points__correct" aria-labelledby="customerPointsCorrect" data-correct-points novalidate>
      <div class="admin-points__correct-head"><h2 class="admin-usage__h" id="customerPointsCorrect">${h(L("adminPtsCorrect"))}</h2><span class="admin-points__owners">${h(L("adminPtsOwners"))}</span></div>
      <label for="correctPoints">${h(L("adminPtsCorrectAmount"))}</label>
      <input id="correctPoints" name="points" inputmode="text" autocomplete="off" maxlength="9" required>
      <label for="correctReason">${h(L("adminPtsCorrectReason"))}</label>
      <input id="correctReason" name="reason" autocomplete="off" maxlength="300" required>
      <button type="submit" class="nd-btn nd-btn--secondary">${h(L("adminPtsSave"))}</button>
      <p class="admin-saved" role="alert" data-correct-message hidden></p>
      <p class="admin-points__note">${h(L("adminPtsCorrectNote"))}</p>
    </form>` : ""}
  </div>
</div>`;
}

// Correct points (owners): both fields are required; after saving, the button
// says what was saved and `refresh` reloads the history and the balance.
export function wireCorrection(panel, { call, customerId, refresh }) {
  const form = panel.querySelector("[data-correct-points]");
  if (!form) return;
  const message = form.querySelector("[data-correct-message]"), button = form.querySelector("button");
  const say = (text, field) => { message.textContent = text; message.hidden = !text; for (const input of form.querySelectorAll("input")) input.toggleAttribute("aria-invalid", input === field); field?.focus(); };
  form.onsubmit = async (event) => {
    event.preventDefault();
    const raw = form.elements.points.value.trim().replace(/[−–]/, "-").replace(/[\s,.\u00a0\u202f]/g, ""), points = /^[+-]?\d{1,7}$/.test(raw) ? Number(raw) : 0;
    const reason = form.elements.reason.value.trim();
    if (!points) return say(L("adminPtsNeedAmount"), form.elements.points);
    if (!reason) return say(L("adminPtsNeedReason"), form.elements.reason);
    say("");
    button.disabled = true;
    try {
      await call("/api/admin/rewards/adjust", { method: "POST", body: JSON.stringify({ customerId, points, reason }) });
      await refresh(L(Math.abs(points) === 1 ? "adminPtsSavedOne" : "adminPtsSaved", { points: signed(points) }));
    } catch (error) { button.disabled = false; say(error.message); }
  };
}
