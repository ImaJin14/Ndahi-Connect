import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { hashSecret } from "../../lib/security.mjs";
import { seedCatalogue } from "../../lib/catalogue.mjs";

// Admin workflow check (#635; canvas AdminFlow). Staff start on Home, whose
// attention lines open the screen that deals with them; every job (A help a
// customer, B sell vouchers, C store orders and installs, D money, E the
// network, F run the business) is in the side menu, two screens or less from
// Home; a customer is found by phone, name or email, and a voucher code finds
// them from Vouchers; each role opens only its own screens. Local servers only.

const listen = (server, port = 0) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };
const secret = "redesign-admin-flow-635";
// The side menu each role is given, in the board's groups and order.
const MENU = {
  owner: ["Home", "Insights", "Live devices", "Connections", "Outages", "Home WISP routers", "Network setup", "Bundles", "Vouchers", "Payments", "Store orders", "Products", "Promotions", "Kits & installs", "Cash & settlements", "Customers", "Rewards", "Resellers", "Audit log", "Profile & security"],
  operator: ["Home", "Live devices", "Connections", "Outages", "Home WISP routers", "Bundles", "Vouchers", "Payments", "Store orders", "Products", "Promotions", "Kits & installs", "Cash & settlements", "Customers", "Resellers", "Audit log", "Profile & security"],
};
// Each job's screens, by the menu item that opens them.
const JOBS = { A: ["customers"], B: ["vouchers"], C: ["store", "services", "products"], D: ["payments", "cash", "resellers"], E: ["devices", "connections", "outages"], F: ["insights", "bundles", "rewards"] };

test("the admin app follows the workflow board: Home, the six jobs, finding a customer, and each role's screens", { timeout: 300000 }, async (t) => {
  const store = createStore({ persistent: false }), now = Date.now(), at = (m) => new Date(now + m * 60000).toISOString();
  await store.transaction((s) => {
  seedCatalogue(s, new Date()); s.catalogue.mode = "unlimited";
  for (const role of ["owner", "operator", "auditor", "reseller"]) { s.adminUsers.push({ id: role, username: role, displayName: role, role, active: true, passkeys: [], ...(role === "reseller" ? { resellerId: "res1" } : {}) });
    s.adminSessions.push({ userId: role, role, tokenHash: hashSecret(role + "-token", secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" }); }
  s.customers.push({ id: "c1", name: "Amina N.", phone: "670001245", email: "amina@example.com", status: "active", createdAt: at(-90000), pinHash: "x", passkeys: [] });
  const plan = s.bundles.find((b) => b.accessType === "personal_unlimited") || s.bundles[0];
  s.vouchers.push({ id: "v1", code: "NC-HX7D-2KQM", customerId: "c1", planId: plan.id, status: "active", accessType: plan.accessType, deviceSlots: 2, deviceLimit: 2, validityHours: 168, quotaBytes: null, usedBytes: 1e9, activatedAt: at(-3000), expiresAt: at(7000), createdAt: at(-3000) });
  s.payments.push({ id: "p-wait", customerId: "c1", planId: plan.id, amount: plan.price, fee: 0, status: "pending", provider: "mtn", payerPhone: "670001245", phone: "670001245", createdAt: at(-25), requestKey: "k1" });
  s.rewardsSettings = { points: { enabled: true, enabledAt: at(-90000) }, referrals: { enabled: true, enabledAt: at(-90000) } };
  s.routerCommands.push({ id: "router:sync_voucher:v1", kind: "router_command", action: "sync_voucher", targetId: "v1", status: "dead_letter", attempts: 5, at: at(-60), lastError: "timeout" });
});
  const apiPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`;
  const adminServer = await listen(createStaticServer("admin", { apiUrl: api, env: { NODE_ENV: "test", ADMIN_UI_DEFAULT: "v2" } })), admin = `http://127.0.0.1:${adminServer.address().port}`;
  const apiServer = createServer({ store, validateConfig: false, env: { NODE_ENV: "test", ADMIN_SESSION_SECRET: secret, CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false", ADMIN_APP_URL: admin, ALLOWED_ADMIN_ORIGINS: admin,
    PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", BOOTSTRAP_MODE: "false", BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } });
  await new Promise((resolve) => apiServer.listen(apiPort, "127.0.0.1", resolve));
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(adminServer); });
  const open = async (role) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 1020 }, timezoneId: "Africa/Douala" });
    await context.route("**/*", (route) => [api, admin].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    await context.addCookies([{ name: "admin_session", value: role + "-token", url: `${api}/api/admin`, httpOnly: true, sameSite: "Lax" }, { name: "ndahi_ui", value: "v2", url: admin, sameSite: "Lax" }]);
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(admin + "/dashboard");
    await page.locator("#adminSideMenu a").first().waitFor();
    return { context, page, errors };
  };
  const view = (page) => page.evaluate(() => document.body.dataset.adminView);
  const menu = (page) => page.locator("#adminSideMenu a[data-admin-nav]").evaluateAll((links) => links.map((a) => (a.firstChild?.textContent || a.textContent).trim()));
  const go = async (page, hash, expected) => { await page.evaluate((h) => { location.hash = h; }, hash); await page.waitForFunction((v) => document.body.dataset.adminView === v, expected); };

  for (const role of ["owner", "operator"]) {
    const { context, page, errors } = await open(role);
    // Staff start on Home; the menu is the board's, in its groups and order.
    assert.equal(await view(page), "home", role);
    assert.deepEqual(await menu(page), MENU[role], role + " menu");
    assert.deepEqual(await page.locator("#adminSideMenu .nd-sidemenu__group, #adminSideMenu .nd-sidemenu__label, #adminSideMenu .nd-sidemenu__heading").allInnerTexts().then((all) => all.map((x) => x.trim().toUpperCase())), ["NETWORK", "SALES", "PEOPLE", "SYSTEM"]);
    // Each line that needs attention opens the screen that deals with it.
    const lines = page.locator("#panel-home [aria-labelledby='homeAttentionTitle'] a[href]");
    await lines.first().waitFor();
    const targets = await lines.evaluateAll((all) => all.map((a) => [a.textContent.replace(/\s+/g, " ").trim().replace(/→$/, "").trim(), a.getAttribute("href")]));
    assert.deepEqual(targets, [["1 payment waiting over 10 min", "/dashboard#payments"], ["1 router commands failed", "/dashboard#connections"]]);
    for (const [, href] of targets) { await page.goto(admin + href); assert.equal(await view(page), href.split("#")[1]); await go(page, "home", "home"); }
    // Every job's screens are one click from Home, in the menu.
    for (const [job, screens] of Object.entries(JOBS)) for (const screen of screens) {
      const link = page.locator(`#adminSideMenu a[data-admin-nav="${screen}"]`);
      if (role === "operator" && ["insights", "rewards"].includes(screen)) { assert.equal(await link.count(), 0, "owners only: " + screen); continue; }
      await link.click();
      await page.waitForFunction((v) => document.body.dataset.adminView === v, screen);
      assert.equal(await page.locator(`[data-tab-panel]:not([hidden])`).count() > 0, true, `job ${job}: ${screen}`);
      await go(page, "home", "home");
    }
    // A: found by phone, by name and by email; their page prints the voucher and holds the points (two screens from Home).
    await page.locator('#adminSideMenu a[data-admin-nav="customers"]').click();
    const search = page.locator('#panel-customers input[type="search"], [data-tab-panel="customers"] input[type="search"], input[type="search"][form]').first();
    for (const q of ["670001245", "Amina", "amina@example.com"]) {
      await search.fill(q); await search.press("Enter");
      await page.locator('[data-tab-panel="customers"] a[href="/dashboard#customer/c1"]').first().waitFor();
    }
    await page.locator('[data-tab-panel="customers"] a[href="/dashboard#customer/c1"]').first().click();
    await page.locator("[data-print-voucher]:visible").waitFor();
    assert.deepEqual(await page.locator("[data-customer-tab]").allInnerTexts(), ["Overview", "Usage", "Points", "Payments & orders", "Devices"]);
    await page.locator("#customer-tab-points").click();
    await page.locator("#customer-panel-points .admin-usage__figures").waitFor();
    assert.equal(await page.locator("[data-correct-points]").count(), role === "owner" ? 1 : 0, "only owners correct points");
    // A voucher code finds the customer from Vouchers.
    await page.locator('#adminSideMenu a[data-admin-nav="vouchers"]').click();
    const codes = page.locator('[data-tab-panel="vouchers"] input[type="search"]').first();
    await codes.fill("HX7D-2KQM"); await codes.press("Enter");
    await page.locator('[data-tab-panel="vouchers"] a[href="/dashboard#voucher/v1"]').first().click();
    await page.locator('#panel-voucher a[href="/dashboard#customer/c1"], [data-tab-panel="voucher"] a[href="/dashboard#customer/c1"]').first().waitFor();
    // Owners only: Insights, Rewards, Network setup.
    for (const hash of ["insights", "rewards", "network-setup"]) { await page.goto(admin + "/dashboard#" + hash); await page.waitForTimeout(150); assert.equal(await view(page), role === "owner" ? hash : "home", role + " " + hash); }
    assert.deepEqual(errors, [], role);
    await context.close();
  }

  // An auditor and a reseller: no customers' contacts, no payments, nothing to manage.
  for (const role of ["auditor", "reseller"]) {
    const { context, page, errors } = await open(role);
    const items = await menu(page);
    // An auditor reads everything but customers and payments (#665); a reseller has their own vouchers only.
    const closedMenu = role === "auditor" ? ["Customers", "Payments", "Rewards", "Network setup"] : ["Customers", "Payments", "Insights", "Rewards", "Network setup", "Bundles", "Store orders", "Cash & settlements", "Audit log", "Live devices", "Connections"];
    for (const hidden of closedMenu) assert.equal(items.includes(hidden), false, `${role}: ${hidden}`);
    assert.equal(items.includes("Vouchers"), true, role);
    const closed = role === "auditor" ? ["customers", "customer/c1", "payments", "rewards", "network-setup"] : ["customers", "customer/c1", "payments", "insights", "rewards", "network-setup", "bundles", "store", "cash", "audit", "devices", "connections"];
    for (const hash of closed) { await page.goto(admin + "/dashboard#" + hash); await page.waitForTimeout(120); assert.equal(await view(page), "home", `${role} can't open ${hash}`); }
    await page.goto(admin + "/dashboard#home");
    assert.equal(await page.locator("#panel-home [aria-labelledby='homeAttentionTitle'] a[href]").count(), 0, role);
    assert.deepEqual(errors, [], role);
    await context.close();
  }
  // The API holds the same lines: no customer's points or usage, no payments list, for either.
  for (const role of ["auditor", "reseller"]) for (const path of ["/api/admin/customers/c1/points", "/api/admin/customers/c1/usage", "/api/admin/rewards/settings"])
    assert.equal((await fetch(api + path, { headers: { cookie: `admin_session=${role}-token` } })).status, 403, `${role} ${path}`);
});
