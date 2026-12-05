import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createStaticServer } from "../../static-server.mjs";
import { pairingFixture } from "../helpers/wifi-pairing-fixture.mjs";

// Home reads the account once per load (mobile-flow follow-up): the email
// reminder (account-setup.js) waits for the portal's own read instead of
// asking again, and still offers to link the email.
const listen = (server) => new Promise((r) => server.listen(0, "127.0.0.1", () => r(server)));

test("Home reads the account once and the email reminder still appears", { timeout: 180000 }, async (t) => {
  const website = await listen(http.createServer()), portal = `http://127.0.0.1:${website.address().port}`;
  const f = await pairingFixture({ origin: portal, now: new Date(), liveClock: true, env: { NETWORK_QUEUE_ENABLED: "false" } });
  const assets = createStaticServer("customer", { apiUrl: f.api, env: { NODE_ENV: "test", CUSTOMER_UI_DEFAULT: "v2" } });
  website.on("request", (req, res) => assets.emit("request", req, res));
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await f.close(); await new Promise((r) => { website.close(r); website.closeAllConnections(); }); });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const reads = [];
  await context.route("**/*", (route) => {
    const u = new URL(route.request().url());
    if (![portal, f.api].includes(u.origin)) return route.abort("blockedbyclient");
    if (u.origin === f.api && u.pathname === "/api/account/dashboard") reads.push(route.request().method());
    return route.continue(u.origin === f.api ? { headers: { ...route.request().headers(), "cf-connecting-ip": "203.0.113.10" } } : {});
  });
  await context.addCookies([{ name: "customer_session", value: "main", domain: "127.0.0.1", path: "/api/account", httpOnly: true, sameSite: "Lax" }]);
  const page = await context.newPage(), errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(portal + "/dashboard#home");

  // The fixture customer has no linked email, so the reminder shows.
  const reminder = page.locator(".account-setup-reminder");
  await reminder.waitFor();
  await page.waitForTimeout(1500);
  assert.deepEqual(reads, ["GET"], "one account read for the whole page");

  await reminder.getByRole("button").click();
  await page.locator("#accountSetupDialog[open]").waitFor();
  assert.deepEqual(errors, []);
});

// The bell's count is checked every 30 seconds while the list is closed, and
// the open list every 10 (fewer requests from every open phone).
test("notifications are checked every 30 seconds when closed and every 10 when open", { timeout: 180000 }, async (t) => {
  const website = await listen(http.createServer()), portal = `http://127.0.0.1:${website.address().port}`;
  const f = await pairingFixture({ origin: portal, now: new Date(), liveClock: true, env: { NETWORK_QUEUE_ENABLED: "false" } });
  const assets = createStaticServer("customer", { apiUrl: f.api, env: { NODE_ENV: "test", CUSTOMER_UI_DEFAULT: "v2" } });
  website.on("request", (req, res) => assets.emit("request", req, res));
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await f.close(); await new Promise((r) => { website.close(r); website.closeAllConnections(); }); });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  let lists = 0;
  await context.route("**/*", (route) => {
    const u = new URL(route.request().url());
    if (![portal, f.api].includes(u.origin)) return route.abort("blockedbyclient");
    if (u.origin === f.api && u.pathname === "/api/account/notifications" && u.searchParams.get("limit") === "25" && route.request().method() === "GET") lists++;
    return route.continue(u.origin === f.api ? { headers: { ...route.request().headers(), "cf-connecting-ip": "203.0.113.10" } } : {});
  });
  await context.addCookies([{ name: "customer_session", value: "main", domain: "127.0.0.1", path: "/api/account", httpOnly: true, sameSite: "Lax" }]);
  const page = await context.newPage();
  await page.clock.install();
  await page.goto(portal + "/dashboard#home");
  const bell = page.locator(".notification-bell");
  await bell.waitFor();
  const settled = async (count) => { for (let i = 0; i < 50 && lists < count; i++) await page.waitForTimeout(50); return lists; };
  assert.equal(await settled(1), 1, "read once as Home opens");
  await page.clock.runFor(25000);
  assert.equal(await settled(2), 1, "not again within 30 seconds while closed");
  await page.clock.runFor(6000);
  assert.equal(await settled(2), 2, "again at 30 seconds");
  await bell.click();
  assert.equal(await settled(3), 3, "opening the list reads it");
  await page.clock.runFor(10500);
  assert.equal(await settled(4), 4, "every 10 seconds while open");
});
