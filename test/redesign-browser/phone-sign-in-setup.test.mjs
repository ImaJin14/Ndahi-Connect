import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { mkdir } from "node:fs/promises";
import argon2 from "argon2";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { lowContrastText } from "../../scripts/ui-checks.mjs";

// Create your PIN is part of Sign in (canvas: PhoneLogin, setup=checkout,
// voucher and expired; owner, 10 Dec, #762). A paid guest lands on
// /login?setup=checkout (an old /verify.html link redirects there), sees the
// masked number read-only and two PIN fields, and goes where the old page sent
// them. A used or late setup says it has ended. A voucher sign-in on an account
// without a PIN asks for one in the same place. Local servers only, synthetic
// data, every non-local request aborted.

const listen = (server) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };

test("Create your PIN in Sign in: paid guest, ended setup, voucher without a PIN, French", { timeout: 180000 }, async (t) => {
  const secret = "redesign-sign-in-setup", store = createStore({ persistent: false }), now = new Date();
  await store.transaction((s) => {
    s.customers.push({ id: "no-pin", name: "Synthetic Owner", phone: "670009910", createdAt: now.toISOString() });
    s.vouchers.push({ id: "v-no-pin", code: "NC-K7PM-42XQ", customerId: "no-pin", status: "active", planId: "weekly", createdAt: now.toISOString(),
      activatedAt: now.toISOString(), expiresAt: new Date(+now + 86400000).toISOString() });
  });
  const apiPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`;
  const portalServer = await listen(createStaticServer("customer", { apiUrl: api, env: { NODE_ENV: "test" } }));
  const portal = `http://127.0.0.1:${portalServer.address().port}`;
  const apiServer = createServer({ store, validateConfig: false, env: { NODE_ENV: "test", CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false",
    CUSTOMER_APP_URL: portal, PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", BOOTSTRAP_MODE: "false", BILLING_WORKER_ENABLED: "false",
    NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } });
  await new Promise((resolve) => apiServer.listen(apiPort, "127.0.0.1", resolve));
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(portalServer); });
  const screenshots = process.env.PHONE_SIGN_IN_SCREENSHOTS || "/tmp/ndahi-phone-sign-in";
  await mkdir(screenshots, { recursive: true });
  const box = (locator) => locator.evaluate((el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), bottom: Math.round(r.bottom), right: Math.round(r.right) }; });
  const open = async ({ lang } = {}) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await context.route("**/*", (route) => [api, portal].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    if (lang) await context.addInitScript((value) => localStorage.setItem("ndahi-lang", value), lang);
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    return { context, page, errors };
  };
  // A guest pays (mock Mobile Money) and the browser gets the one-use setup grant.
  const payAsGuest = (page, phone) => page.evaluate(async ({ api, phone }) => {
    const requestKey = Array.from(crypto.getRandomValues(new Uint8Array(20)), (b) => b.toString(16).padStart(2, "0")).join("");
    const post = async (path, body) => { const r = await fetch(api + path, { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
    const listed = await (await fetch(api + "/api/plans")).json(), planId = (listed.plans || listed)[0].id;
    const made = await post("/api/purchase", { phone, name: "Synthetic Guest", planId, requestKey, network: "mtn" });
    const paid = await post(`/api/payments/${made.body.payment.id}/confirm`, {});
    const grant = await post("/api/account/setup/checkout", { paymentId: made.body.payment.id, requestKey });
    return { made: made.status, paid: paid.status, grant: grant.status, mode: grant.body.mode };
  }, { api, phone });
  const hiddenInSetup = ["#customerPasskeyLogin", "#useVoucherCode", "#claimLink", ".new-customer", "#forgotPin"];

  // 1. A paid guest follows an old /verify.html link and creates the PIN in Sign in.
  {
    const { context, page, errors } = await open();
    await page.goto(portal + "/login");
    assert.deepEqual(await payAsGuest(page, "670119910"), { made: 201, paid: 200, grant: 200, mode: "setup" });
    let setupPosts = 0;
    page.on("request", (request) => { if (request.method() === "POST" && request.url().endsWith("/api/account/setup/pin")) setupPosts++; });
    await page.goto(portal + "/verify.html?setup=checkout");
    await page.waitForURL((url) => url.pathname === "/login" && url.searchParams.get("setup") === "checkout");
    await page.waitForFunction(() => document.querySelector('#login [name="phone"]').value);
    assert.equal(await page.locator("#loginTitle").innerText(), "Create your PIN");
    assert.equal(await page.locator("#loginLede").innerText(), "Your payment is confirmed. Create a PIN to open your account; you’ll use it to sign in.");
    const phone = page.locator('#login [name="phone"]');
    assert.equal(await phone.inputValue(), "6•• •• 99 10", "the number, masked as drawn");
    assert.equal(await phone.evaluate((el) => el.readOnly), true);
    assert.equal(await page.locator("#pinLabel").innerText(), "Create a PIN (4 to 6 digits)");
    assert.equal(await page.locator("#confirmPin").isVisible(), true);
    assert.equal(await page.locator("#customerPin").getAttribute("autocomplete"), "new-password");
    assert.equal(await page.locator("#loginSubmit").innerText(), "Create PIN and continue");
    for (const selector of hiddenInSetup) assert.equal(await page.locator(selector).isVisible(), false, `${selector} is not drawn in setup`);
    assert.equal(await page.locator("#setupNotice").isVisible(), false);
    assert.equal(await page.locator("#changeDetails").isVisible(), false, "a paid guest has nothing to change");
    // Where the board puts things: the same columns, in the drawn order. Heights
    // follow the fonts, which differ between machines (pixel checks: the PR).
    const order = [];
    for (const selector of ["#loginTitle", "#loginLede", '#login [name="phone"]', "#customerPin", "#confirmPin", "#loginSubmit"]) order.push(await box(page.locator(selector)));
    assert.deepEqual(order.map(({ right }) => right), [368, 368, 368, 368, 368, 368]);
    assert.deepEqual(order.map(({ x }, i) => i === 2 ? x > 22 : x), [22, 22, true, 22, 22, 22], "the number follows the +237 chip");
    order.reduce((above, next) => { assert.ok(next.y >= above.bottom, "drawn top to bottom"); return next; });
    assert.deepEqual(await lowContrastText(page), []);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    // Two different PINs: said in words, nothing sent.
    await page.locator("#customerPin").fill("2468");
    await page.locator("#confirmPin").fill("2469");
    await page.locator("#loginSubmit").click();
    await page.locator("#message").getByText("The two PINs don't match.", { exact: true }).waitFor();
    assert.equal(setupPosts, 0);
    assert.equal(await page.locator("#loginSubmit").innerText(), "Create PIN and continue");
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    await page.screenshot({ path: `${screenshots}/sign-in-setup-checkout.png` });
    // The same landing as the old page: Home, with no Wi-Fi details on the address.
    await page.locator("#confirmPin").fill("2468");
    await page.locator("#loginSubmit").click();
    await page.waitForURL(/\/dashboard#home$/);
    assert.equal(setupPosts, 1);
    const customer = (await store.snapshot()).customers.find((c) => c.phone === "670119910");
    assert.equal(await argon2.verify(customer.pinHash, "2468"), true);
    assert.equal(customer.accountBackupCodes, undefined, "no backup codes are made with the account");
    assert.equal((await context.cookies(api + "/api/account/setup")).some((c) => c.name === "checkout_setup"), false, "the grant is used up");
    // Signed in: recovery is email or support, never backup codes.
    await page.goto(portal + "/dashboard#accountSecurity");
    await page.locator('[data-security-panel="recovery"]').click();
    const recovery = page.locator('[data-security-content="recovery"]');
    await recovery.getByRole("link", { name: "Recover a forgotten PIN", exact: true }).waitFor();
    assert.doesNotMatch(await recovery.innerText(), /backup code/i);
    assert.equal(await page.locator("#backupCodeSettings, #accountBackup").count(), 0);
    assert.deepEqual(errors, []);
    // The used link again: the setup has ended, and the payment is not asked for again.
    await page.goto(portal + "/verify.html?setup=checkout");
    await page.locator("#setupNotice").waitFor({ state: "visible" });
    await context.close();
  }

  // 2. A setup that has ended (late, used, or opened elsewhere) says so above Sign in.
  {
    const { context, page, errors } = await open();
    await page.goto(portal + "/login?setup=checkout");
    const notice = page.locator("#setupNotice");
    await notice.waitFor({ state: "visible" });
    assert.equal(await notice.locator("strong").innerText(), "Your PIN setup has ended.");
    assert.match(await notice.innerText(), /Your payment is kept: sign in with your PIN or voucher code, or contact support\. Don’t pay again\./);
    assert.equal(await notice.locator("a").textContent(), "Contact support");
    assert.equal(await notice.locator("a").getAttribute("href"), "/help#support");
    assert.equal(await page.locator("#loginTitle").innerText(), "Welcome back");
    assert.deepEqual(await page.locator('#login [name="phone"]').evaluate((el) => ({ readOnly: el.readOnly, value: el.value })), { readOnly: false, value: "" }, "an empty number to type");
    assert.equal(await page.locator("#confirmPin").isVisible(), false);
    assert.equal(await page.locator("#loginSubmit").innerText(), "Sign in");
    assert.equal(await page.locator("#customerPasskeyLogin").isVisible(), true, "the other ways in stay");
    assert.equal(await page.locator(".new-customer").isVisible(), false, "no Buy your first bundle: they have paid");
    const [lede, noticeBox, form] = [await box(page.locator("#loginLede")), await box(notice), await box(page.locator("#login"))];
    assert.deepEqual([noticeBox.x, noticeBox.right], [22, 368]);
    assert.ok(lede.bottom <= noticeBox.y && noticeBox.bottom <= form.y, "the notice sits between the heading and the form");
    assert.deepEqual(await lowContrastText(page), []);
    await page.screenshot({ path: `${screenshots}/sign-in-setup-expired.png` });
    assert.deepEqual(errors, []);
    await context.close();
  }

  // 3. A voucher sign-in on an account without a PIN creates one in the same place.
  {
    const { context, page, errors } = await open();
    await page.goto(portal + "/login");
    await page.locator("#useVoucherCode").click();
    await page.locator('#login [name="phone"]').fill("670009910");
    await page.locator('#login [name="code"]').fill("NC-K7PM-42XQ");
    await page.locator("#loginSubmit").click();
    await page.locator('body[data-login-setup="voucher"]').waitFor({ state: "attached" });
    assert.equal(await page.locator("#loginTitle").innerText(), "Create your PIN");
    assert.equal(await page.locator("#loginLede").innerText(), "Your voucher is accepted. Create a PIN to open your account; you’ll use it to sign in.");
    for (const name of ["phone", "code"]) assert.equal(await page.locator(`#login [name="${name}"]`).evaluate((el) => el.readOnly), true, `${name} is read-only`);
    assert.equal(await page.locator("#loginSubmit").innerText(), "Create PIN and continue");
    assert.equal(await page.locator("#changeDetails").innerText(), "Change phone or voucher");
    for (const selector of hiddenInSetup) assert.equal(await page.locator(selector).isVisible(), false, `${selector} is not drawn in setup`);
    assert.deepEqual(await lowContrastText(page), []);
    await page.locator("#customerPin").fill("1357");
    await page.locator("#confirmPin").fill("1358");
    await page.locator("#loginSubmit").click();
    await page.locator("#message").getByText("The two PINs don't match.", { exact: true }).waitFor();
    await page.locator("#confirmPin").fill("1357");
    await page.locator("#loginSubmit").click();
    await page.waitForURL((url) => url.pathname !== "/login");
    assert.equal(await argon2.verify((await store.snapshot()).customers.find((c) => c.id === "no-pin").pinHash, "1357"), true);
    assert.deepEqual(errors, []);
    await context.close();
  }

  // 4. French.
  {
    const { context, page, errors } = await open({ lang: "fr" });
    await page.goto(portal + "/login?setup=checkout");
    const notice = page.locator("#setupNotice");
    await notice.waitFor({ state: "visible" });
    assert.equal(await notice.locator("strong").innerText(), "La création du PIN a expiré.");
    assert.equal(await notice.locator("a").innerText(), "Contacter le support");
    assert.match(await notice.innerText(), /Ne payez pas une deuxième fois\./);
    assert.deepEqual(await payAsGuest(page, "670119911"), { made: 201, paid: 200, grant: 200, mode: "setup" });
    await page.goto(portal + "/login?setup=checkout");
    await page.waitForFunction(() => document.querySelector('#login [name="phone"]').value);
    assert.equal(await page.locator("#loginTitle").innerText(), "Créez votre PIN");
    assert.equal(await page.locator("#loginLede").innerText(), "Votre paiement est confirmé. Créez un PIN pour ouvrir votre compte ; il vous servira à vous connecter.");
    assert.equal(await page.locator("#loginSubmit").innerText(), "Créer le PIN et continuer");
    await page.locator("#customerPin").fill("2468");
    await page.locator("#confirmPin").fill("8642");
    await page.locator("#loginSubmit").click();
    await page.locator("#message").getByText("Les deux PIN ne correspondent pas.", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
    await context.close();
  }
});
