import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { hashSecret } from "../../lib/security.mjs";
import { lowContrastText } from "../../scripts/ui-checks.mjs";

// The Wi-Fi start page waits on a neutral check (#759; canvas PhoneHotspot,
// state checking). It used to draw the "Connect to Wi-Fi" card, then swap it
// for the choices or a redirect once /api/account/connectivity answered, so a
// slow check flashed one screen into another. Now it shows "Checking your
// connection…" until the answer decides, then exactly one screen: the
// choices, the connect card, or nothing during a redirect. Every painted frame
// is recorded, so a screen that shows and is then replaced fails the test.
// Local servers only; every other request is aborted.

const listen = (server, port = 0) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };
const words = (value) => String(value).replace(/[\s  ]+/g, " ").trim();
const secret = "redesign-hotspot-start-ready";
// A locally administered address and a private one: no real device.
const DEVICE = "mac=02%3A00%3A00%3A00%3A07%3A59&address=10.20.0.59";

test("the Wi-Fi start page shows one screen only once the connection check decides", { timeout: 240000 }, async (t) => {
  const store = createStore({ persistent: false });
  await store.transaction((s) => {
    s.customers.push({ id: "c-wifi", name: "Customer Wi-Fi", phone: "670007591", email: "c-wifi@example.test", createdAt: "2026-01-01T00:00:00.000Z" });
    s.dashboardSessions.push({ id: "sess-c-wifi", customerId: "c-wifi", role: "customer", tokenHash: hashSecret("c-wifi", secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" });
  });
  const apiPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`;
  const portalServer = await listen(createStaticServer("customer", { apiUrl: api, hotspotLoginUrl: "https://hotspot.example.test/login", env: { NODE_ENV: "test" } }));
  const portal = `http://127.0.0.1:${portalServer.address().port}`;
  const apiServer = await listen(createServer({ store, validateConfig: false, env: {
    NODE_ENV: "test", CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false", CUSTOMER_APP_URL: portal,
    PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", BILLING_WORKER_ENABLED: "false",
    NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } }), apiPort);
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(portalServer); });

  // The connectivity check is held until the test calls answer(): "hold"
  // then lets it through, "fail" then answers 503, "hang" never answers (the
  // page's own 6 s limit ends the check). asked resolves once the page has
  // started the check.
  const open = async ({ connectivity = "hold", session = null, lang = "en", query = "", brokenModule = false, width = 390 } = {}) => {
    const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 900 }, reducedMotion: "reduce" });
    t.after(() => context.close().catch(() => {}));
    let answer, started;
    const answered = new Promise((resolve) => { answer = resolve; }), asked = new Promise((resolve) => { started = resolve; });
    await context.route("**/*", (route) => [api, portal].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    await context.route(`${api}/api/account/connectivity`, async (route) => {
      started();
      if (connectivity === "hang") return;
      await answered;
      if (connectivity === "fail") await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Unavailable" }) });
      else await route.continue();
    });
    // The page module is served under a fingerprinted name (/static/hotspot.<hash>.js).
    if (brokenModule) await context.route((url) => url.origin === portal && /^\/(?:static\/)?hotspot(?:\.[a-f0-9]+)?\.js$/.test(url.pathname), (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "export const broken = ;" }));
    if (lang === "fr") await context.addInitScript(() => {
      const set = () => { if (document.documentElement && document.documentElement.lang !== "fr") document.documentElement.lang = "fr"; };
      new MutationObserver(set).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["lang"] });
      set();
    });
    // Before every paint: which of the check, the choices, the connect card and
    // the site header shows. Kept across a redirect.
    const seen = [];
    await context.exposeBinding("reportSeen", ({ frame }, state) => { seen.push({ path: new URL(frame.url()).pathname, state }); });
    await context.addInitScript(() => {
      let last = "";
      const look = () => {
        const shows = (node) => Boolean(node && node.checkVisibility());
        const now = [shows(document.getElementById("hotspotChecking")) && "checking", shows(document.getElementById("hotspotLanding")) && "landing",
          shows(document.getElementById("wifiConnect")) && "card", shows(document.querySelector("body > header")) && "header"].filter(Boolean).join("+");
        if (now && now !== last && window.reportSeen) { last = now; window.reportSeen(now); }
        requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
    });
    await context.addCookies([{ name: "ndahi_ui", value: "v2", url: portal, sameSite: "Lax" },
      ...(session ? [{ name: "customer_session", value: session, url: `${api}/api/account`, httpOnly: true, sameSite: "Lax" }] : [])]);
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    if (brokenModule) await page.clock.install();
    await page.goto(`${portal}/hotspot${query}`);
    const states = () => seen.filter((item) => item.path === "/hotspot").map((item) => item.state);
    return { page, errors, states, answer, asked };
  };
  const ready = (page) => page.evaluate(() => window.NDAHI_READY === true);
  const checkingNow = async (page, text, label) => {
    const checking = page.locator("#hotspotChecking");
    assert.equal(await checking.isVisible(), true, `${label}: the check shows`);
    assert.equal(words(await checking.locator("[data-i18n=hotspotChecking]").innerText()), text, `${label}: its words`);
    assert.equal(await page.locator("#hotspotLanding").isVisible(), false, `${label}: no choices yet`);
    assert.equal(await page.locator("#wifiConnect").isVisible(), false, `${label}: no connect card yet`);
    assert.equal(await page.locator("body > header").isVisible(), false, `${label}: no site header`);
    assert.equal(await ready(page), false, `${label}: not ready before the answer`);
  };

  // Signed out, a slow check: the neutral check, then the choices, nothing between.
  let { page, errors, states, answer, asked } = await open();
  await asked;
  await checkingNow(page, "Checking your connection…", "slow check");
  assert.equal(words(await page.locator("#hotspotChecking .portal-hotspot__brand a").innerText()), "Help");
  assert.deepEqual(await lowContrastText(page), [], "contrast: checking");
  answer();
  await page.locator("#hotspotLanding:not([hidden])").waitFor();
  assert.equal(await page.locator("#hotspotChecking").isVisible(), false);
  assert.equal(await page.locator("#hotspotLandingTitle").innerText(), "Connect to the internet.");
  assert.equal(await page.locator("#startupHelp").isVisible(), false);
  assert.equal(await ready(page), true, "ready once the choices show");
  assert.deepEqual(states(), ["checking", "landing"], "slow check: no screen shown and replaced");
  assert.deepEqual(errors, []);

  // French, while the check waits.
  ({ page, errors, states, answer, asked } = await open({ lang: "fr" }));
  await asked;
  await checkingNow(page, "Vérification de votre connexion…", "French");
  assert.equal(words(await page.locator("#hotspotChecking .portal-hotspot__brand a").innerText()), "Aide");
  answer();
  await page.locator("#hotspotLanding:not([hidden])").waitFor();
  assert.equal(await page.locator("#hotspotLandingTitle").innerText(), "Connectez-vous à Internet.");
  assert.deepEqual(states(), ["checking", "landing"]);
  assert.deepEqual(errors, []);

  // The check fails: the choices, as before (they work without the check).
  ({ page, errors, states, answer, asked } = await open({ connectivity: "fail" }));
  await asked;
  await checkingNow(page, "Checking your connection…", "failing check");
  answer();
  await page.locator("#hotspotLanding:not([hidden])").waitFor();
  assert.equal(await ready(page), true);
  assert.deepEqual(states(), ["checking", "landing"], "failed check");
  assert.deepEqual(errors, []);

  // The check never answers: the page's own limit ends it on the choices.
  ({ page, errors, states, asked } = await open({ connectivity: "hang" }));
  await asked;
  await checkingNow(page, "Checking your connection…", "hung check");
  await page.locator("#hotspotLanding:not([hidden])").waitFor({ timeout: 15000 });
  assert.deepEqual(states(), ["checking", "landing"], "hung check");
  assert.deepEqual(errors, []);

  // A requested destination with this device's Wi-Fi details, and the check
  // fails: the connect card with the error and its next steps, never the choices.
  ({ page, errors, states, answer, asked } = await open({ connectivity: "fail", query: `?next=%2Fdashboard&${DEVICE}` }));
  await asked;
  await checkingNow(page, "Checking your connection…", "failing check with a destination");
  answer();
  await page.locator("#message .error-card").waitFor();
  assert.equal(await page.locator("#wifiConnect").isVisible(), true);
  assert.equal(await page.locator("#hotspotChecking").isVisible(), false);
  assert.equal(await page.locator("#hotspotLanding").isVisible(), false);
  assert.equal(await page.getByRole("button", { name: "Try connecting again" }).isVisible(), true);
  assert.deepEqual(states(), ["checking", "card+header"], "failed check with a destination");
  assert.deepEqual(errors, []);

  // Signed in, off the confirmed network: straight to the account. The check
  // stays until the page leaves; the connect card never shows.
  ({ page, errors, states, answer, asked } = await open({ session: "c-wifi", query: `?${DEVICE}` }));
  await asked;
  await checkingNow(page, "Checking your connection…", "signed-in redirect");
  answer();
  await page.waitForURL(`${portal}/dashboard`);
  assert.deepEqual(states(), ["checking"], "redirect: nothing shown on the way");

  // The router refused the Wi-Fi login: the connect card and its message at
  // once; the check doesn't wait on the network.
  ({ page, errors, states } = await open({ query: `?router-error=1&${DEVICE}` }));
  await page.getByText("Wi-Fi login was not accepted.", { exact: false }).waitFor();
  assert.equal(await page.locator("#wifiConnect").isVisible(), true);
  assert.equal(await page.locator("#hotspotChecking").isVisible(), false);
  assert.equal(states().at(-1), "card+header");
  assert.equal(states().includes("landing"), false);
  assert.deepEqual(errors, []);

  // On a computer the check is the same centred 390 pixel column as the choices.
  ({ page, errors, answer, asked } = await open({ width: 1280 }));
  await asked;
  const column = await page.locator("#hotspotChecking").boundingBox();
  assert.ok(Math.abs(column.width - 390) < 1 && Math.abs(column.x - 445) < 1, `check column ${column.width} at ${column.x}`);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no horizontal overflow");
  answer();
  await page.locator("#hotspotLanding:not([hidden])").waitFor();
  assert.deepEqual(errors, []);

  // The page's script can't run: after 12 seconds, the check says how to recover.
  ({ page, states } = await open({ brokenModule: true }));
  await page.locator("#hotspotChecking").waitFor();
  assert.equal(await page.locator("#startupHelp").isVisible(), false);
  await page.clock.runFor(12500);
  await page.locator("#hotspotChecking #startupHelp").waitFor({ state: "visible" });
  assert.match(words(await page.locator("#startupHelp").innerText()), /^Connection could not finish loading\./);
  assert.equal(await page.locator("#startupHelp a").getAttribute("href"), "/hotspot");
  assert.equal(await page.locator("#wifiConnect").isVisible(), false);
  assert.equal(await page.locator("#hotspotLanding").isVisible(), false);
});
