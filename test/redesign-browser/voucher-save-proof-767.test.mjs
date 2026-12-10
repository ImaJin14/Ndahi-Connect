import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { hashSecret } from "../../lib/security.mjs";
import { seedCatalogue } from "../../lib/catalogue.mjs";

// Save to my account from a second browser on the same device (#767; canvas:
// PhoneVoucher). The first browser (the Wi-Fi sign-in window) started the
// voucher with its code and closed before saving, so its key is gone. On the
// same phone, another browser types the same code: You're connected again, and
// Save to my account works with the code and the phone's Wi-Fi details as the
// proof. Another phone with that code is told the code didn't work. The router
// here answers from a script; what the site router does is the owner's on-site
// test. Local servers only; synthetic, locally administered addresses.

const listen = (server, port = 0) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };
const text = async (locator) => (await locator.evaluate((el) => el.innerText)).replace(/\s+/g, " ").trim();
const secret = "redesign-voucher-save-767", phone = "02:00:00:00:67:11", otherPhone = "02:00:00:00:67:12";
const wifi = (mac, address) => `?mac=${encodeURIComponent(mac)}&address=${address}`;

async function site(t) {
  const store = createStore({ persistent: false }), now = new Date(), admitted = [], prepared = new Set(), online = new Map();
  await store.transaction((s) => {
    seedCatalogue(s, now); s.catalogue.mode = "unlimited";
    s.networkSetup = { runtimeRouterEnabled: true, connections: { router: { mode: "live", revision: "router-1" } }, assistedConnections: { enabled: true, revision: "router-1" }, deviceApproval: { version: 1, revision: "router-1" } };
    s.customers.push({ id: "c-awa", name: "Awa", phone: "670003767", pinHash: "fixture", passkeys: [], createdAt: now.toISOString() });
    s.dashboardSessions.push({ id: "awa-session", customerId: "c-awa", tokenHash: hashSecret("awa", secret), csrfToken: "awa-csrf", expiresAt: "2099-01-01T00:00:00.000Z" });
    s.vouchers.push({ id: "v-slip", code: "NC-K7PM-42XQ", status: "available", customerId: null, usedBytes: 0, generatedByAdmin: true, resale: true, saleType: "sold", createdAt: now.toISOString(),
      planId: "unlimited-7d-1", quotaBytes: null, deviceLimit: 1, accessType: "personal_unlimited", deviceSlots: 1, faceValue: 2500 });
  });
  const router = {
    async readGuestDevice({ mac, address }) { return { mac, address, loginAddress: address, hostId: "*host-" + mac.slice(-2), server: "ndahi-hotspot", name: "Phone" }; },
    // The router lists each prepared bundle with the devices on it.
    async syncVoucher(v) { prepared.add(v.id); return { synchronized: true }; },
    async readUsage() { return [...prepared].map((voucherId) => ({ voucherId, usedBytes: 0, devices: online.get(voucherId) || [] })); },
    async connectWifiDevice(d) {
      admitted.push(d.mac);
      const device = { mac: d.mac, address: d.loginAddress, sessionId: "*s1", startedAt: now.toISOString(), name: "Phone", usedBytes: 0 };
      online.set(d.voucherId, [device]);
      return { confirmed: true, device };
    },
  };
  const apiPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`;
  const portalServer = await listen(createStaticServer("customer", { apiUrl: api, env: { NODE_ENV: "test", CUSTOMER_UI_DEFAULT: "v2" } })), portal = `http://127.0.0.1:${portalServer.address().port}`;
  const apiServer = createServer({ store, router, validateConfig: false, env: { NODE_ENV: "test", CUSTOMER_SESSION_SECRET: secret, ADMIN_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false",
    CUSTOMER_APP_URL: portal, PAYMENT_MODE: "mock", EMAIL_MODE: "mock", OMADA_MODE: "mock", BOOTSTRAP_MODE: "false", VOUCHER_CODE_CONNECT: "on",
    BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "true", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } });
  await new Promise((resolve) => apiServer.listen(apiPort, "127.0.0.1", resolve));
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(portalServer); });
  // Each context is a separate browser: its own storage, so its own key.
  const open = async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "en-US" });
    await context.route("**/*", (route) => [api, portal].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    return { context, page, errors };
  };
  // Type the code on the code page of a device on NDAHI Wi-Fi.
  const typeCode = async (page, mac, address) => {
    await page.goto(`${portal}/voucher-entry.html${wifi(mac, address)}`);
    await page.getByRole("button", { name: "Activate and connect" }).waitFor();
    await page.locator("#voucherCode").fill("k7pm 42xq");
    await page.getByRole("button", { name: "Activate and connect" }).click();
  };
  return { store, api, portal, open, typeCode, admitted };
}

test("a second browser on the same phone types the same code: connected again, and Save to my account keeps it", { timeout: 240000 }, async (t) => {
  const f = await site(t);
  // The sign-in window starts the voucher, then closes before Save to my account.
  const first = await f.open();
  await f.typeCode(first.page, phone, "10.20.0.71");
  await first.page.getByRole("heading", { name: "You're connected", level: 1 }).waitFor({ timeout: 60000 });
  assert.deepEqual(first.errors, []);
  await first.context.close();

  // Another phone with that code: the code page's wrong-code answer.
  const other = await f.open();
  await f.typeCode(other.page, otherPhone, "10.20.0.72");
  await other.page.locator("#voucherStatus").filter({ hasText: "That code didn’t work" }).waitFor();
  assert.equal(await other.page.locator("#voucherDone").isHidden(), true);
  await other.context.close();

  // The same phone, another browser: its own code, so You're connected as drawn.
  const second = await f.open();
  await f.typeCode(second.page, phone, "10.20.0.71");
  await second.page.getByRole("heading", { name: "You're connected", level: 1 }).waitFor({ timeout: 60000 });
  assert.equal(await text(second.page.locator("#voucherDoneLine")), "Voucher K7PM-42XQ is active: unlimited data for 7 days on 1 device.");
  assert.equal(await second.page.getByRole("link", { name: "Save to my account" }).getAttribute("href"), "/login?next=" + encodeURIComponent("/voucher-entry.html?save=1"));
  assert.deepEqual(f.admitted, [phone, phone], "only this phone was ever admitted");
  let s = await f.store.snapshot();
  assert.equal(s.customers.filter((c) => c.voucherHolder).length, 1, "still the one holder from the first browser");

  // Signed in (as sign-in leaves the browser), the save step uses the code typed on this phone.
  await second.context.addCookies([{ name: "customer_session", value: "awa", url: `${f.api}/api/account`, httpOnly: true, sameSite: "Lax" }]);
  await second.page.goto(`${f.portal}/voucher-entry.html?save=1`);
  await second.page.waitForURL(/\/dashboard/, { timeout: 30000 });
  s = await f.store.snapshot();
  assert.equal(s.vouchers.find((v) => v.id === "v-slip").customerId, "c-awa");
  assert.equal(s.customers.some((c) => c.voucherHolder), false);
  assert.equal(s.wifiDeviceGrants.find((g) => g.mac === phone).customerId, "c-awa");
  const saved = s.auditLogs.find((a) => a.action === "voucher.saved_to_account");
  assert.equal(saved.meta.proof, "device_code"); assert.equal(saved.meta.device, phone.slice(-5));
  assert.equal(s.rateLimitEvents.filter((e) => e.scope === "voucher_connect" && e.mac === phone).length, 0, "no wrong code counted against this phone");
  // Nothing left to save in this browser.
  await second.page.goto(`${f.portal}/voucher-entry.html?save=1`);
  await second.page.locator("#voucherStatus").filter({ hasText: "There is no voucher to save in this browser" }).waitFor();
  assert.deepEqual(second.errors, []);
  await second.context.close();
});
