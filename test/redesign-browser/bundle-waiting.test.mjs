import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { hashSecret } from "../../lib/security.mjs";
import { seedCatalogue } from "../../lib/catalogue.mjs";

// A bundle that hasn't started, and one that ended (owner, 3 Dec; canvas
// PhoneHome and PhoneInternet state waiting, AdminCustomerDetail bundle
// waiting and ended). Production's 04 22 account: a 5-hour gift ended at
// 16:57 and a second one never started; Home read "Status unavailable",
// Internet "still active" and Admin "Active bundle … expired".

const listen = (server, port = 0) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };
const hours = (n) => new Date(Date.now() + n * 36e5).toISOString();
const text = (locator) => locator.evaluate((el) => el.innerText.replace(/\s+/g, " ").trim());

test("a waiting bundle reads Not started with Connect this device; an ended one reads Last bundle", { timeout: 240000 }, async (t) => {
  const secret = "bundle-waiting", store = createStore({ persistent: false });
  await store.transaction((s) => {
    seedCatalogue(s, new Date()); s.catalogue.mode = "unlimited";
    s.adminUsers.push({ id: "owner", username: "owner", displayName: "Owner", role: "owner", active: true, passkeys: [] });
    s.adminSessions.push({ userId: "owner", role: "owner", tokenHash: hashSecret("owner", secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" });
    const pu = s.bundles.find((b) => b.accessType === "personal_unlimited");
    for (const [id, name, phone] of [["a", "Waiting gift", "670001201"], ["b", "Running and waiting", "670001202"], ["c", "Just ended", "670001203"]]) {
      s.customers.push({ id, name, phone, pinHash: "x", status: "active", passkeys: [], createdAt: hours(-900) });
      s.dashboardSessions.push({ id: `${id}-s`, customerId: id, tokenHash: hashSecret(id, secret), csrfToken: `${id}-csrf`, expiresAt: "2099-01-01T00:00:00.000Z" });
    }
    const unl = (extra) => ({ planId: pu.id, accessType: "personal_unlimited", deviceSlots: 1, deviceLimit: 1, validityHours: 5, quotaBytes: null, usedBytes: 0, createdAt: hours(-20), ...extra });
    s.vouchers.push(
      unl({ id: "a-ended", customerId: "a", code: "NC-AAAA-0001", status: "expired", activatedAt: hours(-17), expiresAt: hours(-12), usedBytes: 1.1e9 }),
      unl({ id: "a-wait", customerId: "a", code: "NC-AAAA-0002", status: "available", startsOnFirstConnection: true, activatedAt: null, expiresAt: null }),
      // The waiting gift sits before the running bundle, as rows can come back.
      unl({ id: "b-wait", customerId: "b", code: "NC-BBBB-0002", status: "available", startsOnFirstConnection: true, activatedAt: null, expiresAt: null }),
      unl({ id: "b-run", customerId: "b", code: "NC-BBBB-0001", status: "active", validityHours: 168, activatedAt: hours(-100), expiresAt: hours(60), usedBytes: 54e9, routerSyncStatus: "synchronized" }),
      unl({ id: "c-ended", customerId: "c", code: "NC-CCCC-0001", status: "expired", activatedAt: hours(-7), expiresAt: hours(-2), usedBytes: 2e9 }),
    );
  });
  const apiPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`;
  const portalServer = await listen(createStaticServer("customer", { apiUrl: api, env: { NODE_ENV: "test", CUSTOMER_UI_DEFAULT: "v2" } }));
  const adminServer = await listen(createStaticServer("admin", { apiUrl: api, env: { NODE_ENV: "test", ADMIN_UI_DEFAULT: "v2" } }));
  const portal = `http://127.0.0.1:${portalServer.address().port}`, admin = `http://127.0.0.1:${adminServer.address().port}`;
  const apiServer = createServer({ store, validateConfig: false, env: { NODE_ENV: "test", CUSTOMER_SESSION_SECRET: secret, ADMIN_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false",
    CUSTOMER_APP_URL: portal, ADMIN_APP_URL: admin, ALLOWED_ADMIN_ORIGINS: admin, PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock",
    BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } });
  await listen(apiServer, apiPort);
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(portalServer); await close(adminServer); });
  const errors = [];
  const customer = async (id, { lang } = {}) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: "Africa/Douala" });
    await context.route("**/*", (route) => [api, portal].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    await context.addCookies([{ name: "customer_session", value: id, url: `${api}/api/account`, httpOnly: true, sameSite: "Lax" }]);
    if (lang) await context.addInitScript((value) => { try { localStorage.setItem("ndahi-lang", value); } catch {} }, lang);
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(error.message));
    t.after(() => context.close());
    return page;
  };

  // Home: Not started, its length, when it starts, its slot, the note; Connect this device and Bundle details.
  const a = await customer("a");
  await a.goto(`${portal}/dashboard`);
  const card = a.locator("#dataBalance");
  await card.getByText("Not started", { exact: true }).waitFor();
  const home = await text(card);
  assert.match(home, /^PERSONAL UNLIMITED · 5 HOURS Not started 5 hours ready · unlimited data Starts on first connection 1 device slot Its time starts when you first connect a device to NDAHI Wi-Fi, not before\.$/i);
  assert.doesNotMatch(await text(a.locator("main")), /Status unavailable|Expiry unavailable|out of date|Count unavailable/);
  assert.deepEqual(await a.locator(".home-bundle__actions--waiting > *").allInnerTexts(), ["Connect this device", "Bundle details"]);
  // Off NDAHI Wi-Fi, Connect this device says how to join it.
  await a.getByRole("button", { name: "Connect this device" }).click();
  await a.locator("[data-waiting-message]").getByText("Join NDAHI Wi-Fi first", { exact: false }).waitFor();

  // Internet: the forest card says Not started; Connect this device in place of See bundles and prices.
  await a.goto(`${portal}/dashboard#internet`);
  const internet = a.locator("#managePlan");
  await internet.getByText("Not started · Personal Unlimited").waitFor();
  const bundles = await text(internet);
  assert.match(bundles, /5 hours ready · unlimited data Starts when you first connect a device to NDAHI Wi-Fi · 1 device slot You can buy your next bundle once this one has started and ended\. Why\? Connect this device Buy for someone else/);
  assert.match(bundles, /Earlier bundles Personal Unlimited .* · 1\.1 GB used Expired/);
  assert.doesNotMatch(bundles, /still active|See bundles and prices|Choose a bundle to connect/);
  assert.equal(await a.locator("[data-internet-switch=usage]").count(), 0, "no Usage tab before it runs");

  // The running bundle beside a waiting gift is the one Home shows.
  const b = await customer("b");
  await b.goto(`${portal}/dashboard`);
  await b.locator("#dataBalance [data-time-left]").waitFor();
  assert.match(await text(b.locator("#dataBalance")), /2 days \d+ h left · unlimited data/);
  assert.equal(await b.locator("#dataBalance").getByText("Not started").count(), 0);

  // French Home.
  const fr = await customer("a", { lang: "fr" });
  await fr.goto(`${portal}/dashboard`);
  await fr.locator("#dataBalance").getByText("Pas commencé", { exact: true }).waitFor();
  assert.match(await text(fr.locator("#dataBalance")), /5 heures prêt · données illimitées Commence à la première connexion 1 appareil/i);

  // Admin: Waiting bundle with the last that ended; a customer whose bundle ended reads Last bundle.
  const context = await browser.newContext({ viewport: { width: 1280, height: 1020 }, timezoneId: "Africa/Douala" });
  await context.route("**/*", (route) => [api, admin].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
  await context.addCookies([{ name: "admin_session", value: "owner", url: `${api}/api/admin`, httpOnly: true, sameSite: "Strict" }]);
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(() => context.close());
  await page.goto(`${admin}/dashboard#customer/a`);
  await page.getByText("Waiting bundle", { exact: true }).waitFor();
  const rowsFrom = async (first) => { const rows = (await page.locator(".admin-row").allInnerTexts()).map((r) => r.replace(/\s+/g, " ").trim()); return rows.slice(rows.findIndex((r) => r.startsWith(first))); };
  const waitingRows = await rowsFrom("Waiting bundle");
  assert.deepEqual(waitingRows.slice(0, 4).map((r) => r.replace(/\s+/g, " ").trim()).map((r) => r.replace(/ended .*$/, "ended")),
    ["Waiting bundle Personal Unlimited · 5 hours", "Starts On first connection", "Device slots 1", "Last bundle Personal Unlimited · ended"]);
  assert.equal(await page.getByRole("link", { name: "Open voucher" }).getAttribute("href"), "/dashboard#voucher/a-wait");
  await page.getByText("Its time starts when the customer first connects a device or enters its code.").waitFor();
  assert.equal(await page.getByText("Active bundle", { exact: true }).count(), 0);

  await page.goto(`${admin}/dashboard#customer/c`);
  await page.getByText("Last bundle", { exact: true }).waitFor();
  const endedRows = (await rowsFrom("Last bundle")).slice(0, 3);
  assert.equal(endedRows[0], "Last bundle Personal Unlimited");
  assert.match(endedRows[1], /^Ended \d+ \w+ · \d{2}:\d{2}$/);
  assert.equal(endedRows[2], "Used this bundle 2 GB");
  assert.equal(await page.getByText("Active bundle", { exact: true }).count(), 0);
  await page.getByText("No bundle running. The customer can buy one, or you can give one.").waitFor();

  assert.deepEqual(errors, []);
});
