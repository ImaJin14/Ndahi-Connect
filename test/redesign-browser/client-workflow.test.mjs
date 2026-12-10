import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { newReservation } from "../../lib/reservations.mjs";
import { seedCatalogue } from "../../lib/catalogue.mjs";

const listen = (server) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => resolve(server));
});
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };

async function fixture(t, { hotspot = false, seed = () => {} } = {}) {
  const store = createStore({ persistent: false });
  await store.transaction(seed);
  const apiPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`;
  const portalServer = await listen(createStaticServer("customer", {
    apiUrl: api, ...(hotspot ? { hotspotLoginUrl: "https://hotspot.example.test/login" } : {}), env: { NODE_ENV: "test" },
  }));
  const portal = `http://127.0.0.1:${portalServer.address().port}`;
  const apiServer = createServer({ store, validateConfig: false, env: {
    NODE_ENV: "test", CUSTOMER_SESSION_SECRET: "client-workflow-test", SECRET_PEPPER: "client-workflow-test", SESSION_COOKIE_SECURE: "false",
    CUSTOMER_APP_URL: portal, PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock",
    BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent",
  } });
  await new Promise((resolve) => apiServer.listen(apiPort, "127.0.0.1", resolve));
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(portalServer); });
  return { store, api, portal, browser };
}

test("signed-out dashboard and unavailable connectivity both keep the four-way landing", { timeout: 90000 }, async (t) => {
  const { api, portal, browser } = await fixture(t);
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  t.after(() => context.close());
  await context.route("**/*", (route) => [api, portal].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
  const page = await context.newPage(), errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(portal + "/dashboard#devices");
  await page.waitForURL(portal + "/hotspot");
  await page.getByRole("heading", { name: "Connect to the internet." }).waitFor();
  assert.equal(await page.locator(".portal-hotspot__opt").count(), 4);
  assert.equal(await page.evaluate(() => sessionStorage.getItem("ndahi-return-to")), "/dashboard#devices");
  await page.getByRole("link", { name: /I have an account/ }).click();
  assert.equal(await page.evaluate(() => sessionStorage.getItem("ndahi-return-to")), "/dashboard#devices");

  // Public options must remain available even if the account evidence service fails.
  await context.route("**/api/account/connectivity", (route) => route.fulfill({ status: 503, json: { error: "unavailable" }, headers: { "access-control-allow-origin": portal, "access-control-allow-credentials": "true" } }));
  await page.goto(portal + "/hotspot");
  await page.getByRole("heading", { name: "Connect to the internet." }).waitFor();
  assert.equal(await page.locator(".portal-hotspot__opt").count(), 4);
  assert.deepEqual(errors, []);
});

test("a claimed Personal Unlimited gift reaches the owner connection flow before Home", { timeout: 90000 }, async (t) => {
  const code = "NC-GIFT-0003", phone = "670009920", mac = "AA:BB:CC:DD:EE:03", address = "10.20.0.30";
  const { store, api, portal, browser } = await fixture(t, { hotspot: true, seed: (s) => {
    const at = new Date(Date.now() - 864e5).toISOString();
    s.customers.push({ id: "gifter", name: "Amina Nfor", phone: "670000001" });
    s.vouchers.push({ id: "gift", planId: "unlimited-7d-2", code, status: "available", customerId: null, quotaBytes: null,
      usedBytes: 0, deviceLimit: 2, deviceSlots: 2, accessType: "personal_unlimited", startsOnFirstConnection: true,
      createdAt: at, reservation: newReservation(phone, { type: "customer", id: "gifter" }, Date.parse(at)) });
    seedCatalogue(s, new Date());
  } });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  t.after(() => context.close());
  const cors = { "access-control-allow-origin": portal, "access-control-allow-credentials": "true",
    "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "content-type,x-csrf-token" };
  let connects = 0, redeems = 0;
  await context.route("**/*", async (route) => {
    const request = route.request(), url = new URL(request.url());
    if (![api, portal].includes(url.origin)) return route.abort("blockedbyclient");
    if (url.origin !== api) return route.continue();
    const mock = ["/api/account/connectivity", "/api/wifi/pairing/config", "/api/purchase/access", "/api/account/device-management/connect"].includes(url.pathname);
    if (mock && request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    if (url.pathname === "/api/account/connectivity") return route.fulfill({ headers: cors, json: {
      version: 1, expiresAt: new Date(Date.now() + 45000).toISOString(), account: { state: "authenticated" },
      network: { state: "confirmed" }, subscription: { state: "none" }, router: { state: "reachable" }, hotspot: { state: "unauthenticated" },
    } });
    if (url.pathname === "/api/wifi/pairing/config") return route.fulfill({ headers: cors, json: { enabled: true, approvalRequired: true } });
    if (url.pathname === "/api/purchase/access") return route.fulfill({ headers: cors, json: { allowed: true } });
    if (url.pathname === "/api/account/device-management/connect") {
      connects++;
      const input = request.postDataJSON();
      assert.equal(input.mac, mac); assert.equal(input.address, address);
      return route.fulfill({ headers: cors, json: { request: { id: "request-1", status: "connected", firstDevice: false, deviceCapabilities: { mainDeviceSupported: true } } } });
    }
    if (url.pathname === "/api/vouchers/redeem" && request.method() === "POST") redeems++;
    return route.continue();
  });
  const page = await context.newPage(), errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${portal}/login?voucher=1&mac=${encodeURIComponent(mac)}&address=${address}`);
  await page.locator('#login [name="code"]').fill(code);
  await page.locator("#claimLink").click();
  await page.waitForURL(/\/claim\.html\?/);
  assert.equal(await page.getByLabel("Code").inputValue(), code);
  assert.equal(new URL(page.url()).searchParams.get("mac"), mac);
  await page.getByLabel("Your phone number").fill(phone);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("Your name").fill("Paul Tabi");
  await page.getByLabel("Create a PIN").fill("2468");
  await page.getByLabel("Repeat PIN").fill("2468");
  await page.getByRole("button", { name: "Create account and claim" }).click();
  await page.getByRole("heading", { name: "It's yours, Paul Tabi" }).waitFor();
  await page.getByRole("button", { name: "Start now and connect" }).click();
  await page.waitForURL(/\/dashboard#home/);
  assert.equal(connects, 1, "a router connection was requested");
  assert.equal(redeems, 0, "the legacy redeem endpoint was not used under device approval");
  assert.equal((await store.snapshot()).vouchers.find((v) => v.id === "gift").status, "available", "the mocked router request did not change stored data");
  assert.deepEqual(errors, []);
});

test("an unassigned voucher QR keeps its code and Wi-Fi hint on the code path", { timeout: 90000 }, async (t) => {
  const code = "NC-SLIP-0001", mac = "AA:BB:CC:DD:EE:03";
  const { api, portal, browser } = await fixture(t, { seed: (s) => {
    s.vouchers.push({ id: "slip", planId: "weekly", code, status: "available", customerId: null, quotaBytes: 5e9, usedBytes: 0,
      deviceLimit: 1, resale: true, createdAt: new Date().toISOString() });
  } });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  t.after(() => context.close());
  await context.route("**/*", (route) => [api, portal].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
  const page = await context.newPage();
  await page.goto(`${portal}/onboarding.html?action=connect&code=${code}&mac=${encodeURIComponent(mac)}&address=10.20.0.30`);
  const activate = page.getByRole("link", { name: "Activate or claim this voucher" });
  await activate.waitFor();
  await activate.click();
  await page.waitForURL(/\/voucher-entry\.html\?/);
  assert.equal(new URL(page.url()).searchParams.get("mac"), mac);
  assert.equal(await page.locator('#voucherEntryForm [name="code"]').inputValue(), code);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL(/\/login\?/);
  assert.equal(new URL(page.url()).searchParams.get("voucher"), "1");
  assert.equal(await page.locator('#login [name="code"]').inputValue(), code);
  assert.equal(await page.locator("#claimLink").isVisible(), true);
});

test("connection screens use a centered 390 pixel column on a computer", { timeout: 90000 }, async (t) => {
  const { api, portal, browser } = await fixture(t, { seed: (s) => {
    seedCatalogue(s, new Date()); s.catalogue.mode = "unlimited";
    s.vouchers.push({ id: "desktop-slip", planId: "unlimited-7d-2", code: "NC-SLIP-0002", status: "available", customerId: null,
      quotaBytes: null, usedBytes: 0, deviceLimit: 2, resale: true, createdAt: new Date().toISOString() });
  } });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  t.after(() => context.close());
  // Each page must ask for the kit's fonts (#638: the voucher code page showed fallback fonts). Nothing outside is fetched here.
  let fonts = false;
  await context.route("**/*", (route) => {
    const origin = new URL(route.request().url()).origin;
    if (origin === "https://fonts.googleapis.com") fonts = true;
    return [api, portal].includes(origin) ? route.continue() : route.abort("blockedbyclient");
  });
  const page = await context.newPage();
  for (const [path, selector] of [
    ["/hotspot", "#hotspotLanding:not([hidden])"], ["/voucher-entry.html", ".voucher-entry"], ["/login", ".login-main"], ["/forgot-pin", ".login-main"],
    ["/claim.html", ".claim"], ["/pair", ".preq"], ["/pair-review.html", ".preview"],
    ["/voucher-connect.html#legacy=NC-SLIP-0002", "body[data-scan-state]"], ["/onboarding.html", "body.buy-phone"],
  ]) {
    fonts = false;
    await page.goto(portal + path);
    const column = page.locator(selector); await column.waitFor();
    assert.equal(fonts, true, path + " asks for Playfair Display and DM Sans");
    const box = await column.boundingBox();
    assert.ok(Math.abs(box.width - 390) < 1, `${path} width was ${box.width}`);
    assert.ok(Math.abs(box.x - 445) < 1, `${path} left edge was ${box.x}`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, path + " has no horizontal overflow");
  }
});

test("voucher and gift entry retain the code when optional browser storage is blocked", { timeout: 90000 }, async (t) => {
  const { api, portal, browser } = await fixture(t);
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  t.after(() => context.close());
  await context.addInitScript(() => Object.defineProperty(window, "sessionStorage", { get() { throw new DOMException("denied", "SecurityError"); } }));
  await context.route("**/*", (route) => [api, portal].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
  const page = await context.newPage();
  await page.goto(portal + "/voucher-entry.html?mac=AA%3ABB%3ACC%3ADD%3AEE%3A03&address=10.20.0.30");
  await page.getByLabel("Voucher code").fill("NC-SLIP-0001");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL(/\/login\?/);
  await page.waitForFunction(() => document.querySelector('#login [name="code"]').value === "NC-SLIP-0001");
  assert.equal(new URL(page.url()).hash, "", "the temporary code fragment is removed");
  assert.equal(new URL(page.url()).searchParams.get("mac"), "AA:BB:CC:DD:EE:03");
  await page.goto(portal + "/voucher-entry.html");
  await page.getByLabel("Voucher code").fill("NC-GIFT-0001");
  await page.getByRole("link", { name: /Someone bought this/ }).click();
  await page.waitForURL(/\/claim\.html/);
  assert.equal(await page.getByLabel("Code").inputValue(), "NC-GIFT-0001");
  assert.equal(new URL(page.url()).hash, "");
});

test("a saved gift does not start while another bundle is active", { timeout: 90000 }, async (t) => {
  const phone = "670009921", code = "NC-GIFT-0004";
  const { store, api, portal, browser } = await fixture(t, { hotspot: true, seed: (s) => {
    const at = new Date().toISOString();
    seedCatalogue(s, new Date());
    s.vouchers.push({ id: "gift-busy", planId: "unlimited-7d-2", code, status: "available", customerId: null,
      quotaBytes: null, usedBytes: 0, deviceLimit: 2, deviceSlots: 2, accessType: "personal_unlimited", startsOnFirstConnection: true,
      createdAt: at, reservation: newReservation(phone, { type: "admin", id: "owner" }, Date.parse(at)) });
  } });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  t.after(() => context.close());
  const cors = { "access-control-allow-origin": portal, "access-control-allow-credentials": "true" };
  let attempts = 0;
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (![api, portal].includes(url.origin)) return route.abort("blockedbyclient");
    if (url.origin === api && url.pathname === "/api/account/connectivity") return route.fulfill({ headers: cors, json: {
      version: 1, expiresAt: new Date(Date.now() + 45000).toISOString(), account: { state: "authenticated" }, network: { state: "confirmed" },
      subscription: { state: "active" }, router: { state: "reachable" }, hotspot: { state: "unauthenticated" },
    } });
    if (["/api/vouchers/redeem", "/api/account/device-management/connect"].includes(url.pathname)) attempts++;
    return route.continue();
  });
  const page = await context.newPage();
  await page.goto(`${portal}/claim.html?code=${code}&mac=AA%3ABB%3ACC%3ADD%3AEE%3A03&address=10.20.0.30`);
  await page.getByLabel("Your phone number").fill(phone);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("Your name").fill("Paul Tabi");
  await page.getByLabel("Create a PIN").fill("2468");
  await page.getByLabel("Repeat PIN").fill("2468");
  await page.getByRole("button", { name: "Create account and claim" }).click();
  await page.getByRole("heading", { name: "It's yours, Paul Tabi" }).waitFor();
  await store.transaction((s) => {
    const owner = s.vouchers.find((v) => v.id === "gift-busy").customerId;
    s.vouchers.push({ id: "existing-bundle", customerId: owner, planId: "unlimited-7d-2", code: "NC-BUSY-0002", status: "active",
      quotaBytes: null, usedBytes: 0, deviceLimit: 2, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 864e5).toISOString() });
  });
  await page.getByRole("button", { name: "Start now and connect" }).click();
  await page.getByRole("alert").filter({ hasText: "Your current bundle is still active" }).waitFor();
  assert.equal(attempts, 0);
  assert.equal((await store.snapshot()).vouchers.find((v) => v.id === "gift-busy").status, "available");
});
