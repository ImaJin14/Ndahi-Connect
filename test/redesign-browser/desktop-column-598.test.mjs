import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { hashSecret } from "../../lib/security.mjs";
import { seedCatalogue } from "../../lib/catalogue.mjs";

// Pages drawn for phones only, on a computer (#598): Devices, Voucher, Sessions,
// Edit profile (and the other pages within a tab) are the phone column centred
// under the desktop header, not a panel against the left edge. Forgot PIN starts
// at the top like Sign in. Off the NDAHI network, Pair's links use the kit's
// link style and "Connection help" opens the connection check in Help.
// Local servers only, every other request aborted.

const listen = (server, port = 0) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };
const secret = "redesign-desktop-column-598";

test("phone-only pages sit in one centred column on a computer", { timeout: 300000 }, async (t) => {
  const store = createStore({ persistent: false }), now = Date.now(), at = new Date(now).toISOString();
  await store.transaction((s) => {
    seedCatalogue(s, new Date(now));
    s.catalogue.mode = "unlimited";
    s.customers.push({ id: "c1", name: "Amina Nfor", phone: "670001245", email: "amina@example.test", createdAt: at });
    s.dashboardSessions.push({ id: "sess-1", customerId: "c1", role: "customer", tokenHash: hashSecret("amina", secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z", createdAt: at });
    const plan = s.bundles.find((b) => b.id === "unlimited-7d-2");
    s.vouchers.push({ id: "v1", code: "NC-AAAA-0001", customerId: "c1", planId: plan.id, planName: plan.name, planSnapshot: { ...plan }, status: "active", quotaBytes: null, usedBytes: 0, deviceLimit: 2, deviceSlots: 2,
      accessType: "personal_unlimited", validityHours: 168, createdAt: at, activatedAt: at, expiresAt: new Date(now + 3 * 864e5).toISOString() });
  });
  const apiPort = await reservePort(), portalPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`, portal = `http://127.0.0.1:${portalPort}`;
  const apiServer = await listen(createServer({ store, validateConfig: false, env: { NODE_ENV: "test", CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false", CUSTOMER_APP_URL: portal,
    PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", BOOTSTRAP_MODE: "false", BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } }), apiPort);
  const portalServer = await listen(createStaticServer("customer", { apiUrl: api, hotspotLoginUrl: "https://connect.example.test/login", env: { NODE_ENV: "test", CUSTOMER_UI_DEFAULT: "v2" } }), portalPort);
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(portalServer); });
  const open = async ({ width = 1280, signedIn = true, lang = "en" } = {}) => {
    const context = await browser.newContext({ viewport: { width, height: width < 768 ? 844 : 900 } });
    await context.route("**/*", (route) => [api, portal].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    // Assisted connections are on (the answer a live site gives), so Pair shows its off-network help.
    await context.route("**/api/wifi/pairing/config", (route) => route.request().method() === "OPTIONS" ? route.fallback() : route.fulfill({ json: { enabled: true, approvalRequired: true }, headers: { "access-control-allow-origin": portal, "access-control-allow-credentials": "true" } }));
    if (lang === "fr") await context.addInitScript(() => { try { localStorage.setItem("ndahi-lang", "fr"); } catch {} });
    await context.addCookies([{ name: "ndahi_ui", value: "v2", url: portal, sameSite: "Lax" }, ...(signedIn ? [{ name: "customer_session", value: "amina", url: `${api}/api/account`, httpOnly: true, sameSite: "Lax" }] : [])]);
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    return { context, page, errors };
  };
  const box = (locator) => locator.evaluate((el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), right: Math.round(r.right) }; });

  // On a computer: one column, 358 px of content (a 390 px phone's, inside its 16 px padding), centred.
  let { context, page, errors } = await open();
  for (const [hash, section] of [["devices", "#manageDevices"], ["redeem", "#activateDevice"], ["sessions", "#accountSessions"], ["editProfile", "#emailAccount"], ["pin", "#accountSecurity"], ["notificationSettings", "#notificationSettings"]]) {
    await page.goto(`${portal}/dashboard#${hash}`);
    await page.locator(`body.portal-phone-column[data-portal-sub="${hash}"] ${section}[data-sub-active]`).waitFor();
    const column = await box(page.locator(section));
    assert.deepEqual([column.x, column.w], [461, 358], `${hash}: centred column`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 1280, `${hash}: no horizontal scroll`);
  }
  // A tab itself keeps its desktop layout.
  await page.goto(`${portal}/dashboard#account`);
  await page.waitForFunction(() => !document.body.hasAttribute("data-portal-sub"));
  assert.equal(await page.evaluate(() => document.body.classList.contains("portal-phone-column")), false);
  assert.deepEqual(errors, []);
  await context.close();

  // On a phone nothing changes: the page fills the screen.
  ({ context, page, errors } = await open({ width: 390 }));
  await page.goto(`${portal}/dashboard#sessions`);
  await page.locator('#accountSessions[data-sub-active]').waitFor();
  const phone = await box(page.locator("#accountSessions"));
  assert.deepEqual([phone.x, phone.w], [16, 358]);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  assert.deepEqual(errors, []);
  await context.close();

  // Signed out on a computer: Forgot PIN starts where Sign in starts.
  ({ context, page, errors } = await open({ signedIn: false }));
  await page.goto(portal + "/login"); await page.locator("#login").waitFor();
  const signIn = await box(page.locator(".login-main > *").first());
  await page.goto(portal + "/forgot-pin"); await page.locator(".recovery-panel").waitFor();
  const forgot = await box(page.locator(".recovery-panel"));
  assert.equal(forgot.y, 10, "starts at the top of its column");
  assert.ok(Math.abs(forgot.y - signIn.y) <= 12, `Forgot PIN at ${forgot.y}, Sign in at ${signIn.y}`);
  // Pair, off the NDAHI network: the kit's link style, and Connection help opens Help's connection check.
  await page.goto(portal + "/pair"); await page.locator("#pairingMessage a").waitFor();
  const help = page.locator("#pairingMessage a");
  assert.equal(await help.innerText(), "Connection help");
  assert.equal(await help.getAttribute("href"), "/help#connect");
  const forest = await page.evaluate(() => { const probe = document.createElement("i"); probe.style.color = "var(--nd-forest)"; document.body.append(probe); const value = getComputedStyle(probe).color; probe.remove(); return value; });
  for (const link of [help, page.locator("#wifiSignIn")]) {
    const style = await link.evaluate((el) => { const s = getComputedStyle(el); return [s.color, s.fontWeight, s.textDecorationLine]; });
    assert.deepEqual(style, [forest, "700", "underline"]);
  }
  assert.match(await page.locator("#pairingMessage").innerText(), /^The Wi-Fi sign-in page could not identify this device\. Open Wi-Fi sign-in below; if it still fails, use Connection help\. You do not need the account owner's PIN to request access\.$/);
  await help.click();
  await page.waitForURL((url) => url.pathname.startsWith("/help") && url.hash === "#connect");
  assert.deepEqual(errors, []);
  await context.close();
  ({ context, page, errors } = await open({ signedIn: false, lang: "fr" }));
  await page.goto(portal + "/pair"); await page.locator("#pairingMessage a").waitFor();
  assert.equal(await page.locator("#pairingMessage a").innerText(), "l’aide à la connexion");
  assert.equal(await page.locator("#wifiSignIn").innerText(), "Ouvrir la connexion Wi-Fi");
  assert.deepEqual(errors, []);
  await context.close();
});
