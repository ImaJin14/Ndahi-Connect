import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createStaticServer } from "../../static-server.mjs";
import { seedCatalogue } from "../../lib/catalogue.mjs";
import { enqueueRouterCommand } from "../../lib/router-queue.mjs";
import { pairingFixture, guestMac } from "../helpers/wifi-pairing-fixture.mjs";

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });

test("an active gift can connect its owner's phone from Home or Internet", { timeout: 90000 }, async (t) => {
  const website = await listen(http.createServer()), portal = `http://127.0.0.1:${website.address().port}`;
  const f = await pairingFixture({ origin: portal, now: new Date(), liveClock: true, env: { NODE_ENV: "test", STORE_TARGETED_READS: "true" },
    router: { async syncVoucher() { return { confirmed: true }; } } });
  await f.store.transaction((s) => {
    seedCatalogue(s, f.now()); s.catalogue.mode = "unlimited";
    s.payments.push({ id: "gift-payment", customerId: "c1", planId: "unlimited-7d-2", status: "paid", confirmedAt: f.now().toISOString(),
      gift: { recipientPhone: "670050002", voucherId: "active-gift" }, amount: 4000, currency: "XAF" });
    s.vouchers.push({ id: "active-gift", customerId: "c2", giftedBy: "c1", paymentId: "gift-payment", code: "NC-GIFT-1234",
      planId: "unlimited-7d-2", status: "active", accessType: "personal_unlimited", startsOnFirstConnection: true,
      validityHours: 168, deviceSlots: 2, deviceLimit: 2, quotaBytes: null, usedBytes: 0,
      activatedAt: f.now().toISOString(), expiresAt: new Date(+f.now() + 168 * 36e5).toISOString(),
      routerSyncStatus: "pending", wifiDevicesAt: f.now().toISOString(), wifiDevices: [] });
    enqueueRouterCommand(s, { action: "sync_voucher", targetId: "active-gift" }, f.now);
  });
  const assets = createStaticServer("customer", { apiUrl: f.api, hotspotLoginUrl: "https://hotspot.example.test/login", env: { NODE_ENV: "test", CUSTOMER_UI_DEFAULT: "v2" } });
  website.on("request", (req, res) => assets.emit("request", req, res));
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await f.close(); await close(website); });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  t.after(() => context.close());
  let networkConfirmed = false;
  await context.route("**/*", (route) => {
    const req = route.request(), url = new URL(req.url());
    if (![portal, f.api].includes(url.origin)) return route.abort("blockedbyclient");
    if (url.origin === f.api && url.pathname === "/api/account/connectivity") return route.fulfill({
      headers: { "access-control-allow-origin": portal, "access-control-allow-credentials": "true" }, json: {
        version: 1, expiresAt: new Date(Date.now() + 45000).toISOString(), account: { state: "authenticated" },
        network: { state: networkConfirmed ? "confirmed" : "unavailable" }, subscription: { state: "active" },
        router: { state: "reachable" }, hotspot: { state: f.calls.length ? "authenticated" : "unauthenticated" },
      },
    });
    return route.continue(url.origin === f.api ? { headers: { ...req.headers(), "cf-connecting-ip": "203.0.113.10" } } : {});
  });
  await context.addCookies([{ name: "customer_session", value: "other", domain: "127.0.0.1", path: "/api/account", httpOnly: true, sameSite: "Lax" }]);
  const page = await context.newPage(), errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${portal}/dashboard?mac=${encodeURIComponent(guestMac)}&address=10.20.0.30#home`);
  const home = page.locator(".home-bundle");
  await home.getByText("Active", { exact: true }).waitFor();
  const connectHome = home.getByRole("button", { name: "Connect this device" });
  await connectHome.waitFor({ timeout: 5000 });
  await connectHome.click();
  await home.getByText("Join NDAHI Wi-Fi first", { exact: false }).waitFor();
  assert.equal(f.calls.length, 0, "an unconfirmed network does not connect the device");

  await page.goto(`${portal}/dashboard#internet`);
  const internet = page.locator("#managePlan");
  const connectInternet = internet.getByRole("button", { name: "Connect this device" });
  await connectInternet.waitFor();
  networkConfirmed = true;
  const pending = page.waitForResponse((response) => response.url().endsWith("/api/account/device-management/connect") && response.status() === 202);
  await connectInternet.click();
  await page.waitForURL(/\/hotspot\?/);
  assert.equal((await (await pending).json()).code, "HOTSPOT_PENDING");
  assert.equal(f.calls.length, 0, "router preparation is not an established device connection");
  await f.process("router:sync_voucher:active-gift");
  let queued;
  for (let attempt = 0; attempt < 100 && !queued; attempt++) {
    const s = await f.store.snapshot();
    queued = s.wifiPairingRequests.find((request) => request.customerId === "c2" && request.status === "connecting");
    if (!queued) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(queued, "the existing owner-verified connection path queues the device");
  await f.process(queued.commandId);
  await page.waitForURL(/\/dashboard(?:\?[^#]*)?#(?:home|devices)/, { timeout: 15000 });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].voucherId, "active-gift");
  assert.equal(f.calls[0].mac, guestMac);
  // The existing flow may offer to set this first phone as the main device.
  await page.goto(`${portal}/dashboard#home`);
  await page.locator(".home-bundle").getByText("Connected", { exact: true }).waitFor();
  assert.equal(await page.locator(".home-bundle").getByRole("button", { name: "Connect this device" }).isVisible(), false,
    "the retry action is hidden once the router confirms this phone");
  networkConfirmed = false;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.locator(".home-bundle").getByRole("button", { name: "Connect this device" }).waitFor();
  assert.equal(f.calls.length, 1, "losing network confirmation does not initiate another connection");
  assert.deepEqual(errors, []);
});
