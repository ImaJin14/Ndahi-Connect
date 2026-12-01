import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { hashSecret } from "../../lib/security.mjs";
import { seedCatalogue } from "../../lib/catalogue.mjs";

// The 29 Nov signed-in check (#597): desktop Buy a bundle opens on the board's
// bundle (7 days · 2 devices); data amounts read as the boards write them
// ("0.6 GB", "45 MB"; French "0,6 Go"); Home's recent activity uses Activity's
// day and provider words ("29 Nov · MTN MoMo") and names an archived plan; a
// day-long bundle is "24 hours", as the catalogue names it. Local servers
// only, every other request aborted.

const listen = (server, port = 0) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };
const text = async (locator) => (await locator.evaluate((el) => el.innerText)).replace(/[\s  ]+/g, " ").trim();
const secret = "redesign-signed-in-597";

test("desktop Buy a bundle, data amounts, Home's recent activity and bundle lengths match their boards", { timeout: 300000 }, async (t) => {
  const store = createStore({ persistent: false }), now = Date.now(), at = new Date(now).toISOString();
  await store.transaction((s) => {
    seedCatalogue(s, new Date(now));
    s.catalogue.mode = "unlimited";
    for (const [id, phone, token] of [["c-new", "670001245", "new"], ["c-day", "670002245", "day"]]) {
      s.customers.push({ id, name: "Customer " + id, phone, email: `${id}@example.test`, createdAt: at });
      s.dashboardSessions.push({ id: "sess-" + id, customerId: id, role: "customer", tokenHash: hashSecret(token, secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" });
    }
    // An August payment holding no copy of its (now archived) plan, on 29 Nov's row.
    s.payments.push({ id: "p-old", customerId: "c-new", provider: "mesomb", network: "mtn", amount: 500, currency: "XAF", planId: "daily", status: "paid", payerPhone: "237670001245",
      createdAt: "2026-11-29T09:00:00.000Z", confirmedAt: "2026-11-29T09:01:00.000Z", providerReference: "r-old" });
    // A running 24-hour, 1-device Personal Unlimited bundle.
    const plan = s.bundles.find((b) => b.id === "unlimited-24h-1");
    s.vouchers.push({ id: "v-day", code: "NC-DAY-0001", customerId: "c-day", planId: plan.id, planName: plan.name, planSnapshot: { ...plan }, status: "active", quotaBytes: null, usedBytes: 0,
      deviceLimit: 1, deviceSlots: 1, accessType: "personal_unlimited", validityHours: 24, createdAt: at, activatedAt: at, expiresAt: new Date(now + 20 * 36e5).toISOString() });
  });
  const apiPort = await reservePort(), portalPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`, portal = `http://127.0.0.1:${portalPort}`;
  const apiServer = await listen(createServer({ store, validateConfig: false, env: { NODE_ENV: "test", CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false", CUSTOMER_APP_URL: portal,
    PAYMENT_MODE: "mock", PAYMENT_FEE_MTN: "percent=2,on=price,round=nearest", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", BOOTSTRAP_MODE: "false", BILLING_WORKER_ENABLED: "false",
    NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } }), apiPort);
  const portalServer = await listen(createStaticServer("customer", { apiUrl: api, hotspotLoginUrl: "https://connect.example.test/login", env: { NODE_ENV: "test", CUSTOMER_UI_DEFAULT: "v2" } }), portalPort);
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(portalServer); });
  const open = async (session, path, { width = 1280, lang = "en" } = {}) => {
    const context = await browser.newContext({ viewport: { width, height: width < 768 ? 844 : 1000 }, timezoneId: "Africa/Douala" });
    await context.route("**/*", (route) => [api, portal].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    if (lang === "fr") await context.addInitScript(() => { try { localStorage.setItem("ndahi-lang", "fr"); } catch {} });
    await context.addCookies([{ name: "ndahi_ui", value: "v2", url: portal, sameSite: "Lax" }, { name: "customer_session", value: session, url: `${api}/api/account`, httpOnly: true, sameSite: "Lax" }]);
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(portal + path);
    return { context, page, errors };
  };

  // 1. Desktop Buy a bundle opens on 7 days · 2 devices; a link to a bundle still opens that one.
  let { context, page, errors } = await open("new", "/onboarding.html");
  await page.locator("body.buy-desk #requestPayment").waitFor();
  assert.equal(await text(page.locator(".buy-desk__choice strong")), "Personal Unlimited · 7 days · 2 devices");
  assert.deepEqual(await page.locator('#plans [aria-pressed="true"], #plans [aria-checked="true"]').evaluateAll((els) => els.map((el) => el.dataset.plan)), ["unlimited-7d-2"]);
  await page.goto(portal + "/onboarding.html?plan=unlimited-24h-1");
  await page.locator("body.buy-desk #requestPayment").waitFor();
  // 5. A day-long bundle is "24 hours".
  assert.equal(await text(page.locator(".buy-desk__choice strong")), "Personal Unlimited · 24 hours · 1 device");
  // 2. One way to write data.
  const amounts = await page.evaluate(async () => { const { dataAmount } = await import("/data-amount.js");
    return [[602449000, "en"], [974335000, "en"], [499966000, "en"], [125591000, "en"], [5e9, "en"], [5.26e9, "en"], [45e6, "en"], [99.4e6, "en"], [300000, "en"], [0, "en"], [602449000, "fr"], [45e6, "fr"], [12.5e9, "fr"]].map(([bytes, lang]) => dataAmount(bytes, lang)); });
  assert.deepEqual(amounts, ["0.6 GB", "1 GB", "0.5 GB", "0.1 GB", "5 GB", "5.3 GB", "45 MB", "99 MB", "<1 MB", "0 MB", "0,6 Go", "45 Mo", "12,5 Go"]);
  assert.deepEqual(errors, []);
  await context.close();

  // 3 and 8. Home's recent activity: Activity's day and provider words, and the archived plan's name.
  ({ context, page, errors } = await open("new", "/dashboard#home"));
  const row = page.locator(".home-activity .nd-row").first();
  await row.waitFor();
  assert.equal(await text(row.locator(".nd-row__title")), "Bundle · Daily");
  assert.equal(await text(row.locator(".nd-meta")), "29 Nov · MTN MoMo");
  assert.deepEqual(errors, []);
  await context.close();
  ({ context, page, errors } = await open("new", "/dashboard#home", { lang: "fr" }));
  await page.locator(".home-activity .nd-row").first().waitFor();
  assert.match(await text(page.locator(".home-activity .nd-row .nd-meta").first()), /^29 nov\.? · MTN MoMo$/);
  assert.deepEqual(errors, []);
  await context.close();

  // 5. Devices names the bundle's length as the catalogue does.
  ({ context, page, errors } = await open("day", "/dashboard#devices", { width: 390 }));
  await page.locator(".portal-slots__lede").waitFor();
  assert.match(await text(page.locator(".portal-slots__lede")), /^Personal Unlimited · 24 hours · 1 device\./);
  assert.deepEqual(errors, []);
  await context.close();
});
