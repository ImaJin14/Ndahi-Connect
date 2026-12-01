import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { hashSecret } from "../../lib/security.mjs";
import { publishInitialStoreCatalogue } from "../../lib/initial-store-catalogue.mjs";
import { seedCatalogue } from "../../lib/catalogue.mjs";

// The 29 Nov admin check (#599): "1 payment notification needs review" (singular
// and plural agree, French too); every Products column inside the panel at
// 1280 px, even with long names; a page says it is loading while its data
// comes, and offers Try again when the request fails; and a bundle's length
// reads as the catalogue names it ("5 hours", "24 hours", "30 days"), never
// "0 days" or "1 day". Local servers only, every other request aborted.

const listen = (server) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };
const text = async (locator) => (await locator.evaluate((el) => el.innerText)).replace(/[\s  ]+/g, " ").trim();
const secret = "redesign-admin-fixes-599";

test("admin wording, the Products table, loading states and bundle lengths", { timeout: 300000 }, async (t) => {
  const store = createStore({ persistent: false });
  await publishInitialStoreCatalogue({ store, now: () => new Date() });
  await store.transaction((s) => {
    seedCatalogue(s, new Date());
    s.adminUsers.push({ id: "u-owner", username: "owner", displayName: "Owner", role: "owner", active: true, passkeys: [] });
    s.adminSessions.push({ userId: "u-owner", role: "owner", tokenHash: hashSecret("owner-token", secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" });
    s.storeSettings = { ...s.storeSettings, open: true, contact: "NDAHI shop", pickup: "Bandja Street" };
    const names = ["TP-Link AX1500 Wi-Fi 6 Dual-Band Travel Router (TL-WR1502X)", "TP-Link CPE210 2.4 GHz 300 Mbps 9 dBi Outdoor CPE", "Wavlink AC1200 Dual-Band High-Power Outdoor Wi-Fi Extender"];
    s.storeProducts.forEach((p, i) => { p.price = 35000 + i * 5000; p.stock = 10; if (names[i]) p.name = { en: names[i], fr: names[i] }; });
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
  const open = async ({ width = 1280, review = 0 } = {}) => {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    await context.route("**/*", (route) => [api, admin].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    // The dashboard's own answer, with this many payment notifications waiting for review.
    if (review) await context.route(/\/api\/admin\/dashboard(\?.*)?$/, async (route) => { const response = await route.fetch(), body = await response.json(); body.paymentWebhooks = { ...(body.paymentWebhooks || {}), deadLetters: review }; await route.fulfill({ response, json: body }); });
    await context.addCookies([{ name: "admin_session", value: "owner-token", url: `${api}/api/admin`, httpOnly: true, sameSite: "Lax" }, { name: "ndahi_ui", value: "v2", url: admin, sameSite: "Lax" }]);
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    return { context, page, errors };
  };

  // 1. Singular and plural agree.
  for (const [review, line] of [[1, "1 payment notification needs review"], [2, "2 payment notifications need review"]]) {
    const { context, page, errors } = await open({ review });
    await page.goto(`${admin}/dashboard`);
    await page.getByText(line).first().waitFor();
    assert.equal(await page.getByText(/payment notifications? needs? review/).count() >= 1, true);
    if (review === 1) assert.equal(await page.getByText("1 payment notifications need review").count(), 0);
    assert.deepEqual(errors, []);
    await context.close();
  }

  let { context, page, errors } = await open();
  await page.goto(`${admin}/dashboard#products`);
  await page.locator(".admin-products__table tbody tr").first().waitFor();
  // French wording, and 4. one helper names lengths the way the catalogue does.
  const words = await page.evaluate(async () => { const { format } = await import("/shared/i18n.js"), { bundleLength } = await import("/bundle-length.js");
    return { one: format("adminAttentionWebhookOne", { count: 1 }, "fr"), many: format("adminAttentionWebhooks", { count: 2 }, "fr"),
      lengths: [[5, "en"], [24, "en"], [1, "en"], [36, "en"], [168, "en"], [720, "en"], [5, "fr"], [24, "fr"], [720, "fr"], [0, "en"]].map(([hours, lang]) => bundleLength(hours, lang)) }; });
  assert.deepEqual([words.one, words.many], ["1 notification de paiement à vérifier", "2 notifications de paiement à vérifier"]);
  assert.deepEqual(words.lengths, ["5 hours", "24 hours", "1 hour", "36 hours", "7 days", "30 days", "5 heures", "24 heures", "30 jours", ""]);
  // 2. Every Products column inside the panel, at 1280 px and a little narrower, with long names.
  for (const width of [1280, 1260]) {
    await page.setViewportSize({ width, height: 900 });
    const fit = await page.evaluate(() => { const table = document.querySelector(".admin-products__table"), wrap = table.parentElement, heads = [...table.querySelectorAll("thead th")];
      return { columns: heads.length, last: Math.round(heads.at(-1).getBoundingClientRect().right), wrap: Math.round(wrap.getBoundingClientRect().right), scrolls: wrap.scrollWidth > wrap.clientWidth, page: document.documentElement.scrollWidth, edit: Math.round(table.querySelector("tbody tr td:last-child").getBoundingClientRect().right) }; });
    assert.equal(fit.columns, 6);
    assert.equal(fit.scrolls, false, `${width}: the table doesn't scroll inside its panel`);
    assert.ok(fit.last <= fit.wrap && fit.edit <= fit.wrap, `${width}: the last column ends at ${fit.last}, the panel at ${fit.wrap}`);
    assert.equal(fit.page, width, `${width}: no horizontal page scroll`);
  }
  assert.deepEqual(errors, []);
  await context.close();

  // 4. On a page: Promotions' Bundle select names a 5-hour bundle "5 hours" and a day-long one "24 hours".
  ({ context, page, errors } = await open());
  await page.goto(`${admin}/dashboard#promotions`);
  await page.locator("#promoBundle").waitFor();
  const options = await page.locator("#promoBundle option").allInnerTexts();
  assert.ok(options.some((o) => / · 5 hours · /.test(o)) && options.some((o) => / · 24 hours · /.test(o)) && options.some((o) => / · 30 days · /.test(o)), options.join(" | "));
  assert.equal(options.filter((o) => /\b0 days\b|\b1 day\b/.test(o)).length, 0);
  assert.deepEqual(errors, []);
  await context.close();

  // 3. A slow page says it is loading; a failed one offers Try again, which loads it.
  ({ context, page, errors } = await open());
  let release, fail = true;
  const held = new Promise((resolve) => { release = resolve; });
  await context.route("**/api/admin/outages", async (route) => { await held; if (fail) { fail = false; return route.fulfill({ status: 500, json: { error: "The outage list could not be read." }, headers: { "access-control-allow-origin": admin, "access-control-allow-credentials": "true" } }); } return route.continue(); });
  await page.goto(`${admin}/dashboard#outages`);
  const host = page.locator("#outagesHost");
  await host.locator("[data-page-loading]").waitFor();
  assert.equal(await text(host.locator("[data-page-loading]")), "Loading…");
  assert.equal(await host.locator("[data-page-loading] .nd-spinner").count(), 1);
  assert.equal(await host.getAttribute("aria-busy"), "true");
  release();
  await host.locator("[data-page-error]").waitFor();
  assert.equal(await text(host.locator(".nd-state__title")), "This page couldn't load");
  assert.equal(await text(host.locator(".nd-state__body")), "The outage list could not be read.");
  assert.equal(await host.getAttribute("aria-busy"), null);
  await host.getByRole("button", { name: "Try again", exact: true }).click();
  await host.locator("[data-page-error]").waitFor({ state: "detached" });
  await page.waitForFunction(() => { const el = document.querySelector("#outagesHost"); return el && !el.hasAttribute("aria-busy") && !el.querySelector("[data-page-loading]") && el.children.length > 0; });
  assert.deepEqual(errors, []);
  await context.close();
});
