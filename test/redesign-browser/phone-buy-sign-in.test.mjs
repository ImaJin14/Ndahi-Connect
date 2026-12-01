import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import argon2 from "argon2";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { hashSecret } from "../../lib/security.mjs";
import { seedCatalogue } from "../../lib/catalogue.mjs";
import { lowContrastText } from "../../scripts/ui-checks.mjs";

// Buy a bundle, signed out: Sign in for returning customers (#588; owner,
// 29 Nov; canvas PhoneBuyBundle with who = signedOut). Step 1 has the strip
// "Already a customer? Sign in to use your saved number." with Sign in; step 2
// has an empty number with "Have an account? Sign in" beside its label. Sign
// in comes back to Buy a bundle with the same bundle and this device's Wi-Fi
// details, the saved number filled in. Signed in, and once a payment has been
// sent, none of it shows. Local servers only; every other request is aborted.

const listen = (server, port = 0) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };
const words = (value) => String(value).replace(/[\s  ]+/g, " ").trim();
const text = async (locator) => words(await locator.evaluate((el) => el.innerText));
const secret = "redesign-phone-buy-sign-in";
// A fixed (not private) Wi-Fi address: a private one adds the advisory above the picker.
const HINT = "mac=A4%3ABB%3ACC%3ADD%3AEE%3A01&address=10.5.50.20";

test("a signed-out visitor can sign in from Buy a bundle and comes back to the same bundle", { timeout: 300000 }, async (t) => {
  const store = createStore({ persistent: false }), now = Date.now(), at = new Date(now).toISOString();
  await store.transaction(async (s) => {
    seedCatalogue(s, new Date(now));
    s.catalogue.mode = "unlimited";
    s.customers.push({ id: "c-amina", name: "Amina Nfor", phone: "670001245", email: "amina@example.test", createdAt: at, pinHash: await argon2.hash("135790") });
    s.dashboardSessions.push({ id: "sess-amina", customerId: "c-amina", role: "customer", tokenHash: hashSecret("amina", secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" });
  });
  const apiPort = await reservePort(), portalPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`, portal = `http://127.0.0.1:${portalPort}`;
  const apiServer = await listen(createServer({ store, validateConfig: false, env: { NODE_ENV: "test", CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false", CUSTOMER_APP_URL: portal,
    PAYMENT_MODE: "mock", PAYMENT_FEE_MTN: "percent=2,on=price,round=nearest", PAYMENT_FEE_ORANGE: "percent=2,on=price,round=nearest", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock",
    BOOTSTRAP_MODE: "false", BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } }), apiPort);
  const portalServer = await listen(createStaticServer("customer", { apiUrl: api, env: { NODE_ENV: "test" } }), portalPort);
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(portalServer); });

  const open = async ({ lang = "en", session = null, path = "/onboarding.html", width = 390, storage = true } = {}) => {
    const context = await browser.newContext({ viewport: { width, height: width < 768 ? 844 : 1000 }, timezoneId: "Africa/Douala" });
    await context.route("**/*", (route) => [api, portal].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    if (lang === "fr") await context.addInitScript(() => {
      const set = () => { if (document.documentElement && document.documentElement.lang !== "fr") document.documentElement.lang = "fr"; };
      new MutationObserver(set).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["lang"] });
      set();
    });
    // A captive browser may refuse storage: the address alone must carry the way back.
    if (!storage) await context.addInitScript(() => { for (const name of ["sessionStorage", "localStorage"]) Object.defineProperty(window, name, { get() { throw new DOMException("denied", "SecurityError"); } }); });
    await context.addCookies([{ name: "ndahi_ui", value: "v2", url: portal, sameSite: "Lax" },
      ...(session ? [{ name: "customer_session", value: session, url: `${api}/api/account`, httpOnly: true, sameSite: "Lax" }] : [])]);
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(portal + path);
    await page.locator("#phoneContinue:not([disabled])").or(page.locator("body.buy-desk #requestPayment")).first().waitFor();
    return { context, page, errors };
  };
  const box = (locator) => locator.evaluate((el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), bottom: Math.round(r.bottom), right: Math.round(r.right) }; });
  const signIn = async (page) => {
    await page.waitForURL((url) => url.pathname === "/login");
    await page.locator('#login [name="phone"]').fill("670001245");
    await page.locator("#customerPin").fill("135790");
    await page.locator("#loginSubmit").click();
  };

  // Step 1, signed out: the strip under the title, as drawn.
  let { context, page, errors } = await open({ path: `/onboarding.html?${HINT}` });
  const strip = page.locator(".buy-phone__returning");
  await strip.waitFor();
  assert.equal(await text(strip), "Already a customer? Sign in to use your saved number. Sign in");
  assert.equal(await strip.getAttribute("aria-label"), "Already a customer?");
  // Measured beside the board with its fonts (PR captures); here the fonts are blocked, so the layout is checked by its gaps.
  const stripBox = await box(strip), link = strip.getByRole("link", { name: "Sign in", exact: true }), linkBox = await box(link);
  assert.deepEqual([stripBox.x, stripBox.w], [18, 354]);
  assert.ok(stripBox.h >= 60, "8 px around the 44 px button (taller only if a fallback font wraps the hint)");
  assert.equal(stripBox.y, (await box(page.locator("#packagesTitle"))).bottom + 14, "the strip follows the title");
  assert.equal((await box(page.locator(".buy-phone__tabs"))).y, stripBox.bottom + 14, "the tabs follow the strip");
  assert.deepEqual([linkBox.h, linkBox.right], [44, stripBox.right - 8], "a 44 px Sign in button at the strip's end");
  assert.ok(Math.abs(linkBox.y + 22 - (stripBox.y + stripBox.h / 2)) <= 1, "centred in the strip");
  // The rule stays above the bottom bar (with the board's fonts the page is exactly 844 px high: see the PR's captures).
  assert.equal(await text(page.locator(".buy-phone__rule")), "You can buy once your current bundle has ended. Rules");
  assert.ok((await box(page.locator(".buy-phone__rule"))).bottom <= (await box(page.locator("#plans .buy-phone__foot"))).y, "the rule sits above the bottom bar");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  assert.deepEqual(await lowContrastText(page), []);
  assert.equal(await page.locator("a.buy-bar__back").getAttribute("href"), "/", "Back goes to the start page");
  // The address comes back here with the bundle in view and this device's Wi-Fi details.
  const target = new URL(await link.getAttribute("href"), portal);
  assert.equal(target.pathname, "/login");
  assert.equal(target.searchParams.get("next"), "/onboarding.html?plan=unlimited-7d-2");
  assert.equal(target.searchParams.get("mac"), "A4:BB:CC:DD:EE:01");
  assert.equal(target.searchParams.get("address"), "10.5.50.20");
  // Another bundle: the address follows it.
  await page.locator('[data-phone-duration]').first().click();
  await page.locator('[data-phone-devices="1"]').click();
  const chosen = await page.locator("#phoneContinue").getAttribute("data-plan");
  assert.notEqual(chosen, "unlimited-7d-2");
  assert.equal(new URL(await strip.getByRole("link").getAttribute("href"), portal).searchParams.get("next"), `/onboarding.html?plan=${chosen}`);
  // Keyboard: Tab reaches Sign in, Enter opens it.
  await page.locator("#packagesTitle").evaluate((el) => { el.tabIndex = -1; el.focus(); });
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement?.matches(".buy-phone__signin")), true, "Tab reaches Sign in");
  await page.keyboard.press("Enter");
  // Signed in, back on Buy a bundle: the same bundle, the saved number, the Wi-Fi details, and no strip.
  await signIn(page);
  await page.waitForURL((url) => url.pathname === "/onboarding.html");
  let back = new URL(page.url());
  assert.equal(back.searchParams.get("plan"), chosen);
  assert.equal(back.searchParams.get("mac"), "A4:BB:CC:DD:EE:01");
  assert.equal(back.searchParams.get("address"), "10.5.50.20");
  await page.getByRole("heading", { name: "Review and pay" }).waitFor();
  assert.equal(await page.locator("#phoneContinue").getAttribute("data-plan"), chosen);
  assert.equal(await page.locator('#purchase [name="payerPhone"]').inputValue(), "670001245");
  assert.equal(await page.locator(".buy-phone__returning").count(), 0);
  assert.equal(await page.locator("#phoneHaveAccount").isVisible(), false);
  assert.deepEqual(errors, []);
  await context.close();

  // Step 2, signed out: an empty number to type, "Have an account? Sign in" beside its label.
  ({ context, page, errors } = await open({ path: `/onboarding.html?${HINT}`, storage: false }));
  await page.locator("#phoneContinue:not([disabled])").click();
  await page.getByRole("heading", { name: "Review and pay" }).waitFor();
  const number = page.getByRole("textbox", { name: "Mobile Money number", exact: true });
  assert.equal(await number.inputValue(), "");
  assert.equal(await number.getAttribute("placeholder"), "6XX XX XX XX");
  const have = page.getByRole("link", { name: "Have an account? Sign in", exact: true });
  const haveBox = await box(have), numberBox = await box(number), labelBox = await box(page.locator('#purchase label:has(> input[name="phone"])'));
  assert.deepEqual([haveBox.right, haveBox.y], [numberBox.right, labelBox.y], "the link ends the label's line");
  assert.equal(numberBox.y, haveBox.bottom + 6, "the field keeps its place under the label");
  // A 44 px touch target around the drawn link.
  assert.ok(await have.evaluate((el) => { const r = el.getBoundingClientRect(), a = getComputedStyle(el, "::after"); return r.height + 2 * Math.abs(parseFloat(a.top)) >= 44; }));
  assert.equal(await page.locator(".buy-phone__returning").isVisible(), false, "the strip belongs to step 1");
  assert.deepEqual(await lowContrastText(page), []);
  // With storage refused, the address alone brings the customer back, Wi-Fi details included.
  await have.click();
  await signIn(page);
  await page.waitForURL((url) => url.pathname === "/onboarding.html");
  back = new URL(page.url());
  assert.equal(back.searchParams.get("plan"), "unlimited-7d-2");
  assert.equal(back.searchParams.get("mac"), "A4:BB:CC:DD:EE:01");
  assert.deepEqual(errors, []);
  await context.close();

  // Once a payment has been sent, neither link shows: on the waiting screen, and on a later visit while it is pending.
  ({ context, page, errors } = await open());
  await page.locator("#phoneContinue:not([disabled])").click();
  await page.getByRole("textbox", { name: "Mobile Money number", exact: true }).fill("670009999");
  await page.locator("#requestPayment").click();
  await page.getByRole("heading", { name: "Approve on your phone" }).waitFor();
  assert.equal(await page.locator(".buy-phone__returning").isVisible().catch(() => false), false);
  assert.equal(await page.locator("#phoneHaveAccount").isVisible(), false);
  await page.reload();
  await page.locator("#phoneStage:not([hidden]), #paymentFailed:not([hidden]), #phoneContinue").first().waitFor();
  await page.waitForTimeout(600);
  assert.equal(await page.locator(".buy-phone__returning").count(), 0, "no strip while a payment is pending");
  assert.deepEqual(errors, []);
  await context.close();

  // Signed in: no strip, no link; Back goes to Internet.
  ({ context, page, errors } = await open({ session: "amina" }));
  await page.locator("#phoneContinue:not([disabled])").waitFor();
  assert.equal(await page.locator(".buy-phone__returning").count(), 0);
  assert.equal(await page.locator("a.buy-bar__back").getAttribute("href"), "/dashboard#internet");
  await page.locator("#phoneContinue").click();
  await page.getByRole("heading", { name: "Review and pay" }).waitFor();
  assert.equal(await page.locator("#phoneHaveAccount").isVisible(), false);
  assert.deepEqual(errors, []);
  await context.close();

  // French, both steps.
  ({ context, page, errors } = await open({ lang: "fr" }));
  assert.equal(await text(page.locator(".buy-phone__returning")), "Déjà client ? Connectez-vous avec votre numéro enregistré. Se connecter");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  assert.ok((await box(page.locator(".buy-phone__rule"))).bottom <= (await box(page.locator("#plans .buy-phone__foot"))).y);
  await page.locator("#phoneContinue:not([disabled])").click();
  await page.locator("#requestPayment").waitFor();
  assert.equal(await text(page.locator("#phoneHaveAccount")), "Déjà client ? Se connecter");
  assert.deepEqual(errors, []);
  await context.close();

  // A desktop guest gets the same phone layout, with the strip.
  ({ context, page, errors } = await open({ width: 1280 }));
  await page.locator(".buy-phone__returning").waitFor();
  assert.equal(await page.evaluate(() => document.body.classList.contains("buy-phone") && !document.body.classList.contains("buy-desk")), true);
  assert.equal(await text(page.locator(".buy-phone__returning")), "Already a customer? Sign in to use your saved number. Sign in");
  assert.deepEqual(errors, []);
  await context.close();
});
