import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { storeState } from "../../lib/device-store.mjs";
import { seedCatalogue } from "../../lib/catalogue.mjs";
import { hashSecret } from "../../lib/security.mjs";
import { lowContrastText } from "../../scripts/ui-checks.mjs";

// Admin Promotions with a free bundle from the earlier catalogue, after the
// Unlimited switch (#596, canvas: AdminPromotions). The form warns above the
// Bundle select, which starts on "Choose a bundle"; the preview and the table
// promise no free bundle; saving waits for an Unlimited bundle. The preview's
// end line names the last day of the offer, as the store does: an end at
// midnight on 1 Dec reads "Ends Mon 30 Nov". Local servers only.

const listen = (server) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };
const text = async (locator) => (await locator.evaluate((el) => el.innerText)).replace(/[\s  ]+/g, " ").trim();
const words = { en: "Router", fr: "Routeur" };
const WARNING = "This free bundle was archived when Unlimited was switched on. Choose an Unlimited bundle.";

test("a promotion whose free bundle was archived warns, promises nothing and can't be saved until an Unlimited bundle is chosen", { timeout: 200000 }, async (t) => {
  const secret = "redesign-promotions-archived", store = createStore({ persistent: false }), now = new Date("2026-11-29T09:00:00Z");
  await store.transaction((s) => {
    storeState(s);
    seedCatalogue(s, now);
    s.catalogue.mode = "unlimited";
    s.storeSettings = { ...s.storeSettings, open: true, pickup: "Bandja Street", contact: "WhatsApp +237671493902", warranty: words, returns: words };
    s.storeProducts.push({ id: "ax1500", version: 1, stock: 6, sku: "AX1500", name: { en: "TP-Link AX1500 Travel Router", fr: "TP-Link AX1500 Travel Router" }, description: words, specifications: words,
      compatibility: words, contents: words, warranty: words, setup: words, images: [], price: 120000, cost: 80000, status: "published", featured: true, categoryId: "" });
    // Saved before the switch: 45 days of a plan from the earlier catalogue. Ends at midnight on 1 Dec, Douala.
    s.storeSettings.promotions = [{ id: "promo-bf", enabled: true, name: { en: "Black Friday", fr: "Black Friday" }, terms: { en: "1 per customer. 45 days free.", fr: "1 par client. 45 jours offerts." },
      productIds: ["ax1500"], salePrice: 100000, startsAt: "2026-11-26T23:00:00.000Z", endsAt: "2026-11-30T23:00:00.000Z", perNumberLimit: 1, units: null, showWas: false,
      bonus: { planId: "earlier-home-unlimited", validityHours: 1080, startsAt: "customer_start", givenAt: "collection", startWithinDays: 60 }, createdAt: "2026-11-20T10:00:00.000Z", updatedAt: "2026-11-20T10:00:00.000Z", version: 1 }];
    s.adminUsers.push({ id: "owner", username: "owner", role: "owner", active: true, passkeys: [] });
    s.adminSessions.push({ userId: "owner", role: "owner", tokenHash: hashSecret("owner-token", secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" });
  });
  const apiPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`;
  const adminServer = await listen(createStaticServer("admin", { apiUrl: api, env: { NODE_ENV: "test" } }));
  const admin = `http://127.0.0.1:${adminServer.address().port}`;
  const apiServer = createServer({ store, now: () => now, validateConfig: false, env: { NODE_ENV: "test", ADMIN_SESSION_SECRET: secret, CUSTOMER_SESSION_SECRET: secret,
    SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false", ADMIN_APP_URL: admin, ALLOWED_ADMIN_ORIGINS: admin, PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock",
    OMADA_MODE: "mock", BOOTSTRAP_MODE: "false", BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } });
  await new Promise((resolve) => apiServer.listen(apiPort, "127.0.0.1", resolve));
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(adminServer); });
  const open = async (lang) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, timezoneId: "Africa/Douala" });
    await context.route("**/*", (route) => [api, admin].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    // The admin follows the document's language.
    if (lang === "fr") await context.addInitScript(() => {
      const set = () => { if (document.documentElement && document.documentElement.lang !== "fr") document.documentElement.lang = "fr"; };
      new MutationObserver(set).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["lang"] });
      set();
    });
    await context.addCookies([{ name: "admin_session", value: "owner-token", url: `${api}/api/admin`, httpOnly: true, sameSite: "Lax" }, { name: "ndahi_ui", value: "v2", url: admin, sameSite: "Lax" }]);
    const page = await context.newPage(), errors = [], saves = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => { if (request.url().endsWith("/promotions/save")) saves.push(request.url()); });
    await page.goto(`${admin}/dashboard#promotions`);
    await page.locator('[data-promo-tab="edit"]').click().catch(() => {});
    await page.locator("#promoForm").waitFor();
    return { context, page, errors, saves };
  };

  const { context, page, errors, saves } = await open();
  const form = page.locator("#promoForm"), select = form.getByLabel("Bundle", { exact: true });
  // The warning, in the kit's notice style, above the select.
  const warning = form.locator(".nd-callout--warning");
  assert.equal(await text(warning), WARNING);
  assert.equal(await warning.getAttribute("role"), "status");
  assert.ok((await warning.boundingBox()).y < (await select.boundingBox()).y, "above the select");
  assert.equal(await select.getAttribute("aria-describedby"), await warning.getAttribute("id"));
  // The select starts on "Choose a bundle", never an empty option; the Unlimited bundles follow.
  assert.equal(await select.inputValue(), "");
  assert.equal(await select.locator("option:checked").innerText(), "Choose a bundle");
  assert.equal(await select.locator("option").evaluateAll((options) => options.filter((o) => !o.textContent.trim()).length), 0);
  assert.ok(await select.locator("option").count() > 1);
  // Nothing promises the free bundle: not the preview, not the table.
  assert.equal(await page.locator(".admin-promo__card-bonus").count(), 0);
  assert.doesNotMatch(await text(page.locator(".admin-promo__aside")), /free|45/i);
  assert.equal(await text(page.locator("#promoAllTitle").locator("xpath=..").locator("tbody tr td").nth(1)), "AX1500 · 100,000 FCFA");
  // The end line names the offer's last day, as the store does.
  assert.match(await text(page.locator(".admin-promo__card-ends")), /^Ends Mon 30 Nov · /);
  assert.deepEqual(await lowContrastText(page), []);
  // Saving waits for a bundle: the warning again by the buttons, the select focused, nothing sent.
  await form.getByRole("button", { name: "Save changes" }).click();
  assert.equal(await text(form.locator(".admin-promo__message")), WARNING);
  assert.equal(await page.evaluate(() => document.activeElement?.id), "promoBundle");
  assert.equal(saves.length, 0);
  // The server refuses it too.
  const refused = await page.evaluate(async (base) => { const p = (await (await fetch(base + "/api/admin/store", { credentials: "include" })).json()).promotions[0];
    const r = await fetch(base + "/api/admin/store/promotions/save", { method: "POST", credentials: "include", headers: { "content-type": "application/json", "x-csrf-token": "csrf" },
      body: JSON.stringify({ id: p.id, version: p.version, enabled: true, name: p.name, terms: p.terms, productIds: p.productIds, salePrice: p.salePrice, startsAt: p.startsAt, endsAt: p.endsAt, perNumberLimit: 1, bonus: p.bonus }) });
    return [r.status, (await r.json()).error]; }, api);
  assert.deepEqual(refused, [400, WARNING]);
  // An Unlimited bundle chosen: the warning goes, the preview shows it, and it saves.
  await select.selectOption("unlimited-30d-1");
  await page.locator(".admin-promo__card-bonus").waitFor();
  assert.equal(await form.locator(".nd-callout--warning").count(), 0);
  assert.match(await text(page.locator(".admin-promo__card-bonus")), /1 month Unlimited/);
  await page.locator("#promoForm").getByRole("button", { name: "Save changes" }).click();
  await page.waitForFunction(() => (document.querySelector(".admin-promo__message")?.textContent || "").trim() && !document.querySelector("#promoForm button[disabled]"));
  assert.equal(await text(page.locator(".admin-promo__message")), "Saved — logged in the audit trail.");
  const saved = (await store.snapshot()).storeSettings.promotions[0];
  assert.deepEqual([saved.bonus.bundleId, saved.bonus.planId], ["unlimited-30d-1", undefined]);
  assert.match(await text(page.locator("#promoAllTitle").locator("xpath=..").locator("tbody tr td").nth(1)), /^AX1500 · 100,000 FCFA \+ Personal Unlimited free$/);
  assert.deepEqual(errors, []);
  await context.close();

  // French.
  await store.transaction((s) => { s.storeSettings.promotions[0].bonus = { planId: "earlier-home-unlimited", validityHours: 1080, startsAt: "customer_start", givenAt: "collection", startWithinDays: 60 }; });
  const fr = await open("fr");
  assert.equal(await text(fr.page.locator("#promoForm .nd-callout--warning")), "Ce forfait offert a été archivé lors du passage à Illimité. Choisissez un forfait Illimité.");
  assert.equal(await fr.page.locator("#promoBundle option:checked").innerText(), "Choisissez un forfait");
  assert.deepEqual(fr.errors, []);
  await fr.context.close();
});
