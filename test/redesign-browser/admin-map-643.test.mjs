import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { readFile } from "node:fs/promises";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { hashSecret } from "../../lib/security.mjs";
import { seedCatalogue } from "../../lib/catalogue.mjs";

// Admin app map check (#643; canvas AdminMap). Every page opens from the side
// menu (walked in admin-flow-635); this follows the map's other arrows: what
// each page opens beside it, the pages that open a customer's page, and the
// ones that open the audit log. Local servers only.

const listen = (server, port = 0) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };
const secret = "redesign-admin-map-643";
const source = (name) => readFile(new URL("../../admin-app-v2/" + name, import.meta.url), "utf8");

test("the admin app links its screens as the app map draws them", { timeout: 300000 }, async (t) => {
  const store = createStore({ persistent: false }), now = Date.now(), at = (m) => new Date(now + m * 60000).toISOString();
  await store.transaction((s) => {
  seedCatalogue(s, new Date()); s.catalogue.mode = "unlimited";
  for (const role of ["owner", "operator", "auditor", "reseller"]) { s.adminUsers.push({ id: role, username: role, displayName: role, role, active: true, passkeys: [], ...(role === "reseller" ? { resellerId: "res1" } : {}) });
    s.adminSessions.push({ userId: role, role, tokenHash: hashSecret(role + "-token", secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" }); }
  s.customers.push({ id: "c1", name: "Amina N.", phone: "670001245", email: "amina@example.com", status: "active", createdAt: at(-90000), pinHash: "x", passkeys: [] });
  const plan = s.bundles.find((b) => b.accessType === "personal_unlimited") || s.bundles[0];
  s.vouchers.push({ id: "v1", code: "NC-HX7D-2KQM", customerId: "c1", planId: plan.id, status: "active", accessType: plan.accessType, deviceSlots: 2, deviceLimit: 2, validityHours: 168, quotaBytes: null, usedBytes: 1e9, activatedAt: at(-3000), expiresAt: at(7000), createdAt: at(-3000) });
  s.payments.push({ id: "p-wait", customerId: "c1", planId: plan.id, amount: plan.price, fee: 0, status: "pending", provider: "mtn", payerPhone: "670001245", phone: "670001245", createdAt: at(-25), requestKey: "k1" });
  s.rewardsSettings = { points: { enabled: true, enabledAt: at(-90000) }, referrals: { enabled: true, enabledAt: at(-90000) } };
  s.routerCommands.push({ id: "router:sync_voucher:v1", kind: "router_command", action: "sync_voucher", targetId: "v1", status: "dead_letter", attempts: 5, at: at(-60), lastError: "timeout" });
});
  const apiPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`;
  const adminServer = await listen(createStaticServer("admin", { apiUrl: api, env: { NODE_ENV: "test", ADMIN_UI_DEFAULT: "v2" } })), admin = `http://127.0.0.1:${adminServer.address().port}`;
  const apiServer = createServer({ store, validateConfig: false, env: { NODE_ENV: "test", ADMIN_SESSION_SECRET: secret, CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false", ADMIN_APP_URL: admin, ALLOWED_ADMIN_ORIGINS: admin,
    PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", BOOTSTRAP_MODE: "false", BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } });
  await new Promise((resolve) => apiServer.listen(apiPort, "127.0.0.1", resolve));
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(adminServer); });
  const open = async (role) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 1020 }, timezoneId: "Africa/Douala" });
    await context.route("**/*", (route) => [api, admin].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    await context.addCookies([{ name: "admin_session", value: role + "-token", url: `${api}/api/admin`, httpOnly: true, sameSite: "Lax" }, { name: "ndahi_ui", value: "v2", url: admin, sameSite: "Lax" }]);
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(admin + "/dashboard");
    await page.locator("#adminSideMenu a").first().waitFor();
    return { context, page, errors };
  };
  const view = (page) => page.evaluate(() => document.body.dataset.adminView);
  const menu = (page) => page.locator("#adminSideMenu a[data-admin-nav]").evaluateAll((links) => links.map((a) => (a.firstChild?.textContent || a.textContent).trim()));
  const go = async (page, hash, expected) => { await page.evaluate((h) => { location.hash = h; }, hash); await page.waitForFunction((v) => document.body.dataset.adminView === v, expected); };

  const { context, page, errors } = await open("owner");
  const item = (id) => page.locator(`#adminSideMenu a[data-admin-nav="${id}"]`);
  const shown = (selector) => page.locator(`[data-tab-panel]:not([hidden]) ${selector}`);

  // Connections and Rewards open the audit log.
  await item("connections").click();
  await shown('a[href="/dashboard#audit"]').first().click();
  await page.waitForFunction(() => document.body.dataset.adminView === "audit");
  await item("rewards").click();
  await shown('a[href="/dashboard#audit"]').first().click();
  await page.waitForFunction(() => document.body.dataset.adminView === "audit");

  // Bundles → Edit a bundle, and back.
  await item("bundles").click();
  await shown('a[href^="/dashboard#bundle/"]').first().click();
  await page.waitForFunction(() => document.body.dataset.adminView === "bundle");
  await page.locator("#adminBack").click();
  await page.waitForFunction(() => document.body.dataset.adminView === "bundles");

  // Vouchers → one voucher → its customer's page, with its five tabs and Print voucher.
  await item("vouchers").click();
  await shown('a[href="/dashboard#voucher/v1"]').first().click();
  await page.waitForFunction(() => document.body.dataset.adminView === "voucher");
  await shown('a[href="/dashboard#customer/c1"]').first().click();
  await page.locator("[data-print-voucher]:visible").waitFor();
  assert.deepEqual(await page.locator("[data-customer-tab]").allInnerTexts(), ["Overview", "Usage", "Points", "Payments & orders", "Devices"]);
  assert.equal(await view(page), "customer");
  await page.locator("#adminBack").click();
  await page.waitForFunction(() => document.body.dataset.adminView === "customers");
  assert.deepEqual(errors, []);
  await context.close();

  // The other arrows, as each screen writes them: the pages that open a customer's
  // page (Live devices, Home WISP routers, Insights' top users, Kits & installs),
  // a voucher batch's Print the slips, a product's edit page, and the Kits tabs.
  for (const file of ["devices.js", "home-routers.js", "insights.js", "store-services.js", "voucher-detail.js"])
    assert.match(await source(file), /\/dashboard#customer\/\$\{/, file + " opens the customer's page");
  assert.match(await source("insights.js"), /#customer\/\$\{[^}]+\}\/usage/, "Insights' top users open the customer's Usage tab");
  assert.match(await source("customer-voucher.js") + await source("vouchers.js") + await source("app.js"), /\/dashboard#voucher-print/, "a batch opens Print the slips");
  assert.match(await source("store.js"), /#product\//, "Products opens a product's edit page");
  assert.match(await source("store-services.js"), /services\/(installs|plans)/, "Kits & installs has Installations and Payment plans");
  const navigation = await source("navigation.js");
  for (const sub of ["bundle", "voucher-print", "voucher", "product", "customer"]) assert.match(navigation, new RegExp(`(?:"${sub}"|\\b${sub}): \\{[^}]*back: \\{`), sub + " has a way back to its page");
});
