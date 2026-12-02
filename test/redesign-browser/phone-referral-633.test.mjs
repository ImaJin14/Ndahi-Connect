import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { seedCatalogue } from "../../lib/catalogue.mjs";
import { hashSecret } from "../../lib/security.mjs";
import { balanceOf } from "../../lib/rewards.mjs";

// Did a friend invite you? (#633; canvas PhoneReferral and PhoneBuyBundle
// referral): the step between "I'm new" on the Wi-Fi page and Buy a bundle.
// Check answers valid or not found; a valid code is saved for the first
// checkout and shown on Review and pay; a saved valid code (a friend's link)
// skips the step; the payment's status tells the payer what became of the
// code. English and French. Local servers only, synthetic data.

const listen = (server) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };

test("a new customer types a friend's code before Buy a bundle; the payment says what became of it", { timeout: 180000 }, async (t) => {
  const secret = "redesign-referral-633", store = createStore({ persistent: false }), now = new Date();
  await store.transaction((s) => {
    seedCatalogue(s, now); s.catalogue.mode = "unlimited";
    s.rewardsSettings = { points: { enabled: true, enabledAt: "2025-09-01T00:00:00.000Z" }, referrals: { enabled: true, enabledAt: "2025-09-01T00:00:00.000Z" } };
    s.customers.push({ id: "amina", name: "Amina Ndi", phone: "+237670001245", referralCode: "AMINA-7K2", createdAt: "2026-09-01T08:00:00.000Z" });
    s.dashboardSessions.push({ id: "amina-session", customerId: "amina", tokenHash: hashSecret("amina-token", secret), csrfToken: "amina-csrf", expiresAt: "2099-01-01T00:00:00.000Z" });
  });
  const apiPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`;
  const portalServer = await listen(createStaticServer("customer", { apiUrl: api, env: { NODE_ENV: "test", CUSTOMER_UI_DEFAULT: "v2" } }));
  const portal = `http://127.0.0.1:${portalServer.address().port}`;
  const apiServer = createServer({ store, validateConfig: false, env: { NODE_ENV: "test", CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false",
    CUSTOMER_APP_URL: portal, PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", BOOTSTRAP_MODE: "false", BILLING_WORKER_ENABLED: "false",
    NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } });
  await new Promise((resolve) => apiServer.listen(apiPort, "127.0.0.1", resolve));
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(portalServer); });
  const open = async (path, { signedIn = false, lang = "en" } = {}) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await context.route("**/*", (route) => [api, portal].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    if (signedIn) await context.addCookies([{ name: "customer_session", value: "amina-token", url: `${api}/api/account`, httpOnly: true, sameSite: "Lax" }]);
    if (lang === "fr") await context.addInitScript(() => { try { localStorage.setItem("ndahi-lang", "fr"); } catch {} });
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => { if (message.type() === "error" && !/ERR_BLOCKED_BY_CLIENT/.test(message.text())) errors.push(message.text()); });
    await page.goto(portal + path);
    return { page, errors, context };
  };
  const text = (page, selector) => page.locator(selector).innerText().then((x) => x.replace(/\s+/g, " ").trim());


  // The Wi-Fi page's "I'm new" opens the step.
  let { page, errors, context } = await open("/hotspot");
  const fresh = page.locator(".portal-hotspot__opt--new");
  await fresh.waitFor();
  assert.match(await fresh.getAttribute("href"), /^\/referral\.html/);
  await context.close();

  ({ page, errors, context } = await open("/referral.html"));
  await page.locator("#referral:not([hidden])").waitFor();
  assert.equal(await text(page, ".referral__bar strong"), "New to NDAHI");
  assert.deepEqual([await page.locator("#referralBack").getAttribute("aria-label"), await page.locator("#referralBack").getAttribute("href")], ["Back", "/hotspot"]);
  assert.equal(await text(page, "#referralEyebrow"), "BEFORE YOU CHOOSE A BUNDLE");
  assert.equal(await text(page, "#referralTitle"), "Did a friend invite you?");
  // The points and the free bundle come from the settings.
  assert.equal(await text(page, "#referralLead"), "Enter their code: 100 bonus points for you after your first bundle (a free 24-hour bundle), and 200 for your friend.");
  assert.equal(await text(page, "#referralLabel"), "Your friend's referral code");
  assert.equal(await text(page, "#referralHelp"), "As your friend sent it, for example AMINA-7K2.");
  assert.equal(await page.locator("#referralCode").getAttribute("aria-describedby"), "referralHelp");
  assert.deepEqual((await page.locator(".referral__steps li").allInnerTexts()).map((x) => x.replace(/\s+/g, " ").trim()), ["1 Choose a bundle and pay from your own number. We set up your account with it.",
    "2 When the payment is confirmed, your 100 points land in Rewards.", "3 Swap points for bundles any time in Rewards."]);
  assert.equal(await text(page, "#referralFine"), "Only for a number new to NDAHI, once per number. Points can’t be exchanged for cash.");
  assert.deepEqual([await text(page, "#referralBuy"), await page.locator("#referralBuy").getAttribute("href"), await text(page, "#referralLogin"), await page.locator("#referralLogin").getAttribute("href")],
    ["Choose a bundle", "/onboarding.html", "I already have an account", "/login"]);
  for (const target of ["#referralBack", "#referralCode", "#referralCheck", "#referralBuy", "#referralLogin"]) assert.ok((await page.locator(target).boundingBox()).height >= 44, target + " is 44 px");

  // A code that isn't found: the alert takes focus, the field is marked, nothing is saved.
  await page.locator("#referralCode").fill("AMINA-7KZ");
  await page.locator("#referralCheck").click();
  await page.locator(".referral__invalid").waitFor();
  assert.equal(await text(page, ".referral__invalid"), "We couldn't find this code. Check it with your friend, or continue without it.");
  assert.equal(await page.locator(".referral__invalid").getAttribute("role"), "alert");
  assert.equal(await page.locator("#referralCode").getAttribute("aria-invalid"), "true");
  assert.equal(await page.evaluate(() => document.activeElement.id), "referralMessage", "focus goes to the message");
  assert.equal(await text(page, "#referralBuy"), "Continue without a code");
  assert.equal(await page.evaluate(() => localStorage.getItem("ndahi-referral")), null);

  // Valid, typed in lower case with spaces around it.
  await page.locator("#referralCode").fill("  amina-7k2 ");
  await page.keyboard.press("Enter");
  await page.locator(".referral__valid").waitFor();
  assert.equal(await text(page, ".referral__valid"), "✓ Amina invited you. Your 100 bonus points land in Rewards as soon as your first payment is confirmed. Remove");
  assert.equal(await page.locator("#referralCode").inputValue(), "AMINA-7K2");
  assert.equal(await page.locator("#referralCode").getAttribute("aria-invalid"), "false");
  assert.equal(await page.evaluate(() => document.activeElement.id), "referralMessage");
  assert.equal(await text(page, "#referralBuy"), "Choose my first bundle");
  assert.equal(await page.evaluate(() => localStorage.getItem("ndahi-referral")), "AMINA-7K2");
  assert.equal((await page.content()).includes("670001245"), false, "never the friend's number");
  // Remove clears it.
  await page.locator("#referralRemove").click();
  assert.equal(await page.locator(".referral__valid").count(), 0);
  assert.equal(await page.evaluate(() => localStorage.getItem("ndahi-referral")), null);
  assert.equal(await text(page, "#referralBuy"), "Choose a bundle");
  assert.equal(await page.locator("#referralCode").inputValue(), "");
  // Check again, then on to Buy a bundle: the row on Review and pay.
  await page.locator("#referralCode").fill("AMINA-7K2");
  await page.locator("#referralCheck").click();
  await page.locator(".referral__valid").waitFor();
  assert.deepEqual(errors, [], "the step itself logs nothing");
  errors.length = 0;
  page.removeAllListeners("console");
  await page.locator("#referralBuy").click();
  await page.waitForURL(/\/onboarding\.html$/);
  await page.locator("#phoneContinue:not([disabled])").waitFor();
  await page.getByRole("button", { name: "7 days" }).click();
  await page.getByRole("button", { name: "1 device, 2,500 XAF" }).click();
  await page.locator("#phoneContinue:not([disabled])").click();
  await page.getByRole("heading", { name: "Review and pay" }).waitFor();
  await page.locator(".buy-phone__friend").waitFor();
  assert.equal(await text(page, ".buy-phone__friend"), "Friend's code AMINA-7K2 +100 points after you pay");
  await page.getByRole("textbox", { name: "Mobile Money number", exact: true }).fill("690008821");
  const [sent] = await Promise.all([page.waitForRequest((request) => request.url() === `${api}/api/purchase` && request.method() === "POST"), page.locator("#requestPayment").click()]);
  assert.equal(sent.postDataJSON().referralCode, "AMINA-7K2");
  await page.getByRole("heading", { name: "Approve on your phone" }).waitFor();
  // Before payment the status says nothing about the code; once paid it tells the payer.
  const statuses = [];
  page.on("response", async (response) => { if (/\/api\/payments\/[^/]+\/status/.test(response.url()) && response.ok()) { try { statuses.push({ url: response.url(), body: await response.json() }); } catch {} } });
  await page.locator("#phoneCheck").click();
  for (let i = 0; i < 40 && !statuses.length; i++) await page.waitForTimeout(100);
  assert.ok(statuses.length && statuses.every((x) => x.body.referral === undefined), "nothing before payment");
  await page.getByRole("button", { name: "Simulate payment approval" }).click();
  let paid;
  for (let i = 0; i < 60 && !paid; i++) { paid = statuses.find((x) => x.body.payment?.status === "paid"); if (!paid) await page.waitForTimeout(250); }
  let s;
  for (let i = 0; i < 40; i++) { s = await store.snapshot(); if (s.referrals?.[0]?.status === "paid") break; await page.waitForTimeout(250); }
  assert.deepEqual([balanceOf(s, "amina"), s.payments[0].referralOutcome], [200, { status: "paid", code: "AMINA-7K2", firstName: "Amina", points: 100, referrerPoints: 200 }]);
  if (paid) assert.deepEqual(paid.body.referral, { status: "paid", code: "AMINA-7K2", firstName: "Amina", points: 100, referrerPoints: 200 });
  // Someone else asking for this payment's status learns nothing of the code.
  const other = await fetch(`${api}/api/payments/${s.payments[0].id}/status`);
  assert.equal((other.ok ? await other.json() : {}).referral, undefined, "only for the payer");
  await context.close();

  // The outcome line on the done step and on "You're online": paid, refused, held; English and French.
  ({ page, errors, context } = await open("/referral.html"));
  await page.locator("#referral:not([hidden])").waitFor();
  const line = (referral, lang) => page.evaluate(async ([value, language]) => { document.documentElement.lang = language; const { referralOutcomeLine } = await import("/buy-phone.js"); const host = document.createElement("div"); host.innerHTML = referralOutcomeLine(value); return [host.textContent, host.firstElementChild?.getAttribute("role") || "", host.firstElementChild?.className || ""]; }, [referral, lang]);
  assert.deepEqual(await line({ status: "paid", code: "AMINA-7K2", firstName: "Amina", points: 100, referrerPoints: 200 }, "en"), ["Your 100 bonus points are in Rewards, thanks to Amina’s invite. Amina gets 200.", "status", "buy-phone__referral"]);
  assert.deepEqual(await line({ status: "not_new", code: "AMINA-7K2" }, "en"), ["AMINA-7K2 wasn’t used: this number already had an NDAHI account. You still earn points on this bundle.", "status", "buy-phone__referral buy-phone__referral--refused"]);
  assert.equal((await line({ status: "held", code: "AMINA-7K2" }, "en"))[0], "Your bonus points arrive once we've checked the invite.");
  assert.deepEqual(await line({ status: "none", code: "AMINA-7K2" }, "en"), ["", "", ""]);
  assert.equal((await line({ status: "paid", code: "AMINA-7K2", firstName: "Amina", points: 100, referrerPoints: 200 }, "fr"))[0], "Vos 100 points bonus sont dans Récompenses, grâce à l’invitation de Amina. Amina reçoit 200 points.");
  await context.close();

  // A saved valid code (a friend's link) skips the step; a saved code that is no longer valid doesn't.
  ({ page, errors, context } = await open("/r/AMINA-7K2"));
  await page.waitForSelector("body[data-invite-state='valid']");
  await page.goto(portal + "/referral.html?mac=A4%3ABB%3ACC%3A00%3A11%3A22");
  await page.waitForURL(/\/onboarding\.html\?mac=/);
  await page.evaluate(() => localStorage.setItem("ndahi-referral", "GONE-999"));
  await page.goto(portal + "/referral.html");
  await page.locator("#referral:not([hidden])").waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("ndahi-referral")), null);
  await context.close();

  // French.
  ({ page, errors, context } = await open("/referral.html", { lang: "fr" }));
  await page.locator("#referral:not([hidden])").waitFor();
  assert.equal(await text(page, "#referralTitle"), "Un ami vous a invité ?");
  assert.equal(await text(page, "#referralLead"), "Entrez son code : 100 points bonus pour vous après votre premier forfait (un forfait de 24 heures gratuit), 200 pour votre ami.");
  await page.locator("#referralCode").fill("AMINA-7K2");
  await page.locator("#referralCheck").click();
  await page.locator(".referral__valid").waitFor();
  assert.equal(await text(page, ".referral__valid"), "✓ Amina vous a invité. Vos 100 points bonus arrivent dans Récompenses dès que votre premier paiement est confirmé. Retirer");
  assert.equal(await text(page, "#referralBuy"), "Choisir mon premier forfait");
  assert.deepEqual(errors, []);
  await context.close();

  // Referrals switched off: straight to Buy a bundle.
  await store.transaction((state) => { state.rewardsSettings.referrals.enabled = false; });
  ({ page, errors, context } = await open("/referral.html"));
  await page.waitForURL(/\/onboarding\.html$/);
  await context.close();
});
