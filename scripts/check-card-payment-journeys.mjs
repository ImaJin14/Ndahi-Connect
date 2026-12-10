// Card payments through Flutterwave's card page, in the browser (decisions.md,
// "Card payments through Flutterwave"; canvases PhoneBuyBundle method=card and
// PhonePaymentFailed reason=cardCancelled). Isolated local fixtures: MeSomb and
// Flutterwave are fakes, and Flutterwave's card page is a stand-in page that
// sends the customer back the way Flutterwave does (status and tx_ref).
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createServer, createStore } from "../server.mjs";
import { createStaticServer } from "../static-server.mjs";
import { seedCatalogue } from "../lib/catalogue.mjs";
import { publishInitialStoreCatalogue } from "../lib/initial-store-catalogue.mjs";
import { MockRouterOSAdapter } from "../lib/routeros.mjs";

// Card checkout is drawn only in v2; v1 is frozen without it. The v1 CI lane
// (CUSTOMER_UI_DEFAULT=v1) skips this journey; the v2 lane and the default run it.
if (process.env.CUSTOMER_UI_DEFAULT === "v1" && process.env.NDAHI_UI_VARIANT !== "v2") {
  console.log("SKIP v1: card payments are drawn only in the v2 customer app and store");
  process.exit(0);
}

const apiPort = Number(process.env.CARD_API_PORT || 8298), portalPort = Number(process.env.CARD_PORT || 8297), storePort = Number(process.env.CARD_STORE_PORT || 8296);
const api = `http://127.0.0.1:${apiPort}`, portal = `http://127.0.0.1:${portalPort}`, storeSite = `http://127.0.0.1:${storePort}`;
const cardHost = "https://checkout.flutterwave.test";
const fixtureOrigins = new Set([api, portal, storeSite]);

const store = createStore({ persistent: false });
await store.transaction((s) => { seedCatalogue(s); s.catalogue.mode = "unlimited"; });
// One store product on sale, priced, for the store checkouts.
await publishInitialStoreCatalogue({ store });
await store.transaction((s) => { s.storeSettings.open = true; s.storeSettings.pickup = "Fixture office"; s.storeProducts[0].price = 25000; });
const product = (await store.snapshot()).storeProducts[0];
const made = [];
let cardOutcome = "pending";
// Card pages closed without paying: Flutterwave has no transaction for them (#745).
const closedPages = new Set();
const flutterwave = { configured: () => true,
  async createPayment(p) { made.push(structuredClone(p)); return { providerReference: p.id, status: "pending", authorizationMode: "redirect", checkoutUrl: `${cardHost}/pay/${p.id}` }; },
  async verifyPayment(p) {
    if (cardOutcome === "outage") throw Error("Payment provider request failed (503): unavailable");
    if (cardOutcome === "pending" && closedPages.has(p.id)) throw Object.assign(Error("Flutterwave has no transaction for this card payment"), { code: "PAYMENT_NOT_FOUND" });
    if (cardOutcome === "declined") return { status: "failed", failureCode: "card_declined", providerReference: p.id, transactionReference: p.id, amount: p.chargeAmount, currency: "XAF", card: { brand: "Visa", last4: "4242" } };
    if (cardOutcome === "paid") return { status: "paid", providerReference: "9001" + made.findIndex((m) => m.id === p.id), transactionReference: p.id, amount: p.chargeAmount, currency: "XAF",
      card: { brand: "Visa", last4: "4242" }, providerFee: p.fee, providerTotal: p.chargeAmount };
    return { status: "pending", providerReference: p.id, transactionReference: p.id, amount: p.chargeAmount, currency: "XAF" };
  } };
const mesomb = { configured: () => true, async createPayment(p) { return { providerReference: `ms-${p.id}`, status: "pending" }; }, async verifyPayment() { return { status: "pending" }; } };
// The router's card payment pass (lib/card-payment-pass.mjs): granted, or refused as a router without its rules would.
const passes = [];
let passAnswer = "granted";
class PassRouter extends MockRouterOSAdapter {
  async grantCardPass(input) {
    passes.push(structuredClone(input));
    if (passAnswer !== "granted") throw Object.assign(Error("Card payments aren't set up on this Wi-Fi yet."), { code: "CARD_PASS_UNAVAILABLE", permanent: true });
    return { confirmed: true, outcome: "granted", expiresAt: new Date(Date.now() + 600000).toISOString() };
  }
}
const server = createServer({ store, router: new PassRouter(), payments: { mesomb, flutterwave }, env: {
  NODE_ENV: "test", LOG_LEVEL: "silent", PAYMENT_MODE: "mesomb", PAYMENT_FEE_MTN: "percent=2", PAYMENT_FEE_ORANGE: "percent=2",
  CARD_PAYMENTS: "on", PAYMENT_FEE_CARD: "percent=3.5,round=up", FLW_SECRET_KEY: "FLWSECK_TEST-local", FLW_SECRET_HASH: "local-hash",
  EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", BILLING_WORKER_ENABLED: "false", SESSION_COOKIE_SECURE: "false",
  CUSTOMER_APP_URL: portal, STORE_APP_URL: storeSite, ALLOWED_STORE_ORIGINS: storeSite,
} });
const website = createStaticServer("customer", { apiUrl: api }), shopSite = createStaticServer("store", { apiUrl: api });
const listen = (app, port) => new Promise((resolve, reject) => { app.once("error", reject); app.listen(port, "127.0.0.1", resolve); });
const close = (app) => new Promise((resolve) => { app.close(resolve); app.closeAllConnections(); });

let browser, page;
try {
  await listen(server, apiPort); await listen(website, portalPort); await listen(shopSite, storePort);
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  const shots = process.env.CARD_SCREENSHOTS || "/tmp/ndahi-card-checks";
  await mkdir(shots, { recursive: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
  // Flutterwave's card page: sends the customer back with the answer it was told to give.
  let pageAnswer = "cancelled";
  const cardRoute = (route) => {
    const url = new URL(route.request().url());
    if (url.origin === cardHost) {
      const id = url.pathname.split("/").pop(), sent = made.find((m) => m.id === id);
      const back = new URL(sent.returnUrl);
      if (pageAnswer === "cancelled") closedPages.add(id);
      back.searchParams.set("status", pageAnswer); back.searchParams.set("tx_ref", id);
      if (pageAnswer === "successful") back.searchParams.set("transaction_id", "9001");
      return route.fulfill({ status: 200, contentType: "text/html", body: `<title>Flutterwave</title><a id="back" href="${back.href}">Back</a>` });
    }
    return ["http:", "https:"].includes(url.protocol) && !fixtureOrigins.has(url.origin) ? route.abort("blockedbyclient") : route.continue();
  };
  await context.route("**/*", cardRoute);
  page = await context.newPage();
  const errors = [];
  page.setDefaultTimeout(20000);
  page.on("pageerror", (error) => errors.push(error.message));

  // Review and pay: MTN MoMo · Orange Money · Card.
  await page.goto(`${portal}/onboarding.html?plan=unlimited-7d-2`);
  // The plan in the address opens Review and pay.
  await page.locator("#phoneNetworks").waitFor({ state: "visible" });
  const chips = page.locator("#phoneNetworks [data-phone-network]");
  assert.deepEqual(await chips.allTextContents(), ["MTN MoMo", "Orange Money", "Card"]);
  // Keyboard only: Tab from MTN MoMo reaches Card, and Enter picks it.
  await page.locator('[data-phone-network="mtn"]').focus();
  for (let i = 0; i < 4 && !(await page.evaluate(() => document.activeElement?.dataset.phoneNetwork === "card")); i++) await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.phoneNetwork), "card", "Card is reachable with Tab");
  await page.keyboard.press("Enter");
  assert.equal(await page.locator('[data-phone-network="card"]').getAttribute("aria-pressed"), "true");
  await page.locator('#purchase [name="email"]').waitFor({ state: "visible" });
  // Contrast (WCAG AA, 4.5:1 for text): the card notice, the fee line and the chip.
  const contrast = await page.evaluate(() => {
    const rgb = (c) => (c.match(/[\d.]+/g) || []).slice(0, 4).map(Number);
    const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
    const background = (el) => { for (let n = el; n; n = n.parentElement) { const c = rgb(getComputedStyle(n).backgroundColor); if (c.length === 3 || (c[3] ?? 1) > 0) return c.slice(0, 3); } return [255, 255, 255]; };
    const ratio = (el) => { const a = lum(rgb(getComputedStyle(el).color)), b = lum(background(el)); return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); };
    return Object.fromEntries([["notice", "#balanceNote"], ["fee", "#phoneCostHost"], ["chip", '[data-phone-network="card"]']].map(([name, sel]) => [name, ratio(document.querySelector(sel))]));
  });
  for (const [name, value] of Object.entries(contrast)) assert.ok(value >= 4.5, `${name} contrast ${value.toFixed(2)}:1`);
  const cost = await page.locator("#phoneCostHost").innerText();
  assert.match(cost, /Card Payment Fee \(3\.5%\)/);
  assert.match(cost, /140 XAF/, "3.5% of 4,000");
  assert.match(cost, /4,140 XAF/);
  assert.match(await page.locator("#balanceNote").innerText(), /NDAHI never sees your card number\. Your card is charged 4,140 XAF/);
  await page.screenshot({ path: `${shots}/pay-card.png` });
  await page.locator('#purchase [name="phone"]').fill("670000888");
  await page.locator('#purchase [name="email"]').fill("guest@example.test");
  assert.equal(await page.locator('#purchase [name="network"]').inputValue(), "card", "the number doesn't suggest the card away");

  // Pay Now: Flutterwave's page, closed: back here, the card checkout closes, Retry.
  await Promise.all([page.waitForURL(`${cardHost}/**`), page.locator("#requestPayment").click()]);
  assert.equal(made.length, 1);
  assert.equal(made[0].network, "card");
  assert.equal(made[0].chargeAmount, 4140);
  assert.match(made[0].returnUrl, /^http:\/\/127\.0\.0\.1:\d+\/onboarding\.html\?plan=unlimited-7d-2&card=1$/);
  await Promise.all([page.waitForURL(`${portal}/**`), page.locator("#back").click()]);
  await page.locator("#paymentFailed:not([hidden])").waitFor();
  assert.equal(await page.locator("#paymentFailedTitle").innerText(), "Card payment not finished");
  assert.match(await page.locator("#paymentFailed").innerText(), /Your card wasn't charged\./);
  assert.match(await page.locator("#paymentFailed").innerText(), /Card Payment Fee/);
  assert.match(await page.locator("#paymentFailedMethod").innerText(), /^Card$/);
  assert.ok(!page.url().includes("tx_ref"), "the return's answer is cleared from the address");
  await page.screenshot({ path: `${shots}/card-cancelled.png` });
  const closed = (await store.snapshot()).payments.find((p) => p.id === made[0].id);
  assert.equal(closed.status, "cancelled");
  assert.equal(closed.failureCode, "card_cancelled");

  // Retry opens the card page again; this time the card pays.
  await page.locator("#paymentFailedRetry").click();
  assert.equal(await page.locator('[data-phone-network="card"]').getAttribute("aria-pressed"), "true");
  pageAnswer = "successful";
  await Promise.all([page.waitForURL(`${cardHost}/**`), page.locator("#requestPayment").click()]);
  assert.equal(made.length, 2);
  // Back before Flutterwave confirms: the wait screen, polling.
  await Promise.all([page.waitForURL(`${portal}/**`), page.locator("#back").click()]);
  await page.locator("#phoneStageTitle", { hasText: "Pay with your card" }).waitFor();
  assert.match(await page.locator("#phoneStage").innerText(), /Flutterwave's secure card page opened for 4,140 XAF/);
  assert.equal(await page.locator("#cardReopen").count(), 1, "Open the card page again");
  await page.screenshot({ path: `${shots}/card-wait.png` });
  cardOutcome = "paid";
  // A paid guest creates the PIN in Sign in (canvas: PhoneLogin, setup; #762).
  await page.waitForURL((url) => url.pathname === "/login" && url.searchParams.get("setup") === "checkout", { timeout: 30000 });
  const paid = (await store.snapshot()).payments.find((p) => p.id === made[1].id);
  assert.equal(paid.status, "paid");
  assert.deepEqual(paid.card, { brand: "Visa", last4: "4242" });
  assert.deepEqual(errors, []);
  console.log("PASS guest buys a bundle by card: closed card page, retry, paid");

  // Signed in (the account that card just paid for): its PIN, then Buy for someone else by card.
  await page.locator('body[data-login-setup="checkout"]').waitFor({ state: "attached" });
  await page.locator("#customerPin").fill("2468");
  await page.locator("#confirmPin").fill("2468");
  await Promise.all([page.waitForURL((url) => url.pathname !== "/login"), page.locator("#loginSubmit").click()]);
  await store.transaction((s) => { const c = s.customers.find((c) => String(c.phone).endsWith("670000888")); c.email = "guest@example.test"; c.emailVerifiedAt = new Date().toISOString(); });
  cardOutcome = "pending"; pageAnswer = "cancelled";
  await page.goto(`${portal}/gift.html`);
  await page.locator("#giftPhone").fill("670000999");
  await page.locator("#giftWho [type=submit]").click();
  await page.locator("#giftMethods").waitFor();
  assert.deepEqual(await page.locator("#giftMethods [data-gift-method]").allTextContents(), ["MTN MoMo", "Orange Money", "Card"]);
  await page.locator('[data-gift-method="card"]').click();
  assert.match(await page.locator(".gift__cost").innerText(), /Card Payment Fee \(3\.5%\)/);
  assert.match(await page.locator(".gift__notice").innerText(), /NDAHI never sees your card number/);
  // The picker from its top, as drawn (the page scrolls smoothly, so instantly here).
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await page.screenshot({ path: `${shots}/gift-card.png` });
  await Promise.all([page.waitForURL(`${cardHost}/**`), page.locator("#giftPlan [type=submit]").click()]);
  const gift = made.at(-1);
  assert.equal(gift.network, "card");
  assert.match(gift.returnUrl, /\/gift\.html\?card=1$/);
  await Promise.all([page.waitForURL(`${portal}/**`), page.locator("#back").click()]);
  await page.locator("#giftError:not([hidden])").waitFor();
  assert.match(await page.locator("#giftError").innerText(), /card page was closed/);
  assert.equal(await page.locator('[data-gift-method="card"]').getAttribute("aria-pressed"), "true");
  pageAnswer = "successful";
  await Promise.all([page.waitForURL(`${cardHost}/**`), page.locator("#giftPlan [type=submit]").click()]);
  await Promise.all([page.waitForURL(`${portal}/**`), page.locator("#back").click()]);
  await page.locator("#giftHeading", { hasText: "Pay with your card" }).waitFor();
  assert.equal(await page.locator("#giftCardReopen").count(), 0, "the board draws Check status and Payment didn't go through? only");
  await page.screenshot({ path: `${shots}/gift-card-wait.png` });
  cardOutcome = "paid";
  await page.locator(".gift__code").waitFor({ timeout: 30000 });
  assert.deepEqual(errors, []);
  console.log("PASS signed in, Buy for someone else by card: closed card page, then paid");

  // PhoneBuyForOther method=card cardResult=checking (#745): the gift's card page
  // closed while Flutterwave can't be reached. Still checking, then paid.
  cardOutcome = "outage"; pageAnswer = "cancelled";
  await page.goto(`${portal}/gift.html`);
  await page.locator("#giftPhone").fill("670000997");
  await page.locator("#giftWho [type=submit]").click();
  await page.locator("#giftMethods").waitFor();
  await page.locator('[data-gift-method="card"]').click();
  await Promise.all([page.waitForURL(`${cardHost}/**`), page.locator("#giftPlan [type=submit]").click()]);
  const checkingGift = made.at(-1);
  await Promise.all([page.waitForURL(`${portal}/**`), page.locator("#back").click()]);
  await page.locator("#giftHeading", { hasText: "Checking your card payment" }).waitFor();
  const giftChecking = await page.locator("#giftBody").innerText();
  assert.match(giftChecking, /We're still checking your card payment\. Don't pay again\./);
  assert.doesNotMatch(giftChecking, /wasn't charged|card page was closed/);
  assert.equal(await page.locator("#giftCardNot").count(), 0, "no Payment didn't go through?");
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: `${shots}/gift-card-checking.png` });
  cardOutcome = "paid";
  await store.transaction((s) => { s.payments.find((p) => p.id === checkingGift.id).nextVerificationAt = new Date(Date.now() - 1000).toISOString(); });
  await page.locator(".gift__code").waitFor({ timeout: 30000 });
  assert.equal((await store.snapshot()).vouchers.filter((v) => v.paymentId === checkingGift.id).length, 1);
  assert.deepEqual(errors, []);
  console.log("PASS Buy for someone else by card while Flutterwave is unreachable: still checking, then paid");

  // The receipt of the bundle paid by card (canvas: PhoneReceipt method=card).
  await page.goto(`${portal}/dashboard#activity`);
  await page.locator(`[data-payment-row="${paid.id}"] [data-view-receipt]`).first().click();
  const receipt = page.locator("#receiptPreview");
  await receipt.locator(".portal-receipt__details").waitFor();
  const text = await receipt.innerText();
  assert.match(text, /Total charged \(confirmed by Flutterwave\)/);
  assert.match(text, /Card Payment Fee\s+140 XAF/);
  assert.match(text, /Visa •••• 4242/);
  await page.screenshot({ path: `${shots}/receipt-card.png` });
  assert.deepEqual(errors, []);
  console.log("PASS the receipt names the card and Flutterwave's confirmation");

  // The other card states, each next to its board.
  // PhoneReceipt refund=requested method=card: the money goes back to the card.
  await receipt.locator("[data-ask-refund]").click();
  await page.locator("#receiptRefund .portal-refund__intro", { hasText: "the money goes back to the card that paid" }).waitFor();
  await page.locator("#receiptRefundWhy").fill("Bought twice by mistake");
  await page.locator("#receiptRefund .portal-refund__send").click();
  await receipt.locator(".portal-receipt__requested", { hasText: "goes back to the card that paid" }).waitFor();
  await page.screenshot({ path: `${shots}/receipt-card-refund.png` });

  // PhoneRenew moment=ended method=card: buy the same bundle again, by card, at the card total.
  await store.transaction((s) => {
    const owner = s.customers.find((c) => String(c.phone).endsWith("670000888"));
    for (const v of s.vouchers.filter((v) => v.customerId === owner.id)) { v.status = "expired"; v.expiresAt = new Date(Date.now() - 60000).toISOString(); }
  });
  await page.goto("about:blank");
  await page.goto(`${portal}/dashboard#home`);
  const renew = page.locator("[data-renew-card]");
  await renew.waitFor();
  assert.match(await renew.innerText(), /4,140 XAF incl\. card payment fee · Card/);
  await page.screenshot({ path: `${shots}/renew-card.png` });

  // PhoneBuyBundle step=pay method=card, signed in: the account's email, no phone number; then in French.
  await page.goto(`${portal}/onboarding.html?plan=unlimited-7d-2`);
  await page.locator('[data-phone-network="card"]').click();
  await page.locator('#purchase [name="email"]').waitFor({ state: "visible" });
  assert.equal(await page.locator('#purchase [name="email"]').inputValue(), "guest@example.test");
  await page.screenshot({ path: `${shots}/pay-card-signed-in.png` });
  // French, in its own tab: the page language is set the way the other French journeys set it.
  const french = await context.newPage();
  french.on("pageerror", (error) => errors.push(error.message));
  await french.addInitScript(() => {
    const set = () => { if (document.documentElement && document.documentElement.lang !== "fr") document.documentElement.lang = "fr"; };
    set(); new MutationObserver(set).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["lang"] });
  });
  await french.goto(`${portal}/onboarding.html?plan=unlimited-7d-2`);
  await french.locator('[data-phone-network="card"]').click();
  await french.locator("#phoneCostHost", { hasText: "Frais de paiement par carte (3,5 %)" }).waitFor();
  assert.equal(await french.locator('[data-phone-network="card"]').innerText(), "Carte");
  assert.match(await french.locator("#balanceNote").innerText(), /NDAHI ne voit jamais son numéro/);
  await french.screenshot({ path: `${shots}/pay-card-fr.png` });
  await french.close();

  // PhonePaymentFailed reason=cardDeclined: the bank said no; Retry or Mobile Money.
  await page.locator('[data-phone-network="card"]').click();
  cardOutcome = "declined"; pageAnswer = "failed";
  await Promise.all([page.waitForURL(`${cardHost}/**`), page.locator("#requestPayment").click()]);
  await Promise.all([page.waitForURL(`${portal}/**`), page.locator("#back").click()]);
  await page.locator("#paymentFailedTitle", { hasText: "Card declined" }).waitFor();
  assert.match(await page.locator("#paymentFailed").innerText(), /Your card wasn't charged\./);
  assert.match(await page.locator("#paymentFailed").innerText(), /Pay with Mobile Money instead/);
  assert.equal(await page.locator("#paymentFailedMethod").innerText(), "Visa •••• 4242", "the card the bank declined");
  assert.equal(await page.locator("#paymentFailedBundle").innerText(), "Personal Unlimited · 7 days · 2 devices");
  assert.equal((await store.snapshot()).payments.find((p) => p.id === made.at(-1).id).failureCode, "card_declined");
  await page.screenshot({ path: `${shots}/card-declined.png` });

  // Retry, paid: PhoneBuyBundle step=activating method=card names Flutterwave and the card.
  // The step shows while this device connects, so it runs with this device's Wi-Fi
  // details and the connect request held, in a tab of its own (no service worker).
  await page.locator("#paymentFailedRetry").click();
  await page.locator('[data-phone-network="card"][aria-pressed="true"]').waitFor();
  const holding = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, serviceWorkers: "block", storageState: await context.storageState() });
  await holding.route("**/*", cardRoute);
  const paying = await holding.newPage(), signedIn = page;
  page = paying;
  paying.on("pageerror", (error) => errors.push(error.message));
  await paying.route(`${api}/api/account/device-management/connect`, () => {});
  await paying.goto(`${portal}/onboarding.html?plan=unlimited-7d-2&mac=AA%3ABB%3ACC%3ADD%3AEE%3A31&address=10.20.0.31`);
  await paying.locator('[data-phone-network="card"]').click();
  await paying.locator('#purchase [name="email"]').waitFor({ state: "visible" });
  cardOutcome = "paid"; pageAnswer = "successful";
  await Promise.all([paying.waitForURL(`${cardHost}/**`), paying.locator("#requestPayment").click()]);
  await Promise.all([paying.waitForURL(`${portal}/onboarding.html**`), paying.locator("#back").click()]);
  await paying.locator("#phoneStage", { hasText: /Flutterwave confirmed 4,140 XAF · Visa •••• 4242/ }).waitFor({ timeout: 30000 });
  await paying.evaluate(() => document.fonts.ready);
  await paying.screenshot({ path: `${shots}/card-activating.png` });
  await holding.close();
  page = signedIn;
  assert.deepEqual(errors, []);
  console.log("PASS signed in: refund to the card, buy again by card, French, declined, then paid");

  // PhoneBuyForOther kind=wisp method=card: the WISP bundle by card.
  cardOutcome = "pending";
  await page.goto("about:blank");
  // Home WISP is offered only while Home is on; this step reads it as on.
  const homeOn = (route) => route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": portal, "access-control-allow-credentials": "true" }, body: JSON.stringify({ enabled: true }) });
  await page.route(`${api}/api/home/config`, homeOn);
  await page.goto(`${portal}/gift.html`);
  await page.locator("#giftPhone").fill("670000555");
  await page.locator("#giftWho [type=submit]").click();
  await page.locator("#giftMethods").waitFor();
  await page.locator("[data-phone-kind]", { hasText: "Home WISP Unlimited" }).click();
  await page.locator('[data-gift-method="card"]').click();
  await page.locator(".gift__cost", { hasText: "50,000 XAF" }).waitFor();
  assert.match(await page.locator(".gift__cost").innerText(), /Card Payment Fee \(3\.5%\)[\s\S]*1,750 XAF[\s\S]*51,750 XAF/);
  await page.screenshot({ path: `${shots}/gift-card-wisp.png` });
  await page.unroute(`${api}/api/home/config`, homeOn);
  assert.deepEqual(errors, []);
  console.log("PASS Buy for someone else: the Home WISP bundle by card");

  // The store, signed in (canvas: PhoneCheckout method=card): the email instead of the number, then the card page.
  cardOutcome = "pending"; pageAnswer = "successful";
  await page.goto("about:blank");
  await page.goto(`${portal}/dashboard#checkout/${product.id}/1`);
  await page.locator("#shopCheckout").waitFor();
  assert.deepEqual(await page.locator(".portal-shop__method span").allTextContents(), ["MTN MoMo", "Orange Money", "Card"]);
  await page.locator('.portal-shop__method:has(input[value="card"])').click();
  assert.ok(await page.locator("#shopEmailField").isVisible());
  assert.ok(!(await page.locator("#shopPayerField").isVisible()));
  assert.equal(await page.locator('#shopCheckout [name="email"]').inputValue(), "guest@example.test");
  assert.match(await page.locator("#shopCost").innerText(), /Card Payment Fee \(3\.5%\)[\s\S]*875 FCFA[\s\S]*25,875 FCFA/);
  await page.screenshot({ path: `${shots}/shop-card.png` });
  await Promise.all([page.waitForURL(`${cardHost}/**`), page.locator('#shopCheckout [type="submit"]').click()]);
  const order = made.at(-1);
  assert.equal(order.chargeAmount, 25875);
  assert.match(order.returnUrl, /\/dashboard\?card=1$/);
  // Flutterwave has confirmed by the time the customer is back: the order checks by itself.
  cardOutcome = "paid";
  await Promise.all([page.waitForURL(`${portal}/**`), page.locator("#back").click()]);
  await page.locator(".portal-shop__state--done").waitFor();
  const paidOrder = (await store.snapshot()).storeOrders.find((o) => o.payment.id === order.id);
  assert.deepEqual(paidOrder.payment.card, { brand: "Visa", last4: "4242" });
  assert.deepEqual(errors, []);
  console.log("PASS signed in, a store order by card");

  // The store as a guest (canvas: PhoneGuestCheckout method=card), in a fresh browser.
  const guest = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
  await guest.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === cardHost) {
      const id = url.pathname.split("/").pop(), sent = made.find((m) => m.id === id), back = new URL(sent.returnUrl);
      back.searchParams.set("status", pageAnswer); back.searchParams.set("tx_ref", id);
      return route.fulfill({ status: 200, contentType: "text/html", body: `<title>Flutterwave</title><a id="back" href="${back.href}">Back</a>` });
    }
    return !fixtureOrigins.has(url.origin) ? route.abort("blockedbyclient") : route.continue();
  });
  page = await guest.newPage();
  page.setDefaultTimeout(20000);
  page.on("pageerror", (error) => errors.push(error.message));
  cardOutcome = "pending"; pageAnswer = "cancelled";
  await page.goto(`${storeSite}/#product/${product.id}`);
  await page.locator("#buy").click();
  await page.locator("#checkoutGuest").click();
  await page.locator("#name").fill("Store Guest");
  await page.locator("#payerPhone").fill("670000777");
  await page.locator('.method:has(input[value="card"])').click();
  assert.equal(await page.locator("#payerName").innerText(), "Phone number");
  assert.match(await page.locator("#emailNote").innerText(), /for your receipt and tracking link/);
  assert.match(await page.locator("#checkoutCost").innerText(), /Card Payment Fee \(3\.5%\)/);
  // By card the email is required: nothing is sent without it.
  const before = made.length;
  assert.equal(await page.locator("#email").evaluate((input) => input.required), true);
  await page.locator("#payButton").click();
  assert.equal(made.length, before);
  await page.locator("#email").fill("store.guest@example.test");
  await page.screenshot({ path: `${shots}/store-guest-card.png` });
  await Promise.all([page.waitForURL(`${cardHost}/**`), page.locator("#payButton").click()]);
  assert.match(made.at(-1).returnUrl, new RegExp(`^${storeSite}/\\?card=1$`));
  await Promise.all([page.waitForURL(`${storeSite}/**`), page.locator("#back").click()]);
  await page.locator("#checkoutTitle", { hasText: "Pay with your card" }).waitFor();
  await page.screenshot({ path: `${shots}/store-guest-wait.png` });
  // Change payment: the unpaid card order is cancelled and the details come back.
  await page.locator("#changePayment").click();
  await page.locator("#checkoutForm").waitFor();
  await page.locator('.method:has(input[value="card"])').click();
  if (!(await page.locator("#email").inputValue())) await page.locator("#email").fill("store.guest@example.test");
  pageAnswer = "successful";
  await Promise.all([page.waitForURL(`${cardHost}/**`), page.locator("#payButton").click()]);
  cardOutcome = "paid";
  await Promise.all([page.waitForURL(`${storeSite}/**`), page.locator("#back").click()]);
  await page.waitForURL(/#order\//);
  const guestOrder = (await store.snapshot()).storeOrders.find((o) => o.payment.id === made.at(-1).id);
  assert.equal(guestOrder.payment.status, "paid");
  assert.deepEqual(errors, []);
  console.log("PASS a guest store order by card: card page closed, change payment, then paid");

  // In the Wi-Fi sign-in pop-up (the hotspot opens the portal with the device's
  // MAC and address): the device gets its short pass, then the card page opens
  // in the same tab. Refused, the customer stays here and is told why.
  const wifi = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
  await wifi.route("**/*", cardRoute);
  const popup = await wifi.newPage();
  popup.setDefaultTimeout(20000);
  popup.on("pageerror", (error) => errors.push(error.message));
  pageAnswer = "cancelled"; cardOutcome = "pending";
  await popup.goto(`${portal}/onboarding.html?plan=unlimited-7d-2&mac=aa:bb:cc:00:11:22&address=10.5.50.20`);
  await popup.locator('[data-phone-network="card"]').click();
  await popup.locator('#purchase [name="phone"]').fill("670000555");
  await popup.locator('#purchase [name="email"]').fill("popup@example.test");
  await Promise.all([popup.waitForURL(`${cardHost}/**`), popup.locator("#requestPayment").click()]);
  const viaPass = made.at(-1);
  assert.deepEqual(passes.at(-1), { paymentId: viaPass.id, mac: "AA:BB:CC:00:11:22", address: "10.5.50.20", minutes: 10 });
  assert.equal(wifi.pages().length, 1, "no new tab or window");
  assert.equal((await store.snapshot()).payments.find((p) => p.id === viaPass.id).cardPass.mac, "AA:BB:CC:00:11:22");
  await Promise.all([popup.waitForURL(`${portal}/**`), popup.locator("#back").click()]);
  await popup.locator("#paymentFailed:not([hidden])").waitFor();
  const ended = await store.snapshot();
  assert.ok(ended.payments.find((p) => p.id === viaPass.id).cardPass.endedAt, "closing the card page ends the pass");
  assert.ok(ended.routerCommands.some((c) => c.id === `router:revoke_card_pass:${viaPass.id}`));
  // Retry while the router refuses: no card page, the reason on the wait screen.
  passAnswer = "unavailable";
  await popup.locator("#paymentFailedRetry").click();
  await popup.locator("#requestPayment").click();
  await popup.locator("#message", { hasText: "The card page can't open on this Wi-Fi right now" }).waitFor();
  assert.ok(popup.url().startsWith(portal), "stays in the portal");
  assert.equal(passes.filter((p) => p.mac === "AA:BB:CC:00:11:22").length, 2, JSON.stringify(passes));
  await popup.screenshot({ path: `${shots}/card-pass-refused.png` });
  assert.deepEqual(errors, []);
  console.log("PASS in the Wi-Fi sign-in pop-up: pass first, card page in the same tab; refused, the customer stays and is told why");

  // PhoneBuyBundle step=wait method=card cardResult=checking (#745): back from the
  // card page while Flutterwave can't be reached. Still checking, never "not
  // charged", no second card payment; then Flutterwave confirms it, once.
  const checking = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
  await checking.route("**/*", cardRoute);
  const checkingPage = await checking.newPage();
  page = checkingPage;
  checkingPage.setDefaultTimeout(20000);
  checkingPage.on("pageerror", (error) => errors.push(error.message));
  pageAnswer = "cancelled"; cardOutcome = "outage"; passAnswer = "granted";
  await checkingPage.goto(`${portal}/onboarding.html?plan=unlimited-7d-2`);
  await checkingPage.locator('[data-phone-network="card"]').click();
  await checkingPage.locator('#purchase [name="phone"]').fill("670000444");
  await checkingPage.locator('#purchase [name="email"]').fill("checking@example.test");
  await Promise.all([checkingPage.waitForURL(`${cardHost}/**`), checkingPage.locator("#requestPayment").click()]);
  const unknown = made.at(-1);
  await Promise.all([checkingPage.waitForURL(`${portal}/**`), checkingPage.locator("#back").click()]);
  await checkingPage.locator("#phoneStageTitle", { hasText: "Checking your card payment" }).waitFor();
  const checkingText = await checkingPage.locator("#phoneStage").innerText();
  assert.match(checkingText, /We're still checking your card payment\. Don't pay again\./);
  assert.match(checkingText, /whether your card was charged 4,140 XAF/);
  assert.doesNotMatch(checkingText, /wasn't charged/);
  assert.equal(await checkingPage.locator("#cardReopen").count(), 0, "no way back to the card page");
  assert.equal(await checkingPage.locator("[data-payment-failed]").count(), 0, "no Payment didn't go through?");
  assert.equal(await checkingPage.locator("#paymentFailed:not([hidden])").count(), 0);
  assert.equal(await checkingPage.locator("#phoneStage a.buy-phone__problem").getAttribute("href"), "/help#payment");
  await checkingPage.evaluate(() => document.fonts.ready);
  await checkingPage.screenshot({ path: `${shots}/card-still-checking.png` });
  const held = (await store.snapshot()).payments.find((p) => p.id === unknown.id);
  assert.equal(held.status, "pending");
  assert.ok(held.cardCheckingSince);
  // A second card payment for this number, from another phone, is refused before any card
  // page. (Another tab of this one offers to resume the saved checkout instead.)
  const otherPhone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
  await otherPhone.route("**/*", cardRoute);
  const second = await otherPhone.newPage();
  second.on("pageerror", (error) => errors.push(error.message));
  await second.goto(`${portal}/onboarding.html?plan=unlimited-7d-2`);
  await second.locator('[data-phone-network="card"]').click();
  await second.locator('#purchase [name="phone"]').fill("670000444");
  await second.locator('#purchase [name="email"]').fill("checking@example.test");
  const sentBefore = made.length;
  await second.locator("#requestPayment").click();
  await second.locator("#message", { hasText: "We're still checking your card payment. Don't pay again." }).waitFor();
  assert.equal(made.length, sentBefore, "no second card page");
  await second.screenshot({ path: `${shots}/card-still-checking-refused.png` });
  await otherPhone.close();
  // The same screen in French (a reload picks the card checkout up again).
  await checkingPage.addInitScript(() => {
    const set = () => { if (document.documentElement && document.documentElement.lang !== "fr") document.documentElement.lang = "fr"; };
    set(); new MutationObserver(set).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["lang"] });
  });
  await checkingPage.reload();
  await checkingPage.locator("#phoneStageTitle", { hasText: "Vérification de votre paiement par carte" }).waitFor();
  assert.match(await checkingPage.locator("#phoneStage").innerText(), /Nous vérifions encore votre paiement par carte\. Ne payez pas à nouveau\./);
  await checkingPage.evaluate(() => document.fonts.ready);
  await checkingPage.screenshot({ path: `${shots}/card-still-checking-fr.png` });
  // Flutterwave answers: paid. The screen finds it by itself at the next check.
  cardOutcome = "paid";
  await store.transaction((s) => { s.payments.find((p) => p.id === unknown.id).nextVerificationAt = new Date(Date.now() - 1000).toISOString(); });
  await checkingPage.waitForURL(/\/login\?setup=checkout/, { timeout: 30000 }); // v2 sends a paid checkout to Sign in (#762)
  const afterCheck = await store.snapshot();
  assert.equal(afterCheck.payments.find((p) => p.id === unknown.id).status, "paid");
  assert.equal(afterCheck.vouchers.filter((v) => v.paymentId === unknown.id).length, 1, "one bundle");
  await checking.close();
  assert.deepEqual(errors, []);
  console.log("PASS back from the card page while Flutterwave is unreachable: still checking, no second card payment, then paid once");
} catch (error) {
  if (page) {
    await page.screenshot({ path: "/tmp/ndahi-card-checks/failure.png" }).catch(() => {});
    console.error("At", page.url(), "message:", await page.locator("#message, #shopCheckoutMessage, #shopOrderMessage").allInnerTexts().catch(() => ""));
  }
  throw error;
} finally {
  await browser?.close();
  await close(server); await close(website); await close(shopSite);
}
