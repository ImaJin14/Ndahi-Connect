// Router backups (#627; canvas AdminRouterBackups) at #router-backups, opened
// from the Router backups card on Connections. The copies newest first (the
// newest 7, then Show all), Download .rsc and Back up now for the owner, the
// notices for a backup asked for and for a failed one, the two empty states,
// and how to restore a reset router. A restore is done by hand, never here.
import { escapeHtml as h } from "/shared/safe-html.js";
import { format } from "/shared/i18n.js";
import { currentLanguage } from "/shared/ui/dom.js";
import { saveFile } from "/payments.js";

const L = (key, values) => format(key, values || {}, currentLanguage());
const fr = () => currentLanguage() === "fr";
const ZONE = "Africa/Douala", SHOWN = 7, PATH = "/api/admin/router-backups";
const clock = (at) => new Date(at).toLocaleTimeString(fr() ? "fr-FR" : "en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: ZONE });
const dayOf = (at) => new Date(at).toLocaleDateString(fr() ? "fr-FR" : "en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: ZONE }).replace(",", "").replace(/\bSept\b/, "Sep");
// "Mon 23 Nov · 03:12"; on the Connections card, "Mon 23 Nov 03:12".
export const takenAt = (at, separator = " · ") => `${dayOf(at)}${separator}${clock(at)}`;
const size = (bytes) => `${(Number(bytes || 0) / 1000).toLocaleString(fr() ? "fr-FR" : "en-GB", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} ${L("adminBackupKb")}`;
const checksum = (sum) => { const s = String(sum || ""); return s.length >= 12 ? `sha256 ${s.slice(0, 4)} ${s.slice(4, 8)}…${s.slice(-4)}` : s; };
const state = { data: null, all: false, got: new Set(), asked: null, error: "", timer: null };

function markup(d, owner) {
  const copies = d.backups || [], rows = state.all ? copies : copies.slice(0, SHOWN), n = copies.length;
  const pending = d.pending || state.asked, failure = !pending && d.lastFailure;
  const notice = pending ? ["info", L("adminBackupAskedTitle", { time: pending.at ? clock(pending.at) : "" }).trim(), L("adminBackupAskedBody")]
    : failure ? ["warning", L(n ? "adminBackupFailedTitle" : "adminBackupFailedTitleFirst"), [failure.at ? L("adminBackupFailedWhen", { day: dayOf(failure.at), time: clock(failure.at), reason: failure.reason }) : failure.reason,
      n ? L("adminBackupFailedGood") : "", L(failure.retrying ? "adminBackupFailedRetry" : "adminBackupFailedStopped")].filter(Boolean).join(" ")] : null;
  const empty = n ? null : !d.router ? [L("adminBackupNoRouterTitle"), L(owner ? "adminBackupNoRouterOwner" : "adminBackupNoRouterStaff"), owner]
    : [L("adminBackupNoneTitle"), L(owner ? "adminBackupNoneOwner" : "adminBackupNoneStaff"), false];
  const table = n ? `<div class="admin-backups__scroll"><table class="admin-backups__table"><thead><tr><th scope="col">${h(L("adminBackupTaken"))}</th><th scope="col">${h(L("adminBackupSize"))}</th><th scope="col">${h(L("adminBackupRemoved"))}</th><th scope="col">${h(L("adminBackupChecksum"))}</th>${owner ? `<th scope="col"><span class="nd-visually-hidden">${h(L("adminBackupDownloadHead"))}</span></th>` : ""}</tr></thead><tbody>
${rows.map((b, i) => `<tr><td><strong>${h(takenAt(b.at))}</strong>${i === 0 && b === copies[0] ? `<span class="admin-backups__newest">${h(L("adminBackupNewest"))}</span>` : ""}</td><td>${h(size(b.bytes))}</td><td>${h(L(b.removed?.secrets === 1 ? "adminBackupValue" : "adminBackupValues", { count: b.removed?.secrets ?? 0 }))}</td><td class="admin-backups__sum">${h(checksum(b.sha256))}</td>${owner ? `<td class="admin-backups__get"><button type="button" data-backup-get="${h(b.id)}" data-backup-at="${h(b.at)}"${state.got.has(b.id) ? ' class="is-got"' : ""}>${h(L(state.got.has(b.id) ? "adminBackupDownloaded" : "adminBackupDownload"))}</button></td>` : ""}</tr>`).join("")}
</tbody></table></div>
<div class="admin-backups__foot"><p>${h(L(owner ? "adminBackupFootOwner" : "adminBackupFootStaff"))}</p>${n > SHOWN ? `<button type="button" data-backup-all>${h(state.all ? L("adminBackupShowNewest", { count: SHOWN }) : L("adminBackupShowAll", { count: n }))}</button>` : ""}</div>` : "";
  return `${notice ? `<div class="admin-backups__notice admin-backups__notice--${notice[0]}" role="status"><strong>${h(notice[1])}</strong><span>${h(notice[2])}</span></div>` : ""}
${state.error ? `<p class="nd-callout nd-callout--warning" role="alert">${h(state.error)}</p>` : ""}
<section class="admin-backups__copies" aria-labelledby="backupCopiesTitle"><div class="admin-backups__copies-head"><h2 id="backupCopiesTitle">${h(L("adminBackupCopies"))}</h2><span>${h(n ? (state.all || n <= SHOWN ? L("adminBackupKept", { count: n }) : L("adminBackupKeptShowing", { count: n, shown: SHOWN })) : L("adminBackupEvery", { hours: d.everyHours }))}</span></div>
${table}${empty ? `<div class="admin-backups__empty"><strong>${h(empty[0])}</strong><span>${h(empty[1])}</span>${empty[2] ? `<a href="/dashboard#network-setup">${h(L("adminBackupOpenSetup"))} <span aria-hidden="true">→</span></a>` : ""}</div>` : ""}</section>
<details class="admin-backups__restore"><summary>${h(L("adminBackupRestoreTitle"))}</summary><ol>${[1, 2, 3, 4].map((step) => `<li>${h(L("adminBackupRestore" + step))}</li>`).join("")}</ol></details>`;
}

export async function showRouterBackups(host, { call, api, role, setHead, actionsHost }) {
  if (!host) return;
  const owner = role === "owner";
  clearTimeout(state.timer);
  const button = () => actionsHost?.querySelector("[data-backup-now]");
  const paint = () => {
    const d = state.data;
    setHead({ lede: L("adminBackupLede", { hours: d.everyHours, kept: d.kept }) });
    host.innerHTML = markup(d, owner);
    // Back up now (owner, with a saved router): "Backing up…" until the copy arrives.
    button()?.remove();
    if (owner && d.router && actionsHost) {
      const busy = Boolean(d.pending || state.asked);
      actionsHost.insertAdjacentHTML("beforeend", `<button type="button" class="nd-btn admin-backups__now" data-head-view="router-backups" data-backup-now${busy ? " disabled" : ""}>${h(L(busy ? "adminBackupBusy" : "adminBackupNow"))}</button>`);
      button().onclick = backUp;
    }
    host.querySelector("[data-backup-all]")?.addEventListener("click", () => { state.all = !state.all; paint(); host.querySelector("[data-backup-all]")?.focus(); });
    host.querySelectorAll("[data-backup-get]").forEach((each) => { each.onclick = () => void download(each); });
  };
  const load = async () => {
    const before = state.data?.backups?.[0]?.id;
    state.data = await call(PATH);
    // The copy asked for has arrived, or its export failed: the notice goes.
    if (state.asked && !state.data.pending && (state.data.backups?.[0]?.id !== before || state.data.lastFailure)) state.asked = null;
    if (!host.isConnected) return;
    paint();
    if ((state.data.pending || state.asked) && !host.closest("[hidden]")) state.timer = setTimeout(() => void load().catch(() => {}), 5000);
  };
  async function backUp() {
    const now = button();
    now.disabled = true; now.textContent = L("adminBackupBusy");
    state.error = "";
    try {
      await call(PATH, { method: "POST", body: "{}" });
      state.asked = { at: new Date().toISOString() };
      await load();
    } catch (error) { state.error = error.message; paint(); }
  }
  async function download(each) {
    each.disabled = true;
    try {
      const response = await fetch(api + PATH + "/" + encodeURIComponent(each.dataset.backupGet), { credentials: "include", cache: "no-store" });
      if (!response.ok) throw Error((await response.json().catch(() => ({}))).error || L("adminBackupDownloadFailed"));
      // The server's own file name (its header isn't readable across origins).
      saveFile(`ndahi-router-${String(each.dataset.backupAt).slice(0, 16).replace(/[:T]/g, "-")}.rsc`, await response.blob());
      state.got.add(each.dataset.backupGet); state.error = "";
    } catch (error) { state.error = error.message; }
    paint();
    host.querySelector(`[data-backup-get="${CSS.escape(each.dataset.backupGet)}"]`)?.focus();
  }
  if (!state.data) host.innerHTML = `<p class="nd-meta">${h(L("adminLoading"))}</p>`;
  try { await load(); } catch (error) { host.innerHTML = `<p class="nd-callout nd-callout--warning" role="status">${h(error.message)}</p>`; }
}

// The Router backups card on Connections (canvas: AdminConnections): "Newest
// copy Mon 23 Nov 03:12 · 14 kept", "A copy every 24 hours" and See backups.
export function backupsCard(d) {
  const newest = d.backups?.[0], failed = Boolean(d.lastFailure), tone = !newest ? "neutral" : failed ? "slow" : "ok";
  const detail = newest ? L("adminBackupCardDetail", { when: takenAt(newest.at, " "), count: d.backups.length }) : L(d.router ? "adminBackupCardNone" : "adminBackupCardNoRouter");
  return `<article class="admin-service" data-service="router-backups"><div class="admin-service__head"><strong>${h(L("adminBackupTitleShort"))}</strong><span class="admin-service__pill admin-service__pill--${tone}">${h(L(!newest ? "adminHealthState_nodata" : failed ? "adminBackupCardFailed" : "adminHealthState_ok"))}</span></div>
<p class="admin-service__detail">${h(detail)}</p><p class="admin-service__checked" data-tested>${h(L("adminBackupCardEvery", { hours: d.everyHours }))}</p>
<a class="admin-service__test admin-service__link" href="/dashboard#router-backups">${h(L("adminBackupSee"))}</a></article>`;
}
export async function mountBackupsCard(grid, call) {
  if (!grid) return;
  const d = await call(PATH).catch(() => null);
  if (!d || !grid.isConnected) return;
  grid.querySelector('[data-service="router-backups"]')?.remove();
  // After the Omada controller, as drawn; else after the router; else last.
  const before = grid.querySelector('[data-service="omada"]') || grid.querySelector('[data-service="router"]');
  if (before) before.insertAdjacentHTML("afterend", backupsCard(d)); else grid.insertAdjacentHTML("beforeend", backupsCard(d));
}
