import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { mkdir } from "node:fs/promises";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { hashSecret } from "../../lib/security.mjs";
import { seedCatalogue } from "../../lib/catalogue.mjs";
import { lowContrastText } from "../../scripts/ui-checks.mjs";

// Buy for someone else (#255, canvas: PhoneBuyForOther): at /gift.html (Internet
// no longer links to it, as drawn: owner, 27 Nov, #355), the
// number shows the one case that applies; pick a bundle and a note; pay with
// your own number; the done screen says what happened and gives the code and
// QR. Each kind of number: no account, an account, a bundle running.

const listen = (server) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };
const text = async (locator) => (await locator.evaluate((el) => el.innerText)).replace(/\s+/g, " ").trim();
const later = (hours) => new Date(Date.now() + hours * 36e5).toISOString();

test("a customer buys bundles for three kinds of number", { timeout: 240000 }, async (t) => {
  const secret = "redesign-gift-purchase", store = createStore({ persistent: false });
  await store.transaction((s) => {
    s.customers.push({ id: "c-buyer", name: "Amina Nfor", phone: "670001245", email: "amina@example.test", emailVerifiedAt: later(-100) },
      { id: "c-mama", name: "Mama Ngum", phone: "670008821" }, { id: "c-papa", name: "Papa Ngum", phone: "670008822" });
    s.dashboardSessions.push({ id: "sess", customerId: "c-buyer", role: "customer", tokenHash: hashSecret("buyer", secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" });
    s.vouchers.push({ id: "v-buyer", customerId: "c-buyer", planId: "weekly", code: "NC-BUYR-0001", status: "active", activatedAt: later(-24), expiresAt: later(100), quotaBytes: 5e9, usedBytes: 1e9, deviceLimit: 1, routerSyncStatus: "synchronized" },
      { id: "v-papa", customerId: "c-papa", planId: "weekly", code: "NC-PAPA-0001", status: "active", activatedAt: later(-24), expiresAt: later(72), quotaBytes: 5e9, usedBytes: 1e9, deviceLimit: 1 });
  });
  const apiPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`;
  const portalServer = await listen(createStaticServer("customer", { apiUrl: api, env: { NODE_ENV: "test" } }));
  const portal = `http://127.0.0.1:${portalServer.address().port}`;
  const apiServer = createServer({ store, validateConfig: false, env: { NODE_ENV: "test", CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false", CUSTOMER_APP_URL: portal,
    // A synthetic 2% MTN fee rule (not MeSomb's rate): the fee and total come from the server (#297).
    PAYMENT_MODE: "mock", PAYMENT_FEE_MTN: "percent=2", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } });
  await new Promise((resolve) => apiServer.listen(apiPort, "127.0.0.1", resolve));
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(portalServer); });
  const screenshots = "/tmp/ndahi-gift-purchase";
  await mkdir(screenshots, { recursive: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: "Africa/Douala" });
  await context.route("**/*", (route) => [api, portal].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
  await context.addCookies([{ name: "customer_session", value: "buyer", url: `${api}/api/account`, httpOnly: true, sameSite: "Lax" }, { name: "ndahi_ui", value: "v2", url: portal, sameSite: "Lax" }]);
  const page = await context.newPage(), errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const check = async (label) => {
    assert.deepEqual(await lowContrastText(page), [], `contrast: ${label}`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `overflow: ${label}`);
    await page.screenshot({ path: `${screenshots}/${label}.png` });
  };
  const pay = async (number, name, label) => {
    await page.getByLabel("Their phone number").fill(number);
    await page.getByLabel("Their name (optional)").fill(name);
    const card = page.locator(".gift__card--on");
    await card.waitFor();
    if (label) await check(`${label}-who`);
    const caseText = await text(card);
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("heading", { name: `Pick a bundle for ${name}` }).waitFor();
    assert.equal(await page.getByRole("radio", { name: /Weekly/ }).getAttribute("aria-checked"), "true", "the buyer's own plan is chosen to start with");
    await page.getByLabel("Add a note (optional)").fill("For your calls with the family ❤");
    // The 24 Nov board: the price, the 2% fee and the total, the wallet notice and Pay Now (#364).
    assert.equal(await text(page.locator(".gift__cost")), "Bundle Price 1,000 XAF Mobile Payment Fee (2%) 20 XAF Total to Pay 1,020 XAF");
    assert.equal(await text(page.locator(".gift__notice")), "Ensure you have at least 1,020 XAF in your MTN MoMo wallet (includes 2% mobile payment fee). Keep your screen unlocked to enter your PIN.");
    if (label) await check(`${label}-plan`);
    await page.getByRole("button", { name: "Pay Now" }).click();
    await page.getByRole("heading", { name: "Approve on your phone" }).waitFor();
    assert.equal(await text(page.locator(".gift__text")), "An MTN MoMo request for 1,020 XAF (incl. 20 XAF fee) was sent to your number. This screen updates by itself.");
    if (label) await check(`${label}-wait`);
    const payment = (await store.snapshot()).payments.find((p) => p.gift && !["paid", "failed", "expired"].includes(p.status));
    assert.ok(payment, JSON.stringify((await store.snapshot()).payments.map((p) => [p.status, p.failureReason, p.providerStatus, p.provider, p.network, p.payerPhone])));
    assert.equal((await fetch(`${api}/api/payments/${payment.id}/confirm`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 200);
    await page.getByRole("button", { name: "Check status" }).click();
    return caseText;
  };

  // At /gift.html; Internet no longer links to it (owner, #355).
  await page.goto(`${portal}/gift.html`);
  await page.getByRole("heading", { name: "Who is it for?" }).waitFor();
  assert.equal(await text(page.locator("#giftStep")), "Step 1 of 3");

  // Your own number is refused.
  await page.getByLabel("Their phone number").fill("670001245");
  await page.getByRole("alert").filter({ hasText: "That's your own number." }).waitFor();

  // No account: a code to pass on.
  assert.equal(await pay("670008899", "Mama Ngum", "no-account"),
    "No NDAHI account yet We'll give you a code to send them. They claim it with the code and their own number, so nobody else can use it.");
  await page.getByRole("heading", { name: "Paid — now send it" }).waitFor();
  assert.equal(await text(page.locator(".gift__text")), "Send Mama Ngum the code or show them the QR. They claim it with the code and their number 6•• •• 88 99, and the 7 days start when they choose.");
  const voucher = page.getByRole("region", { name: "Gift voucher" });
  assert.match(await text(voucher), /^FOR MAMA NGUM · WEEKLY [A-Z0-9]{4}-[A-Z0-9]{4}$/, "the code as on the slip, without NC-");
  await voucher.getByRole("img", { name: /^QR code for voucher [A-Z0-9]{4}-[A-Z0-9]{4}$/ }).waitFor();
  await page.getByRole("button", { name: "Share code" }).waitFor();
  assert.equal(await page.getByRole("link", { name: "See it in Activity" }).getAttribute("href"), "/dashboard#activity");
  await check("no-account-done");
  const reserved = (await store.snapshot()).vouchers.find((v) => v.reservation?.phone === "670008899");
  assert.deepEqual([reserved.status, reserved.reservation.note], ["available", "For your calls with the family ❤"]);

  // An account: it goes straight in.
  await page.goto(`${portal}/gift.html`);
  assert.equal(await pay("670008821", "Mama Ngum", "account"),
    "Mama Ngum · NDAHI customer It goes straight to their account and they get a notification. No code to pass on.");
  await page.getByRole("heading", { name: "Sent to Mama Ngum" }).waitFor();
  await page.getByRole("button", { name: "Share code anyway" }).waitFor();
  await check("account-done");

  // A bundle running: saved until it ends.
  await page.goto(`${portal}/gift.html`);
  const busy = await pay("670008822", "Papa Ngum", "active");
  assert.match(busy, /^Papa Ngum · bundle active until \d{1,2} [A-Z][a-z]{2} They can only use it once their current bundle ends\. It's saved in their account until then\.$/);
  await page.getByRole("heading", { name: "Saved for Papa Ngum" }).waitFor();
  assert.match(await text(page.locator(".gift__text")), /^It's waiting in their account\. They can start it once their current bundle ends on \d{1,2} [A-Z][a-z]{2}\. They've been notified\.$/);
  await check("active-done");
  const s = await store.snapshot();
  assert.equal(s.vouchers.filter((v) => v.giftedBy === "c-buyer").length, 3);
  assert.equal(s.vouchers.find((v) => v.id === "v-buyer").status, "active", "the buyer's own bundle is untouched");
  assert.deepEqual(errors, []);
  await context.close();
});

// The Unlimited catalogue: Buy a bundle's picker (owner, 2 Dec): How long?, How
// many devices? and the selected bundle, its lines about the recipient. Home
// WISP is a tab only while Home is on (owner, #364), and without a verified fee
// rule the foot shows the price and says the fee is in the operator prompt.
test("buying for someone else picks the Unlimited bundle as on Buy a bundle", { timeout: 180000 }, async (t) => {
  const secret = "redesign-gift-unlimited", store = createStore({ persistent: false });
  await store.transaction((s) => {
    seedCatalogue(s, new Date()); s.catalogue.mode = "unlimited";
    s.customers.push({ id: "c-buyer", name: "Amina Nfor", phone: "670001245", email: "amina@example.test", emailVerifiedAt: later(-100) });
    s.dashboardSessions.push({ id: "sess", customerId: "c-buyer", role: "customer", tokenHash: hashSecret("buyer", secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" });
  });
  const apiPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`;
  const portalServer = await listen(createStaticServer("customer", { apiUrl: api, env: { NODE_ENV: "test" } }));
  const portal = `http://127.0.0.1:${portalServer.address().port}`;
  const apiServer = createServer({ store, validateConfig: false, env: { NODE_ENV: "test", CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false", CUSTOMER_APP_URL: portal,
    PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } });
  await new Promise((resolve) => apiServer.listen(apiPort, "127.0.0.1", resolve));
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(portalServer); });
  const open = async ({ home = false, lang } = {}) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: "Africa/Douala", locale: lang === "fr" ? "fr-FR" : "en-US" });
    await context.route("**/*", (route) => [api, portal].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    if (home) await context.route("**/api/home/config", (route) => route.fulfill({ json: { enabled: true } }));
    if (lang === "fr") await context.addInitScript(() => { try { localStorage.setItem("ndahi-lang", "fr"); } catch {} });
    await context.addCookies([{ name: "customer_session", value: "buyer", url: `${api}/api/account`, httpOnly: true, sameSite: "Lax" }, { name: "ndahi_ui", value: "v2", url: portal, sameSite: "Lax" }]);
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${portal}/gift.html`);
    await page.locator("#giftPhone").fill("670008899");
    await page.locator("#giftName").fill("Mama Ngum");
    await page.locator(".gift__card--on").waitFor();
    await page.locator("#giftWho button[type=submit]").click();
    await page.locator("#giftPlan").waitFor();
    return { context, page, errors };
  };

  // Home is off: no tabs; How long? and How many devices?, 7 days for 2 devices to start with.
  const { context, page, errors } = await open();
  const chips = (name) => page.getByRole("group", { name }).getByRole("button");
  const card = page.getByRole("region", { name: "Selected bundle" });
  assert.equal(await page.getByRole("tab").count(), 0, "Home WISP is hidden while Home is off");
  assert.deepEqual(await chips("How long?").allInnerTexts(), ["5 hours", "24 hours", "7 days", "30 days"]);
  assert.equal(await page.getByRole("button", { name: "7 days" }).getAttribute("aria-pressed"), "true");
  assert.equal(await page.getByRole("button", { name: "2 devices, 4,000 XAF" }).getAttribute("aria-pressed"), "true");
  assert.equal(await text(card), "Personal Unlimited · 7 days · 2 devices 4,000 XAF Unlimited data 2 device slots, tied to their devices when they sign in Restricts sharing: hotspot and router sharing won’t work Time starts when they first connect");
  assert.equal(await page.getByRole("radio").count(), 0, "no list of cards");
  // 5 hours is sold for 1 device only: the others say Not offered and can't be picked.
  await page.getByRole("button", { name: "5 hours" }).click();
  assert.equal(await page.getByRole("button", { name: "5 hours" }).evaluate((el) => el === document.activeElement), true, "the chip keeps focus");
  assert.equal(await text(card.locator(".buy-phone__card-head")), "Personal Unlimited · 5 hours · 1 device 250 XAF");
  assert.equal(await page.getByRole("button", { name: "2 devices, Not offered" }).isDisabled(), true);
  // 24 hours for 1 device, then 7 days keeps the device count, then 2 devices.
  await page.getByRole("button", { name: "24 hours" }).click();
  assert.equal(await text(card.locator(".buy-phone__card-head")), "Personal Unlimited · 24 hours · 1 device 500 XAF");
  await page.getByRole("button", { name: "7 days" }).click();
  assert.equal(await text(card.locator(".buy-phone__card-head")), "Personal Unlimited · 7 days · 1 device 2,500 XAF");
  await page.getByLabel("Add a note (optional)").fill("For the week");
  await page.getByRole("button", { name: "2 devices, 4,000 XAF" }).click();
  assert.equal(await page.getByLabel("Add a note (optional)").inputValue(), "For the week", "the note stays while choosing");
  // No verified fee: the price, the fee in the operator prompt, and the notice without a total.
  assert.equal(await text(page.locator(".gift__cost")), "Bundle Price 4,000 XAF The Mobile Money fee will appear in the operator prompt, before you approve.");
  assert.equal(await text(page.locator(".gift__notice")), "Ensure your MTN MoMo wallet covers 4,000 XAF plus the fee shown in the operator prompt. Keep your screen unlocked to enter your PIN.");
  assert.deepEqual(await lowContrastText(page), []);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  // The picker looks as on Buy a bundle: the same chip and card styles.
  assert.deepEqual(await page.evaluate(() => {
    const css = (selector, props) => { const style = getComputedStyle(document.querySelector(selector)); return props.map((prop) => style[prop]); };
    return [css('[aria-pressed="true"].buy-phone__chip', ["minHeight", "borderTopWidth", "borderTopLeftRadius", "fontSize", "fontWeight"]), css(".buy-phone__card", ["borderTopLeftRadius", "paddingTop"])];
  }), [["46px", "2px", "12px", "14px", "600"], ["16px", "14px"]]);
  await page.screenshot({ path: "/tmp/ndahi-gift-purchase/unlimited-plan.png", fullPage: true });
  await page.getByRole("button", { name: "Pay Now" }).click();
  await page.getByRole("heading", { name: "Approve on your phone" }).waitFor();
  const payment = (await store.snapshot()).payments.find((p) => p.gift);
  assert.equal(payment.planId, "unlimited-7d-2");
  assert.equal((await fetch(`${api}/api/payments/${payment.id}/confirm`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 200);
  await page.getByRole("button", { name: "Check status" }).click();
  await page.getByRole("heading", { name: "Paid — now send it" }).waitFor();
  assert.match(await text(page.getByRole("region", { name: "Gift voucher" })), /^FOR MAMA NGUM · PERSONAL UNLIMITED [A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.deepEqual(errors, []);
  await context.close();

  // Home is on: the two tabs; Home WISP has no How long? or devices.
  const home = await open({ home: true });
  assert.deepEqual(await home.page.getByRole("tab").allInnerTexts(), ["Personal Unlimited", "Home WISP Unlimited"]);
  await home.page.getByRole("tab", { name: "Home WISP Unlimited" }).click();
  assert.equal(await home.page.getByRole("tab", { name: "Home WISP Unlimited" }).getAttribute("aria-selected"), "true");
  assert.equal(await home.page.getByRole("group", { name: "How long?" }).count(), 0);
  assert.equal(await text(home.page.getByRole("region", { name: "Selected bundle" })), "Home WISP Unlimited · 30 days 50,000 XAF Unlimited data for 30 days They share it with their household through a supported WISP router They register their router after claiming it Time starts when they first connect");
  // The arrow keys move between the tabs.
  await home.page.keyboard.press("ArrowLeft");
  assert.equal(await home.page.getByRole("tab", { name: "Personal Unlimited" }).getAttribute("aria-selected"), "true");
  assert.deepEqual(home.errors, []);
  await home.context.close();

  // French.
  const fr = await open({ lang: "fr" });
  await fr.page.getByRole("button", { name: "30 jours" }).click();
  await fr.page.getByRole("button", { name: "4 appareils, 20 000 XAF" }).click();
  assert.equal(await text(fr.page.locator(".buy-phone__card")), "Personal Unlimited · 30 jours · 4 appareils 20 000 XAF Données illimitées 4 appareils, liés à leurs appareils quand ils se connectent Partage limité : le partage de connexion et les routeurs ne fonctionnent pas Le temps démarre à leur première connexion");
  assert.equal(await fr.page.getByRole("button", { name: "Payer maintenant" }).count(), 1);
  assert.deepEqual(fr.errors, []);
  await fr.context.close();
});
