import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { storeState } from "../../lib/device-store.mjs";

// Specifications typed as a bulleted list (#590; canvas: ProductDesktop,
// PhoneGuestProduct). The live AX1500 page showed "- Dimensions | …" and
// repeated "Specifications" as the label of every line without one. The table
// drops the bullet, gives a "Label: value" line its own row, and lists the
// other lines together in one "Specifications" row. The fixture has the shape
// of the AX1500 text quoted on #590 (its three quoted lines, then lines like
// the ones the issue elides). The store is served in English only (`lang` in
// store-app/app.js), so there is no French page to check. Local servers only,
// every other request aborted.

const listen = (server) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };
const none = { en: "", fr: "" };
const ax1500 = { en: ["- Wi-Fi 6, dual-band AX1500: up to 1,201 Mbps on 5 GHz and 300 Mbps on 2.4 GHz.", "- One Gigabit WAN port and one Gigabit LAN port.", "• USB-C power input, 5 V / 3 A.",
  "* Router, access point, range extender and hotspot modes.", "-  Works with a power bank.", "- Dimensions: 119 × 90.3 × 34 mm."].join("\n"), fr: "" };

test("specification lines lose their bullets, labelled lines are rows, the rest share one row", { timeout: 150000 }, async (t) => {
  const secret = "redesign-store-spec-lines", store = createStore({ persistent: false });
  await store.transaction((s) => {
    storeState(s);
    s.storeSettings = { ...s.storeSettings, open: true, pickup: "Bandja Street", contact: "670000000", warranty: none, returns: none };
    s.storeProducts.push({ id: "ax1500", version: 1, stock: 5, sku: "ND-TPLINK-AX1500", name: { en: "TP-Link AX1500 Travel Router", fr: "Routeur de voyage TP-Link AX1500" }, description: { en: "Travel router", fr: "Routeur de voyage" },
      specifications: ax1500, compatibility: none, contents: none, warranty: none, setup: none, images: [], price: 35000, cost: 1, status: "published", featured: false, categoryId: "" });
  });
  const apiPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`;
  const storeServer = await listen(createStaticServer("store", { apiUrl: api, env: { NODE_ENV: "test" } }));
  const shop = `http://127.0.0.1:${storeServer.address().port}`;
  const apiServer = createServer({ store, validateConfig: false, env: { NODE_ENV: "test", CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false",
    STORE_APP_URL: shop, PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", BOOTSTRAP_MODE: "false", BILLING_WORKER_ENABLED: "false",
    NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } });
  await new Promise((resolve) => apiServer.listen(apiPort, "127.0.0.1", resolve));
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(storeServer); });
  const open = async (viewport) => {
    const context = await browser.newContext({ viewport });
    await context.route("**/*", (route) => [api, shop].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(shop + "/#product/ax1500");
    await page.locator("#productTitle").waitFor();
    return { context, page, errors };
  };
  const rows = (page, scope) => page.locator(`${scope} .spec-table > div`).evaluateAll((nodes) => nodes.map((n) => [n.querySelector("dt").textContent, n.querySelector("dd").textContent]));
  const loose = "One Gigabit WAN port and one Gigabit LAN port.\nUSB-C power input, 5 V / 3 A.\nRouter, access point, range extender and hotspot modes.\nWorks with a power bank.";
  const expected = [["Wi-Fi 6, dual-band AX1500", "up to 1,201 Mbps on 5 GHz and 300 Mbps on 2.4 GHz."], ["Specifications", loose], ["Dimensions", "119 × 90.3 × 34 mm."], ["SKU", "ND-TPLINK-AX1500"]];

  // Desktop (1280 px): the table under the pickup note.
  const desktop = await open({ width: 1280, height: 1000 });
  assert.deepEqual(await rows(desktop.page, ".detail-info .wide"), expected);
  // The shared row shows a line each, inside the table's width.
  const shared = desktop.page.locator(".detail-info .wide .spec-table > .is-lines dd");
  assert.equal(await shared.count(), 1);
  const lineHeight = await shared.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight) || parseFloat(getComputedStyle(el).fontSize) * 1.5);
  assert.ok((await shared.evaluate((el) => el.getBoundingClientRect().height)) >= lineHeight * 4 - 2, "four lines, one under the other");
  assert.deepEqual(desktop.errors, []);
  await desktop.context.close();

  // Phone (390 px): the same rows inside "Specifications, box contents, warranty"; nothing runs past the page.
  const phone = await open({ width: 390, height: 844 });
  await phone.page.locator("details.specs > summary").click();
  assert.deepEqual(await rows(phone.page, "details.specs"), expected);
  assert.equal(await phone.page.evaluate(() => document.documentElement.scrollWidth), 390);
  for (const edge of await phone.page.locator("details.specs .spec-table > div").evaluateAll((nodes) => nodes.map((n) => Math.max(n.getBoundingClientRect().right, n.querySelector("dd").getBoundingClientRect().right))))
    assert.ok(edge <= 390, `a row ends at ${edge}px`);
  assert.deepEqual(phone.errors, []);
  await phone.context.close();
});
