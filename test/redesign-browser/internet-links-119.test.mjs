import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { hashSecret } from "../../lib/security.mjs";
import { seedCatalogue } from "../../lib/catalogue.mjs";

// The two internet links on screen (#119; canvas AdminConnections uplink,
// Admin uplink, PhoneOutage state="backup"): Connections' Internet panel on the
// main link, on the backup and with both down; Home's line and its attention
// row; the audit log's wording; and the customer's "Slower than usual". The
// dashboards' own answers get the links added, as the minute check reports
// them (test/internet-links-119.test.mjs covers that side); no router is simulated here.

const listen = (server, port = 0) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };
const text = async (locator) => (await locator.evaluate((el) => el.innerText)).replace(/[\s  ]+/g, " ").trim();
const secret = "redesign-internet-links-119";
const today = (hm) => new Date(new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Douala" }) + `T${hm}:00+01:00`).toISOString(), ago = (s) => new Date(Date.now() - s * 1000).toISOString();
const link = (port, name, role, state, extra = {}) => ({ port, name, role, state, pingMs: null, mbps: null, checkedAt: ago(40), downSince: null, missed: 0, usedFrom: null, lastUsed: null, ...extra });
const INTERNET = {
  main: { mode: "main", since: "2026-11-20T01:44:00.000Z", inUse: "ether1", links: [link("ether1", "Starlink", "main", "in_use", { pingMs: 24, mbps: 41 }), link("ether2", "MTN 4G", "backup", "ready", { pingMs: 61, lastUsed: { from: "2026-11-20T01:10:00.000Z", to: "2026-11-20T01:44:00.000Z" } })] },
  backup: { mode: "backup", since: today("00:20"), inUse: "ether2", links: [link("ether1", "Starlink", "main", "down", { downSince: today("00:20"), missed: 5 }), link("ether2", "MTN 4G", "backup", "in_use", { pingMs: 61, mbps: 9 })] },
  down: { mode: "down", since: today("00:31"), inUse: null, links: [link("ether1", "Starlink", "main", "down", { downSince: today("00:20"), missed: 9 }), link("ether2", "MTN 4G", "backup", "down", { downSince: today("00:31"), missed: 3 })] },
  one: { mode: "main", since: "2026-11-20T01:44:00.000Z", inUse: "ether1", links: [link("ether1", "Starlink", "main", "in_use", { pingMs: 24, mbps: 18.2 })] },
};

test("staff see which internet link is in use, and customers are told on the backup", { timeout: 300000 }, async (t) => {
  const store = createStore({ persistent: false }), now = Date.now(), at = (m) => new Date(now + m * 60000).toISOString();
  await store.transaction((s) => {
    seedCatalogue(s, new Date()); s.catalogue.mode = "unlimited";
    s.adminUsers.push({ id: "owner", username: "owner", displayName: "owner", role: "owner", active: true, passkeys: [] });
    s.adminSessions.push({ userId: "owner", role: "owner", tokenHash: hashSecret("owner-token", secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" });
    s.customers.push({ id: "c1", name: "Amina N.", phone: "670001245", email: "amina@example.test", status: "active", createdAt: at(-90000), pinHash: "x", passkeys: [] });
    s.dashboardSessions.push({ id: "s1", customerId: "c1", role: "customer", tokenHash: hashSecret("customer-token", secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" });
    const plan = s.bundles.find((b) => b.id === "unlimited-7d-2");
    s.vouchers.push({ id: "v1", code: "NC-HX7D-2KQM", customerId: "c1", planId: plan.id, planName: plan.name, planSnapshot: { ...plan }, status: "active", accessType: "personal_unlimited", deviceSlots: 2, deviceLimit: 2, validityHours: 168, quotaBytes: null, usedBytes: 1e9, activatedAt: at(-3000), expiresAt: at(7000), createdAt: at(-3000) });
    s.auditLogs.unshift({ id: "a1", action: "network.uplink_switched", actor: "system", at: at(-5), meta: { from: "main", to: "backup", link: "MTN 4G", port: "ether2", mainLink: "Starlink" } },
      { id: "a2", action: "network.uplink_switched", actor: "system", at: at(-2), meta: { from: "backup", to: "main", link: "Starlink", port: "ether1", mainLink: "Starlink" } });
  });
  const apiPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`;
  const adminServer = await listen(createStaticServer("admin", { apiUrl: api, env: { NODE_ENV: "test", ADMIN_UI_DEFAULT: "v2" } })), admin = `http://127.0.0.1:${adminServer.address().port}`;
  const portalServer = await listen(createStaticServer("customer", { apiUrl: api, env: { NODE_ENV: "test", CUSTOMER_UI_DEFAULT: "v2" } })), portal = `http://127.0.0.1:${portalServer.address().port}`;
  const apiServer = createServer({ store, validateConfig: false, env: { NODE_ENV: "test", ADMIN_SESSION_SECRET: secret, CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false", ADMIN_APP_URL: admin, ALLOWED_ADMIN_ORIGINS: admin, CUSTOMER_APP_URL: portal,
    PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", BOOTSTRAP_MODE: "false", BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } });
  await new Promise((resolve) => apiServer.listen(apiPort, "127.0.0.1", resolve));
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(adminServer); await close(portalServer); });
  const french = (context) => context.addInitScript(() => { try { localStorage.setItem("ndahi-language", "fr"); localStorage.setItem("ndahi-lang", "fr"); } catch {} const set = () => { if (document.documentElement && document.documentElement.lang !== "fr") document.documentElement.lang = "fr"; }; new MutationObserver(set).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["lang"] }); set(); });
  const staff = async (path, internet, { lang = "en", tested = null } = {}) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 1020 }, timezoneId: "Africa/Douala" });
    await context.route("**/*", (route) => [api, admin].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    await context.route("**/api/admin/dashboard", async (route) => { const response = await route.fetch(); await route.fulfill({ response, json: { ...(await response.json()), internet } }); });
    if (tested) await context.route("**/api/admin/service-health/test", (route) => route.fulfill({ json: { check: { id: "uplink", state: "ok", tested: true }, internet: tested } }));
    if (lang === "fr") await french(context);
    await context.addCookies([{ name: "admin_session", value: "owner-token", url: `${api}/api/admin`, httpOnly: true, sameSite: "Lax" }, { name: "ndahi_ui", value: "v2", url: admin, sameSite: "Lax" }]);
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(admin + path);
    return { context, page, errors };
  };
  const boxes = (page) => page.locator(".admin-net__link").evaluateAll((all) => all.map((el) => el.innerText.replace(/\s+/g, " ").trim().replace(/Checked \d+ s ago/, "Checked N s ago")));

  // On the main link.
  let { context, page, errors } = await staff("/dashboard#connections", INTERNET.main, { tested: INTERNET.backup });
  await page.locator(".admin-net").waitFor();
  assert.equal(await text(page.locator(".admin-net__line")), "On Starlink, the main link.");
  assert.equal(await page.locator(".admin-net__line").getAttribute("role"), "status");
  assert.deepEqual(await boxes(page), ["Starlink · Main link · ether1 In use 24 ms · 41 Mbps in use Checked N s ago", "MTN 4G · Backup · ether2 Ready 61 ms · standing by Last used Fri 20 Nov, 02:10–02:44"]);
  assert.equal(await text(page.locator(".admin-net__note")), "If Starlink stops answering, the router moves to the backup by itself, and back when Starlink returns. Each switch shows on Home and in the audit log →");
  assert.equal(await page.locator(".admin-net__note a").getAttribute("href"), "/dashboard#audit");
  // The uplink's own card is the panel now; the other services keep theirs.
  assert.equal(await page.locator('.admin-service[data-service="uplink"]').count(), 0);
  assert.ok(await page.locator('.admin-service[data-service="router"]').count());
  // Test both links: the links are read again and the panel shows what came back.
  const button = page.getByRole("button", { name: "Test both links" });
  assert.ok((await button.boundingBox()).height >= 40);
  await button.click();
  await page.locator(".admin-net__line--backup").waitFor();
  assert.match((await boxes(page))[0], /Checked just now$/);
  assert.deepEqual(errors, []);
  await context.close();

  // On the backup: Connections, then Home's line and its attention row.
  ({ context, page, errors } = await staff("/dashboard#connections", INTERNET.backup));
  await page.locator(".admin-net").waitFor();
  assert.equal(await text(page.locator(".admin-net__line")), "On the MTN 4G backup since 00:20. Starlink isn't answering.");
  assert.deepEqual(await boxes(page), ["Starlink · Main link · ether1 Down No answer since 00:20 · 5 checks missed Checked N s ago", "MTN 4G · Backup · ether2 In use 61 ms · 9 Mbps in use Since 00:20"]);
  assert.equal(await text(page.locator(".admin-net__note")), "Customers see \"Slower than usual\" on Home until Starlink is back. The switch is in the audit log →");
  await page.locator('#adminSideMenu a[data-admin-nav="home"]').click();
  const line = page.locator("#homeNetLine");
  await line.waitFor();
  assert.deepEqual([await text(line), await line.getAttribute("href")], ["Internet on the MTN 4G backup since 00:20", "/dashboard#connections"]);
  const row = page.locator("#homeAttention .admin-attention--danger").first();
  assert.deepEqual([await text(row), await row.getAttribute("href")], ["Starlink down since 00:20: customers are on the MTN 4G backup →", "/dashboard#connections"]);
  // The line belongs to Home only.
  await page.locator('#adminSideMenu a[data-admin-nav="connections"]').click();
  await page.waitForFunction(() => document.body.dataset.adminView === "connections");
  assert.equal(await line.isVisible(), false);
  // The audit log names each switch.
  await page.locator('#adminSideMenu a[data-admin-nav="audit"]').click();
  await page.locator('[data-tab-panel="audit"] tbody tr').first().waitFor();
  const actions = await page.locator('[data-tab-panel="audit"] tbody tr td:nth-child(3)').allInnerTexts();
  assert.ok(actions.includes("Internet moved to the MTN 4G backup") && actions.includes("Internet back on Starlink"), actions.join(" | "));
  assert.deepEqual(errors, []);
  await context.close();

  // Both down: the line, both boxes and the way to Outages.
  ({ context, page, errors } = await staff("/dashboard#connections", INTERNET.down));
  await page.locator(".admin-net").waitFor();
  assert.equal(await text(page.locator(".admin-net__line")), "No internet since 00:31. Starlink and the backup are both down.");
  assert.deepEqual(await boxes(page), ["Starlink · Main link · ether1 Down No answer since 00:20 Checked N s ago", "MTN 4G · Backup · ether2 Down No answer since 00:31 Checked N s ago"]);
  assert.equal(await text(page.locator(".admin-net__note")), "Customers can't browse. Post an outage notice so they know, and give back the time they lose: Outages →");
  await page.locator(".admin-net__note a").click();
  await page.waitForFunction(() => document.body.dataset.adminView === "outages");
  await context.close();

  // One link (a site without a backup), on Home on the main link, and French.
  ({ context, page, errors } = await staff("/dashboard#home", INTERNET.one));
  await page.locator("#homeNetLine").waitFor();
  assert.equal(await text(page.locator("#homeNetLine")), "Internet on Starlink");
  assert.equal(await page.locator("#homeAttention .admin-attention--danger").count(), 0);
  await page.locator('#adminSideMenu a[data-admin-nav="connections"]').click();
  await page.locator(".admin-net").waitFor();
  assert.equal(await text(page.locator(".admin-net__line")), "On Starlink.");
  assert.deepEqual(await boxes(page), ["Starlink · Main link · ether1 In use 24 ms · 18.2 Mbps in use Checked N s ago"]);
  assert.equal(await text(page.locator("[data-test-links]")), "Test the link");
  await context.close();
  ({ context, page, errors } = await staff("/dashboard#connections", INTERNET.backup, { lang: "fr" }));
  await page.locator(".admin-net").waitFor();
  assert.equal(await text(page.locator(".admin-net__line")), "Sur la liaison de secours MTN 4G depuis 00:20. Starlink ne répond pas.");
  assert.equal(await text(page.locator("[data-test-links]")), "Tester les deux liaisons");
  assert.deepEqual(errors, []);
  await context.close();
  // Without a reading (no saved router): no panel, and the uplink keeps its card.
  ({ context, page, errors } = await staff("/dashboard#connections", null));
  await page.locator('.admin-service[data-service="uplink"]').waitFor();
  assert.equal(await page.locator(".admin-net, #homeNetLine").count(), 0);
  await context.close();

  // The customer's Home while the backup is in use.
  const customer = async (outage, lang = "en") => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: "Africa/Douala" });
    await context.route("**/*", (route) => [api, portal].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    await context.route("**/api/account/dashboard", async (route) => { const response = await route.fetch(); await route.fulfill({ response, json: { ...(await response.json()), outage } }); });
    if (lang === "fr") await french(context);
    await context.addCookies([{ name: "customer_session", value: "customer-token", url: `${api}/api/account`, httpOnly: true, sameSite: "Lax" }, { name: "ndahi_ui", value: "v2", url: portal, sameSite: "Lax" }]);
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(portal + "/dashboard#home");
    return { context, page, errors };
  };
  ({ context, page, errors } = await customer({ state: "backup", since: today("00:20") }));
  const banner = page.locator(".home-outage--backup");
  await banner.waitFor();
  assert.equal(await banner.getAttribute("role"), "status");
  assert.equal(await text(banner), "Slower than usual Our satellite link dropped at 00:20, so you're on our 4G backup. Everything works, but pages and videos may load more slowly until it's back. Shown automatically · since 00:20");
  assert.equal(await text(page.locator(".home-outage-line")), "Online · on the backup link");
  // Nothing for the customer to do: no button in the notice, and the bundle keeps its own state.
  assert.equal(await banner.locator("a, button").count(), 0);
  assert.equal(await page.locator(".home-unl__pill").filter({ hasText: /No internet/ }).count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  assert.deepEqual(errors, []);
  await context.close();
  ({ context, page, errors } = await customer({ state: "backup", since: today("00:20") }, "fr"));
  await page.locator(".home-outage--backup").waitFor();
  assert.match(await text(page.locator(".home-outage--backup")), /^Plus lent que d'habitude Notre liaison satellite est tombée à 00:20 : vous êtes sur notre liaison 4G de secours\./);
  assert.equal(await text(page.locator(".home-outage-line")), "En ligne · sur la liaison de secours");
  await context.close();
  // On the main link again: no notice.
  ({ context, page, errors } = await customer(null));
  await page.locator("#portalTitle").waitFor();
  await page.waitForTimeout(800);
  assert.equal(await page.locator(".home-outage").count(), 0);
  await context.close();
});
