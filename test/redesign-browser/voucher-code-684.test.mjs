import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { hashSecret } from "../../lib/security.mjs";
import { seedCatalogue } from "../../lib/catalogue.mjs";

// Use a voucher (#684; canvas: PhoneVoucher). On NDAHI Wi-Fi a code alone
// connects the device: Activate and connect, You're connected, then Save to
// my account. The router here answers from a script; what the site router
// does is the owner's on-site test. Local servers only.

const listen = (server, port = 0) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };
const text = async (locator) => (await locator.evaluate((el) => el.innerText)).replace(/\s+/g, " ").trim();
const secret = "redesign-voucher-code-684", device = "AA:BB:CC:DD:EE:31", wifi = `?mac=${encodeURIComponent(device)}&address=10.20.0.51`;

async function site(t, { on }) {
  const store = createStore({ persistent: false }), now = new Date(), admitted = [], prepared = new Set(), online = new Map();
  await store.transaction((s) => {
    seedCatalogue(s, now); s.catalogue.mode = "unlimited";
    s.networkSetup = { runtimeRouterEnabled: true, connections: { router: { mode: "live", revision: "router-1" } }, assistedConnections: { enabled: true, revision: "router-1" }, deviceApproval: { version: 1, revision: "router-1" } };
    s.customers.push({ id: "c-awa", name: "Awa", phone: "670003579", pinHash: "fixture", passkeys: [], createdAt: now.toISOString() });
    s.dashboardSessions.push({ id: "awa-session", customerId: "c-awa", tokenHash: hashSecret("awa", secret), csrfToken: "awa-csrf", expiresAt: "2099-01-01T00:00:00.000Z" });
    s.vouchers.push({ id: "v-slip", code: "NC-K7PM-42XQ", status: "available", customerId: null, usedBytes: 0, generatedByAdmin: true, resale: true, saleType: "sold", createdAt: now.toISOString(),
      planId: "unlimited-7d-1", quotaBytes: null, deviceLimit: 1, accessType: "personal_unlimited", deviceSlots: 1, faceValue: 2500 });
  });
  const router = {
    async readGuestDevice({ mac, address }) { return { mac, address, loginAddress: address, hostId: "*host", server: "ndahi-hotspot", name: "Phone" }; },
    // The router lists each prepared bundle with the devices on it.
    async syncVoucher(v) { prepared.add(v.id); return { synchronized: true }; },
    async readUsage() { return [...prepared].map((voucherId) => ({ voucherId, usedBytes: 0, devices: online.get(voucherId) || [] })); },
    async connectWifiDevice(d) { admitted.push(d.mac); online.set(d.voucherId, [{ mac: d.mac, address: d.loginAddress, sessionId: "*s1", startedAt: now.toISOString(), name: "Phone", usedBytes: 0 }]); return { confirmed: true, device: { mac: d.mac, address: d.loginAddress, sessionId: "*s1", startedAt: new Date().toISOString(), name: "Phone", usedBytes: 0 } }; },
  };
  const apiPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`;
  const portalServer = await listen(createStaticServer("customer", { apiUrl: api, env: { NODE_ENV: "test", CUSTOMER_UI_DEFAULT: "v2" } })), portal = `http://127.0.0.1:${portalServer.address().port}`;
  const apiServer = createServer({ store, router, validateConfig: false, env: { NODE_ENV: "test", CUSTOMER_SESSION_SECRET: secret, ADMIN_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false",
    CUSTOMER_APP_URL: portal, PAYMENT_MODE: "mock", EMAIL_MODE: "mock", OMADA_MODE: "mock", BOOTSTRAP_MODE: "false", ...(on ? { VOUCHER_CODE_CONNECT: "on" } : {}),
    BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "true", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } });
  await new Promise((resolve) => apiServer.listen(apiPort, "127.0.0.1", resolve));
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(portalServer); });
  const open = async ({ lang } = {}) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: lang === "fr" ? "fr-FR" : "en-US" });
    await context.route("**/*", (route) => [api, portal].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    if (lang === "fr") await context.addInitScript(() => { try { localStorage.setItem("ndahi-lang", "fr"); } catch {} });
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    return { context, page, errors };
  };
  return { store, api, portal, open, admitted };
}

test("on NDAHI Wi-Fi a voucher code alone connects the device; Save to my account keeps it", { timeout: 240000 }, async (t) => {
  const f = await site(t, { on: true });
  const { context, page, errors } = await f.open();
  await page.goto(`${f.portal}/voucher-entry.html${wifi}`);
  await page.getByRole("button", { name: "Activate and connect" }).waitFor();
  assert.equal(await text(page.locator("#voucherNote")), "Each code works once. The bundle starts on this device right away.");
  // A wrong code says so, and nothing else.
  await page.locator("#voucherCode").fill("zzzz-9999");
  await page.getByRole("button", { name: "Activate and connect" }).click();
  await page.locator("#voucherStatus").filter({ hasText: "That code didn’t work" }).waitFor();
  // The slip's code, typed loosely.
  await page.locator("#voucherCode").fill("k7pm 42xq");
  await page.getByRole("button", { name: "Activate and connect" }).click();
  await page.getByRole("heading", { name: "You're connected", level: 1 }).waitFor({ timeout: 60000 });
  assert.equal(await text(page.locator("#voucherDoneLine")), "Voucher K7PM-42XQ is active: unlimited data for 7 days on 1 device.");
  assert.equal(await text(page.locator(".voucher-entry__keep strong")), "Keep track of your data");
  assert.equal(await page.getByRole("link", { name: "Start browsing" }).getAttribute("href"), "/");
  assert.equal(await page.getByRole("link", { name: "Save to my account" }).getAttribute("href"), "/login?next=" + encodeURIComponent("/voucher-entry.html?save=1"));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(f.admitted, [device]);
  let s = await f.store.snapshot();
  const holder = s.customers.find((c) => c.voucherHolder);
  assert.equal(s.vouchers[0].status, "active"); assert.equal(s.vouchers[0].customerId, holder.id); assert.equal(holder.phone, null);
  // Signed in (as sign-in leaves the browser), the save step moves it to the account and opens Home.
  await context.addCookies([{ name: "customer_session", value: "awa", url: `${f.api}/api/account`, httpOnly: true, sameSite: "Lax" }]);
  await page.goto(`${f.portal}/voucher-entry.html?save=1`);
  await page.waitForURL(/\/dashboard/, { timeout: 30000 });
  s = await f.store.snapshot();
  assert.equal(s.vouchers[0].customerId, "c-awa"); assert.equal(s.customers.some((c) => c.voucherHolder), false);
  assert.equal(s.wifiDeviceGrants.find((g) => g.mac === device).customerId, "c-awa");
  // Nothing left to save in this browser.
  await page.goto(`${f.portal}/voucher-entry.html?save=1`);
  await page.locator("#voucherStatus").filter({ hasText: "There is no voucher to save in this browser" }).waitFor();
  assert.deepEqual(errors, []);
  await context.close();

  // French.
  const fr = await f.open({ lang: "fr" });
  await fr.page.goto(`${f.portal}/voucher-entry.html${wifi}`);
  await fr.page.getByRole("button", { name: "Activer et se connecter" }).waitFor();
  assert.equal(await text(fr.page.locator("#voucherNote")), "Chaque code ne sert qu’une fois. Le forfait démarre tout de suite sur cet appareil.");
  await fr.context.close();
});

test("switched off, or off NDAHI Wi-Fi, the code is carried to Sign in as before", { timeout: 120000 }, async (t) => {
  const f = await site(t, { on: false });
  const { context, page } = await f.open();
  await page.goto(`${f.portal}/voucher-entry.html${wifi}`);
  await page.getByRole("button", { name: "Continue" }).waitFor();
  await page.waitForTimeout(500);
  assert.equal(await page.getByRole("button", { name: "Activate and connect" }).count(), 0);
  await page.locator("#voucherCode").fill("K7PM-42XQ");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL(/\/login\?voucher=1/);
  assert.equal((await f.store.snapshot()).vouchers[0].status, "available");
  await context.close();
});
