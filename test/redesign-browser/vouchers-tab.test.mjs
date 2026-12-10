import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { readFile } from "node:fs/promises";
import argon2 from "argon2";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { hashSecret } from "../../lib/security.mjs";
import { seedCatalogue } from "../../lib/catalogue.mjs";
import { lowContrastText } from "../../scripts/ui-checks.mjs";

// Internet → Vouchers in v2 (owner, 10 Dec, #761; canvas PhoneInternet
// tab=vouchers, history some/none/saved/many, open qr/row): v2 wording in
// English and French, dates in the customer's language in Douala time (the
// phone here is set to New York), the voucher in use with its QR in the card,
// saved and used vouchers, an empty history and a long one with its filter and
// pages, and the failure paths. No v1 wording is left.

const listen = (server, port = 0) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };
const days = (n) => new Date(Date.now() + n * 864e5).toISOString();
const text = (locator) => locator.evaluate((el) => el.innerText.replace(/\s+/g, " ").trim());
const texts = (locator) => locator.evaluateAll((els) => els.map((el) => el.innerText.replace(/\s+/g, " ").trim()));
// What v1 said on this tab; none of it may be left, in either language.
const V1 = ["Show vouchers", "View voucher history", "Current active code", "Current Active Code", "Remaining:", "Activated:", "Expires:", "Not activated", "Renew or choose a package",
  "Keep your codes private", "voucher(s)", "Previous vouchers", "Next vouchers", "Your voucher codes", "My vouchers", "Print voucher", "No current active voucher", "Viewing or downloading"];
// Words of the English tab that must not show in French.
const ENGLISH = ["Active voucher", "In use", "Show QR", "Hide QR", "Print slip", "Copy code", "Download PDF", "saved voucher", "Used vouchers", "Redeemed", "Expired", "Used up",
  "Unlimited", " days", " device", "Newer", "Older", "Page 1 of", "No vouchers", "Open"];

test("the Vouchers tab is drawn in v2, in English and French, with dates in the customer's language", { timeout: 300000 }, async (t) => {
  const secret = "vouchers-tab", store = createStore({ persistent: false }), pin = "482916";
  await store.transaction(async (s) => {
    seedCatalogue(s, new Date()); s.catalogue.mode = "unlimited";
    s.bundles.push({ id: "weekly-5gb", name: "Weekly", price: 1000, currency: "XAF", quotaGb: 5, validityHours: 168, deviceLimit: 3, status: "archived" });
    const pu = s.bundles.filter((b) => b.accessType === "personal_unlimited");
    const plan = (hours, slots = 1) => pu.find((b) => b.validityHours === hours && b.deviceSlots === slots) || pu.find((b) => b.validityHours === hours);
    for (const [id, phone] of [["some", "670001401"], ["none", "670001402"], ["saved", "670001403"], ["many", "670001404"]]) {
      s.customers.push({ id, name: "Customer " + id, phone, pinHash: await argon2.hash(pin, { type: argon2.argon2id }), status: "active", passkeys: [], createdAt: days(-900), email: id + "@example.test", emailVerifiedAt: days(-899) });
      s.dashboardSessions.push({ id: `${id}-s`, customerId: id, tokenHash: hashSecret(id, secret), csrfToken: `${id}-csrf`, expiresAt: "2099-01-01T00:00:00.000Z" });
    }
    const unl = (p, extra) => ({ planId: p.id, accessType: "personal_unlimited", deviceSlots: p.deviceSlots, deviceLimit: p.deviceSlots, validityHours: p.validityHours, quotaBytes: null, usedBytes: 1e9, createdAt: days(-400), ...extra });
    // A legacy 5 GB bundle used up at Christmas 2025: 23:30 UTC is already the 21st in Douala.
    const legacy = (extra) => ({ planId: "weekly-5gb", quotaBytes: 5e9, usedBytes: 5e9, deviceLimit: 3, validityHours: 168, status: "exhausted", activatedAt: "2025-12-20T23:30:00.000Z", expiresAt: "2025-12-27T23:30:00.000Z", createdAt: "2025-12-20T00:00:00.000Z", ...extra });
    s.vouchers.push(
      unl(plan(168), { id: "some-run", customerId: "some", code: "NC-K7PM-42XQ", status: "active", activatedAt: days(-2), expiresAt: days(5), routerSyncStatus: "synchronized" }),
      unl(plan(24), { id: "some-saved", customerId: "some", code: "NC-H4TW-8JLD", status: "available", startsOnFirstConnection: true, activatedAt: null, expiresAt: null }),
      unl(plan(168), { id: "some-used", customerId: "some", code: "NC-B2RT-9WNA", status: "expired", activatedAt: days(-20), expiresAt: days(-13) }),
      legacy({ id: "some-legacy", customerId: "some", code: "NC-N6PE-3TXB" }),
      unl(plan(24), { id: "saved-a", customerId: "saved", code: "NC-H4TW-8JLE", status: "available", activatedAt: null, expiresAt: null, createdAt: days(-1) }),
      unl(plan(168), { id: "saved-b", customerId: "saved", code: "NC-QX7N-2RBK", status: "available", activatedAt: null, expiresAt: null, createdAt: days(-3) }),
      unl(plan(168), { id: "saved-used", customerId: "saved", code: "NC-T6WX-2HNR", status: "expired", activatedAt: days(-30), expiresAt: days(-23) }),
      // Twelve recent ones (one replaced), then two used up in 2025: three pages.
      ...Array.from({ length: 12 }, (_, i) => unl(plan(168), { id: `many-${String(i).padStart(2, "0")}`, customerId: "many", code: `NC-M${String(i).padStart(3, "0")}-9WNA`, status: i === 3 ? "replaced" : "expired", activatedAt: days(-10 - i * 9), expiresAt: days(-3 - i * 9) })),
      legacy({ id: "many-old-1", customerId: "many", code: "NC-D2WQ-7FHR" }),
      legacy({ id: "many-old-2", customerId: "many", code: "NC-G9KA-5MZD", activatedAt: "2025-11-28T10:00:00.000Z", expiresAt: "2025-12-05T10:00:00.000Z" }),
    );
  });
  const apiPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`;
  const portalServer = await listen(createStaticServer("customer", { apiUrl: api, env: { NODE_ENV: "test", CUSTOMER_UI_DEFAULT: "v2" } }));
  const portal = `http://127.0.0.1:${portalServer.address().port}`;
  const apiServer = createServer({ store, validateConfig: false, env: { NODE_ENV: "test", CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false",
    CUSTOMER_APP_URL: portal, PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock",
    BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } });
  await listen(apiServer, apiPort);
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(portalServer); });
  const errors = [];
  const open = async (id, lang = "en", width = 390) => {
    const context = await browser.newContext({ viewport: { width, height: 844 }, timezoneId: "America/New_York", acceptDownloads: true });
    await context.route("**/*", (route) => [api, portal].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: portal });
    await context.addCookies([{ name: "customer_session", value: id, url: `${api}/api/account`, httpOnly: true, sameSite: "Lax" }]);
    await context.addInitScript((value) => { try { localStorage.setItem("ndahi-lang", value); } catch {} }, lang);
    const page = await context.newPage(); page.setDefaultTimeout(15000);
    page.on("pageerror", (error) => errors.push(error.message));
    t.after(() => context.close());
    await page.goto(`${portal}/dashboard#vouchers`);
    await page.locator("#voucherHistory [data-voucher-tab] > *").first().waitFor();
    return page;
  };
  const tab = (page) => page.locator("#voucherHistory [data-voucher-tab]");
  const noV1 = async (page) => { const shown = await text(page.locator("#voucherHistory")); for (const words of V1) assert.ok(!shown.includes(words), `no v1 wording: ${words}`); };
  // Plan names are the catalogue's ("Personal Unlimited"), not the page's words.
  const noEnglish = async (page) => { const shown = (await text(tab(page)) + " " + await text(page.locator(".portal-vouchers__enter"))).replaceAll("Personal Unlimited", ""); for (const words of ENGLISH) assert.ok(!shown.includes(words), `no English in French: ${words}`); };
  const fits = async (page) => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no sideways scroll");
  const recent = { en: /^Redeemed \d{1,2} [A-Z][a-z]{2,3}$/, fr: /^Activé le \d{1,2} [a-zéû]{3,5}\.?$/ };

  await t.test("English: the voucher in use, one saved, the used ones; Show QR, Print slip, Copy code, Download PDF", async () => {
    const page = await open("some");
    await noV1(page); await fits(page);
    assert.equal(await text(page.locator(".portal-vouchers__enter")), "Enter a voucher code");
    const card = tab(page).locator(".portal-vouchers__card");
    assert.equal(await text(card.locator(".portal-vouchers__head")), "Active voucher In use");
    assert.equal(await text(card.locator("[data-voucher-code]")), "K7PM-42XQ");
    assert.equal(await text(card.locator(".portal-vouchers__facts")), "Unlimited · 7 days · 1 device");
    assert.deepEqual(await texts(card.locator(".portal-vouchers__actions > *")), ["Show QR", "Print slip", "Copy code", "Download PDF"]);
    const print = new URL(await card.getByRole("link", { name: "Print slip", exact: true }).getAttribute("href"), portal);
    assert.equal(print.pathname, "/voucher-print.html");
    assert.deepEqual(JSON.parse(new URLSearchParams(print.hash.slice(1)).get("ids")), ["some-run"]);
    const saved = tab(page).getByRole("link", { name: /^1 saved voucher not used yet/ });
    assert.equal(await saved.getAttribute("href"), "/voucher-ready.html?voucher=some-saved");
    // Used vouchers: newest first, "Redeemed <day>" in Douala time, the year when it isn't this one.
    assert.equal(await text(tab(page).locator("#usedVouchersTitle")), "Used vouchers");
    assert.deepEqual(await texts(tab(page).locator(".portal-vouchers__used-row .portal-vouchers__row-code")), ["B2RT-9WNA", "N6PE-3TXB"]);
    const metas = await texts(tab(page).locator(".portal-vouchers__used-row .portal-vouchers__meta"));
    assert.match(metas[0], recent.en); assert.equal(metas[1], "Redeemed 21 Dec 2025");
    assert.deepEqual(await texts(tab(page).locator(".portal-vouchers__used-row .portal-vouchers__pill")), ["Expired", "Used up"]);
    assert.equal(await tab(page).locator(".portal-vouchers__filter, .portal-vouchers__pager").count(), 0, "one page needs no filter or pages");
    assert.doesNotMatch(await text(page.locator("#voucherHistory")), /\d{1,2}\/\d{1,2}\/\d{4}/, "no numeric v1 dates");

    // Show QR: the QR in the card, then Hide QR.
    const toggle = card.getByRole("button", { name: "Show QR", exact: true });
    await toggle.click();
    const qr = card.getByRole("img", { name: "QR code for voucher K7PM-42XQ" });
    await qr.waitFor();
    assert.match(await qr.getAttribute("src"), /^data:image\/png;base64,/);
    assert.equal(await text(card.locator(".portal-vouchers__scan")), "Scan on another device to connect it.");
    assert.equal(await card.locator("[data-voucher-qr-toggle]").getAttribute("aria-pressed"), "true");
    assert.equal(await text(card.locator("[data-voucher-qr-toggle]")), "Hide QR");
    await card.getByText("Replace this QR", { exact: true }).waitFor();
    assert.deepEqual(await lowContrastText(page), [], "contrast with the QR shown");
    await card.getByRole("button", { name: "Hide QR", exact: true }).click();
    await qr.waitFor({ state: "hidden" });

    // Copy code copies the whole code; the button says Copied.
    await card.getByRole("button", { name: "Copy code", exact: true }).click();
    await card.getByRole("button", { name: "Copied", exact: true }).waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "NC-K7PM-42XQ");
    const download = page.waitForEvent("download");
    await card.getByRole("button", { name: "Download PDF", exact: true }).click();
    const file = await download;
    assert.equal(file.suggestedFilename(), "ndahi-voucher-some-run.pdf");
    assert.equal((await readFile(await file.path())).subarray(0, 5).toString(), "%PDF-");
    await card.getByText("PDF offered to your browser. If no file appears, try again.", { exact: true }).waitFor();

    // A used row opens to its terms and end, Copy code and Download PDF.
    const row = tab(page).locator('.portal-vouchers__used-row[data-voucher-id="some-legacy"]');
    await row.locator("summary").click();
    assert.equal(await text(row.locator(".portal-vouchers__facts")), "Weekly · 5 GB · 7 days · 3 devices · Ended 28 Dec 2025");
    assert.equal(await text(row.locator(".portal-vouchers__note")), "Copying or downloading this code doesn’t restart its bundle.");
    await row.getByRole("button", { name: "Copy code", exact: true }).click();
    await row.getByRole("button", { name: "Copied", exact: true }).waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "NC-N6PE-3TXB");
    const old = page.waitForEvent("download");
    await row.getByRole("button", { name: "Download PDF", exact: true }).click();
    assert.equal((await old).suggestedFilename(), "ndahi-voucher-some-legacy.pdf");
    assert.deepEqual(await lowContrastText(page), [], "contrast with a row open");
    await fits(page);
    // Nothing on the account changed.
    const v = (await store.snapshot()).vouchers.find((x) => x.id === "some-legacy");
    assert.equal(v.status, "exhausted");
  });

  await t.test("French: the same tab in French, French dates, no English and no v1 wording", async () => {
    const page = await open("some", "fr");
    await noV1(page); await noEnglish(page); await fits(page);
    assert.equal(await text(page.locator(".portal-vouchers__enter")), "Saisir un code de ticket");
    const card = tab(page).locator(".portal-vouchers__card");
    assert.equal(await text(card.locator(".portal-vouchers__head")), "Ticket actif En cours");
    assert.equal(await text(card.locator(".portal-vouchers__facts")), "Illimité · 7 jours · 1 appareil");
    assert.deepEqual(await texts(card.locator(".portal-vouchers__actions > *")), ["Afficher le QR", "Imprimer le ticket", "Copier le code", "Télécharger le PDF"]);
    await tab(page).getByRole("link", { name: /^1 ticket enregistré pas encore utilisé/ }).waitFor();
    assert.equal(await text(tab(page).locator("#usedVouchersTitle")), "Tickets utilisés");
    const metas = await texts(tab(page).locator(".portal-vouchers__used-row .portal-vouchers__meta"));
    assert.match(metas[0], recent.fr); assert.equal(metas[1], "Activé le 21 déc. 2025");
    assert.deepEqual(await texts(tab(page).locator(".portal-vouchers__used-row .portal-vouchers__pill")), ["Expiré", "Épuisé"]);
    await card.getByRole("button", { name: "Afficher le QR", exact: true }).click();
    await card.getByRole("img", { name: "Code QR du ticket K7PM-42XQ" }).waitFor();
    assert.equal(await text(card.locator(".portal-vouchers__scan")), "Scannez-le sur un autre appareil pour le connecter.");
    await card.getByText("Remplacer ce QR", { exact: true }).waitFor();
    const row = tab(page).locator('.portal-vouchers__used-row[data-voucher-id="some-legacy"]');
    await row.locator("summary").click();
    assert.equal(await text(row.locator(".portal-vouchers__facts")), "Weekly · 5 Go · 7 jours · 3 appareils · Terminé le 28 déc. 2025");
    assert.equal(await text(row.locator(".portal-vouchers__note")), "Copier ou télécharger ce code ne relance pas son forfait.");
    await row.getByRole("button", { name: "Copier le code", exact: true }).click();
    await row.getByRole("button", { name: "Copié", exact: true }).waitFor();
    assert.deepEqual(await lowContrastText(page), []);
  });

  await t.test("An empty history says so, in English and French", async () => {
    for (const [lang, title, line] of [["en", "No vouchers yet", "The codes you buy, get as a gift or enter show here."], ["fr", "Aucun ticket pour l’instant", "Les codes que vous achetez, recevez en cadeau ou saisissez s’affichent ici."]]) {
      const page = await open("none", lang);
      assert.equal(await text(tab(page)), `${title} ${line}`);
      assert.equal(await tab(page).locator(".portal-vouchers__card, .portal-vouchers__used, .portal-vouchers__saved-link").count(), 0);
      await page.locator(".portal-vouchers__enter").waitFor();
      await noV1(page); if (lang === "fr") await noEnglish(page);
      assert.deepEqual(await lowContrastText(page), []); await fits(page);
    }
  });

  await t.test("Two saved vouchers are listed, each opening its page", async () => {
    for (const [lang, title, openWord, meta] of [["en", "2 saved vouchers not used yet", "Open", "Personal Unlimited · 24 hours · not used"], ["fr", "2 tickets enregistrés pas encore utilisés", "Ouvrir", "Personal Unlimited · 24 heures · pas encore utilisé"]]) {
      const page = await open("saved", lang);
      assert.equal(await text(tab(page).locator("#savedVouchersTitle")), title);
      const rows = tab(page).locator(".portal-vouchers__row--saved");
      assert.deepEqual(await rows.evaluateAll((els) => els.map((el) => el.getAttribute("href"))), ["/voucher-ready.html?voucher=saved-a", "/voucher-ready.html?voucher=saved-b"]);
      assert.deepEqual(await texts(rows.locator(".portal-vouchers__row-code")), ["H4TW-8JLE", "QX7N-2RBK"]);
      assert.equal(await text(rows.first().locator(".portal-vouchers__meta")), meta);
      assert.equal(await text(rows.first().locator(".portal-vouchers__open")), `${openWord} ›`);
      assert.equal(await tab(page).locator(".portal-vouchers__card").count(), 0, "nothing in use");
      assert.deepEqual(await texts(tab(page).locator(".portal-vouchers__used-row .portal-vouchers__row-code")), ["T6WX-2HNR"]);
      await noV1(page); if (lang === "fr") await noEnglish(page);
      await fits(page);
    }
  });

  await t.test("A long history: the filter, Newer and Older, in English and French", async () => {
    for (const lang of ["en", "fr"]) {
      const fr = lang === "fr", W = fr ? { all: "Tous", expired: "Expirés", usedUp: "Épuisés", older: "Plus anciens ›", newer: "‹ Plus récents", page: (p, n) => `Page ${p} sur ${n}`, none: "Aucun ticket à afficher." }
        : { all: "All", expired: "Expired", usedUp: "Used up", older: "Older ›", newer: "‹ Newer", page: (p, n) => `Page ${p} of ${n}`, none: "No vouchers to show." };
      const page = await open("many", lang);
      const rows = tab(page).locator(".portal-vouchers__used-row"), status = tab(page).locator("[data-voucher-page]");
      const newer = tab(page).locator("[data-voucher-newer]"), older = tab(page).locator("[data-voucher-older]");
      const filter = (name) => tab(page).locator(".portal-vouchers__filter").getByRole("button", { name, exact: true });
      assert.deepEqual(await texts(tab(page).locator(".portal-vouchers__filter button")), [W.all, W.expired, W.usedUp]);
      assert.equal(await filter(W.all).getAttribute("aria-pressed"), "true");
      assert.equal(await rows.count(), 6);
      assert.equal(await text(status), W.page(1, 3));
      assert.equal(await newer.isVisible(), false, "no Newer on the first page");
      assert.equal(await text(older), W.older);
      // Screen readers hear "Older" / "Newer", not the arrows.
      await tab(page).getByRole("button", { name: W.older.replace(" ›", ""), exact: true }).waitFor();
      assert.equal(await newer.getAttribute("aria-label"), W.newer.replace("‹ ", ""));
      for (const meta of await texts(rows.locator(".portal-vouchers__meta"))) assert.match(meta, recent[lang]);
      assert.deepEqual(await lowContrastText(page), []); await fits(page);
      await older.click();
      assert.equal(await text(status), W.page(2, 3)); assert.equal(await rows.count(), 6);
      assert.equal(await newer.isVisible(), true); assert.equal(await text(newer), W.newer);
      assert.equal(await page.evaluate(() => document.activeElement.hasAttribute("data-voucher-older")), true, "focus stays on Older");
      await older.click();
      assert.equal(await text(status), W.page(3, 3));
      assert.deepEqual(await texts(rows.locator(".portal-vouchers__row-code")), ["D2WQ-7FHR", "G9KA-5MZD"]);
      assert.deepEqual(await texts(rows.locator(".portal-vouchers__meta")), fr ? ["Activé le 21 déc. 2025", "Activé le 28 nov. 2025"] : ["Redeemed 21 Dec 2025", "Redeemed 28 Nov 2025"]);
      assert.equal(await older.isVisible(), false);
      assert.equal(await page.evaluate(() => document.activeElement.hasAttribute("data-voucher-page")), true, "focus moves to the page line at the end");
      await newer.click(); assert.equal(await text(status), W.page(2, 3));
      // Used up: the two from 2025 on one page; Expired: eleven over two pages; All again from page 1.
      await filter(W.usedUp).click();
      assert.equal(await filter(W.usedUp).getAttribute("aria-pressed"), "true");
      assert.deepEqual(await texts(rows.locator(".portal-vouchers__row-code")), ["D2WQ-7FHR", "G9KA-5MZD"]);
      assert.equal(await text(status), W.page(1, 1));
      assert.equal(await newer.isVisible() || await older.isVisible(), false);
      await filter(W.expired).click();
      assert.equal(await rows.count(), 6); assert.equal(await text(status), W.page(1, 2));
      assert.ok(!(await texts(rows.locator(".portal-vouchers__pill"))).some((p) => p !== (fr ? "Expiré" : "Expired")));
      await filter(W.all).click();
      assert.equal(await text(status), W.page(1, 3));
      assert.equal(await text(rows.nth(3).locator(".portal-vouchers__pill")), fr ? "Remplacé" : "Replaced");
      await noV1(page); if (fr) await noEnglish(page);
    }
    // The filter that matches nothing says so and keeps the filter on screen.
    await store.transaction((s) => { for (const v of s.vouchers) if (v.customerId === "many" && v.status === "exhausted") v.status = "expired"; });
    const page = await open("many");
    await tab(page).locator(".portal-vouchers__filter").getByRole("button", { name: "Used up", exact: true }).click();
    assert.equal(await text(tab(page).locator(".portal-vouchers__none")), "No vouchers to show.");
    await tab(page).locator(".portal-vouchers__filter").waitFor();
  });

  await t.test("Failures say what happened, in the customer's language; Replace this QR asks for the PIN", async () => {
    for (const lang of ["en", "fr"]) {
      const fr = lang === "fr", page = await open("some", lang), card = tab(page).locator(".portal-vouchers__card");
      // The QR doesn't load: the card says so and the code still shows. (The
      // context's routes, which also see the service worker's requests.)
      await page.context().route("**/api/account/vouchers/some-run/qr", (route) => route.fulfill({ status: 503, json: { error: "Synthetic outage" } }), { times: 1 });
      await card.locator("[data-voucher-qr-toggle]").click();
      await card.getByText(fr ? "Le QR ne s’est pas chargé. Réessayez ; le code fonctionne aussi seul." : "The QR didn’t load. Try again; the code works on its own.", { exact: true }).waitFor();
      assert.equal(await card.locator("[data-voucher-qr]").isVisible(), false);
      assert.equal(await card.locator("[data-voucher-qr-toggle]").getAttribute("aria-pressed"), "false");
      // The PDF doesn't download.
      await page.context().route("**/api/account/vouchers/some-run/download", (route) => route.fulfill({ status: 503, json: { error: "Synthetic outage" } }), { times: 1 });
      await card.locator("[data-download-voucher]").click();
      await card.getByText(fr ? "Cela n’a pas fonctionné. Réessayez dans un instant." : "That didn’t work. Try again in a moment.", { exact: true }).waitFor();
      // Signed out meanwhile.
      await page.context().route("**/api/account/vouchers/some-run/download", (route) => route.fulfill({ status: 401, json: { error: "Customer session expired." } }), { times: 1 });
      await card.locator("[data-download-voucher]").click();
      await card.getByText(fr ? "Reconnectez-vous, puis réessayez." : "Sign in again, then try again.", { exact: true }).waitFor();
      // Show QR again works; a wrong PIN is refused and the QR stays.
      await card.locator("[data-voucher-qr-toggle]").click();
      const img = card.locator(".portal-vouchers__qr-img"); await img.waitFor();
      const before = await img.getAttribute("src");
      await card.locator(".portal-vouchers__replace summary").click();
      const form = card.locator("[data-rotate-form]");
      await form.locator('input[name="pin"]').fill("000000");
      await form.locator('input[name="confirm"]').check();
      await form.locator('button[type="submit"]').click();
      await form.getByText(fr ? "Ce PIN n’a pas fonctionné. Vérifiez-le et réessayez." : "That PIN didn’t work. Check it and try again.", { exact: true }).waitFor();
      assert.equal(await form.locator('input[name="pin"]').inputValue(), "", "the PIN is cleared");
      assert.equal(await img.getAttribute("src"), before);
      // Straight away again: the PIN wait.
      await form.locator('input[name="pin"]').fill("000000");
      await form.locator('button[type="submit"]').click();
      await form.getByText(fr ? "Trop d’essais. Patientez quelques minutes, puis réessayez." : "Too many tries. Wait a few minutes, then try again.", { exact: true }).waitFor();
      // The wait is over.
      await store.transaction((s) => { const c = s.customers.find((x) => x.id === "some"); delete c.pinNextAttemptAt; delete c.pinLockedUntil; c.pinFailedAttempts = 0; });
      if (!fr) {
        // The right PIN replaces the QR in the card.
        await form.locator('input[name="pin"]').fill(pin);
        await form.locator('button[type="submit"]').click();
        await form.getByText("QR replaced. Print a new slip for it.", { exact: true }).waitFor();
        assert.notEqual(await img.getAttribute("src"), before);
        assert.ok((await store.snapshot()).securityEvents.some((e) => e.type === "customer.voucher_qr.rotated"));
      }
    }
  });

  await t.test("At 320 px nothing scrolls sideways", async () => {
    for (const id of ["some", "many"]) { const page = await open(id, "fr", 320); await fits(page); if (id === "some") { await tab(page).locator("[data-voucher-qr-toggle]").click(); await tab(page).locator(".portal-vouchers__qr-img").waitFor(); await fits(page); } }
  });

  assert.deepEqual(errors, []);
});
