import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { hashSecret } from "../../lib/security.mjs";

// Usage on Unlimited bundles for the admin (#623; canvas AdminCustomerDetail →
// Usage, AdminInsights): a customer's Overview row and Usage tab (four
// figures, 30 day bars, each device's share, their bundles), and Insights'
// Data used figure, chart (per day, per week over 90 days) and Top users,
// which open the customer's Usage tab. Local servers only.

const listen = (server) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };
const text = async (locator) => (await locator.evaluate((el) => el.innerText)).replace(/[\s  ]+/g, " ").trim();
const secret = "redesign-usage-admin-623", DAY = 864e5;
// The board's month for one customer (MB; null where no bundle ran) and for the network (GB).
const MB = [null, null, null, 600, 420, 610, 780, 850, 560, 640, 690, 450, 220, 380, 300, 0, 260, 330, 310, null, null, null, null, null, 290, 510, 640, 760, 290, 420];
const GB = [52, 48, 55, 61, 79, 92, 84, 50, 53, 57, 66, 72, 95, 88, 54, 51, 60, 69, 74, 96, 90, 56, 58, 63, 71, 80, 96, 89, 61, 66];

test("the admin sees a customer's usage and the network's, and Top users open the customer's Usage tab", { timeout: 300000 }, async (t) => {
  const store = createStore({ persistent: false }), now = Date.now();
  const date = (i) => new Date(now - (29 - i) * DAY).toLocaleDateString("en-CA", { timeZone: "Africa/Douala" }), at = (d) => new Date(now + d * DAY).toISOString();
  const noon = (i) => new Date(Date.parse(date(i) + "T12:00:00+01:00")).toISOString();
  await store.transaction((s) => {
    for (const role of ["owner", "operator"]) { s.adminUsers.push({ id: role, username: role, displayName: role, role, active: true, passkeys: [] });
      s.adminSessions.push({ userId: role, role, tokenHash: hashSecret(role + "-token", secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" }); }
    s.bundles.push({ id: "p2", name: "Personal Unlimited", price: 3500, validityHours: 168, accessType: "personal_unlimited", deviceSlots: 2, deviceLimit: 2, quotaGb: null, status: "published", catalogue: "unlimited" });
    s.customers.push({ id: "c-amina", name: "Amina N.", phone: "670001245", email: "amina@example.com", status: "active", createdAt: at(-72), pinHash: "x", passkeys: [] },
      { id: "c-ngum", name: "Ngum family", phone: "670001246", status: "active", createdAt: at(-80), pinHash: "x", passkeys: [] });
    const days = (from, to) => Object.fromEntries(MB.map((mb, i) => [i, mb]).filter(([i, mb]) => i >= from && i <= to && mb !== null).map(([i, mb]) => [date(i), mb * 1e6]));
    const v = (id, from, to, used, extra = {}) => ({ id, code: "NC-" + id, customerId: "c-amina", planId: "p2", planName: "Personal Unlimited", status: "expired", accessType: "personal_unlimited", deviceSlots: 2, deviceLimit: 2, validityHours: 168,
      // Noon on its first and last day in Douala, so the days it covers don't depend on the hour the test runs.
      quotaBytes: null, usedBytes: used, activatedAt: noon(from), expiresAt: noon(to), createdAt: noon(from), usageDays: days(from, to), paymentId: "pay-" + id, ...extra });
    s.vouchers.push(v("va", 24, 29, 2.9e9, { status: "active", expiresAt: at(2.6), deviceUsage: { "A4:BB:CC:4F:A2:10": 2.1e9, "A4:BB:CC:19:C7:5E": 0.76e9, "A4:BB:CC:00:11:22": 0.04e9 }, lastUsageSyncAt: new Date(now - 3 * 60000).toISOString() }),
      v("vb", 11, 18, 1.8e9), v("vc", 4, 10, 5e9, { paymentId: undefined }), v("vd", 3, 3, 0.6e9),
      // A Home WISP home that used the most this month.
      { id: "vh", code: "NC-vh", customerId: "c-ngum", planId: "home", planName: "Home WISP Unlimited", customTerms: { name: "Home WISP Unlimited", accessType: "home_wisp_unlimited", validityHours: 720 }, status: "active", accessMode: "home",
        accessType: "home_wisp_unlimited", deviceSlots: null, deviceLimit: 1, validityHours: 720, quotaBytes: null, usedBytes: 186.4e9, activatedAt: at(-20), expiresAt: at(10), usageDays: { [date(29)]: 186.4e9 } });
    s.wifiDeviceGrants = [
      { id: "g1", customerId: "c-amina", voucherId: "va", mac: "A4:BB:CC:4F:A2:10", status: "approved", routerRevision: "", name: "Android phone", approvedAt: at(-2.9) },
      { id: "g2", customerId: "c-amina", voucherId: "va", mac: "A4:BB:CC:19:C7:5E", status: "approved", routerRevision: "", name: "HP laptop", approvedAt: at(-2) },
      { id: "g0", customerId: "c-amina", voucherId: "va", mac: "A4:BB:CC:00:11:22", status: "revoked", routerRevision: "", name: "Tablet", approvedAt: at(-5), revokedAt: at(-4), revocationCommandId: "r", revocationConfirmedAt: at(-4) }];
    // The network's days: 90 of them, the last 30 as on the board, a third on Home WISP.
    for (let i = -60; i < 30; i++) { const d = date(i), gb = i >= 0 ? GB[i] : 55; s.insightCounters.push({ id: "usage:" + d, type: "usage_daily", at: new Date(Date.parse(d + "T00:00:00+01:00")).toISOString(), day: d, bytes: gb * 1e9, homeBytes: Math.round(gb * 0.31 * 1e9) }); }
  });
  const apiPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`;
  const adminServer = await listen(createStaticServer("admin", { apiUrl: api, env: { NODE_ENV: "test", ADMIN_UI_DEFAULT: "v2" } }));
  const admin = `http://127.0.0.1:${adminServer.address().port}`;
  const apiServer = createServer({ store, validateConfig: false, env: { NODE_ENV: "test", ADMIN_SESSION_SECRET: secret, CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false",
    ADMIN_APP_URL: admin, ALLOWED_ADMIN_ORIGINS: admin, PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", BOOTSTRAP_MODE: "false",
    BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } });
  await new Promise((resolve) => apiServer.listen(apiPort, "127.0.0.1", resolve));
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(adminServer); });
  const open = async (path, { role = "owner", lang = "en" } = {}) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 1020 }, timezoneId: "Africa/Douala" });
    await context.route("**/*", (route) => [api, admin].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    if (lang === "fr") await context.addInitScript(() => { const set = () => { if (document.documentElement && document.documentElement.lang !== "fr") document.documentElement.lang = "fr"; }; new MutationObserver(set).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["lang"] }); set(); });
    await context.addCookies([{ name: "admin_session", value: role + "-token", url: `${api}/api/admin`, httpOnly: true, sameSite: "Lax" }, { name: "ndahi_ui", value: "v2", url: admin, sameSite: "Lax" }]);
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(admin + path);
    return { context, page, errors };
  };

  // Customer → Overview: "Used this bundle" after Time left; then the Usage tab, after Overview.
  let { context, page, errors } = await open("/dashboard#customer/c-amina", { role: "operator" });
  const row = page.locator("[data-used-this-bundle]:not([hidden])");
  await row.waitFor();
  assert.equal(await text(row), "Used this bundle 2.9 GB · 420 MB today");
  const rows = await page.locator("#customer-panel-overview .admin-rows .admin-row:not([hidden]) .admin-row__label").allInnerTexts();
  assert.equal(rows[rows.indexOf("Time left") + 1], "Used this bundle");
  const tabs = page.locator(".admin-subtabs [role=tab]");
  assert.deepEqual(await tabs.allInnerTexts(), ["Overview", "Usage", "Points", "Payments & orders", "Devices"]);
  // A real tab: arrow keys move, the chosen one is selected, 44 px high.
  await tabs.first().focus(); await page.keyboard.press("ArrowRight");
  const usage = page.locator("#customer-panel-usage");
  await usage.locator(".admin-usage__figures").waitFor();
  assert.deepEqual(await tabs.evaluateAll((els) => els.map((el) => [el.getAttribute("aria-selected"), Math.round(el.getBoundingClientRect().height) >= 44])), [["false", true], ["true", true], ["false", true], ["false", true], ["false", true]]);
  const figures = (await usage.locator(".admin-usage__figure").allInnerTexts()).map((x) => x.replace(/\s+/g, " "));
  assert.match(figures[0], /^2\.9 GB This bundle · since (Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{1,2} [A-Z][a-z]{2,3} \d{2}:\d{2}$/);
  assert.deepEqual([figures[1], figures[2]], ["420 MB Today", "10.3 GB Last 30 days"]);
  assert.match(figures[3], /^10\.3 GB All time · since \d{1,2} [A-Z][a-z]{2,3}$/);
  // The 30 bars add up to "Last 30 days"; this bundle, earlier bundles, today and days without a bundle each have their look.
  const bars = usage.locator(".admin-usage__bar");
  assert.equal(await bars.count(), 30);
  assert.deepEqual(await bars.evaluateAll((els) => ["current", "earlier", "today", "none"].map((kind) => els.filter((el) => el.classList.contains("admin-usage__bar--" + kind)).length)), [5, 16, 1, 8]);
  assert.equal(MB.reduce((n, mb) => n + (mb || 0), 0), 10310, "the sample's days are 10.3 GB");
  const chart = usage.getByRole("img");
  assert.match(await chart.getAttribute("aria-label"), /^Data used per day over the last 30 days\. This bundle started on \d{1,2} [A-Z][a-z]{2,3}\. .* · no bundle, .* · 850 MB, .*today · 420 MB$/);
  assert.match(await bars.nth(7).getAttribute("title"), /^\d{1,2} [A-Z][a-z]{2,3} · 850 MB$/);
  assert.equal(Math.round(await bars.nth(7).evaluate((el) => el.getBoundingClientRect().height)), 140, "the tallest day fills the chart");
  assert.equal(await text(usage.locator(".admin-usage__legend")), "This bundle Earlier bundles Today No bundle");
  // Each device's share: a replaced device keeps its row; the rows add up to the bundle's total.
  const devices = (await usage.locator(".admin-usage__list").first().locator(".admin-row").allInnerTexts()).map((x) => x.replace(/\s+/g, " "));
  assert.deepEqual(devices.slice(0, 2), ["Android phone · ••:••:••:4F:A2:10 2.1 GB", "HP laptop · ••:••:••:19:C7:5E 760 MB"]);
  assert.match(devices[2], /^Tablet · replaced on \d{1,2} [A-Z][a-z]{2,3} 40 MB$/);
  assert.equal(await text(usage.locator(".admin-usage__note")), "A device that was replaced or removed keeps what it used on this bundle.");
  assert.doesNotMatch(await text(usage), /A4:BB:CC/, "addresses are masked");
  // Bundles, newest first: the active one "so far" with its pill; a voucher's bundle says so.
  const bundles = (await usage.locator(".admin-usage__list").nth(1).locator(".admin-row").allInnerTexts()).map((x) => x.replace(/\s+/g, " "));
  assert.equal(bundles.length, 4);
  assert.match(bundles[0], /^Personal Unlimited · .+ 2\.9 GB so far Active$/);
  assert.match(bundles[1], / 1\.8 GB$/);
  assert.match(bundles[2], / · voucher 5 GB$/);
  assert.match(bundles[3], / 600 MB$/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 1280);
  assert.deepEqual(errors, []);
  await context.close();

  // Insights (owners): the fifth figure, Data used per day, and Top users.
  ({ context, page, errors } = await open("/dashboard#insights"));
  const data = page.locator(".admin-insights__data");
  await data.locator(".admin-insights__bars").waitFor();
  const total = GB.reduce((n, gb) => n + gb, 0);
  assert.equal((await text(page.locator(".admin-insights__metric").nth(4))).replace(/ ▲.*| ▼.*/, ""), `${(total / 1000).toFixed(1)} TB Data used ·`);
  assert.equal(await text(data.locator(".admin-insights__h2")), "Data used per day");
  assert.equal(await data.locator(".admin-insights__bar").count(), 30);
  assert.equal(await data.locator(".admin-insights__bar--high").count(), GB.slice(0, -1).filter((gb) => gb >= 85).length, "busy days of 85 GB or more");
  assert.equal(await data.locator(".admin-insights__bar--today").count(), 1);
  assert.match(await data.getByRole("img").getAttribute("aria-label"), /^Data used per day by all customers: .* · 52 GB, .*today · 66 GB$/);
  assert.equal(await text(data.locator(".admin-insights__keys")), "Busy day, 85 GB or more Other days Today");
  const tiles = (await data.locator(".admin-insights__tile").allInnerTexts()).map((x) => x.replace(/\s+/g, " "));
  assert.equal(tiles[0], `${Math.round(total / 30 * 10) / 10} GB average a day`);
  assert.match(tiles[1], /^96 GB busiest day, (Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{1,2} [A-Z][a-z]{2,3}$/);
  assert.equal(tiles[2], "31% used by Home WISP homes");
  const top = page.locator(".admin-insights__top");
  assert.deepEqual((await top.allInnerTexts()).map((x) => x.replace(/\s+/g, " ")), [`Ngum family Home WISP Unlimited · 1 home router 186.4 GB ${(186.4 / total * 100).toFixed(1)}% of all`, `Amina N. Personal Unlimited · 7 days · 2 devices 10.3 GB ${(10.31 / total * 100).toFixed(1)}% of all`]);
  assert.ok((await top.first().boundingBox()).height >= 44);
  assert.match(await text(page.locator(".admin-insights__tops .admin-insights__sub")), /^Last 30 days\. Unlimited has no cap: use this to plan capacity and to spot a bundle shared past its devices\.$/);
  // 90 days: a bar a week, the 7 days to each bar's end.
  await page.locator('[data-insights-period="90"]').click();
  await page.waitForFunction(() => document.querySelector("#insightsDataTitle")?.textContent === "Data used per week");
  assert.equal(await data.locator(".admin-insights__bar").count(), 13);
  assert.match(await data.getByRole("img").getAttribute("aria-label"), /^Data used per week by all customers: the 7 days to .* · \d+ GB, .*the 7 days to today · \d+ GB$/);
  assert.equal(await text(data.locator(".admin-insights__keys")), "Busy week, 480 GB or more Other weeks The last 7 days");
  // A Top users row opens the customer's Usage tab.
  await page.locator('[data-insights-period="30"]').click();
  await page.waitForFunction(() => document.querySelector("#insightsDataTitle")?.textContent === "Data used per day");
  await page.locator(".admin-insights__top", { hasText: "Amina N." }).click();
  await page.locator("#customer-panel-usage .admin-usage__figures").waitFor();
  assert.equal(await page.locator("#customer-tab-usage").getAttribute("aria-selected"), "true");
  assert.equal(new URL(page.url()).hash, "#customer/c-amina/usage");
  assert.deepEqual(errors, []);
  await context.close();

  // French.
  ({ context, page, errors } = await open("/dashboard#customer/c-amina/usage", { lang: "fr" }));
  await page.locator("#customer-panel-usage .admin-usage__figures").waitFor();
  assert.equal(await text(page.locator("#customer-tab-usage")), "Utilisation");
  assert.deepEqual((await page.locator(".admin-usage__figure").allInnerTexts()).map((x) => x.replace(/\s+/g, " ")).slice(1, 3), ["420 Mo Aujourd’hui", "10,3 Go 30 derniers jours"]);
  assert.equal(await text(page.locator(".admin-usage__note")), "Un appareil remplacé ou retiré conserve ce qu’il a utilisé sur ce forfait.");
  await page.goto(admin + "/dashboard#insights");
  await page.locator(".admin-insights__data .admin-insights__bars").waitFor();
  assert.equal(await text(page.locator("#insightsDataTitle")), "Données utilisées par jour");
  assert.equal(await text(page.locator("#insightsTopTitle")), "Plus gros utilisateurs");
  assert.match(await text(page.locator(".admin-insights__metric").nth(4)), /^2,1 To Données utilisées/);
  assert.deepEqual(errors, []);
  await context.close();
});
