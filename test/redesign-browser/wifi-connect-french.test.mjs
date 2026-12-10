import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { mkdir } from "node:fs/promises";
import { createStaticServer } from "../../static-server.mjs";
import { lowContrastText } from "../../scripts/ui-checks.mjs";

// The Wi-Fi page (/hotspot) and Use a bundle from another phone (/pair) in
// French (#760; canvas: PhoneHotspot, PhoneWifiConnected, PhonePairRequest).
// Their status lines, errors, buttons and labels come from
// shared-app/i18n/wifi-connect.js; English stays word for word. Every API and
// router answer is set by the test; nothing else is contacted.

const API = "http://api.wifi-fr.test", LOGIN = "https://connect.wifi-fr.test/login";
const HINT = "mac=AA%3ABB%3ACC%3ADD%3AEE%3A03&address=10.20.0.30";
// The request's browser key is made at run time (32 hex characters), as the page makes its own.
const REQUEST_ID = "6f1c2a4e-8b7d-4c3a-9e21-5d0f7a3b9c10", KEY = Array.from({ length: 32 }, (_, i) => (i % 16).toString(16)).join("");
const words = (value) => String(value).replace(/\s+/g, " ").trim();
const text = async (locator) => words(await locator.evaluate((el) => el.innerText));
const shots = process.env.WIFI_FR_SCREENSHOTS || "/tmp/ndahi-wifi-connect-french";
const connectivity = () => ({ version: 1, expiresAt: new Date(Date.now() + 45000).toISOString(), account: { state: "authenticated" },
  network: { state: "confirmed" }, subscription: { state: "active" }, router: { state: "reachable" }, hotspot: { state: "unauthenticated" } });

test("the Wi-Fi page and the pair page say their connection messages in French", { timeout: 240000 }, async (t) => {
  const site = createStaticServer("customer", { apiUrl: API, hotspotLoginUrl: LOGIN, env: { NODE_ENV: "test", CUSTOMER_UI_DEFAULT: "v2" } });
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  const portal = `http://127.0.0.1:${site.address().port}`;
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await new Promise((resolve) => { site.close(resolve); site.closeAllConnections(); }); });
  await mkdir(shots, { recursive: true });

  // One page with the API's answers from `answer(path)`; French unless said otherwise.
  const open = async (path, answer, { lang = "fr" } = {}) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: lang === "fr" ? "fr-FR" : "en-GB" });
    if (lang === "fr") await context.addInitScript(() => {
      try { localStorage.setItem("ndahi-lang", "fr"); } catch { /* not this origin */ }
      const set = () => { if (document.documentElement && document.documentElement.lang !== "fr") document.documentElement.lang = "fr"; };
      new MutationObserver(set).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["lang"] }); set();
    });
    const calls = [];
    await context.route("**/*", async (route) => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin === portal) return route.continue();
      if (process.env.WIFI_FR_FONTS && /^https:\/\/fonts\.(googleapis|gstatic)\.com$/.test(url.origin)) return route.continue();
      // The router's sign-in answers 204: the page stays, as when a captive window doesn't move on.
      if (url.origin + url.pathname === LOGIN) return route.fulfill({ status: 204 });
      if (url.origin !== API) return route.abort("blockedbyclient");
      const headers = { "access-control-allow-origin": portal, "access-control-allow-credentials": "true", "access-control-allow-headers": "content-type, x-csrf-token", "access-control-allow-methods": "GET, POST, OPTIONS" };
      if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
      calls.push(url.pathname);
      const reply = (await answer(url.pathname)) || {};
      return route.fulfill({ status: reply.status || 200, headers, contentType: "application/json", body: JSON.stringify(reply.body || {}) });
    });
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(portal + path);
    return { context, page, errors, calls };
  };
  const done = async ({ context, page, errors }, name) => {
    await page.evaluate(() => { document.activeElement?.blur(); scrollTo(0, 0); });
    assert.deepEqual(await lowContrastText(page), [], `${name}: readable text`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${name}: no sideways scroll`);
    await page.screenshot({ path: `${shots}/${name}.png` });
    assert.deepEqual(errors, [], `${name}: no script errors`);
    await context.close();
  };

  // The Wi-Fi page connecting this device: the router never confirms it.
  const connecting = () => {
    let checks = 0;
    return (path) => {
    if (path === "/api/store/catalogue") return { body: {} };
    if (path === "/api/account/connectivity") return { body: connectivity() };
    if (path === "/api/purchase/access") return { body: { allowed: true } };
    if (path === "/api/wifi/pairing/config") return { body: { enabled: true, approvalRequired: true } };
    if (path === "/api/account/dashboard") return { body: { csrfToken: "csrf-fixture", customer: { passkeys: 0 } } };
    if (path === "/api/account/device-management/connect") return { body: { request: { id: REQUEST_ID, status: "connecting" } } };
    if (path === "/api/wifi/pairing/status") return { body: { request: { id: REQUEST_ID, status: ++checks > 1 ? "failed" : "connecting" } } };
    return null;
    };
  };
  for (const lang of ["en", "fr"]) {
    const run = await open(`/hotspot?${HINT}`, connecting(), { lang }), { page } = run;
    const fr = lang === "fr";
    await page.locator("#message").filter({ hasText: fr ? "Connexion… En attente de la confirmation du routeur pour cet appareil." : "Connecting… Waiting for the router to confirm this device." }).waitFor();
    assert.equal(await text(page.locator("#connect")), fr ? "Connexion…" : "Connecting…", "the button says it is connecting");
    const card = page.locator("#message .error-card");
    await card.waitFor();
    assert.equal(await text(card.locator("p")), fr ? "La connexion n’est pas confirmée. Réessayez pour vérifier la demande en cours." : "Connection is not confirmed. Try again to check the existing request.");
    assert.equal(await text(card.getByRole("button")), fr ? "Réessayer la connexion" : "Try connecting again");
    assert.equal(await text(page.locator("#wifiConnect > .eyebrow")), fr ? "VOTRE CONNEXION" : "YOUR CONNECTION");
    assert.equal(await text(page.getByRole("heading", { level: 1 })), fr ? "Connectez-vous au Wi-Fi." : "Connect to Wi-Fi.");
    assert.equal(await text(page.locator(".wifi-finish__lede")), fr ? "Restez connecté au réseau Wi-Fi NDAHI pendant que nous activons l’accès Internet." : "Stay connected to the NDAHI Wi-Fi network while we activate internet access.");
    assert.equal(await text(page.locator("#connect")), fr ? "Se connecter au Wi-Fi" : "Connect to Wi-Fi");
    assert.equal(await text(page.locator("#finishLater")), fr ? "Retour à votre compte" : "Back to your account");
    await done(run, `hotspot-not-confirmed-${lang}`);
  }

  // The main device must approve, or the account owner proves it's theirs.
  const refused = (code, extra = {}) => { const rest = connecting(); return (path) => path === "/api/account/device-management/connect" ? { status: 409, body: { code, error: "Server words stay as sent.", ...extra } } : rest(path); };
  let run = await open(`/hotspot?${HINT}`, refused("DEVICE_APPROVAL_REQUIRED"));
  await run.page.locator("#recoverWifiOwner").waitFor();
  assert.equal(await text(run.page.locator("#message")), "Cet appareil doit être approuvé par votre appareil principal. Demander l’accès");
  assert.equal(await run.page.locator("#message a").getAttribute("href"), "/pair?mac=AA%3ABB%3ACC%3ADD%3AEE%3A03&address=10.20.0.30");
  await run.page.locator("#recoverWifiOwner > summary").click();
  assert.equal(await text(run.page.locator("#recoverWifiOwner > summary")), "Appareil principal perdu ?");
  assert.equal(await text(run.page.locator("#recoverWifiOwner > p")), "Confirmez que le compte vous appartient pour connecter un appareil de remplacement. Le navigateur précédent perd alors le contrôle des approbations et ses codes non utilisés.");
  assert.equal(await run.page.getByLabel("PIN du compte").count(), 1);
  assert.equal(await text(run.page.locator('#recoverWifiOwner [type="submit"]')), "Vérifier le PIN et récupérer");
  assert.equal(await text(run.page.locator("#recoverWifiOwner [data-recover-passkey]")), "Récupérer avec une clé d’accès");
  await done(run, "hotspot-approval-fr");

  run = await open(`/hotspot?${HINT}`, refused("SINGLE_DEVICE_SLOT_OCCUPIED", { replacement: { name: "Galaxy A14", mac: "AA:BB:CC:DD:EE:02", sessionId: "*2", startedAt: new Date().toISOString() } }));
  await run.page.locator("#recoverWifiOwner[open]").waitFor();
  assert.equal(await text(run.page.locator("#message")), "Confirmez que le compte vous appartient pour connecter cet appareil.");
  assert.equal(await text(run.page.locator("#recoverWifiOwner > summary")), "Vérifier cet appareil");
  assert.equal(await text(run.page.locator("#recoverWifiOwner > p")), "Actuellement connecté : Galaxy A14 · se terminant par EE:02. Confirmez que le compte vous appartient pour le déconnecter et connecter cet appareil. Vos données payées et votre date d’expiration ne changent pas.");
  assert.equal(await text(run.page.locator('#recoverWifiOwner [type="submit"]')), "Passer la connexion sur cet appareil");
  await done(run, "hotspot-switch-fr");

  // The router refused the sign-in and every slot is in use; a disconnect is asked for.
  const devices = [1, 2].map((n) => ({ mac: `AA:BB:CC:DD:EE:0${n}`, address: `10.20.0.3${n}`, uptime: `${n}m`, usedBytes: n * 1e6, sessionId: `*${n}`, startedAt: new Date(Date.now() - n * 60000).toISOString() }));
  const rest = connecting();
  run = await open("/hotspot?router-error=1", (path) => {
    if (path === "/api/account/wifi-devices") return { body: { deviceLimit: 2, devices, syncedAt: new Date().toISOString(), csrfToken: "csrf-fixture", disconnects: [] } };
    if (path === "/api/account/wifi-devices/disconnect") {
      const operation = { id: "op-1", mac: devices[0].mac, status: "disconnecting", message: "Waiting for the router to confirm disconnection…" };
      return { status: 202, body: { operation, deviceLimit: 2, devices: devices.map((d, i) => i ? d : { ...d, disconnect: operation }), syncedAt: new Date().toISOString(), disconnects: [operation] } };
    }
    return rest(path);
  });
  await run.page.locator("#message").filter({ hasText: "Les 2 emplacements" }).waitFor();
  assert.equal(await text(run.page.locator("#message")), "Les 2 emplacements d’appareils de votre forfait sont occupés. Déconnectez un appareil ci-dessous, puis touchez Se connecter au Wi-Fi après la confirmation.");
  assert.equal(await text(run.page.locator("#connect")), "Se connecter au Wi-Fi", "the message names the button as it reads");
  await run.page.locator(`#wifiDevices button[data-wifi-device="${devices[0].mac}"]`).click();
  await run.page.locator("#message").filter({ hasText: "Déconnexion demandée" }).waitFor();
  assert.equal(await text(run.page.locator("#message")), "Déconnexion demandée. Attendez la confirmation avant de connecter un autre appareil.");
  await done(run, "hotspot-slots-full-fr");

  run = await open("/hotspot?router-error=1", (path) => path === "/api/account/wifi-devices" ? { body: { deviceLimit: 2, devices: devices.slice(0, 1), csrfToken: "csrf-fixture", disconnects: [] } } : rest(path));
  await run.page.locator("#message").filter({ hasText: "n’a pas été acceptée" }).waitFor();
  await run.page.waitForLoadState("networkidle");
  assert.equal(await text(run.page.locator("#message")), "La connexion au Wi-Fi n’a pas été acceptée. Restez sur le Wi-Fi NDAHI et réessayez. Si le problème continue, contactez le support.");
  await done(run, "hotspot-router-refused-fr");

  // Use a bundle from another phone: assisted connection switched off.
  run = await open(`/pair?${HINT}`, (path) => path === "/api/wifi/pairing/config" ? { body: { enabled: false, approvalRequired: false } } : null);
  await run.page.locator("#pairingMessage").filter({ hasText: "indisponible" }).waitFor();
  assert.equal(await text(run.page.locator("#pairingMessage")), "La connexion assistée est indisponible pour le moment. Ouvrez la connexion Wi-Fi pour voir les options de connexion disponibles.");
  await done(run, "pair-off-fr");

  // A request waiting for the main device; checking again finds it gone (the error path).
  const pending = (extra = {}) => ({ id: REQUEST_ID, status: "pending", protocol: 3, name: "Galaxy A14", serverTime: new Date().toISOString(), expiresAt: new Date(Date.now() + 300000).toISOString(), ...extra });
  let gone = false;
  run = await open(`/pair?${HINT}`, (path) => {
    if (path === "/api/wifi/pairing/config") return { body: { enabled: true, approvalRequired: true } };
    if (path === "/api/account/dashboard") return { status: 401, body: {} };
    if (path === "/api/wifi/pairing/request") return { body: { request: pending() } };
    if (path === "/api/wifi/pairing/status") return gone ? { status: 404, body: { error: "Server words stay as sent." } } : { body: { request: pending() } };
    return null;
  });
  await run.page.locator("#pairingRequest:not([hidden])").waitFor();
  await run.page.locator("#pairingCodeInput").fill("482913");
  await run.page.getByRole("button", { name: "Envoyer la demande" }).click();
  await run.page.locator("#pairingStatus").filter({ hasText: "Galaxy A14" }).waitFor();
  assert.equal(await text(run.page.locator("#pairingStatus")), "Galaxy A14 attend que l’appareil principal approuve l’accès.");
  assert.match(await run.page.locator("#pairingExpiry").textContent(), /^La demande expire dans [45]:\d\d\.$/);
  assert.equal(await run.page.locator("#pairingProgress").getAttribute("aria-label"), "Demande de connexion");
  gone = true;
  await run.page.getByRole("button", { name: "Vérifier à nouveau" }).click();
  await run.page.locator("#pairingStatus").filter({ hasText: "Cette demande" }).waitFor();
  assert.equal(await text(run.page.locator("#pairingStatus")), "Cette demande n’est plus disponible. Redemandez l’accès.");
  await run.page.locator("#pairingMessage .error-card").waitFor();
  assert.equal(await text(run.page.getByRole("button", { name: "Redemander l’accès" })), "Redemander l’accès");
  await done(run, "pair-gone-fr");

  // The drawn waiting screen: its reference and QR are described in French.
  const qr = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  run = await open(`/pair?${HINT}#key=${KEY}&request=${REQUEST_ID}`, (path) => path === "/api/wifi/pairing/status"
    ? { body: { request: pending({ status: "awaiting_confirmation", comparisonCode: "482913", qrDataUrl: qr, reviewUrl: "https://portal.test/pair-review" }) } } : null);
  await run.page.locator("#pairingReference:not([hidden])").waitFor();
  assert.match(await run.page.locator("#pairingReferenceCode").textContent(), /^PR-[2-9A-HJKMNP-Z]{3}$/);
  assert.equal(await run.page.locator("#pairingReferenceCode").getAttribute("aria-label"), "Code de la demande à comparer");
  assert.equal(await run.page.locator("#pairingQr").getAttribute("alt"), "Scannez avec votre appareil principal pour examiner cette demande d’accès Wi-Fi");
  assert.equal(await text(run.page.locator("#pairingWaitTitle")), "En attente d’approbation");
  await done(run, "pair-waiting-fr");

  // An older request that needs the approval code, then cancelled.
  run = await open(`/pair?${HINT}#key=${KEY}&request=${REQUEST_ID}`, (path) => {
    if (path === "/api/wifi/pairing/status") return { body: { request: pending({ status: "awaiting_code", protocol: 2 }) } };
    if (path === "/api/wifi/pairing/cancel") return { body: { request: { id: REQUEST_ID, status: "cancelled" } } };
    return null;
  });
  await run.page.locator("#pairingRedeem:not([hidden])").waitFor();
  assert.equal(await text(run.page.locator("#pairingStatus")), "Approuvé par votre appareil principal. Demandez à son titulaire le code à six chiffres et saisissez-le ci-dessous.");
  assert.equal(await run.page.getByLabel("Code d’approbation de votre appareil principal").count(), 1);
  assert.equal(await text(run.page.locator("#pairingRedeem button")), "Saisir le code et se connecter");
  await run.page.getByRole("button", { name: "Annuler la demande" }).click();
  await run.page.locator("#pairingStatus").filter({ hasText: "annulée" }).waitFor();
  assert.equal(await text(run.page.locator("#pairingStatus")), "Demande annulée. Redemandez l’accès.");
  await done(run, "pair-cancelled-fr");

  // Approved: the window stays open, so Done and its note show.
  run = await open(`/pair?${HINT}#key=${KEY}&request=${REQUEST_ID}`, (path) => path === "/api/wifi/pairing/status"
    ? { body: { request: { id: REQUEST_ID, status: "connected", completionReady: true, protocol: 3, sharedWith: { owner: "Amina", plan: "Personal Unlimited" } } } } : null);
  await run.page.locator("#pairingCompletion:not([hidden])").waitFor({ timeout: 10000 });
  assert.equal(await text(run.page.locator("#pairingApprovedTitle")), "Approuvé — vous êtes en ligne");
  assert.equal(await run.page.locator("#pairingCompletion").getAttribute("aria-label"), "Terminer la connexion Wi-Fi");
  assert.equal(await text(run.page.locator("#pairDoneText")), "Votre appareil peut fermer automatiquement cette fenêtre de connexion Wi-Fi. Si elle reste ouverte, touchez Terminé ci-dessous pour finir la connexion, ou utilisez OK ou Fermer en haut de cette fenêtre. Gardez le Wi-Fi NDAHI sélectionné.");
  assert.equal(await text(run.page.locator("#pairingDone")), "Terminé");
  await done(run, "pair-approved-fr");

  // English, word for word, on the same states.
  run = await open(`/pair?${HINT}#key=${KEY}&request=${REQUEST_ID}`, (path) => {
    if (path === "/api/wifi/pairing/status") return { body: { request: pending({ status: "awaiting_code", protocol: 2 }) } };
    if (path === "/api/wifi/pairing/cancel") return { body: { request: { id: REQUEST_ID, status: "declined" } } };
    return null;
  }, { lang: "en" });
  await run.page.locator("#pairingRedeem:not([hidden])").waitFor();
  assert.equal(await text(run.page.locator("#pairingStatus")), "Approved by your main device. Ask its owner for the six-digit code and enter it below.");
  assert.equal(await run.page.getByLabel("Approval code from your main device").count(), 1);
  assert.equal(await text(run.page.locator("#pairingRedeem button")), "Enter code and connect");
  assert.equal(await text(run.page.locator("#pairingDone")), "Done");
  assert.equal(await run.page.locator("#pairingQr").getAttribute("alt"), "Scan on your main device to review this Wi-Fi access request");
  await run.page.getByRole("button", { name: "Cancel request" }).click();
  await run.page.locator("#pairingStatus").filter({ hasText: "declined" }).waitFor();
  assert.equal(await text(run.page.locator("#pairingStatus")), "Request declined. Request access again.");
  await done(run, "pair-declined-en");
});
