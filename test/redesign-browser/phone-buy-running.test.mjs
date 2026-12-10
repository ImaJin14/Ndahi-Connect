import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { hashSecret } from "../../lib/security.mjs";
import { seedCatalogue } from "../../lib/catalogue.mjs";
import { lowContrastText } from "../../scripts/ui-checks.mjs";

// Buy a bundle while a bundle is running or waiting to start, signed in (#749;
// canvas PhoneBuyBundle current=running|waiting). It said the signed-out
// answer, "…Sign in to connect and continue using your existing bundle.", to a
// customer who was signed in. Now: what is running, when it ends or starts,
// and what buying now does, in English and French. A bundle that starts while
// the page is open refuses Pay Now without a payment. Signed out, the server's
// "Sign in to connect" stays. Local servers only; every other request is aborted.

const listen = (server, port = 0) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };
const words = (value) => String(value).replace(/[\s  ]+/g, " ").trim();
const text = async (locator) => words(await locator.evaluate((el) => el.innerText));
const secret = "redesign-phone-buy-running";
const hours = (n) => new Date(Date.now() + n * 36e5).toISOString();

test("signed in, Buy a bundle says what is running and what buying now does", { timeout: 240000 }, async (t) => {
  const store = createStore({ persistent: false });
  await store.transaction((s) => {
    seedCatalogue(s, new Date());
    s.catalogue.mode = "unlimited";
    for (const [id, phone] of [["c-run", "670007101"], ["c-wait", "670007102"], ["c-race", "670007103"]]) {
      s.customers.push({ id, name: "Customer " + id, phone, email: `${id}@example.test`, createdAt: hours(-900) });
      s.dashboardSessions.push({ id: "sess-" + id, customerId: id, role: "customer", tokenHash: hashSecret(id, secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" });
    }
    const week = s.bundles.find((b) => b.id === "unlimited-7d-2"), five = s.bundles.find((b) => b.id === "unlimited-5h-1");
    const unl = (plan, extra) => ({ planId: plan.id, planName: plan.name, planSnapshot: { ...plan }, accessType: "personal_unlimited", quotaBytes: null, usedBytes: 0,
      deviceLimit: plan.deviceSlots, deviceSlots: plan.deviceSlots, validityHours: plan.validityHours, createdAt: hours(-10), ...extra });
    s.vouchers.push(
      // 1 day 13 h left, as drawn.
      unl(week, { id: "v-run", code: "NC-RUNN-0001", customerId: "c-run", status: "active", activatedAt: hours(-131), expiresAt: hours(37.5), routerSyncStatus: "synchronized" }),
      unl(five, { id: "v-wait", code: "NC-WAIT-0001", customerId: "c-wait", status: "available", startsOnFirstConnection: true, activatedAt: null, expiresAt: null }),
    );
  });
  const apiPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`;
  const portalServer = await listen(createStaticServer("customer", { apiUrl: api, env: { NODE_ENV: "test" } }));
  const portal = `http://127.0.0.1:${portalServer.address().port}`;
  const apiServer = await listen(createServer({ store, validateConfig: false, env: {
    NODE_ENV: "test", CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false", CUSTOMER_APP_URL: portal,
    PAYMENT_MODE: "mock", PAYMENT_FEE_MTN: "percent=2,on=price,round=nearest", PAYMENT_FEE_ORANGE: "percent=2,on=price,round=nearest",
    NDAHI_HOME_ENABLED: "true", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", BILLING_WORKER_ENABLED: "false",
    NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } }), apiPort);
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(portalServer); });

  const errors = [];
  const open = async (session, { lang = "en" } = {}) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: "Africa/Douala" });
    t.after(() => context.close());
    await context.route("**/*", (route) => [api, portal].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    if (lang === "fr") await context.addInitScript(() => {
      const set = () => { if (document.documentElement && document.documentElement.lang !== "fr") document.documentElement.lang = "fr"; };
      new MutationObserver(set).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["lang"] });
      set();
    });
    await context.addCookies([{ name: "ndahi_ui", value: "v2", url: portal, sameSite: "Lax" },
      ...(session ? [{ name: "customer_session", value: session, url: `${api}/api/account`, httpOnly: true, sameSite: "Lax" }] : [])]);
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${portal}/onboarding.html`);
    return page;
  };
  const check = async (page, label) => {
    assert.deepEqual(await lowContrastText(page), [], `contrast: ${label}`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `overflow: ${label}`);
  };

  // Running: the card, the choices to compare, no rule line, and a button that says when.
  let page = await open("c-run");
  const card = page.locator("#planNotice .buy-current[data-current-bundle=running]");
  await card.waitFor();
  await page.locator("#phoneContinue").getByText("Available when your bundle ends").waitFor();
  assert.equal(await text(card), "Your bundle is still running Personal Unlimited · 7 days · 2 devices Ends "
    + await page.evaluate(() => new Date(Date.now() + 37.5 * 36e5).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }).replace(/,/g, ""))
    + " · 1 day 13 h left Bundles don't stack, so you can buy your next one for yourself once this one ends. You can buy one for someone else now. Why? See my bundle Buy for someone else");
  assert.equal(await card.getByRole("link", { name: "See my bundle" }).getAttribute("href"), "/dashboard#internet");
  assert.equal(await card.getByRole("link", { name: "Buy for someone else" }).getAttribute("href"), "/gift.html");
  assert.equal(await card.getByRole("link", { name: "Why?" }).getAttribute("href"), "/billing-terms.html");
  assert.equal(await page.getByText(/Sign in|still active|data exhaustion/).filter({ visible: true }).count(), 0, "no signed-out wording");
  assert.equal(await page.locator(".buy-phone__rule").count(), 0);
  assert.equal(await page.locator("#phoneContinue").isDisabled(), true);
  // The choices still change the price shown.
  await page.getByRole("button", { name: "30 days" }).click();
  await page.locator(".buy-phone__card").getByText("Personal Unlimited · 30 days · 2 devices").waitFor();
  assert.equal(await page.locator("#phoneContinue").isDisabled(), true);
  await check(page, "running");

  // Waiting to start.
  page = await open("c-wait");
  const waiting = page.locator("#planNotice .buy-current[data-current-bundle=waiting]");
  await waiting.waitFor();
  assert.equal(await text(waiting), "Your bundle is waiting to start Personal Unlimited · 5 hours · 1 device Starts when you first connect a device to NDAHI Wi-Fi "
    + "Bundles don't stack, so you can buy your next one for yourself once this one has started and ended. You can buy one for someone else now. Why? See my bundle Buy for someone else");
  assert.equal(await text(page.locator("#phoneContinue")), "Available when your bundle ends");
  assert.equal(await page.getByText(/Sign in|You have a bundle waiting/).filter({ visible: true }).count(), 0);
  await check(page, "waiting");

  // French.
  page = await open("c-run", { lang: "fr" });
  const fr = page.locator("#planNotice .buy-current");
  await fr.waitFor();
  await page.locator("#phoneContinue").getByText("Disponible quand votre forfait se termine").waitFor();
  assert.match(await text(fr), /^Votre forfait est toujours en cours Personal Unlimited · 7 jours · 2 appareils Se termine .+ · 1 j 13 h restants Les forfaits ne se cumulent pas : vous pourrez en acheter un autre pour vous quand celui-ci se termine\. Vous pouvez déjà en acheter un pour quelqu’un d’autre\. Pourquoi \? Voir mon forfait Acheter pour quelqu’un d’autre$/);
  await check(page, "french");

  // A bundle starts while the page is open: Pay Now refuses it, with no payment.
  page = await open("c-race");
  await page.locator("#phoneContinue:not([disabled])").click();
  await page.getByRole("heading", { name: "Review and pay" }).waitFor();
  await store.transaction((s) => {
    const plan = s.bundles.find((b) => b.id === "unlimited-24h-1");
    s.vouchers.push({ id: "v-race", code: "NC-RACE-0001", customerId: "c-race", planId: plan.id, planName: plan.name, planSnapshot: { ...plan }, accessType: "personal_unlimited",
      quotaBytes: null, usedBytes: 0, deviceLimit: 1, deviceSlots: 1, validityHours: 24, status: "active", createdAt: hours(-1), activatedAt: hours(-1), expiresAt: hours(23) });
  });
  const refused = page.waitForResponse((r) => r.url().includes("/purchase") && r.request().method() === "POST");
  await page.locator("#requestPayment").click();
  assert.equal((await refused).status(), 409);
  await page.getByText("Your bundle is already running, so this payment wasn't started. Bundles don't stack.").waitFor();
  assert.equal(await page.getByText(/Sign in to connect|still active/).filter({ visible: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "See my bundle" }).count(), 1);
  assert.equal((await store.snapshot()).payments.filter((p) => p.customerId === "c-race").length, 0, "no payment");
  await page.getByRole("button", { name: "Back to bundles" }).click();
  await page.locator("#planNotice .buy-current[data-current-bundle=running]").waitFor();
  assert.match(await text(page.locator("#planNotice .buy-current")), /^Your bundle is still running Personal Unlimited · 24 hours · 1 device Ends .+ · 22 h left /);

  // Signed out, a number whose account has a bundle running: the server's answer, unchanged.
  page = await open(null);
  await page.locator("#phoneContinue:not([disabled])").click();
  await page.getByRole("textbox", { name: "Mobile Money number", exact: true }).fill("670007101");
  await page.locator("#requestPayment").click();
  await page.getByRole("button", { name: "Sign in to connect" }).waitFor();
  assert.equal(await page.locator("#planNotice .buy-current").count(), 0);
  assert.equal((await store.snapshot()).payments.length, 0);

  assert.deepEqual(errors, []);
});
