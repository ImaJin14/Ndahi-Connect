import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { hashSecret } from "../../lib/security.mjs";
import { seedCatalogue } from "../../lib/catalogue.mjs";

// Phone screens only (owner, 2 Dec: "switch off desktop mode, leaving only the
// mobile screens for now"; lib/phone-layout.mjs). On a computer the customer app
// shows its phone screens as one centred column; CUSTOMER_LAYOUT=responsive
// brings the computer layouts back.
const listen = (server, port = 0) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };
const later = (hours) => new Date(Date.now() + hours * 36e5).toISOString();

test("on a computer the customer app shows its phone screens, centred; responsive brings the computer layouts back", { timeout: 180000 }, async (t) => {
  const secret = "redesign-phone-layout", store = createStore({ persistent: false });
  await store.transaction((s) => {
    seedCatalogue(s, new Date()); s.catalogue.mode = "unlimited";
    s.customers.push({ id: "c1", name: "Amina Nfor", phone: "670001245", email: "amina@example.test", emailVerifiedAt: later(-100) });
    s.dashboardSessions.push({ id: "sess", customerId: "c1", role: "customer", tokenHash: hashSecret("buyer", secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" });
    s.vouchers.push({ id: "v1", customerId: "c1", planId: "unlimited-7d-2", code: "NC-AAAA-1111", status: "active", accessType: "personal_unlimited", deviceSlots: 2, deviceLimit: 2,
      quotaBytes: null, usedBytes: 1e9, activatedAt: later(-24), expiresAt: later(144), routerSyncStatus: "synchronized" });
  });
  // One API per portal (each allows its own portal's origin), on the same store.
  const apis = [], portals = [], servers = [];
  for (const layout of ["phone", "responsive"]) {
    const apiPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`;
    const site = await listen(createStaticServer("customer", { apiUrl: api, env: { NODE_ENV: "test", CUSTOMER_LAYOUT: layout } })), portal = `http://127.0.0.1:${site.address().port}`;
    const apiServer = createServer({ store, validateConfig: false, env: { NODE_ENV: "test", CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false",
      CUSTOMER_APP_URL: portal, PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false",
      SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } });
    await listen(apiServer, apiPort);
    apis.push(api); portals.push(portal); servers.push(site, apiServer);
  }
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); for (const server of servers) await close(server); });
  const open = async (portal, path) => {
    const api = apis[portals.indexOf(portal)];
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.route("**/*", (route) => [...apis, ...portals].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    await context.addCookies([{ name: "customer_session", value: "buyer", url: `${api}/api/account`, httpOnly: true, sameSite: "Lax" }, { name: "ndahi_ui", value: "v2", url: portal, sameSite: "Lax" }]);
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(portal + path);
    return { context, page, errors };
  };
  const visible = (page, selector) => page.locator(selector).evaluateAll((els) => els.filter((el) => el.checkVisibility()).length);

  // Phone: Internet as on a phone, in a 480 px column in the middle of the screen.
  let { context, page, errors } = await open(portals[0], "/dashboard#internet");
  await page.locator(".portal-internet__see").waitFor();
  const body = await page.evaluate(() => { const r = document.body.getBoundingClientRect(); return { x: Math.round(r.x), w: Math.round(r.width) }; });
  assert.deepEqual(body, { x: 400, w: 480 });
  assert.equal(await page.evaluate(() => matchMedia("(min-width: 1024px)").matches), false, "script sees a phone too");
  assert.equal(await visible(page, ".nd-wide-only"), 0, "no computer-only part shows");
  assert.equal(await page.locator(".portal-internet__see").isVisible(), true, "phone-only parts show");
  const tabs = await page.locator(".nd-topnav__links").boundingBox();
  assert.ok(tabs && Math.round(tabs.x) === 400 && Math.round(tabs.width) === 480, "the tab bar sits in the column: " + JSON.stringify(tabs));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: "/tmp/ndahi-phone-layout-internet.png" });
  // Buy a bundle: the phone picker, not the computer table.
  await page.goto(portals[0] + "/onboarding.html");
  await page.getByRole("group", { name: "How long?" }).waitFor();
  assert.equal(await page.locator("body.buy-phone").count(), 1);
  assert.equal(await page.locator("body.buy-desk").count(), 0);
  assert.deepEqual(errors, []);
  await context.close();

  // Responsive: the computer layouts as before.
  ({ context, page, errors } = await open(portals[1], "/dashboard#internet"));
  await page.locator("#managePlan").waitFor();
  assert.ok(await visible(page, ".nd-wide-only") > 0, "computer parts show");
  assert.equal(await page.locator(".portal-internet__see").isVisible(), false);
  assert.ok((await page.evaluate(() => document.body.getBoundingClientRect().width)) > 1000);
  assert.deepEqual(errors, []);
  await context.close();
});
