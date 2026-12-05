import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createStaticServer } from "../../static-server.mjs";
import { pairingFixture } from "../helpers/wifi-pairing-fixture.mjs";

// Back on Help and Package rules goes where the canvas draws it (phone app
// map): PhoneHelp → PhoneAccount, PhoneBillingTerms → PhoneHelp ("Back to help").
const listen = (server) => new Promise((r) => server.listen(0, "127.0.0.1", () => r(server)));

test("Help goes back to Account and Package rules back to Help, as drawn", { timeout: 180000 }, async (t) => {
  const website = await listen(http.createServer()), portal = `http://127.0.0.1:${website.address().port}`;
  const f = await pairingFixture({ origin: portal, now: new Date(), liveClock: true, env: { NETWORK_QUEUE_ENABLED: "false" } });
  const assets = createStaticServer("customer", { apiUrl: f.api, env: { NODE_ENV: "test", CUSTOMER_UI_DEFAULT: "v2" } });
  website.on("request", (req, res) => assets.emit("request", req, res));
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await f.close(); await new Promise((r) => { website.close(r); website.closeAllConnections(); }); });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.route("**/*", (route) => {
    const u = new URL(route.request().url());
    if (![portal, f.api].includes(u.origin)) return route.abort("blockedbyclient");
    return route.continue(u.origin === f.api ? { headers: { ...route.request().headers(), "cf-connecting-ip": "203.0.113.10" } } : {});
  });
  await context.addCookies([{ name: "customer_session", value: "main", domain: "127.0.0.1", path: "/api/account", httpOnly: true, sameSite: "Lax" }]);
  const page = await context.newPage(), errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const back = page.locator(".portal-static__back");
  const landed = async (path) => { await page.waitForURL((u) => String(u).slice(portal.length) === path, { timeout: 10000 }); return page.url().slice(portal.length); };

  // Account → Help → Back: Account.
  await page.goto(portal + "/dashboard#account");
  await page.locator(".portal-account__item", { hasText: "Help & support" }).click();
  await landed("/help.html");
  assert.equal(await back.getAttribute("aria-label"), "Back");
  await back.click();
  assert.equal(await landed("/dashboard#account"), "/dashboard#account");
  await page.locator(".portal-account__item", { hasText: "Help & support" }).waitFor();

  // Help → Package rules → Back to help: Help.
  await page.goto(portal + "/help.html");
  await page.evaluate(() => document.querySelectorAll("details").forEach((d) => { d.open = true; }));
  await page.locator('a[href="/billing-terms.html"]').first().click();
  await landed("/billing-terms.html");
  assert.equal(await back.getAttribute("aria-label"), "Back to help");
  await back.click();
  assert.equal(await landed("/help.html"), "/help.html");
  assert.deepEqual(errors, []);
});
