import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { hashSecret } from "../../lib/security.mjs";
import { seedCatalogue } from "../../lib/catalogue.mjs";

// Each role's side menu and screens (#665; "Who can do what" on AdminFlow and
// AdminMap; owner, 2 Dec). An auditor reads everything except customers'
// contacts and payments and is offered nothing that changes anything; a
// reseller has their own vouchers and ledger. Local servers only.

const listen = (server, port = 0) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };
const secret = "redesign-admin-roles-665";
const NAME = "Zephyrine Quillfeather", PHONE = "670091827", EMAIL = "zephyrine@example.test", PAYER = "690045561";
const MENU = {
  owner: ["Home", "Insights", "Live devices", "Connections", "Outages", "Home WISP routers", "Network setup", "Bundles", "Vouchers", "Payments", "Store orders", "Products", "Promotions", "Kits & installs", "Cash & settlements", "Customers", "Rewards", "Resellers", "Audit log", "Profile & security"],
  operator: ["Home", "Live devices", "Connections", "Outages", "Home WISP routers", "Bundles", "Vouchers", "Payments", "Store orders", "Products", "Promotions", "Kits & installs", "Cash & settlements", "Customers", "Resellers", "Audit log", "Profile & security"],
  // Everything but Payments and Customers (and the owner's Network setup and Rewards).
  auditor: ["Home", "Insights", "Live devices", "Connections", "Outages", "Home WISP routers", "Bundles", "Vouchers", "Store orders", "Products", "Promotions", "Kits & installs", "Cash & settlements", "Resellers", "Audit log", "Profile & security"],
  // Their own vouchers and ledger: none of the network's screens.
  reseller: ["Home", "Vouchers", "Resellers", "Profile & security"],
};

test("each role is given its own menu; an auditor reads and changes nothing; a reseller keeps to their vouchers", { timeout: 300000 }, async (t) => {
  const store = createStore({ persistent: false }), now = Date.now(), at = (m) => new Date(now + m * 60000).toISOString();
  await store.transaction((s) => {
    seedCatalogue(s, new Date(now)); s.catalogue.mode = "unlimited";
    for (const role of Object.keys(MENU)) { s.adminUsers.push({ id: role, username: role, displayName: role, role, active: true, passkeys: [] });
      s.adminSessions.push({ userId: role, role, tokenHash: hashSecret(role + "-token", secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" }); }
    s.customers.push({ id: "c1", name: NAME, phone: PHONE, email: EMAIL, status: "active", createdAt: at(-90000), pinHash: "x", passkeys: [] });
    const plan = s.bundles.find((b) => b.id === "unlimited-7d-2") || s.bundles[0];
    s.vouchers.push({ id: "v1", code: "NC-HX7D-2KQM", customerId: "c1", planId: plan.id, status: "active", accessType: "personal_unlimited", deviceSlots: 2, deviceLimit: 2, validityHours: 168, quotaBytes: null, usedBytes: 4e9,
      activatedAt: at(-3000), expiresAt: at(7000), createdAt: at(-3000), usageDays: { [new Date(now).toLocaleDateString("en-CA", { timeZone: "Africa/Douala" })]: 4e9 } },
      { id: "v-res", code: "NC-RESL-0001", planId: plan.id, status: "available", assignedResellerId: "reseller", resale: true, generatedByAdmin: true, quotaBytes: null, deviceLimit: 2, createdAt: at(-500) });
    s.payments.push({ id: "p1", customerId: "c1", planId: plan.id, amount: 4000, fee: 80, total: 4080, currency: "XAF", status: "paid", provider: "mesomb", network: "mtn", payerPhone: PAYER, phone: PHONE, createdAt: at(-3001), confirmedAt: at(-3000), providerReference: "MP-REF-91827" });
    s.auditLogs.unshift({ id: "a1", action: "customer.suspension_changed", actor: "owner", at: at(-50), meta: { customerId: "c1", status: "active", reason: `called ${PHONE}` } },
      { id: "a2", action: "voucher.resale_batch_generated", actor: "operator", at: at(-40), meta: { quantity: 20, voucherIds: ["v-res"] } });
    s.storeProducts ??= []; s.storeOrders ??= [];
    s.storeProducts.push({ id: "prod1", sku: "TR-1", name: { en: "Test router", fr: "Routeur test" }, price: 25000, cost: 18000, stock: 4, status: "published", shown: true, images: [], categoryId: null });
    s.storeOrders.push({ id: "o1", reference: "NS-0212-0001", product: { id: "prod1", name: { en: "Test router", fr: "Routeur test" }, price: 25000 }, quantity: 1, status: "preparing", customerId: "c1", contact: { name: NAME, phone: PHONE, email: EMAIL },
      payment: { amount: 25000, status: "paid", confirmedAt: at(-200), payerPhone: PAYER, network: "mtn", providerReference: "MP-ORDER-555" }, collectionCode: "COLLECT-7781", createdAt: at(-210), expiresAt: at(900), history: [], version: 1 });
  });
  const apiPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`;
  const adminServer = await listen(createStaticServer("admin", { apiUrl: api, env: { NODE_ENV: "test", ADMIN_UI_DEFAULT: "v2" } })), admin = `http://127.0.0.1:${adminServer.address().port}`;
  const apiServer = createServer({ store, validateConfig: false, env: { NODE_ENV: "test", ADMIN_SESSION_SECRET: secret, CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false", ADMIN_APP_URL: admin, ALLOWED_ADMIN_ORIGINS: admin,
    PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", BOOTSTRAP_MODE: "false", NDAHI_HOME_ENABLED: "true", BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } });
  await new Promise((resolve) => apiServer.listen(apiPort, "127.0.0.1", resolve));
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(adminServer); });
  const open = async (role) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 1020 }, timezoneId: "Africa/Douala" });
    await context.route("**/*", (route) => [api, admin].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    await context.addCookies([{ name: "admin_session", value: role + "-token", url: `${api}/api/admin`, httpOnly: true, sameSite: "Lax" }, { name: "ndahi_ui", value: "v2", url: admin, sameSite: "Lax" }]);
    const page = await context.newPage(), errors = [], writes = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => { if (request.method() !== "GET" && request.url().startsWith(api)) writes.push(request.url()); });
    await page.goto(admin + "/dashboard");
    await page.locator(role === "reseller" ? "#resellerHome, #adminSideMenu a" : "#adminSideMenu a").first().waitFor({ state: "attached" });
    return { context, page, errors, writes };
  };
  const view = (page) => page.evaluate(() => document.body.dataset.adminView);
  const menu = (page) => page.locator("#adminSideMenu a[data-admin-nav]").evaluateAll((links) => links.map((a) => (a.firstChild?.textContent || a.textContent).trim()));
  const go = async (page, hash, expected = hash) => { await page.goto(admin + "/dashboard#" + hash); await page.waitForFunction((v) => document.body.dataset.adminView === v, expected.split("/")[0]); };

  // The menu each role is given.
  for (const role of Object.keys(MENU)) {
    const { context, page, errors } = await open(role);
    assert.deepEqual(await menu(page), MENU[role], role + " menu");
    assert.deepEqual(errors, [], role);
    await context.close();
  }

  // An auditor opens each screen they read, and none of them offers a change.
  {
    const { context, page, errors, writes } = await open("auditor");
    const shown = (selector) => page.locator(selector).first().waitFor();
    const panel = () => page.locator("[data-tab-panel]:not([hidden])");
    // Buttons that only choose what to look at are the ones left.
    const offers = () => panel().locator("button:visible, input:enabled:visible, select:enabled:visible, textarea:enabled:visible").evaluateAll((all) => all.map((c) => (c.textContent || c.id || c.name || c.type).replace(/\s+/g, " ").trim()));
    const eyebrow = () => page.locator("#adminEyebrow").innerText().then((text) => text.replace(/\s+/g, " ").trim().toLowerCase());

    await go(page, "bundles"); await shown("#bundleCatalogue table, #bundleCatalogue .admin-cat__cell");
    assert.equal(await eyebrow(), "sales · read only");
    assert.equal(await page.locator("#bundleCatalogue a[href]").count(), 0, "no bundle opens its editor");
    assert.equal(await page.locator("#bundleCatalogue [data-cat-move], #bundleCatalogue .admin-cat__actions a, #bundleCatalogue .admin-cat__actions button").count(), 0);
    assert.equal(await page.locator('[data-head-view="bundles"]').count(), 0, "no Add bundle");
    await page.goto(admin + "/dashboard#bundle/new"); await page.waitForTimeout(150); assert.equal(await view(page), "home", "the bundle editor stays closed");

    await go(page, "store"); await shown("#panel-store-v2 [data-order-pick]");
    const order = await page.locator("#panel-store-v2").innerText();
    assert.match(order, /NS-0212-0001/); assert.match(order, /Test router/);
    for (const secret of [NAME, PHONE, EMAIL, PAYER, "COLLECT-7781", "MP-ORDER-555"]) assert.equal(order.includes(secret), false, "the order names no customer: " + secret);
    assert.equal(await page.locator("#panel-store-v2 [data-order-action], #panel-store-v2 form button, #storeAskRefund").count(), 0);

    await go(page, "products"); await shown("#panel-store-v2 .admin-products__row, #panel-store-v2 table");
    assert.match(await page.locator("#panel-store-v2").innerText(), /Test router/);
    assert.equal(await page.locator("#panel-store-v2 [data-stock-delta], #panel-store-v2 [data-toggle-shown], #panel-store-v2 a[href*='#product/'], #toggleStoreCheckout").count(), 0);

    await go(page, "promotions"); await shown("#promotionsHost > *");
    assert.equal(await page.locator("#promotionsHost button[type=submit], #promotionsHost [data-promo-end], #promotionsHost [data-promo-new]").count(), 0);
    assert.equal(await page.locator("#promotionsHost input:enabled, #promotionsHost select:enabled, #promotionsHost textarea:enabled").count(), 0);

    await go(page, "services"); await shown("#servicesContent > *");
    assert.equal(await page.locator("#servicesMessage").innerText(), "", "Kits & installs loads for an auditor");
    assert.equal(await page.locator("#servicesHost button[type=submit], #kitNew, #servicesHost [data-kit-status]").count(), 0);

    await go(page, "cash"); await shown("#cashCollectedReport > *");
    assert.equal(await eyebrow(), "sales · read only");
    assert.equal(await page.locator('#cashCollectedReport a[href*="#payments"]').count(), 0, "no link to Payments");
    await page.locator('[data-cash-period="month"]').click();
    await page.waitForFunction(() => document.querySelector('[data-cash-period="month"]').getAttribute("aria-pressed") === "true");

    await go(page, "audit"); await shown("#auditRecords tbody tr");
    const log = await page.locator("#panel-audit").innerText();
    assert.match(log, /Operator/);
    for (const secret of [NAME, PHONE, EMAIL, "c1"]) assert.equal(new RegExp(`\\b${secret}\\b`).test(log), false, "the log names no customer: " + secret);
    assert.equal(await page.locator("#securityRecords").count(), 0);
    assert.equal(await page.locator("#auditExport:visible").count(), 1, "what they read, they may export");

    await go(page, "insights"); await shown("#insightsHost > *");
    assert.equal((await page.locator("#insightsHost").innerText()).includes(NAME), false);
    assert.equal(await page.locator('#insightsHost a[href*="#customer/"]').count(), 0);

    // Still closed: customers and payments, and the owner's screens.
    for (const hash of ["customers", "customer/c1", "payments", "rewards", "network-setup", "router-backups"]) { await page.goto(admin + "/dashboard#" + hash); await page.waitForTimeout(120); assert.equal(await view(page), "home", "auditor can't open " + hash); }
    // Across every screen above, nothing but ways of looking was offered.
    const LEFT = { bundles: [/^All · /, /^Published · /, /^Unpublished · /, /^Archived · /], store: [/^NS-0212-0001 · Test router/], products: [], promotions: [], services: [], cash: [/^Export for accountant/] };
    for (const [hash, expected] of Object.entries(LEFT)) {
      await go(page, hash); await page.waitForTimeout(250);
      const left = await offers();
      assert.equal(left.length, expected.length, `${hash} offers ${JSON.stringify(left)}`);
      expected.forEach((pattern, index) => assert.match(left[index], pattern, hash));
    }

    // Home WISP routers: the same page without Reconcile now or Revoke.
    await page.goto(admin + "/home-routers.html");
    await page.locator("#wispMetrics > *").first().waitFor();
    assert.equal(await page.locator("#reconcileNow, [data-wisp-revoke]").count(), 0);
    assert.match((await page.locator("#adminEyebrow").innerText()).toLowerCase(), /read only/);
    assert.deepEqual(await menu(page), MENU.auditor, "the same menu beside Home WISP routers");

    assert.deepEqual(writes.filter((url) => !/\/api\/(admin\/notifications|telemetry)/.test(url)), [], "an auditor's screens send no change");
    assert.deepEqual(errors, []);
    await context.close();
  }

  // A reseller: the network's screens stay closed, by address as well.
  {
    const { context, page, errors } = await open("reseller");
    for (const hash of ["devices", "connections", "outages", "customers", "payments", "bundles", "store", "cash", "audit", "insights"]) { await page.goto(admin + "/dashboard#" + hash); await page.waitForTimeout(120); assert.equal(await view(page), "home", "reseller can't open " + hash); }
    await go(page, "vouchers");
    assert.deepEqual(errors, []);
    await context.close();
  }
  // French: the auditor's eyebrow.
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 1020 }, timezoneId: "Africa/Douala" });
    await context.route("**/*", (route) => [api, admin].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    await context.addCookies([{ name: "admin_session", value: "auditor-token", url: `${api}/api/admin`, httpOnly: true, sameSite: "Lax" }, { name: "ndahi_ui", value: "v2", url: admin, sameSite: "Lax" }]);
    await context.addInitScript(() => {
      try { localStorage.setItem("ndahi-language", "fr"); } catch { /* not this origin */ }
      const set = () => { if (document.documentElement && document.documentElement.lang !== "fr") document.documentElement.lang = "fr"; };
      new MutationObserver(set).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["lang"] }); set();
    });
    const page = await context.newPage();
    await page.goto(admin + "/dashboard#bundles");
    await page.waitForFunction(() => /lecture seule/i.test(document.getElementById("adminEyebrow")?.textContent || ""), null, { timeout: 8000 }).catch(() => {});
    assert.match((await page.locator("#adminEyebrow").innerText()).toLowerCase(), /lecture seule/);
    await context.close();
  }
});
