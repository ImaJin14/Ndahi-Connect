import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { hashSecret } from "../../lib/security.mjs";
import { seedCatalogue } from "../../lib/catalogue.mjs";
import { routerRevision } from "../../lib/device-identities.mjs";

// Usage on Unlimited bundles for customers (#622; canvas PhoneHome,
// PhoneInternet → Usage, PhoneDevices, DesktopInternet): Home's strip, the
// Usage tab with a bar per day and each device's share, "See usage ›" on the
// active card, "2.1 GB on this bundle" on a filled slot, and the desktop row.
// A fixed-data bundle keeps today's screens; without a reading the figures say
// Unavailable and Home shows no strip. Local servers only.

const listen = (server, port = 0) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };
const text = async (locator) => (await locator.evaluate((el) => el.innerText)).replace(/[\s  ]+/g, " ").trim();
const secret = "redesign-usage-622", MB = [290, 510, 640, 760, 290, 420], A = "A4:11:22:4F:A2:10", B = "A4:11:22:19:C7:5E";

// The strip's two parts, read apart: joined, they depend on whether the stylesheet has laid them out yet.
const stripText = async (page) => [await text(page.locator("[data-usage-strip] .home-usage__text")), await text(page.locator("[data-usage-strip] .home-usage__go"))].join(" ");
test("customers see what their Unlimited bundle used: Home, Internet → Usage, Device slots and desktop Internet", { timeout: 300000 }, async (t) => {
  const store = createStore({ persistent: false }), now = Date.now();
  const day = (n) => new Date(now - n * 864e5).toLocaleDateString("en-CA", { timeZone: "Africa/Douala" });
  await store.transaction((s) => {
    seedCatalogue(s, new Date(now));
    s.catalogue.mode = "unlimited";
    s.networkSetup = { runtimeRouterEnabled: true, connections: { router: { mode: "live", revision: "router-1" } }, deviceApproval: { version: 1, revision: "router-1" } };
    const plan = s.bundles.find((b) => b.id === "unlimited-7d-2"), // Activated at noon, Douala time, five days back: the days the bundle covers don't depend on the hour the test runs.
      activated = new Date(Date.parse(day(5) + "T12:00:00+01:00")).toISOString(), ends = new Date(now + 2 * 864e5).toISOString();
    for (const [id, token] of [["c-use", "use"], ["c-new", "new"], ["c-data", "data"]]) {
      s.customers.push({ id, name: "Customer " + id, phone: "67000" + (1000 + s.customers.length), email: `${id}@example.test`, createdAt: activated });
      s.dashboardSessions.push({ id: "sess-" + id, customerId: id, role: "customer", tokenHash: hashSecret(token, secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" });
    }
    const unlimited = (id, customerId, extra) => ({ id, code: "NC-" + id, customerId, planId: plan.id, planName: plan.name, planSnapshot: { ...plan }, status: "active", quotaBytes: null, deviceLimit: 2, deviceSlots: 2,
      accessType: "personal_unlimited", validityHours: 168, createdAt: activated, activatedAt: activated, expiresAt: ends, ...extra });
    // The board's sample: 2.9 GB so far, 420 MB today, a phone on 2.1 GB and a laptop on 800 MB; read 3 minutes ago.
    s.vouchers.push(unlimited("v-use", "c-use", { usedBytes: 2.9e9, usageDays: Object.fromEntries(MB.map((mb, i) => [day(5 - i), mb * 1e6])), deviceUsage: { [A]: 2.1e9, [B]: 0.8e9 },
      lastUsageSyncAt: new Date(now - 3 * 60000).toISOString(), wifiDevicesAt: new Date(now - 20000).toISOString(),
      wifiDevices: [{ mac: A, name: "Android phone", address: "10.20.0.5", sessionId: "*1", startedAt: new Date(now - 3600e3).toISOString(), usedBytes: 4e8 }] }),
      // Just started: no reading yet.
      unlimited("v-new", "c-new", { usedBytes: 0 }),
      // A fixed-data bundle from before the switch.
      { id: "v-data", code: "NC-v-data", customerId: "c-data", planId: "weekly", planName: "Weekly", planSnapshot: { id: "weekly", name: "Weekly", price: 1000 }, status: "active", quotaBytes: 5e9, usedBytes: 1e9, deviceLimit: 2,
        validityHours: 168, createdAt: activated, activatedAt: activated, expiresAt: ends, usageDays: { [day(0)]: 1e8 }, lastUsageSyncAt: new Date(now - 60000).toISOString() });
    s.wifiDeviceGrants.push({ id: "g1", customerId: "c-use", voucherId: "v-use", mac: A, name: "Android phone", status: "approved", routerRevision: routerRevision(s), approvedAt: activated },
      { id: "g2", customerId: "c-use", voucherId: "v-use", mac: B, name: "HP laptop", status: "approved", routerRevision: routerRevision(s), approvedAt: new Date(now - 4 * 864e5).toISOString(), lastSeenAt: new Date(now - 2 * 3600e3).toISOString() });
  });
  const apiPort = await reservePort(), portalPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`, portal = `http://127.0.0.1:${portalPort}`;
  const apiServer = await listen(createServer({ store, validateConfig: false, env: { NODE_ENV: "test", CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false", CUSTOMER_APP_URL: portal,
    PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", BOOTSTRAP_MODE: "false", BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } }), apiPort);
  const portalServer = await listen(createStaticServer("customer", { apiUrl: api, hotspotLoginUrl: "https://connect.example.test/login", env: { NODE_ENV: "test", CUSTOMER_UI_DEFAULT: "v2" } }), portalPort);
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(portalServer); });
  const open = async (session, path, { width = 390, lang = "en" } = {}) => {
    const context = await browser.newContext({ viewport: { width, height: width < 768 ? 844 : 1000 }, timezoneId: "Africa/Douala" });
    await context.route("**/*", (route) => [api, portal].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    if (lang === "fr") await context.addInitScript(() => { try { localStorage.setItem("ndahi-lang", "fr"); } catch {} });
    await context.addCookies([{ name: "ndahi_ui", value: "v2", url: portal, sameSite: "Lax" }, { name: "customer_session", value: session, url: `${api}/api/account`, httpOnly: true, sameSite: "Lax" }]);
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(portal + path);
    return { context, page, errors };
  };
  const box = (locator) => locator.evaluate((el) => { const r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; });

  // Home: the strip under the card's legend opens Internet on the Usage tab.
  let { context, page, errors } = await open("use", "/dashboard#home");
  const strip = page.locator("[data-usage-strip]");
  await strip.waitFor();
  assert.equal(await stripText(page), "2.9 GB used so far · 420 MB today Usage ›");
  assert.ok((await box(strip)).h >= 44, "a 44 px target (taller only where a fallback font wraps the line)");
  await strip.focus(); await page.keyboard.press("Enter");
  await page.waitForFunction(() => location.hash === "#usage" && document.body.dataset.internetView === "usage");
  // Tabs: Bundles · Usage · Vouchers; the chosen one selected; arrow keys move; the address keeps it on reload.
  const tabs = page.locator('[role="tablist"] [role="tab"][data-internet-switch]');
  assert.deepEqual(await tabs.allInnerTexts(), ["Bundles", "Usage", "Vouchers"]);
  assert.deepEqual(await tabs.evaluateAll((els) => els.map((el) => el.getAttribute("aria-selected"))), ["false", "true", "false"]);
  for (const size of await tabs.evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height)))) assert.ok(size >= 40);
  await page.reload();
  const panel = page.locator("[data-usage-phone]");
  await panel.locator(".usage-card").waitFor();
  assert.equal(await page.evaluate(() => document.body.dataset.internetView), "usage");
  // The card, the days and the devices, as drawn.
  assert.equal(await text(panel.locator(".usage-card__eyebrow")), "THIS BUNDLE · PERSONAL UNLIMITED");
  assert.match(await text(panel.locator(".usage-card__figure")), /^2\.9 GB used since (Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{1,2} [A-Z][a-z]{2,3}$/);
  assert.deepEqual(await panel.locator(".usage-tile").allInnerTexts().then((all) => all.map((x) => x.replace(/\s+/g, " "))), ["Today 420 MB", "Yesterday 290 MB"]);
  assert.equal(await text(panel.locator(".usage-updated")), "Updated 3 min ago");
  const chart = panel.getByRole("img");
  assert.match(await chart.getAttribute("aria-label"), /^Data used each day of this bundle: \w+ 290 MB, \w+ 510 MB, \w+ 640 MB, \w+ 760 MB, \w+ 290 MB, today 420 MB$/);
  assert.deepEqual(await panel.locator(".usage-days__bar").evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height))), MB.map((mb) => Math.round(mb / 760 * 96)));
  assert.deepEqual(await panel.locator(".usage-days__value").allInnerTexts(), MB.map((mb) => `${mb} MB`));
  assert.equal(await panel.locator(".usage-days__bar--today").count(), 1);
  assert.equal(await text(panel.locator(".usage-days__name").last()), "Today");
  assert.deepEqual((await panel.locator(".usage-device").allInnerTexts()).map((x) => x.replace(/\s+/g, " ").trim()), ["Android phone 2.1 GB", "HP laptop 800 MB"]);
  assert.deepEqual(await panel.locator(".usage-device__bar").evaluateAll((els) => els.map((el) => el.value)), [72, 28]);
  assert.equal(await text(panel.locator(".usage-note")), "Unlimited means no cap: this is so you can see what you use. It comes from NDAHI Wi-Fi and updates every few minutes.");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  // Only the Usage group shows; the arrow keys move to the next tab.
  assert.equal(await page.locator("#managePlan").isVisible(), false);
  await page.locator('[data-internet-switch="usage"]').focus();
  await page.keyboard.press("ArrowLeft");
  await page.waitForFunction(() => location.hash === "#bundles" && document.body.dataset.internetView === "bundles");
  // Focus follows a moment after the address changes (portal-nav.js moves it in a timeout).
  await page.waitForFunction(() => document.activeElement?.dataset.internetSwitch === "bundles", null, { timeout: 5000 });
  assert.equal(await panel.isVisible(), false);
  // Bundles: the active card adds "2.9 GB used so far" and See usage ›.
  assert.equal(await text(page.locator(".portal-bundle__usage")), "2.9 GB used so far See usage ›");
  assert.ok((await box(page.locator("[data-see-usage]"))).h >= 44);
  await page.locator("[data-see-usage]").click();
  await page.waitForFunction(() => document.body.dataset.internetView === "usage");
  assert.deepEqual(errors, []);
  // Device slots: each filled slot says what it used on this bundle.
  await page.goto(portal + "/dashboard#devices");
  await page.locator(".portal-slot__use:not([hidden])").first().waitFor();
  assert.deepEqual(await page.locator(".portal-slot:not(.portal-slot--empty) .portal-slot__use").allInnerTexts(), ["2.1 GB on this bundle", "800 MB on this bundle"]);
  assert.deepEqual(errors, []);
  await context.close();

  // French.
  ({ context, page, errors } = await open("use", "/dashboard#home", { lang: "fr" }));
  await page.locator("[data-usage-strip]").waitFor();
  assert.equal(await stripText(page), "2,9 Go utilisés · 420 Mo aujourd’hui Utilisation ›");
  await page.goto(portal + "/dashboard#usage");
  await page.locator("[data-usage-phone] .usage-card").waitFor();
  assert.equal(await text(page.locator('[data-internet-switch="usage"]')), "Utilisation");
  assert.deepEqual((await page.locator("[data-usage-phone] .usage-tile").allInnerTexts()).map((x) => x.replace(/\s+/g, " ")), ["Aujourd’hui 420 Mo", "Hier 290 Mo"]);
  assert.match(await text(page.locator("[data-usage-phone] .usage-card__figure")), /^2,9 Go utilisés depuis /);
  assert.equal(await text(page.locator("[data-usage-phone] .usage-device").first()), "Android phone 2,1 Go");
  // With wider fonts than the design's (as on a phone without them) the page still doesn't scroll sideways,
  // and "Aujourd’hui" stays inside the screen.
  assert.deepEqual(await page.evaluate(() => { document.body.style.letterSpacing = "0.8px"; const today = document.querySelector("[data-usage-phone] .usage-days__name--today");
    const range = document.createRange(); range.selectNodeContents(today); return [document.documentElement.scrollWidth, today.textContent, range.getBoundingClientRect().right <= 390]; }), [390, "Aujourd’hui", true]);
  await page.evaluate(() => { document.body.style.letterSpacing = ""; });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  assert.deepEqual(errors, []);
  await context.close();

  // Desktop Internet: the row between the bundle and the history, and "2.9 GB so far" in the history.
  ({ context, page, errors } = await open("use", "/dashboard#internet", { width: 1280 }));
  const desk = page.locator("[data-usage-desk]");
  await desk.locator(".usage-desk--main").waitFor();
  assert.equal(await text(desk.locator(".usage-desk--main .usage-desk__h")), "Your usage, this bundle");
  assert.deepEqual((await desk.locator(".usage-desk__tile").allInnerTexts()).map((x) => x.replace(/\s+/g, " ").replace(/since .*/, "since")), ["This bundle 2.9 GB since", "Today 420 MB", "Yesterday 290 MB"]);
  assert.match(await desk.getByRole("img").getAttribute("aria-label"), /^Data used each day of this bundle: \w+ \d+ 290 MB, .*, today 420 MB$/);
  assert.deepEqual(await desk.locator(".usage-days__bar").evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height))), MB.map((mb) => Math.round(mb / 760 * 110)));
  assert.equal(await text(desk.locator(".usage-desk--devices .usage-desk__h")), "By device");
  assert.equal(await desk.getByRole("link", { name: "Manage devices ›" }).getAttribute("href"), "/dashboard#devices");
  assert.equal(await text(page.locator("[data-usage-so-far]")), "2.9 GB so far");
  // The row sits between the bundle card and Bundle history, usage beside By device.
  const tops = await page.evaluate(() => [".portal-bundle", ".usage-desk--main", ".usage-desk--devices", ".portal-internet__table"].map((sel) => { const r = document.querySelector(sel).getBoundingClientRect(); return [Math.round(r.top), Math.round(r.left)]; }));
  assert.ok(tops[0][0] < tops[1][0] && tops[1][0] === tops[2][0] && tops[1][0] < tops[3][0] && tops[1][1] < tops[2][1], JSON.stringify(tops));
  assert.equal(await page.locator(".portal-internet__switch").isVisible(), false, "no tabs on desktop");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 1280);
  assert.deepEqual(errors, []);
  await context.close();

  // No reading yet: Home shows no strip; the Usage tab says Unavailable, with no bars.
  ({ context, page, errors } = await open("new", "/dashboard#usage"));
  await page.locator("[data-usage-phone] .usage-card").waitFor();
  assert.equal(await text(page.locator("[data-usage-phone] [data-usage-total]")), "0 MB");
  await page.goto(portal + "/dashboard#home");
  await page.locator("[data-time-left]").first().waitFor();
  assert.equal(await page.locator("[data-usage-strip]").count(), 0, "no strip until a reading is recorded");
  assert.deepEqual(errors, []);
  await context.close();

  // A fixed-data bundle keeps today's screens: no Usage tab, no strip, no usage line.
  ({ context, page, errors } = await open("data", "/dashboard#usage"));
  await page.locator("#managePlan").waitFor();
  assert.deepEqual(await page.locator("[data-internet-switch]").allInnerTexts(), ["Bundles", "Vouchers"]);
  assert.equal(await page.evaluate(() => document.body.dataset.internetView), "bundles", "the address falls back to Bundles");
  assert.equal(await page.locator("[data-usage-phone], [data-see-usage], [data-usage-strip]").count(), 0);
  assert.deepEqual(errors, []);
  await context.close();
});
