import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { seedCatalogue } from "../../lib/catalogue.mjs";
import { hashSecret } from "../../lib/security.mjs";

const listen = (server) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };

test("phone navigation and staff issue forms use current bundles while old purchases remain visible", { timeout: 120000 }, async (t) => {
  const secret = "mobile-catalogue-browser", store = createStore({ persistent: false }), now = Date.now();
  await store.transaction((s) => {
    seedCatalogue(s, new Date(now)); s.catalogue.mode = "unlimited";
    s.bundles.find((p) => p.id === "unlimited-24h-1").status = "archived";
    s.bundles.find((p) => p.id === "unlimited-24h-2").deprecated = true;
    s.bundles.find((p) => p.id === "unlimited-24h-3").status = "unpublished";
    s.customers.push({ id: "customer", name: "Amina", phone: "670001245", passkeys: [] });
    s.dashboardSessions.push({ id: "customer-session", customerId: "customer", tokenHash: hashSecret("customer", secret), csrfToken: "csrf-customer", expiresAt: "2099-01-01T00:00:00Z" });
    s.adminUsers.push({ id: "owner", username: "owner", role: "owner", active: true, passkeys: [] });
    s.adminSessions.push({ id: "owner-session", userId: "owner", role: "owner", tokenHash: hashSecret("owner", secret), csrfToken: "csrf-owner", expiresAt: "2099-01-01T00:00:00Z" });
    s.vouchers.push({ id: "old", customerId: "customer", planId: "weekly", code: "NC-OLD1-0001", status: "expired", quotaBytes: 5e9, usedBytes: 2e9, deviceLimit: 1,
      activatedAt: new Date(now - 8 * 864e5).toISOString(), expiresAt: new Date(now - 864e5).toISOString() });
  });
  const apiPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`;
  const portalServer = await listen(createStaticServer("customer", { apiUrl: api, env: { NODE_ENV: "test" } }));
  const adminServer = await listen(createStaticServer("admin", { apiUrl: api, env: { NODE_ENV: "test" } }));
  const portal = `http://127.0.0.1:${portalServer.address().port}`, admin = `http://127.0.0.1:${adminServer.address().port}`;
  const apiServer = createServer({ store, validateConfig: false, env: { NODE_ENV: "test", CUSTOMER_SESSION_SECRET: secret, ADMIN_SESSION_SECRET: secret, SECRET_PEPPER: secret,
    SESSION_COOKIE_SECURE: "false", CUSTOMER_APP_URL: portal, ADMIN_APP_URL: admin, ALLOWED_ADMIN_ORIGINS: admin,
    PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false" } });
  await new Promise((resolve, reject) => { apiServer.once("error", reject); apiServer.listen(apiPort, "127.0.0.1", resolve); });
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(portalServer); await close(adminServer); });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: "Africa/Douala" });
  t.after(() => context.close());
  await context.route("**/*", (route) => [api, portal, admin].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
  const page = await context.newPage(), errors = [], catalogueRequests = [];
  page.setDefaultTimeout(6000);
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => { if (request.url() === api + "/api/store/catalogue") catalogueRequests.push(request.url()); });

  await page.goto(portal + "/hotspot");
  await page.getByRole("heading", { name: "Connect to the internet." }).waitFor();
  for (const href of ["/login", "/voucher-entry.html", "/pair", "/referral.html"])
    assert.equal(await page.locator(`.portal-hotspot a[href="${href}"]`).count(), 1, href);
  assert.equal(await page.locator('a[href="https://store.ndahiconnect.net"]').count(), 1);

  catalogueRequests.length = 0;
  await context.addCookies([{ name: "customer_session", value: "customer", url: api + "/api/account", httpOnly: true, sameSite: "Lax" }]);
  await page.goto(portal + "/dashboard#home");
  await page.locator("#dataBalance [data-bundle-status]").waitFor();
  assert.match(await page.locator("#dataBalance").innerText(), /Weekly/i, "the old purchased bundle remains visible");
  assert.equal(await page.locator("[data-quick-renew]").count(), 0, "Home cannot offer the retired bundle again");
  for (const tab of ["home", "internet", "shop", "activity", "account"]) {
    const link = page.locator(`[data-portal-tab="${tab}"]:visible`).first();
    await link.click();
    await page.waitForFunction((expected) => document.body.dataset.currentTab === expected, tab);
    assert.equal(await link.getAttribute("aria-current"), "page");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, tab + " fits the phone");
  }
  assert.equal(catalogueRequests.length, 1, "Home, its promotion and Shop share one catalogue request");
  await page.locator('[data-portal-tab="internet"]:visible').first().click();
  await page.waitForFunction(() => document.body.dataset.currentTab === "internet");
  assert.equal(await page.locator('.portal-internet__actions a[href*="action=renew"]').count(), 0);
  assert.equal(await page.locator('.portal-internet__gift[href="/gift.html"]').count(), 1);
  await page.locator('.portal-internet__see[href="/onboarding.html"]').click();
  await page.locator("#phoneContinue").waitFor();
  await page.getByRole("button", { name: "24 hours" }).click();
  for (const label of ["1 device, Not offered", "2 devices, Not offered", "3 devices, Not offered"])
    assert.equal(await page.getByRole("button", { name: label }).isDisabled(), true, label);

  await context.addCookies([{ name: "admin_session", value: "owner", url: api, httpOnly: true, sameSite: "Lax" }]);
  await page.goto(admin + "/dashboard#vouchers");
  await page.locator("#generate select[name=planId]").waitFor({ state: "attached" });
  for (const id of ["weekly", "unlimited-24h-1", "unlimited-24h-2"])
    assert.equal(await page.locator(`#generate option[value="${id}"]`).count(), 0, id);
  assert.equal(await page.locator('#generate option[value="unlimited-7d-2"]').count(), 1);
  await page.locator('[data-give-pick]').first().waitFor();
  await page.locator('[data-give-pick]').first().click();
  for (const id of ["weekly", "unlimited-24h-1", "unlimited-24h-2"])
    assert.equal(await page.locator(`#customerVoucherForm option[value="${id}"]`).count(), 0, id);
  assert.deepEqual(errors, []);
  await page.goto(admin + "/dashboard#customers");
  await page.locator("#bulkGiftBundle").waitFor({ state: "attached" });
  for (const id of ["weekly", "unlimited-24h-1", "unlimited-24h-2"])
    assert.equal(await page.locator(`#bulkGiftBundle option[value="${id}"]`).count(), 0, id);
  assert.deepEqual(errors, []);

  // A transient catalogue failure on Home must not poison the shared request
  // for the rest of the visit; opening Shop asks again.
  const retryContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  t.after(() => retryContext.close());
  let attempts = 0;
  await retryContext.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (![api, portal].includes(url.origin)) return route.abort("blockedbyclient");
    if (url.origin === api && url.pathname === "/api/store/catalogue" && ++attempts === 1)
      return route.fulfill({ status: 503, json: { error: "Temporary test failure" }, headers: { "access-control-allow-origin": portal } });
    return route.continue();
  });
  await retryContext.addCookies([{ name: "customer_session", value: "customer", url: api + "/api/account", httpOnly: true, sameSite: "Lax" }]);
  const retryPage = await retryContext.newPage();
  const failedCatalogue = retryPage.waitForResponse((response) => response.url() === api + "/api/store/catalogue" && response.status() === 503);
  await retryPage.goto(portal + "/dashboard#home");
  await failedCatalogue;
  await retryPage.locator('[data-portal-tab="shop"]:visible').first().click();
  await retryPage.locator(".portal-shop__list").waitFor();
  assert.equal(attempts, 2, "Shop retries after Home's catalogue request fails");
});
