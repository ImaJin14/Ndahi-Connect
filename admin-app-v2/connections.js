// Connections (canvas: AdminConnections, #380; owner decisions 25 Nov): one
// card per service with its state, what was measured and when, and "Test
// connection"; then Admin security. The readings come from the API's checks
// (lib/service-health.mjs): the router's ping and uplink traffic, its hotspot
// sessions, how fast Mobile Money payments confirm, and email delivery.
// Standalone access points have no controller, so that card has no test.
import { escapeHtml as h } from "/shared/safe-html.js";
import { format } from "/shared/i18n.js";
import { currentLanguage } from "/shared/ui/dom.js";

const L = (key, values) => format(key, values || {}, currentLanguage());
const TONE = { ok: "ok", slow: "slow", down: "down" };

// "Checked 40 s ago", "Checked 1 min ago", or the result of a test just run.
export function checkedLine(card, now = Date.now()) {
  // Only a real answer (or none) from the router or controller is "responded";
  // payments and email are worked out from the latest data, and test mode or
  // a service not set up asks nothing.
  if (card.tested) {
    if (["ok", "slow"].includes(card.state) && !["mtn", "orange", "email"].includes(card.id)) return L("adminHealthTestedResponded");
    if (["down", "unknown"].includes(card.state) && !["mtn", "orange", "email"].includes(card.id)) return L("adminHealthTestedNoAnswer");
    return L("adminHealthCheckedJustNow");
  }
  const at = Date.parse(card.checkedAt);
  if (!Number.isFinite(at)) return L("adminHealthNotChecked");
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 5) return L("adminHealthCheckedJustNow");
  if (seconds < 60) return L("adminHealthCheckedSeconds", { seconds: Math.max(5, Math.round(seconds / 5) * 5) });
  if (seconds < 3600) return L("adminHealthCheckedMinutes", { minutes: Math.floor(seconds / 60) });
  return L("adminHealthCheckedHours", { hours: Math.floor(seconds / 3600) });
}

// "18.2 Mbps" in English, "18,2 Mbit/s" in French.
const numbers = (values) => Object.fromEntries(Object.entries(values || {}).map(([k, v]) => [k, typeof v === "number" ? v.toLocaleString(currentLanguage() === "fr" ? "fr-FR" : "en-GB") : v]));

export function serviceCard(card) {
  const tone = TONE[card.state] || "neutral", detail = card.detail || {};
  const testable = card.testable !== false && card.state !== "standalone";
  return `<article class="admin-service" data-service="${h(card.id)}"><div class="admin-service__head"><strong>${h(L("adminHealthName_" + card.id))}</strong><span class="admin-service__pill admin-service__pill--${tone}">${h(L("adminHealthState_" + card.state))}</span></div>
<p class="admin-service__detail">${h(L(detail.key || "adminHealthPending", numbers(detail.values)))}</p><p class="admin-service__checked" data-checked-at="${h(card.checkedAt || "")}"${card.tested ? " data-tested" : ""}>${h(checkedLine(card))}</p>
${testable ? `<button type="button" class="admin-service__test" data-test-service="${h(card.id)}">${h(L("adminTestConnection"))}</button>` : ""}</article>`;
}

// With the Internet panel on show, the uplink's card is the panel (canvas: AdminConnections, #119).
export function serviceCards(x) {
  return (x.serviceHealth || []).filter((card) => !(card.id === "uplink" && x.internet?.links?.length)).map(serviceCard).join("");
}

// ---------- Internet (#119): the link in use, and each link ----------
const ZONE = "Africa/Douala", locale = () => (currentLanguage() === "fr" ? "fr-FR" : "en-GB");
const clock = (at) => new Date(at).toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: ZONE });
const dayKey = (at) => new Date(at).toLocaleDateString("en-CA", { timeZone: ZONE });
const day = (at) => new Date(at).toLocaleDateString(locale(), { weekday: "short", day: "numeric", month: "short", timeZone: ZONE }).replace(",", "").replace(/\bSept\b/, "Sep");
// "14:20" today, "Fri 20 Nov, 14:20" on another day.
export const linkTime = (at, now = Date.now()) => (dayKey(at) === dayKey(now) ? clock(at) : `${day(at)}, ${clock(at)}`);
const mainOf = (internet) => internet.links.find((l) => l.role === "main") || internet.links[0];
const usedOf = (internet) => internet.links.find((l) => l.state === "in_use") || null;
// "Internet on Starlink", "Internet on the MTN 4G backup since 14:20", "No internet since 14:31" (Home and the panel's line).
export function internetSummary(internet, now = Date.now()) {
  if (!internet?.links?.length) return null;
  const main = mainOf(internet), used = usedOf(internet), since = linkTime(internet.since, now);
  if (internet.mode === "down" || !used) return { tone: "down", home: L("adminNetHomeDown", { time: since }), line: L(internet.links.length > 1 ? "adminNetLineDownBoth" : "adminNetLineDownOne", { time: since, main: main.name }),
    attention: L("adminNetAttentionDown", { time: since }) };
  if (internet.mode === "backup") return { tone: "backup", home: L("adminNetHomeBackup", { name: used.name, time: since }), line: L("adminNetLineBackup", { name: used.name, time: since, main: main.name }),
    attention: L("adminNetAttentionBackup", { main: main.name, time: linkTime(main.downSince || internet.since, now), name: used.name }) };
  return { tone: "main", home: L("adminNetHome", { name: used.name }), line: L(internet.links.length > 1 ? "adminNetLineMain" : "adminNetLineOnly", { name: used.name }), attention: "" };
}
function linkBox(link, internet, tested, now) {
  const used = link.state === "in_use", n = numbers({ ms: link.pingMs, mbps: link.mbps });
  const tone = link.state === "down" ? "down" : used ? (link.role === "main" ? "use" : "use-backup") : "ready";
  const detail = link.state === "down" ? [L("adminNetNoAnswer", { time: linkTime(link.downSince || internet.since, now) }), link.missed > 1 && internet.mode !== "down" ? L("adminNetMissed", { count: link.missed }) : ""].filter(Boolean).join(" · ")
    : used ? (link.mbps == null ? L("adminNetPing", n) : L("adminNetInUse", n)) : link.pingMs == null ? L("adminNetStanding") : L("adminNetReady", n);
  const meta = tested ? L("adminHealthCheckedJustNow") : used && link.role !== "main" ? L("adminNetSince", { time: linkTime(internet.since, now) })
    : link.state === "ready" && link.lastUsed ? L("adminNetLastUsed", { day: day(link.lastUsed.from), from: clock(link.lastUsed.from), to: clock(link.lastUsed.to) }) : checkedLine({ id: "uplink", checkedAt: link.checkedAt }, now);
  return `<div class="admin-net__link admin-net__link--${tone}" data-link="${h(link.port)}"><div class="admin-net__head"><span><strong>${h(link.name)}</strong><span class="admin-net__role"> · ${h(L(link.role === "main" ? "adminNetMain" : "adminNetBackup"))} · ${h(link.port)}</span></span><span class="admin-service__pill admin-net__pill--${tone}">${h(L(link.state === "down" ? "adminNetStateDown" : used ? "adminNetStateInUse" : "adminNetStateReady"))}</span></div>
<p class="admin-net__detail">${h(detail)}</p><p class="admin-net__meta">${h(meta)}</p></div>`;
}
export function internetPanel(internet, { tested = false, now = Date.now() } = {}) {
  const summary = internetSummary(internet, now);
  if (!summary) return "";
  const many = internet.links.length > 1, main = mainOf(internet);
  const [note, link, href] = summary.tone === "down" ? [L("adminNetNoteDown"), L("adminNetOutages"), "/dashboard#outages"]
    : summary.tone === "backup" ? [L("adminNetNoteBackup", { main: main.name }), L("adminNetAudit"), "/dashboard#audit"] : [L(many ? "adminNetNoteMain" : "adminNetNoteOnly", { main: main.name }), L("adminNetAudit"), "/dashboard#audit"];
  return `<section class="nd-panel admin-net" aria-labelledby="internetTitle"><div class="admin-net__top"><div><h2 class="admin-net__h" id="internetTitle">${h(L("adminNetTitle"))}</h2>
<p class="admin-net__line admin-net__line--${summary.tone}" role="status"><span class="admin-net__dot" aria-hidden="true"></span>${h(summary.line)}</p></div>
<button type="button" class="admin-net__test" data-test-links>${h(L(many ? "adminNetTestBoth" : "adminNetTestOne"))}</button></div>
<div class="admin-net__links">${internet.links.map((each) => linkBox(each, internet, tested, now)).join("")}</div>
<p class="admin-net__note">${h(note)} <a href="${href}">${h(link)} <span aria-hidden="true">→</span></a></p></section>`;
}
// "Test both links": the uplink check again, now; the panel shows what it found.
export function mountInternetPanel(host, call, internet) {
  if (!host) return;
  const paint = (value, tested) => { host.innerHTML = internetPanel(value, { tested }); const button = host.querySelector("[data-test-links]"); if (button) button.onclick = () => void test(button, value); };
  async function test(button, value) {
    const label = button.textContent;
    button.disabled = true; button.textContent = L("adminTestingConnection");
    try {
      const answer = await call("/api/admin/service-health/test", { method: "POST", body: JSON.stringify({ service: "uplink" }) });
      paint(answer.internet || value, true);
      host.querySelector("[data-test-links]")?.focus();
    } catch (error) { button.disabled = false; button.textContent = label; const note = host.querySelector(".admin-net__note"); if (note) note.textContent = error.message; }
  }
  paint(internet, false);
}

// "Test connection": the one service again, now; its card shows the result.
export function mountServiceTests(grid, call) {
  if (!grid) return;
  grid.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-test-service]");
    if (!button || button.disabled) return;
    const id = button.dataset.testService;
    button.disabled = true;
    button.textContent = L("adminTestingConnection");
    try {
      const { check } = await call("/api/admin/service-health/test", { method: "POST", body: JSON.stringify({ service: id }) });
      const old = grid.querySelector(`[data-service="${CSS.escape(id)}"]`);
      if (old && check) {
        old.outerHTML = serviceCard({ ...check, id, tested: true });
        grid.querySelector(`[data-service="${CSS.escape(id)}"] [data-test-service]`)?.focus();
      }
    } catch (error) {
      button.disabled = false;
      button.textContent = L("adminTestConnection");
      const line = button.closest(".admin-service")?.querySelector(".admin-service__checked");
      if (line) line.textContent = error.message || L("adminHealthTestedNoAnswer");
    }
  });
  // Keep "Checked 40 s ago" true while the screen is open.
  const timer = setInterval(() => {
    if (!grid.isConnected) { clearInterval(timer); return; }
    if (grid.closest("[hidden]")) return;
    grid.querySelectorAll(".admin-service__checked:not([data-tested])").forEach((line) => {
      const card = line.closest(".admin-service");
      line.textContent = checkedLine({ id: card?.dataset.service, checkedAt: line.dataset.checkedAt });
    });
  }, 15000);
}

// Admin security: staff sign-in, staff by role, stuck router commands.
export function adminSecurity(x) {
  const staff = (x.administrators || []).filter((a) => a.active !== false), counts = {};
  staff.forEach((a) => { counts[a.role] = (counts[a.role] || 0) + 1; });
  const roles = ["owner", "operator", "auditor", "reseller"].filter((role) => counts[role]).map((role) => L(counts[role] === 1 ? "adminStaffOne" : "adminStaffMany", { count: counts[role], role: L("adminRoleWord_" + role) })).join(" · ");
  const stuck = (x.networkCommands && x.networkCommands.deadLetters) || 0;
  const item = (label, value, tone) => `<div><p class="admin-security__label">${h(label)}</p><p class="admin-security__value${tone ? " admin-security__value--" + tone : ""}">${value}</p></div>`;
  // Stuck commands open the router checks below; none stuck reads as drawn.
  const stuckValue = stuck ? `<a class="admin-security__stuck" href="#routerChecks" data-open-router-checks>${h(L("adminCommandsStuck", { count: stuck }))}</a>` : h(L("adminCommandsStuck", { count: stuck }));
  return `${item(L("adminStaffSignIn"), h(L(x.staffSignIn === "pin_passkey" ? "adminStaffSignInPinPasskey" : "adminStaffSignInPin")), "good")}${roles ? item(L("adminStaffAccounts"), h(roles)) : ""}${x.networkCommands ? item(L("adminCommandsWaiting"), stuckValue, stuck ? "bad" : "") : ""}<a class="admin-security__link" href="/dashboard#audit">${h(L("adminOpenAudit"))} <span aria-hidden="true">→</span></a>`;
}
