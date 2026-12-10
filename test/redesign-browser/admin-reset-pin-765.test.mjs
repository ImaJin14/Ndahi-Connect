import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import argon2 from "argon2";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { hashSecret } from "../../lib/security.mjs";
import { lowContrastText } from "../../scripts/ui-checks.mjs";

// Reset PIN with a support code on the customer page (canvas: AdminCustomerDetail
// reset=form, issued, refused; owner 10 Dec, #765): owners only, as the server;
// the code is shown once and the customer redeems it as before; each refusal is
// said in English and French, and no code is issued.
const listen = (server, port = 0) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };
const later = (hours) => new Date(Date.now() + hours * 36e5).toISOString();

test("Reset PIN issues a support code once, for owners only, and says each refusal", { timeout: 240000 }, async (t) => {
  const secret = "redesign-reset-pin", store = createStore({ persistent: false }), pin = [5, 1, 8, 2, 7, 4].join("");
  const passwordHash = await argon2.hash(pin, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
  await store.transaction((s) => {
    for (const role of ["owner", "operator"]) {
      s.adminUsers.push({ id: role, username: role, displayName: role, role, active: true, passwordHash, passkeys: [] });
      s.adminSessions.push({ userId: role, role, tokenHash: hashSecret(role, secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" });
    }
    s.customers.push({ id: "c-amina", name: "Amina N.", phone: "670001245", pinHash: "old", status: "active", createdAt: later(-1800), passkeys: [] },
      { id: "c-paul", name: "Paul B.", phone: "670001246", pinHash: "old", status: "suspended", createdAt: later(-1800), passkeys: [] });
  });
  const apiPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`;
  const adminServer = await listen(createStaticServer("admin", { apiUrl: api, env: { NODE_ENV: "test", ADMIN_UI_DEFAULT: "v2" } }));
  const admin = `http://127.0.0.1:${adminServer.address().port}`;
  const apiServer = createServer({ store, validateConfig: false, env: { NODE_ENV: "test", ADMIN_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false",
    ADMIN_APP_URL: admin, ALLOWED_ADMIN_ORIGINS: admin, CUSTOMER_APP_URL: "http://customer.test", PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock",
    BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } });
  await listen(apiServer, apiPort);
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(adminServer); });
  const text = (locator) => locator.evaluate((el) => el.innerText.replace(/\s+/g, " ").trim());
  const supportCodes = async () => (await store.snapshot()).pinResetChallenges.filter((c) => c.source === "support");
  // Each code issued is in the audit log (a new code clears the customer's earlier open challenges).
  const approvals = async () => (await store.snapshot()).auditLogs.filter((a) => a.action === "customer.support_recovery.approved").length;
  const open = async (as, lang = "en") => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 1020 }, timezoneId: "Africa/Douala", locale: lang === "fr" ? "fr-FR" : "en-GB" });
    await context.route("**/*", (route) => [api, admin].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    await context.addCookies([{ name: "admin_session", value: as, url: `${api}/api/admin`, httpOnly: true, sameSite: "Strict" }]);
    if (lang === "fr") await context.addInitScript(() => {
      try { localStorage.setItem("ndahi-language", "fr"); } catch {}
      const set = () => { if (document.documentElement && document.documentElement.lang !== "fr") document.documentElement.lang = "fr"; };
      new MutationObserver(set).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["lang"] }); set();
    });
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    t.after(() => context.close());
    return { page, errors };
  };
  const fill = async (page, reason = "Forgot PIN, no email on the account. ID card checked at the office.") => {
    const form = page.locator("[data-authenticator-recovery]");
    await form.locator('[name="caseReference"]').fill("SUP-1210-014");
    await form.locator('[name="reason"]').fill(reason);
    await form.locator('[name="confirmedIdentity"]').check();
    return form;
  };
  // A refusal shows under the form's buttons, as an alert.
  const refusal = async (form, words) => {
    await form.getByText(words, { exact: true }).waitFor();
    assert.equal(await text(form.getByRole("alert")), words);
  };
  const prove = async (page, value) => {
    const proof = page.getByRole("dialog", { name: "Verify administrator action" });
    await proof.getByLabel("Current administrator PIN").fill(value);
    await proof.getByRole("button", { name: "Verify PIN", exact: true }).click();
  };

  // ---- Owner, English: the button, the form as drawn, a refusal, then the code once.
  {
    const { page, errors } = await open("owner");
    await page.goto(`${admin}/dashboard#customer/c-amina`);
    const support = page.getByRole("region", { name: "Support actions" });
    await support.getByRole("button", { name: "Reset PIN", exact: true }).waitFor();
    assert.deepEqual((await support.getByRole("button").allInnerTexts()).slice(0, 3), ["Send PIN reset email", "Reset PIN", "Remove lost passkeys"]);
    await support.getByRole("button", { name: "Reset PIN", exact: true }).click();
    const form = page.locator("[data-authenticator-recovery]");
    assert.equal(await text(form.getByRole("heading", { level: 2 })), "Reset PIN with a support code");
    assert.match(await text(form.locator(".admin-recovery__lede")), /^For a customer who can't reset their PIN by email\. .* It works once, for 15 minutes\. .*backup codes stop working\.$/);
    assert.deepEqual(await form.locator("select option").allInnerTexts(), ["Verified in person", "Existing verified channel"]);
    assert.equal(await page.evaluate(() => document.activeElement?.name), "caseReference");
    for (const label of ["Support case reference", "Identity verification", "Reason and verification notes", "I verified this customer's identity."]) await form.getByLabel(label).waitFor();
    assert.equal(await text(form.locator(".admin-recovery__note")), "Before the code is issued, you confirm with your own PIN or passkey. The request is written to the audit log.");
    assert.deepEqual(await form.locator(".admin-recovery__actions button").allInnerTexts(), ["Verify and issue support code", "Cancel"]);
    // The form sits under the support actions, across the page (as drawn).
    const [grid, panel] = await Promise.all([page.locator(".admin-customer__overview").boundingBox(), form.boundingBox()]);
    assert.ok(panel.y > grid.y + grid.height && Math.abs(panel.width - grid.width) < 1, "under the two panels, full width");
    // The browser refuses a case reference the server would (no spaces).
    await form.locator('[name="caseReference"]').fill("SUP 1210");
    assert.equal(await form.locator('[name="caseReference"]').evaluate((input) => input.validity.patternMismatch), true);
    assert.deepEqual(await lowContrastText(page), []);

    // Cancel the verification: nothing is issued, and it says so.
    await fill(page);
    await form.getByRole("button", { name: "Verify and issue support code", exact: true }).click();
    await page.getByRole("dialog", { name: "Verify administrator action" }).getByRole("button", { name: "Cancel", exact: true }).click();
    await refusal(form, "Verification was cancelled. No code was issued.");
    // A wrong PIN: refused by the server (canvas: reset=refused), no code.
    await form.getByRole("button", { name: "Verify and issue support code", exact: true }).click();
    await prove(page, "000000");
    await refusal(form, "Your PIN or passkey wasn't verified. No code was issued.");
    assert.equal((await supportCodes()).length, 0);
    // The request fails outright (no answer): nothing changed, try again.
    await page.route("**/api/admin/customers/recovery", (route) => route.abort("failed"));
    await form.getByRole("button", { name: "Verify and issue support code", exact: true }).click();
    await prove(page, pin);
    await refusal(form, "That didn't work. Nothing was changed; try again.");
    await page.unroute("**/api/admin/customers/recovery");
    assert.equal((await supportCodes()).length, 0);

    // The right PIN: the code, shown once (canvas: reset=issued).
    await form.getByRole("button", { name: "Verify and issue support code", exact: true }).click();
    await prove(page, pin);
    const issued = page.locator("[data-authenticator-recovery]");
    await issued.getByRole("heading", { name: "Support code issued", exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.id), "adminRecoveryTitle");
    const code = await issued.locator("code").innerText();
    assert.match(code, /^[A-Za-z0-9_-]{43}$/);
    assert.match(await text(issued.locator(".admin-recovery__once")), /^Shown once\. Give it only to Amina N\., in person or through the verified channel\. It works once, until \d\d:\d\d\.$/);
    const [challenge] = await supportCodes();
    assert.equal(challenge.tokenHash, hashSecret(code, secret));
    const until = new Date(challenge.expiresAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Africa/Douala" });
    assert.ok((await text(issued.locator(".admin-recovery__once"))).endsWith(`until ${until}.`));
    assert.equal(await text(issued.locator(".admin-recovery__next")), "Amina N. opens Forgot PIN? on the sign-in page, chooses Use a support recovery code, enters this code and sets a new PIN.");
    assert.deepEqual(await lowContrastText(page), []);
    // Closing it removes it for good; Reset PIN takes focus back and opens a fresh form.
    await issued.getByRole("button", { name: "Close support code", exact: true }).click();
    assert.equal(await page.locator("[data-authenticator-recovery]").count(), 0);
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.resetPin), "");
    assert.equal((await page.content()).includes(code), false);
    const s = await store.snapshot();
    assert.ok(s.auditLogs.some((a) => a.action === "customer.support_recovery.approved" && a.meta.customerId === "c-amina" && a.meta.caseReference === "SUP-1210-014"));
    // Another at once: a minute must pass (the server's limit), and no second code.
    await support.getByRole("button", { name: "Reset PIN", exact: true }).click();
    await fill(page);
    await form.getByRole("button", { name: "Verify and issue support code", exact: true }).click();
    await prove(page, pin);
    await refusal(form, "A code was issued for this customer less than a minute ago. Wait a minute, then try again.");
    assert.equal((await supportCodes()).length, 1);

    // The customer redeems it as before: a new PIN, once.
    const confirm = (body) => fetch(`${api}/api/account/pin-reset/confirm`, { method: "POST", headers: { "content-type": "application/json", origin: "http://customer.test" }, body: JSON.stringify(body) });
    assert.equal((await confirm({ token: code, pin: "4826", confirmPin: "4826" })).status, 200);
    assert.equal(await argon2.verify((await store.snapshot()).customers.find((c) => c.id === "c-amina").pinHash, "4826"), true);
    assert.equal((await confirm({ token: code, pin: "4826", confirmPin: "4826" })).status, 401);

    // A suspended customer has no Reset PIN (the server refuses one too).
    await page.goto(`${admin}/dashboard#customer/c-paul`);
    await page.getByRole("heading", { name: "Paul B.", level: 1 }).waitFor();
    await page.getByRole("region", { name: "Support actions" }).getByRole("button").first().waitFor();
    assert.equal(await page.locator("[data-reset-pin]").count(), 0);
    assert.deepEqual(errors, []);
  }

  // ---- French: the same states in French.
  {
    await store.transaction((s) => { s.customers.find((c) => c.id === "c-amina").supportRecoveryIssuedAt = later(-1); });
    const { page, errors } = await open("owner", "fr");
    await page.goto(`${admin}/dashboard#customer/c-amina`);
    const support = page.getByRole("region", { name: "Actions d'assistance" });
    await support.getByRole("button", { name: "Réinitialiser le PIN", exact: true }).click();
    const form = page.locator("[data-authenticator-recovery]");
    assert.equal(await text(form.getByRole("heading", { level: 2 })), "Réinitialiser le PIN avec un code d'assistance");
    assert.deepEqual(await form.locator("select option").allInnerTexts(), ["Vérifiée en personne", "Canal déjà vérifié"]);
    for (const label of ["Référence du dossier d'assistance", "Vérification d'identité", "Motif et notes de vérification", "J'ai vérifié l'identité de ce client."]) await form.getByLabel(label).waitFor();
    assert.deepEqual(await form.locator(".admin-recovery__actions button").allInnerTexts(), ["Vérifier et émettre le code d'assistance", "Annuler"]);
    await fill(page, "PIN oublié, pas d'e-mail sur le compte. Carte d'identité vérifiée au bureau.");
    await form.getByRole("button", { name: "Vérifier et émettre le code d'assistance", exact: true }).click();
    await prove(page, "000000");
    await refusal(form, "Votre PIN ou votre clé d'accès n'a pas été vérifié. Aucun code n'a été émis.");
    await form.getByRole("button", { name: "Vérifier et émettre le code d'assistance", exact: true }).click();
    await prove(page, pin);
    const issued = page.locator("[data-authenticator-recovery]");
    await issued.getByRole("heading", { name: "Code d'assistance émis", exact: true }).waitFor();
    assert.match(await text(issued.locator(".admin-recovery__once")), /^Affiché une seule fois\. Ne le donnez qu'à Amina N\., en personne ou par le canal vérifié\. Il fonctionne une fois, jusqu'à \d\d:\d\d\.$/);
    assert.match(await text(issued.locator(".admin-recovery__next")), /^Amina N\. ouvre « PIN oublié \? » sur la page de connexion/);
    await issued.getByRole("button", { name: "Fermer le code d'assistance", exact: true }).click();
    assert.equal(await page.locator("[data-authenticator-recovery]").count(), 0);
    assert.equal(await approvals(), 2);
    assert.deepEqual(await lowContrastText(page), []);
    assert.deepEqual(errors, []);
  }

  // ---- An operator: no Reset PIN, and the server refuses one anyway.
  {
    const { page, errors } = await open("operator");
    await page.goto(`${admin}/dashboard#customer/c-amina`);
    const support = page.getByRole("region", { name: "Support actions" });
    await support.getByRole("button", { name: "Send PIN reset email", exact: true }).waitFor();
    assert.equal(await page.locator("[data-reset-pin]").count(), 0);
    assert.equal(await support.getByRole("button", { name: "Reset PIN", exact: true }).count(), 0);
    const refused = await page.evaluate(async (url) => {
      const response = await fetch(url, { method: "POST", credentials: "include", headers: { "content-type": "application/json", "x-csrf-token": "csrf" },
        body: JSON.stringify({ customerId: "c-amina", caseReference: "SUP-1210-015", reason: "Trying without the owner role.", verificationMethod: "in_person", confirmedIdentity: true, purpose: "pin" }) });
      return { status: response.status, code: (await response.json()).code };
    }, `${api}/api/admin/customers/recovery`);
    assert.deepEqual(refused, { status: 403, code: "OWNER_ONLY" });
    assert.equal(await approvals(), 2);
    assert.deepEqual(errors, []);
  }
});
