import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { hashSecret } from "../../lib/security.mjs";
import { seedCatalogue } from "../../lib/catalogue.mjs";

const listen = (server, port = 0) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });

test("a saved gift with missing sold terms offers support on Home and Internet", { timeout: 90000 }, async (t) => {
  const secret = "mobile-gift-review", store = createStore({ persistent: false });
  await store.transaction((s) => {
    seedCatalogue(s, new Date()); s.catalogue.mode = "unlimited";
    s.customers.push({ id: "recipient", name: "Paul", phone: "670001201", status: "active", pinHash: "x" });
    s.dashboardSessions.push({ id: "session", customerId: "recipient", tokenHash: hashSecret("recipient", secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00Z" });
    s.payments.push({ id: "gift-payment", customerId: "giver", status: "paid", planId: "unlimited-7d-2", gift: { voucherId: "gift" },
      planSnapshot: { id: "different-plan", accessType: "personal_unlimited", validityHours: 168 }, amount: 4000, currency: "XAF" });
    s.vouchers.push({ id: "gift", paymentId: "gift-payment", giftedBy: "giver", customerId: "recipient", planId: "unlimited-7d-2", code: "NC-GIFT-1234",
      status: "available", accessType: "personal_unlimited", deviceSlots: 2, deviceLimit: 2, quotaBytes: null, usedBytes: 0 });
  });
  const socket = await listen(http.createServer()), port = socket.address().port;
  await close(socket);
  const api = `http://127.0.0.1:${port}`;
  const portalServer = await listen(createStaticServer("customer", { apiUrl: api, env: { NODE_ENV: "test" } }));
  const portal = `http://127.0.0.1:${portalServer.address().port}`;
  const apiServer = await listen(createServer({ store, validateConfig: false, env: { NODE_ENV: "test", CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret,
    SESSION_COOKIE_SECURE: "false", CUSTOMER_APP_URL: portal, NETWORK_QUEUE_ENABLED: "false", BILLING_WORKER_ENABLED: "false", LOG_LEVEL: "silent" } }), port);
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(portalServer); });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.route("**/*", (route) => [api, portal].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
  await context.addCookies([{ name: "customer_session", value: "recipient", url: `${api}/api/account`, httpOnly: true, sameSite: "Lax" }]);
  const page = await context.newPage(), errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${portal}/dashboard`);
  const home = page.locator(".home-bundle");
  await home.getByText("This saved bundle needs support review before it can start. Do not pay again.").waitFor();
  assert.match(await home.innerText(), /Unavailable/);
  assert.doesNotMatch(await home.innerText(), /7 days ready/);
  assert.equal(await home.getByRole("button", { name: "Connect this device" }).count(), 0);
  assert.equal(await home.getByRole("link", { name: "Help & support" }).getAttribute("href"), "/help.html");
  await page.goto(`${portal}/dashboard#internet`);
  const internet = page.locator("#managePlan");
  await internet.getByText("This saved bundle needs support review before it can start. Do not pay again.").waitFor();
  assert.doesNotMatch(await internet.innerText(), /7 days ready/);
  assert.equal(await internet.getByRole("button", { name: "Connect this device" }).count(), 0);
  assert.equal(await internet.getByRole("link", { name: "Help & support" }).getAttribute("href"), "/help.html");
  assert.deepEqual(errors, []);
  await context.close();
});
