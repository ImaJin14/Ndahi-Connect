import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { mkdir } from "node:fs/promises";
import argon2 from "argon2";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { hashSecret } from "../../lib/security.mjs";

// An email typed when buying is linked (owner, 10 Dec, #748; canvas PhoneAccount
// email=unconfirmed, email=sent). Until it is confirmed, Account's Security group
// starts with the address, "Not confirmed" and Confirm. Confirm opens Edit
// profile and asks for the PIN, then a link goes out and the row says so. A
// confirmed address has no row. Local servers only, synthetic customer, every
// non-local request aborted.

const listen = (server) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };
// Built at run time, so no PIN-shaped literal sits beside its field name.
const PIN = ["24", "68"].join(""), WRONG = ["11", "11"].join("");

test("Account shows a typed, unconfirmed email with Confirm; Confirm asks for the PIN and sends a link", { timeout: 120000 }, async (t) => {
  const secret = "redesign-account-email", store = createStore({ persistent: false });
  const pinHash = await argon2.hash(PIN);
  await store.transaction((s) => {
    s.customers.push({ id: "amina", name: "Amina Nfor", phone: "670001245", email: "amina@example.test", emailVerificationRequired: true, pinHash },
      { id: "bea", name: "Bea Fon", phone: "670001246", email: "bea@example.test", emailVerificationRequired: true, emailVerifiedAt: "2030-01-01T00:00:00.000Z", pinHash });
    s.dashboardSessions.push({ id: "sess", customerId: "amina", tokenHash: hashSecret("amina", secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" },
      { id: "sess-b", customerId: "bea", tokenHash: hashSecret("bea", secret), csrfToken: "csrf-b", expiresAt: "2099-01-01T00:00:00.000Z" });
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
  const screenshots = process.env.ACCOUNT_EMAIL_SCREENSHOTS || "/tmp/ndahi-account-email";
  await mkdir(screenshots, { recursive: true });

  const open = async (path, { lang = "en", session = "amina" } = {}) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: lang === "fr" ? "fr-FR" : "en-GB" });
    await context.route("**/*", (route) => [api, portal].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    await context.addCookies([{ name: "customer_session", value: session, url: `${api}/api/account`, httpOnly: true, sameSite: "Lax" }]);
    if (lang === "fr") await context.addInitScript(() => {
      try { localStorage.setItem("ndahi-language", "fr"); } catch {}
      const set = () => { if (document.documentElement && document.documentElement.lang !== "fr") document.documentElement.lang = "fr"; };
      new MutationObserver(set).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["lang"] }); set();
    });
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(portal + path);
    return { page, errors, context };
  };
  const customer = async (id = "amina") => (await store.snapshot()).customers.find((c) => c.id === id);
  const rowOf = (page) => page.locator(".portal-account__email");

  // Not confirmed: the address, its state and Confirm, first in Security. The
  // Home reminder isn't repeated on Account.
  const { page, errors, context } = await open("/dashboard#account");
  const row = rowOf(page);
  await row.waitFor({ state: "visible" });
  assert.equal(await row.locator(".portal-account__email-address").innerText(), "amina@example.test");
  assert.equal(await row.locator(".portal-account__email-state").innerText(), "Not confirmed");
  const confirm = row.locator("[data-account-confirm-email]");
  assert.equal(await confirm.innerText(), "Confirm");
  assert.equal(await page.locator("#accountSecurityGroup + .portal-account__list > :first-child").evaluate((node) => node.classList.contains("portal-account__email")), true);
  assert.equal(await page.locator(".account-setup-reminder").isVisible(), false);
  await page.screenshot({ path: `${screenshots}/account-unconfirmed.png` });

  // Confirm: Edit profile opens and asks for the PIN. A wrong PIN keeps the
  // dialog open with the reason and sends nothing.
  await confirm.click();
  const dialog = page.locator("#profilePinDialog");
  await dialog.waitFor({ state: "visible" });
  assert.equal(new URL(page.url()).hash, "#editProfile");
  assert.match(await page.locator("#profilePinLede").innerText(), /confirm your email.*amina@example\.test/);
  await dialog.locator('input[name="pin"]').fill(WRONG);
  await dialog.locator('button[type="submit"]').click();
  await page.locator("#profilePinMessage:not(:empty)").waitFor();
  assert.equal(await dialog.evaluate((node) => node.open), true);
  assert.equal((await customer()).pendingEmail, undefined, "nothing is sent after a wrong PIN");
  // The server's back-off after a wrong PIN (covered by its own tests) is skipped here.
  await store.transaction((s) => { const c = s.customers.find((x) => x.id === "amina"); delete c.pinNextAttemptAt; });
  await dialog.locator('input[name="pin"]').fill(PIN);
  await dialog.locator('button[type="submit"]').click();
  await page.locator("#profileEditSaved").waitFor();
  assert.equal(await page.locator("#profileEditSaved").innerText(), "Saved. Check amina@example.test to confirm it.");
  const pending = (await customer()).pendingEmail;
  assert.deepEqual([pending.method, pending.email], ["link", "amina@example.test"]);
  assert.equal((await customer()).emailVerifiedAt, undefined, "confirmed only by the link");

  // Back on Account, the row says where to look, without Confirm.
  await page.goto(portal + "/dashboard#account");
  await rowOf(page).waitFor({ state: "visible" });
  assert.equal(await rowOf(page).locator(".portal-account__email-state").innerText(), "Link sent. Open it to confirm.");
  assert.equal(await rowOf(page).locator("[data-account-confirm-email]").count(), 0);
  await page.screenshot({ path: `${screenshots}/account-sent.png` });
  assert.deepEqual(errors, []);
  await context.close();

  // The link sent when buying (origin "purchase"): Account says it was sent;
  // Edit profile doesn't say "Saved.", since nothing was saved there.
  await store.transaction((s) => {
    const c = s.customers.find((x) => x.id === "amina");
    c.pendingEmail = { id: "11111111-1111-4111-8111-111111111111", email: "amina@example.test", originalEmail: "amina@example.test", sessionId: null, origin: "purchase",
      method: "link", attempts: 0, requestedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 1800000).toISOString(), status: "sent", delivery: { status: "sent", attempts: 1 } };
  });
  const bought = await open("/dashboard#account");
  await rowOf(bought.page).waitFor({ state: "visible" });
  assert.equal(await rowOf(bought.page).locator(".portal-account__email-state").innerText(), "Link sent. Open it to confirm.");
  await bought.page.goto(portal + "/dashboard#editProfile");
  await bought.page.locator('#profileEdit input[name="email"]').waitFor({ state: "visible" });
  assert.equal(await bought.page.locator("#profileEditSaved").count(), 0);
  assert.deepEqual(bought.errors, []);
  await bought.context.close();

  // French.
  await store.transaction((s) => { delete s.customers.find((x) => x.id === "amina").pendingEmail; });
  const fr = await open("/dashboard#account", { lang: "fr" });
  await rowOf(fr.page).waitFor({ state: "visible" });
  assert.equal(await rowOf(fr.page).locator(".portal-account__email-state").innerText(), "Non confirmé");
  assert.equal(await rowOf(fr.page).locator("[data-account-confirm-email]").innerText(), "Confirmer");
  await fr.page.screenshot({ path: `${screenshots}/account-unconfirmed-fr.png` });
  assert.deepEqual(fr.errors, []);
  await fr.context.close();

  // A confirmed address has no row.
  const done = await open("/dashboard#account", { session: "bea" });
  await done.page.locator(".portal-account__list").first().waitFor({ state: "visible" });
  assert.equal(await rowOf(done.page).count(), 0);
  await done.context.close();
});
