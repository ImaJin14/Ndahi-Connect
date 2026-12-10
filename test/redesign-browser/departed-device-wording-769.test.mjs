import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { mkdir } from "node:fs/promises";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { hashSecret } from "../../lib/security.mjs";
import { seedCatalogue } from "../../lib/catalogue.mjs";
import { routerRevision } from "../../lib/device-identities.mjs";
import { pairingFixture, mainMac } from "../helpers/wifi-pairing-fixture.mjs";
import { lowContrastText } from "../../scripts/ui-checks.mjs";

// The slot wording follows WIFI_RELEASE_DEPARTED_DEVICES (#769; boards
// PhoneDevices, AdminDevices and AdminBundleEdit, `release` and `lang`). With
// the switch off the three lines keep today's wording, which is true then; with
// it on they say a slot frees a few minutes after the router disconnects a
// device. Each screen reads the switch from the response it already loads; a
// missing flag, or anything but true, keeps today's wording. English and
// French. Local servers only, synthetic data; the switch is per process, so
// one API runs at a time.

const listen = (server, port = 0) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const text = async (locator) => (await locator.evaluate((el) => el.innerText)).replace(/[\s  ]+/g, " ").trim();
const screenshots = process.env.DEPARTED_WORDING_SCREENSHOTS || "/tmp/ndahi-departed-wording";
// Design-fidelity captures only (never in CI): let the drawn fonts load.
const fonts = (u) => process.env.DEPARTED_WORDING_FONTS === "1" && ["fonts.googleapis.com", "fonts.gstatic.com"].includes(u.hostname);

const WORDING = {
  phone: {
    en: { off: "All slots are in use. A new device can't connect, even while one of yours is off. Replace a device to move its slot. Your bundle's end date never changes.",
      on: "All slots are in use. A new device can connect a few minutes after one of yours leaves NDAHI Wi-Fi. To connect it now, replace a device. Your bundle's end date never changes." },
    fr: { off: "Tous les emplacements sont utilisés. Un nouvel appareil ne peut pas se connecter, même si l’un des vôtres est éteint. Remplacez un appareil pour libérer son emplacement. La date de fin de votre forfait ne change jamais.",
      on: "Tous les emplacements sont utilisés. Un nouvel appareil peut se connecter quelques minutes après qu’un des vôtres a quitté le Wi-Fi NDAHI. Pour le connecter tout de suite, remplacez un appareil. La date de fin de votre forfait ne change jamais." },
  },
  devices: {
    en: { off: "All slots are in use. A new device is refused until one is replaced, even if a registered device goes offline.",
      on: "All slots are in use. A new device is refused until one is replaced or a device leaves the Wi-Fi. A device's slot frees a few minutes after the router disconnects it." },
    fr: { off: "Toutes les places sont prises. Un nouvel appareil est refusé jusqu'au remplacement d'un autre, même si un appareil enregistré est hors ligne.",
      on: "Toutes les places sont prises. Un nouvel appareil est refusé jusqu'au remplacement d'un autre ou au départ d'un appareil du Wi-Fi. La place d'un appareil se libère quelques minutes après que le routeur l'a déconnecté." },
  },
  edit: {
    en: { off: "Each slot is bound to one device's Wi-Fi address when it signs in. When all slots are used, new devices are refused, even if a registered one is offline.",
      on: "Each slot is bound to one device's Wi-Fi address when it signs in. When all slots are used, new devices are refused. A slot frees a few minutes after the router disconnects its device." },
    fr: { off: "Chaque emplacement est lié à l'adresse Wi-Fi d'un appareil lors de sa connexion. Quand tous les emplacements sont pris, les nouveaux appareils sont refusés, même si un appareil enregistré est hors ligne.",
      on: "Chaque emplacement est lié à l'adresse Wi-Fi d'un appareil lors de sa connexion. Quand tous les emplacements sont pris, les nouveaux appareils sont refusés. Un emplacement se libère quelques minutes après que le routeur a déconnecté son appareil." },
  },
};

// Rewrites one JSON response: `edit` gets the body and returns the one to send.
const rewrite = (context, matches, edit) => context.route((url) => matches(url), async (route) => {
  if (route.request().method() !== "GET") return route.fallback();
  const response = await route.fetch(), body = await response.json();
  return route.fulfill({ response, json: edit(body) });
});

async function launch(t) {
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(() => browser.close());
  await mkdir(screenshots, { recursive: true });
  return browser;
}

test("Device slots: the full-slots line follows the switch, in English and French, and falls back to today's wording", { timeout: 300000 }, async (t) => {
  const browser = await launch(t);
  for (const release of ["off", "on"]) {
    const website = await listen(http.createServer()), portal = `http://127.0.0.1:${website.address().port}`;
    const f = await pairingFixture({ origin: portal, now: new Date(), liveClock: true,
      env: { NETWORK_QUEUE_ENABLED: "false", ...(release === "on" ? { WIFI_RELEASE_DEPARTED_DEVICES: "true" } : {}) } });
    // The laptop's address is a fixed one, as drawn (no "Private address" line).
    const hoursAgo = (n) => new Date(Date.now() - n * 3600e3).toISOString(), laptopMac = "A4:BB:CC:DD:EE:02";
    await f.store.transaction((s) => {
      const v = s.vouchers.find((x) => x.id === "v1");
      Object.assign(v, { accessType: "personal_unlimited", deviceSlots: 2, deviceLimit: 2, quotaBytes: null, usedBytes: 0,
        customTerms: { name: "Personal Unlimited", validityHours: 168, accessType: "personal_unlimited", deviceLimit: 2 } });
      // As drawn: switch off, the laptop has been away 2 h and still holds slot 2;
      // switch on, a device away that long holds no slot, so both are online.
      if (release === "off") v.wifiDevices = v.wifiDevices.slice(0, 1); else v.wifiDevices[1].mac = laptopMac;
      // An email linked, so the screen is the drawn one (no account setup reminder).
      Object.assign(s.customers.find((c) => c.id === "c1"), { email: "slots@example.test", emailVerifiedAt: hoursAgo(48) });
      s.wifiDeviceGrants ??= [];
      s.wifiDeviceGrants.push({ id: "g1", customerId: "c1", voucherId: "v1", mac: mainMac, name: "Galaxy A14", status: "approved", routerRevision: routerRevision(s), approvedAt: hoursAgo(24) },
        { id: "g2", customerId: "c1", voucherId: "v1", mac: laptopMac, name: "HP laptop", status: "approved", routerRevision: routerRevision(s), approvedAt: hoursAgo(20), lastSeenAt: hoursAgo(2) });
    });
    const assets = createStaticServer("customer", { apiUrl: f.api, hotspotLoginUrl: "https://connect.slots.test/login", env: { NODE_ENV: "test", CUSTOMER_UI_DEFAULT: "v2" } });
    website.on("request", (req, res) => assets.emit("request", req, res));
    const open = async ({ lang = "en", flag } = {}) => {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      await context.route("**/*", (route) => {
        const u = new URL(route.request().url());
        if (fonts(u)) return route.continue();
        if (![portal, f.api].includes(u.origin)) return route.abort("blockedbyclient");
        return route.continue(u.origin === f.api ? { headers: { ...route.request().headers(), "cf-connecting-ip": "203.0.113.10" } } : {});
      });
      // The flag missing or not exactly true (the failure path).
      if (flag) await rewrite(context, (u) => u.origin === f.api && u.pathname === "/api/account/device-management", (body) => {
        if (body.slots) { if (flag === "missing") delete body.slots.releaseDeparted; else body.slots.releaseDeparted = flag; }
        return body;
      });
      await context.addCookies([{ name: "customer_session", value: "secondary", domain: "127.0.0.1", path: "/api/account", httpOnly: true, sameSite: "Lax" }]);
      if (lang === "fr") await context.addInitScript(() => { try { localStorage.setItem("ndahi-lang", "fr"); } catch (_) {} });
      const page = await context.newPage(), errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(portal + "/dashboard#devices");
      await page.locator(".portal-slots__full").waitFor();
      return { page, context, errors };
    };
    try {
      for (const lang of ["en", "fr"]) {
        const { page, context, errors } = await open({ lang });
        assert.equal(await page.evaluate(() => document.documentElement.lang), lang);
        assert.equal(await text(page.locator(".portal-slots__full")), WORDING.phone[lang][release], `${release}, ${lang}`);
        assert.equal(await page.locator(".portal-slot").count(), 2);
        assert.match(await text(page.locator(".portal-slot").nth(1)), release === "on" ? /^(SLOT|EMPLACEMENT) 2 HP laptop (Online now|En ligne) / : /^(SLOT|EMPLACEMENT) 2 HP laptop (Offline · last seen 2 h ago|Hors ligne · vu il y a 2 h) /);
        assert.deepEqual(await lowContrastText(page), []);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await page.screenshot({ path: `${screenshots}/phone-devices-release-${release}-${lang}.png` });
        assert.deepEqual(errors, []);
        await context.close();
      }
      if (release === "on") {
        // Switch on, but the flag is missing, or not the boolean true: today's wording.
        for (const flag of ["missing", "true-string"]) {
          const { page, context, errors } = await open({ flag: flag === "missing" ? "missing" : "true" });
          assert.equal(await text(page.locator(".portal-slots__full")), WORDING.phone.en.off, flag);
          assert.deepEqual(errors, []);
          await context.close();
        }
      }
    } finally { await f.close(); await close(website); }
  }
});

test("Live devices and Edit bundle: the slot lines follow the switch, in English and French, and fall back to today's wording", { timeout: 300000 }, async (t) => {
  const browser = await launch(t);
  const now = new Date("2026-11-25T16:30:00Z"), at = (hm, date = "2026-11-25") => new Date(`${date}T${hm}:00+01:00`).toISOString();
  for (const release of ["off", "on"]) {
    const secret = "redesign-departed-wording", store = createStore({ persistent: false });
    await store.transaction((s) => {
      s.networkSetup = { runtimeRouterEnabled: true };
      s.adminUsers.push({ id: "u-owner", username: "owner", displayName: "Owner", role: "owner", active: true, passkeys: [] });
      s.adminSessions.push({ userId: "u-owner", role: "owner", tokenHash: hashSecret("owner-token", secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" });
      s.customers.push({ id: "c-amina", name: "Amina N.", phone: "670001245", status: "active", createdAt: "2026-10-01T08:00:00Z" });
      seedCatalogue(s, new Date("2026-11-20T00:00:00Z"));
      const device = (name, mac, hm, used, n) => ({ name, mac, address: `10.20.0.${n}`, uptime: "1h", usedBytes: used, sessionId: `*${n}`, startedAt: at(hm), day: "2026-11-25", dayStartBytes: 0 });
      const macs = ["A2:44:7E:8B:03:D1", "B6:10:2C:19:C7:5E", "C8:3A:6F:4F:A2:10", "D2:5B:91:E2:71:9A"];
      s.vouchers.push({ id: "va", customerId: "c-amina", code: "NC-va", status: "active", activatedAt: at("06:00"), quotaBytes: null, usedBytes: 0, wifiDevicesAt: new Date(+now - 20000).toISOString(),
        accessType: "personal_unlimited", deviceSlots: 4, deviceLimit: 4, validityHours: 168, expiresAt: at("12:00", "2026-11-27"),
        wifiDevices: [device("Android phone", macs[0], "08:12", 420e6, 11), device("HP laptop", macs[1], "09:40", 1.1e9, 12), device("Samsung tablet", macs[2], "10:05", 650e6, 13), device("Smart TV", macs[3], "10:30", 2.8e9, 14)] });
      s.wifiDeviceGrants = macs.map((mac, i) => ({ id: `g${i + 1}`, customerId: "c-amina", voucherId: "va", mac, status: "approved", routerRevision: "", createdAt: at("06:00") }));
    });
    const apiPort = await (async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; })(), api = `http://127.0.0.1:${apiPort}`;
    const adminServer = await listen(createStaticServer("admin", { apiUrl: api, env: { NODE_ENV: "test", ADMIN_UI_DEFAULT: "v2" } }));
    const admin = `http://127.0.0.1:${adminServer.address().port}`;
    const apiServer = createServer({ store, now: () => now, validateConfig: false, env: { NODE_ENV: "test", ADMIN_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false",
      ADMIN_APP_URL: admin, ALLOWED_ADMIN_ORIGINS: admin, PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock",
      BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent", ...(release === "on" ? { WIFI_RELEASE_DEPARTED_DEVICES: "true" } : {}) } });
    await listen(apiServer, apiPort);
    const open = async (hash, { lang = "en", strip } = {}) => {
      const context = await browser.newContext({ viewport: { width: 1280, height: 1110 }, timezoneId: "Africa/Douala" });
      await context.route("**/*", (route) => { const u = new URL(route.request().url()); return [api, admin].includes(u.origin) || fonts(u) ? route.continue() : route.abort("blockedbyclient"); });
      // The failure path: `strip()` says when the flag is left out of a response.
      if (strip) await rewrite(context, (u) => u.origin === api && ["/api/admin/wifi-devices", "/api/admin/catalogue"].includes(u.pathname), (body) => { if (strip()) delete body.releaseDeparted; return body; });
      await context.addCookies([{ name: "admin_session", value: "owner-token", url: `${api}/api/admin`, httpOnly: true, sameSite: "Lax" }]);
      await context.clock.setFixedTime(now);
      if (lang === "fr") await context.addInitScript(() => {
        const set = () => { if (document.documentElement && document.documentElement.lang !== "fr") document.documentElement.lang = "fr"; };
        new MutationObserver(set).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["lang"] });
        set();
      });
      const page = await context.newPage(), errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => { if (message.type() === "error" && !/ERR_BLOCKED_BY_CLIENT/.test(message.text())) errors.push(message.text()); });
      await page.goto(`${admin}/dashboard#${hash}`);
      return { page, context, errors };
    };
    const popUp = async (page) => {
      await page.locator("#liveDeviceRows .admin-devices__view").first().waitFor();
      await page.locator("#liveDeviceRows .admin-devices__view").first().click();
      await page.locator("#liveDeviceDialog[open] .admin-devices__full").waitFor();
      return page.locator("#liveDeviceDialog .admin-devices__full");
    };
    const slotsHint = async (page) => {
      await page.locator("#editSlotsLabel").waitFor();
      return page.locator("#editSlotsLabel").locator("xpath=..").locator("> .admin-edit__hint");
    };
    try {
      for (const lang of ["en", "fr"]) {
        // Live devices: Amina's 4 of 4 slots, in the pop-up.
        let { page, context, errors } = await open("devices", { lang });
        assert.equal(await text(await popUp(page)), WORDING.devices[lang][release], `pop-up, ${release}, ${lang}`);
        assert.deepEqual(await lowContrastText(page), []);
        await page.mouse.move(0, 0);
        await page.screenshot({ path: `${screenshots}/admin-devices-release-${release}-${lang}.png`, fullPage: true });
        assert.deepEqual(errors, []);
        await context.close();
        // Edit bundle: the hint under Registered device slots.
        ({ page, context, errors } = await open("bundle/unlimited-7d-2", { lang }));
        assert.equal(await text(await slotsHint(page)), WORDING.edit[lang][release], `slots hint, ${release}, ${lang}`);
        assert.deepEqual(await lowContrastText(page), []);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await page.screenshot({ path: `${screenshots}/admin-bundle-edit-release-${release}-${lang}.png`, fullPage: true });
        assert.deepEqual(errors, []);
        await context.close();
      }
      if (release === "on") {
        // Saving keeps the wording: the save's reply carries the flag too.
        let { page, context, errors } = await open("bundle/unlimited-7d-2");
        await Promise.all([page.waitForResponse((r) => r.url().endsWith("/api/admin/catalogue/update") && r.request().method() === "POST"),
          page.getByRole("button", { name: "Save bundle", exact: true }).click()]);
        await page.locator(".admin-edit__saved").filter({ hasText: /\S/ }).waitFor();
        assert.equal(await text(await slotsHint(page)), WORDING.edit.en.on, "after a save");
        assert.deepEqual(errors, []);
        await context.close();

        // The failure path: a response without the flag shows today's wording.
        ({ page, context, errors } = await open("bundle/unlimited-7d-2", { strip: () => true }));
        assert.equal(await text(await slotsHint(page)), WORDING.edit.en.off, "catalogue without the flag");
        await context.close();
        // Live devices follows each reading (every 5 seconds): the flag on, then a reading without it.
        let stripped = false;
        ({ page, context, errors } = await open("devices", { strip: () => stripped }));
        const line = await popUp(page);
        assert.equal(await text(line), WORDING.devices.en.on);
        stripped = true;
        await page.waitForFunction((expected) => document.querySelector("#liveDeviceDialog .admin-devices__full")?.innerText.replace(/\s+/g, " ").trim() === expected, WORDING.devices.en.off, { timeout: 20000 });
        assert.deepEqual(errors, []);
        await context.close();
      }
    } finally { await close(apiServer); await close(adminServer); }
  }
});
