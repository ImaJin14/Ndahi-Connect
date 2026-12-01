import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { hashSecret } from "../../lib/security.mjs";
import { seedCatalogue } from "../../lib/catalogue.mjs";

// Devices with a free slot and no Wi-Fi sign-in page to hand over to (#589):
// "Device name" and "Connect this device" were a bare input and button, shown
// in the browser's own font. They are the kit's field and primary button, in
// English and French. Local servers only, every other request aborted.

const listen = (server, port = 0) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };
const secret = "redesign-devices-connect-form";

test("the add-a-device form uses the kit's field and primary button, in English and French", { timeout: 150000 }, async (t) => {
  const store = createStore({ persistent: false }), now = Date.now(), at = new Date(now).toISOString();
  await store.transaction((s) => {
    seedCatalogue(s, new Date(now));
    s.customers.push({ id: "c-free", name: "Paul Ewane", phone: "670002245", email: "paul@example.test", createdAt: at });
    s.dashboardSessions.push({ id: "sess-free", customerId: "c-free", role: "customer", tokenHash: hashSecret("free", secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" });
    s.vouchers.push({ id: "v-free", code: "FREE-0001", customerId: "c-free", planId: "weekly", planName: "Weekly", planSnapshot: { id: "weekly", name: "Weekly", price: 1000 },
      status: "active", quotaBytes: 5 * 1024 ** 3, usedBytes: 0, deviceLimit: 2, validityHours: 168, createdAt: at, activatedAt: at, expiresAt: new Date(now + 3 * 86400_000).toISOString() });
  });
  const apiPort = await reservePort(), portalPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`, portal = `http://127.0.0.1:${portalPort}`;
  const apiServer = await listen(createServer({ store, validateConfig: false, env: { NODE_ENV: "test", CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false", CUSTOMER_APP_URL: portal,
    PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } }), apiPort);
  // No hotspotLoginUrl: the page itself offers Connect this device.
  const portalServer = await listen(createStaticServer("customer", { apiUrl: api, env: { NODE_ENV: "test", CUSTOMER_UI_DEFAULT: "v2" } }), portalPort);
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(portalServer); });

  for (const [lang, label, action, name] of [["en", "Device name", "Connect this device", "This device"], ["fr", "Nom de l'appareil", "Connecter cet appareil", "Cet appareil"]]) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await context.route("**/*", (route) => [api, portal].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    await context.addInitScript((value) => localStorage.setItem("ndahi-lang", value), lang);
    await context.addCookies([{ name: "ndahi_ui", value: "v2", url: portal, sameSite: "Lax" }, { name: "customer_session", value: "free", url: `${api}/api/account`, httpOnly: true, sameSite: "Lax" }]);
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(portal + "/dashboard#devices");
    const form = page.locator("#connectDevice");
    await form.waitFor({ state: "visible" });
    const field = form.getByLabel(label, { exact: true }), button = form.getByRole("button", { name: action, exact: true });
    assert.equal(await field.inputValue(), name, lang);
    const look = await form.evaluate((el) => {
      const probe = (cls, tag) => { const node = document.createElement(tag); node.className = cls; document.body.append(node); const s = getComputedStyle(node), value = { font: s.fontFamily, size: s.fontSize, background: s.backgroundColor, radius: s.borderRadius }; node.remove(); return value; };
      const style = (node) => { const s = getComputedStyle(node), r = node.getBoundingClientRect(); return { font: s.fontFamily, size: s.fontSize, background: s.backgroundColor, radius: s.borderRadius, height: Math.round(r.height), width: Math.round(r.width) }; };
      return { input: style(el.querySelector("input")), button: style(el.querySelector("button")), kitInput: probe("nd-input", "input"), kitButton: probe("nd-btn", "button"), form: Math.round(el.getBoundingClientRect().width) };
    });
    // The app's font, not the browser's.
    assert.match(look.input.font, /^"DM Sans"/);
    assert.match(look.button.font, /^"DM Sans"/);
    // The kit's input and primary button, full width.
    for (const key of ["font", "size", "background", "radius"]) { assert.equal(look.input[key], look.kitInput[key], `${lang} input ${key}`); assert.equal(look.button[key], look.kitButton[key], `${lang} button ${key}`); }
    assert.ok(look.input.height >= 44 && look.button.height >= 44, "44 px touch targets");
    assert.equal(look.input.width, look.form);
    assert.equal(look.button.width, look.form);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    // It still connects the device.
    if (lang === "en") {
      await field.fill("Paul's laptop");
      await button.click();
      await page.locator("#dashboardMessage .success").waitFor();
      assert.equal((await store.snapshot()).sessions[0]?.label, "Paul's laptop");
    }
    assert.deepEqual(errors, []);
    await context.close();
  }
});
