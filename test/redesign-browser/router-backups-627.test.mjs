import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { hashSecret } from "../../lib/security.mjs";
import { saveRouterBackup } from "../../lib/router-backup.mjs";

// Router backups in Admin (#627; canvas AdminRouterBackups and the card on
// AdminConnections): the card and its page; the owner's list (newest 7, Show
// all), Download .rsc (audited) and Back up now → Backing up… → the new copy;
// the operator's list without either; no copy yet, no saved router and a
// failed copy. Local servers only; the router is the mock.

const listen = (server) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };
const text = async (locator) => (await locator.evaluate((el) => el.innerText)).replace(/[\s  ]+/g, " ").trim();
// The Router backups card is removed and inserted again when Connections
// refreshes (mountBackupsCard). Read in between, the element is already
// detached, and a detached element's innerText has no line breaks ("Router
// backupsOK…": main, 2 Dec). Read again until the text settles.
const settledText = async (locator, expected, ms = 5000) => {
  const end = Date.now() + ms;
  let got = await text(locator);
  while (got !== expected && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 100));
    got = await text(locator);
  }
  return got;
};
const secret = "redesign-router-backups-627", DAY = 864e5;
// The board's month for one customer (MB; null where no bundle ran) and for the network (GB).
const MB = [null, null, null, 600, 420, 610, 780, 850, 560, 640, 690, 450, 220, 380, 300, 0, 260, 330, 310, null, null, null, null, null, 290, 510, 640, 760, 290, 420];
const GB = [52, 48, 55, 61, 79, 92, 84, 50, 53, 57, 66, 72, 95, 88, 54, 51, 60, 69, 74, 96, 90, 56, 58, 63, 71, 80, 96, 89, 61, 66];

const KEY = "ab".repeat(32), exportOf = (n) => ["# 2030-01-01 12:00:00 by RouterOS 7.24.5", "/interface vlan add interface=ether2 name=vlan20-hotspot vlan-id=20", `/ip address add address=10.20.0.${n}/24 interface=vlan20-hotspot`].join("\n");

test("the owner sees, downloads and takes router backups in Admin; an operator sees the list only", { timeout: 300000 }, async (t) => {
  const store = createStore({ persistent: false });
  await store.transaction((s) => {
    for (const role of ["owner", "operator", "auditor"]) { s.adminUsers.push({ id: role, username: role, displayName: role, role, active: true, passkeys: [] });
      s.adminSessions.push({ userId: role, role, tokenHash: hashSecret(role + "-token", secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" }); }
  });
  const apiPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`;
  const adminServer = await listen(createStaticServer("admin", { apiUrl: api, env: { NODE_ENV: "test", ADMIN_UI_DEFAULT: "v2" } }));
  const admin = `http://127.0.0.1:${adminServer.address().port}`;
  const env = { NODE_ENV: "test", ADMIN_SESSION_SECRET: secret, CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false", NETWORK_CONFIG_KEY: KEY,
    ADMIN_APP_URL: admin, ALLOWED_ADMIN_ORIGINS: admin, PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", BOOTSTRAP_MODE: "false",
    BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" };
  const apiServer = createServer({ store, validateConfig: false, env });
  await new Promise((resolve) => apiServer.listen(apiPort, "127.0.0.1", resolve));
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(adminServer); });
  const open = async (path, { role = "owner", lang = "en" } = {}) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 1020 }, timezoneId: "Africa/Douala", acceptDownloads: true });
    await context.route("**/*", (route) => [api, admin].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    if (lang === "fr") await context.addInitScript(() => { const set = () => { if (document.documentElement && document.documentElement.lang !== "fr") document.documentElement.lang = "fr"; }; new MutationObserver(set).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["lang"] }); set(); });
    await context.addCookies([{ name: "admin_session", value: role + "-token", url: `${api}/api/admin`, httpOnly: true, sameSite: "Lax" }, { name: "ndahi_ui", value: "v2", url: admin, sameSite: "Lax" }]);
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(admin + path);
    return { context, page, errors };
  };
  const host = "#routerBackupsHost";

  // No saved router: the owner is sent to Network setup; no Back up now.
  let { context, page, errors } = await open("/dashboard#router-backups");
  await page.locator(".admin-backups__empty").waitFor();
  assert.equal(await text(page.locator("#adminBack")), "← Connections");
  assert.equal(await page.locator("#adminBack").getAttribute("href"), "/dashboard#connections");
  assert.equal(await text(page.locator("#adminEyebrow")), "NETWORK");
  assert.equal(await text(page.locator("#adminTitle")), "Router backups.");
  assert.equal(await text(page.locator("#adminLede")), "A copy of the router's settings, taken every 24 hours. The newest 14 are kept. Passwords and keys are removed, and NDAHI's own voucher entries are left out.");
  assert.equal(await text(page.locator(".admin-backups__empty")), "Backups start once the router is saved In Network setup, switch on Use saved router for vouchers. NDAHI then copies its settings every 24 hours. Open Network setup →");
  assert.equal(await page.locator(".admin-backups__empty a").getAttribute("href"), "/dashboard#network-setup");
  assert.equal(await page.locator("[data-backup-now]").count(), 0);
  assert.equal(await text(page.locator(".admin-backups__copies-head")), "Copies Taken every 24 hours");
  // Restoring: closed, with the four steps.
  assert.equal(await page.locator(".admin-backups__restore").getAttribute("open"), null);
  await page.locator(".admin-backups__restore summary").click();
  assert.equal(await page.locator(".admin-backups__restore li").count(), 4);
  assert.match(await text(page.locator(".admin-backups__restore li").nth(2)), /A restore is always done by hand, never from Admin\.$/);
  // Not in the side menu; Connections stays the current item.
  assert.equal(await page.locator('#adminSideMenu a[href$="#router-backups"]').count(), 0);
  assert.equal(await page.locator("#admin-nav-connections").getAttribute("aria-current"), "page");
  assert.deepEqual(errors, []);
  await context.close();

  // The router saved, no copy yet.
  await store.transaction((s) => { s.networkSetup = { runtimeRouterEnabled: true, connections: { router: { mode: "live", revision: "r1" } } }; });
  ({ context, page, errors } = await open("/dashboard#router-backups"));
  await page.locator(".admin-backups__empty").waitFor();
  assert.equal(await text(page.locator(".admin-backups__empty")), "No copies yet The router is saved, and the first copy is taken within the hour. Back up now takes one straight away.");
  assert.equal(await text(page.locator("[data-backup-now]")), "Back up now");
  await context.close();

  // Nine copies: the newest 7, then Show all 9.
  for (let i = 1; i <= 9; i++) await saveRouterBackup({ store, env, text: exportOf(i), now: () => new Date(Date.UTC(2030, 0, i, 2, 12)) });
  ({ context, page, errors } = await open("/dashboard#connections"));
  const card = page.locator('[data-service="router-backups"]');
  await card.waitFor();
  const cardText = "Router backups OK Newest copy Wed 9 Jan 03:12 · 9 kept A copy every 24 hours See backups";
  assert.equal(await settledText(card, cardText), cardText);
  await card.getByRole("link", { name: "See backups" }).click();
  await page.locator(".admin-backups__table").waitFor();
  assert.equal(await text(page.locator(".admin-backups__copies-head")), "Copies 9 kept · showing the newest 7");
  assert.deepEqual((await page.locator(".admin-backups__table th").allInnerTexts()).map((x) => x.trim()), ["Taken", "Size", "Removed", "Checksum", "Download"]);
  const rows = page.locator(".admin-backups__table tbody tr");
  assert.equal(await rows.count(), 7);
  assert.match(await text(rows.first()), /^Wed 9 Jan · 03:12 ?Newest 0\.2 KB 0 values sha256 [0-9a-f]{4} [0-9a-f]{4}…[0-9a-f]{4} Download \.rsc$/);
  assert.equal(await page.locator(".admin-backups__newest").count(), 1);
  assert.equal(await text(page.locator(".admin-backups__foot p")), "Each download is recorded in the audit log. Older copies are deleted when a new one is taken.");
  await page.getByRole("button", { name: "Show all 9" }).click();
  assert.equal(await rows.count(), 9);
  assert.equal(await text(page.locator(".admin-backups__copies-head")), "Copies 9 kept");
  await page.getByRole("button", { name: "Show the newest 7" }).click();
  assert.equal(await rows.count(), 7);
  // Download .rsc: the file, the button's new words and the audit entry.
  const [download] = await Promise.all([page.waitForEvent("download"), rows.first().getByRole("button", { name: "Download .rsc" }).click()]);
  assert.equal(download.suggestedFilename(), "ndahi-router-2030-01-09-02-12.rsc");
  await rows.first().getByRole("button", { name: "Downloaded · logged" }).waitFor();
  let logs; await store.transaction((s) => { logs = structuredClone(s.auditLogs.filter((a) => a.action.startsWith("network.router_backup")).map((a) => a.action)); });
  assert.deepEqual(logs, ["network.router_backup_downloaded"]);
  // Back up now: Backing up… and the notice, until the copy is at the top.
  await page.locator("[data-backup-now]").click();
  await page.locator(".admin-backups__notice--info").waitFor();
  assert.match(await text(page.locator(".admin-backups__notice")), /^Backup asked for at \d\d:\d\d It appears at the top of the list within a minute\. Router commands on Connections shows its progress\.$/);
  assert.equal(await text(page.locator("[data-backup-now]")), "Backing up…");
  assert.equal(await page.locator("[data-backup-now]").isDisabled(), true);
  // The queue's worker takes it (here: saved directly and the command processed).
  await saveRouterBackup({ store, env, text: exportOf(10), now: () => new Date(Date.UTC(2030, 0, 10, 9, 42)) });
  await store.transaction((s) => { Object.assign(s.routerCommands.find((c) => c.id === "router:export_config:global"), { status: "processed", processedAt: new Date().toISOString() }); });
  await page.locator(".admin-backups__notice").waitFor({ state: "detached", timeout: 20000 });
  assert.match(await text(rows.first()), /^Thu 10 Jan · 10:42 ?Newest /);
  assert.equal(await text(page.locator("[data-backup-now]")), "Back up now");
  assert.equal(await text(page.locator(".admin-backups__copies-head")), "Copies 10 kept · showing the newest 7");
  // ← Connections goes back.
  await page.locator("#adminBack").click();
  await page.locator("#panel-connections:not([hidden])").waitFor();
  assert.deepEqual(errors, []);
  await context.close();

  // A failed copy: the amber notice with the router's reason; the copies stay.
  await store.transaction((s) => { Object.assign(s.routerCommands.find((c) => c.id === "router:export_config:global"), { status: "retry", attempts: 1, lastAttemptAt: new Date(Date.UTC(2030, 0, 11, 2, 12)).toISOString(), lastError: "The router could not export all of its configuration. Check the router and retry." }); });
  ({ context, page, errors } = await open("/dashboard#router-backups", { role: "operator" }));
  await page.locator(".admin-backups__notice--warning").waitFor();
  assert.equal(await text(page.locator(".admin-backups__notice")), "Today's backup didn't work Fri 11 Jan at 03:12: The router could not export all of its configuration. Check the router and retry. The copies below are still good. NDAHI tries again within the hour.");
  // The operator: the list without Download or Back up now, with the drawn line.
  assert.equal(await page.locator("[data-backup-now], [data-backup-get]").count(), 0);
  assert.deepEqual((await page.locator(".admin-backups__table th").allInnerTexts()).map((x) => x.trim()), ["Taken", "Size", "Removed", "Checksum"]);
  assert.equal(await text(page.locator(".admin-backups__foot p")), "Only the owner can download a copy or take one now. Older copies are deleted when a new one is taken.");
  assert.equal(await page.locator(".admin-backups__table tbody tr").count(), 7);
  assert.deepEqual(errors, []);
  await context.close();

  // French; an auditor is sent Home and has no card.
  ({ context, page, errors } = await open("/dashboard#router-backups", { lang: "fr" }));
  await page.locator(".admin-backups__table").waitFor();
  assert.equal(await text(page.locator("#adminTitle")), "Sauvegardes du routeur.");
  assert.equal(await text(page.locator("[data-backup-now]")), "Sauvegarder maintenant");
  assert.match(await text(page.locator(".admin-backups__notice strong")), /^La sauvegarde du jour a échoué$/);
  assert.deepEqual(errors, []);
  await context.close();
  ({ context, page, errors } = await open("/dashboard#router-backups", { role: "auditor" }));
  await page.locator("#panel-home:not([hidden])").waitFor();
  assert.equal(await page.locator("#panel-router-backups").count(), 0);
  await context.close();
});
