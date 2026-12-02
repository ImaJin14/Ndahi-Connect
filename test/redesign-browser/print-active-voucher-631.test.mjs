import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { hashSecret } from "../../lib/security.mjs";

// Print a customer's active voucher (#631; canvas AdminCustomerDetail Overview
// and print="open", VoucherSlip kind="active"): the code, Print voucher and
// Open voucher on Overview for owners and operators; the dialog with the slip,
// the paper width, the full-slots line and who to hand it to; Print opens the
// thermal print page and records the print against the customer. The slip
// never carries a name or number. Local servers only.

const listen = (server) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };
const text = async (locator) => (await locator.evaluate((el) => el.innerText)).replace(/[\s  ]+/g, " ").trim();
const secret = "redesign-print-voucher-631", DAY = 864e5;
// The board's month for one customer (MB; null where no bundle ran) and for the network (GB).
const MB = [null, null, null, 600, 420, 610, 780, 850, 560, 640, 690, 450, 220, 380, 300, 0, 260, 330, 310, null, null, null, null, null, 290, 510, 640, 760, 290, 420];
const GB = [52, 48, 55, 61, 79, 92, 84, 50, 53, 57, 66, 72, 95, 88, 54, 51, 60, 69, 74, 96, 90, 56, 58, 63, 71, 80, 96, 89, 61, 66];

test("staff print a customer's active voucher from their page; the slip carries no name or number", { timeout: 300000 }, async (t) => {
  const store = createStore({ persistent: false }), now = Date.now();
  const date = (i) => new Date(now - (29 - i) * DAY).toLocaleDateString("en-CA", { timeZone: "Africa/Douala" }), at = (d) => new Date(now + d * DAY).toISOString();
  const noon = (i) => new Date(Date.parse(date(i) + "T12:00:00+01:00")).toISOString();
  await store.transaction((s) => {
    for (const role of ["owner", "operator", "auditor"]) { s.adminUsers.push({ id: role, username: role, displayName: role, role, active: true, passkeys: [] });
      s.adminSessions.push({ userId: role, role, tokenHash: hashSecret(role + "-token", secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" }); }
    s.bundles.push({ id: "p2", name: "Personal Unlimited", price: 3500, validityHours: 168, accessType: "personal_unlimited", deviceSlots: 2, deviceLimit: 2, quotaGb: null, status: "published", catalogue: "unlimited" });
    s.customers.push({ id: "c-amina", name: "Amina N.", phone: "670001245", email: "amina@example.com", status: "active", createdAt: at(-72), pinHash: "x", passkeys: [] },
      { id: "c-ngum", name: "Ngum family", phone: "670001246", status: "active", createdAt: at(-80), pinHash: "x", passkeys: [] });
    const days = (from, to) => Object.fromEntries(MB.map((mb, i) => [i, mb]).filter(([i, mb]) => i >= from && i <= to && mb !== null).map(([i, mb]) => [date(i), mb * 1e6]));
    const v = (id, from, to, used, extra = {}) => ({ id, code: "NC-" + id, customerId: "c-amina", planId: "p2", planName: "Personal Unlimited", status: "expired", accessType: "personal_unlimited", deviceSlots: 2, deviceLimit: 2, validityHours: 168,
      // Noon on its first and last day in Douala, so the days it covers don't depend on the hour the test runs.
      quotaBytes: null, usedBytes: used, activatedAt: noon(from), expiresAt: noon(to), createdAt: noon(from), usageDays: days(from, to), paymentId: "pay-" + id, ...extra });
    s.vouchers.push(v("va", 24, 29, 2.9e9, { status: "active", code: "NC-HX7D-2KQM", expiresAt: at(2.6), deviceUsage: { "A4:BB:CC:4F:A2:10": 2.1e9, "A4:BB:CC:19:C7:5E": 0.76e9, "A4:BB:CC:00:11:22": 0.04e9 }, lastUsageSyncAt: new Date(now - 3 * 60000).toISOString() }),
      v("vb", 11, 18, 1.8e9), v("vc", 4, 10, 5e9, { paymentId: undefined }), v("vd", 3, 3, 0.6e9),
      // A Home WISP home that used the most this month.
      { id: "vh", code: "NC-vh", customerId: "c-ngum", planId: "home", planName: "Home WISP Unlimited", customTerms: { name: "Home WISP Unlimited", accessType: "home_wisp_unlimited", validityHours: 720 }, status: "active", accessMode: "home",
        accessType: "home_wisp_unlimited", deviceSlots: null, deviceLimit: 1, validityHours: 720, quotaBytes: null, usedBytes: 186.4e9, activatedAt: at(-20), expiresAt: at(10), usageDays: { [date(29)]: 186.4e9 } });
    s.wifiDeviceGrants = [
      { id: "g1", customerId: "c-amina", voucherId: "va", mac: "A4:BB:CC:4F:A2:10", status: "approved", routerRevision: "", name: "Android phone", approvedAt: at(-2.9) },
      { id: "g2", customerId: "c-amina", voucherId: "va", mac: "A4:BB:CC:19:C7:5E", status: "approved", routerRevision: "", name: "HP laptop", approvedAt: at(-2) },
      { id: "g0", customerId: "c-amina", voucherId: "va", mac: "A4:BB:CC:00:11:22", status: "revoked", routerRevision: "", name: "Tablet", approvedAt: at(-5), revokedAt: at(-4), revocationCommandId: "r", revocationConfirmedAt: at(-4) }];
    // The network's days: 90 of them, the last 30 as on the board, a third on Home WISP.
    for (let i = -60; i < 30; i++) { const d = date(i), gb = i >= 0 ? GB[i] : 55; s.insightCounters.push({ id: "usage:" + d, type: "usage_daily", at: new Date(Date.parse(d + "T00:00:00+01:00")).toISOString(), day: d, bytes: gb * 1e9, homeBytes: Math.round(gb * 0.31 * 1e9) }); }
  });
  const apiPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`;
  const adminServer = await listen(createStaticServer("admin", { apiUrl: api, env: { NODE_ENV: "test", ADMIN_UI_DEFAULT: "v2" } }));
  const admin = `http://127.0.0.1:${adminServer.address().port}`;
  const apiServer = createServer({ store, validateConfig: false, env: { NODE_ENV: "test", ADMIN_SESSION_SECRET: secret, CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false",
    ADMIN_APP_URL: admin, ALLOWED_ADMIN_ORIGINS: admin, PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", BOOTSTRAP_MODE: "false",
    BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } });
  await new Promise((resolve) => apiServer.listen(apiPort, "127.0.0.1", resolve));
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await close(apiServer); await close(adminServer); });
  const open = async (path, { role = "owner", lang = "en" } = {}) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 1020 }, timezoneId: "Africa/Douala" });
    await context.route("**/*", (route) => [api, admin].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    if (lang === "fr") await context.addInitScript(() => { const set = () => { if (document.documentElement && document.documentElement.lang !== "fr") document.documentElement.lang = "fr"; }; new MutationObserver(set).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["lang"] }); set(); });
    await context.addCookies([{ name: "admin_session", value: role + "-token", url: `${api}/api/admin`, httpOnly: true, sameSite: "Lax" }, { name: "ndahi_ui", value: "v2", url: admin, sameSite: "Lax" }]);
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(admin + path);
    return { context, page, errors };
  };

  // Overview: the code after the Home WISP router row, then the two buttons and the note.
  let { context, page, errors } = await open("/dashboard#customer/c-amina", { role: "operator" });
  const button = page.locator("[data-print-voucher]");
  await button.waitFor();
  assert.equal(await text(page.locator(".admin-row--code")), "Voucher code HX7D-2KQM");
  assert.deepEqual(await page.locator(".admin-customer__voucher > *").allInnerTexts(), ["Print voucher", "Open voucher"]);
  assert.equal(await page.locator(".admin-customer__voucher a").getAttribute("href"), "/dashboard#voucher/va");
  assert.equal(await text(page.locator(".admin-customer__voucher-note")), "For a customer who lost the code or wants to connect another device.");
  for (const target of await page.locator(".admin-customer__voucher > *").all()) assert.ok((await target.boundingBox()).height >= 44, "44 px targets");

  // The dialog: a real modal with the slip for a running bundle.
  await button.click();
  const dialog = page.locator("dialog.admin-print-dialog[open]");
  await dialog.waitFor();
  assert.equal(await dialog.getAttribute("aria-modal"), "true");
  assert.equal(await text(page.locator("#" + await dialog.getAttribute("aria-labelledby"))), "Print Amina N.'s voucher");
  assert.equal(await page.evaluate(() => document.activeElement.textContent), "Print", "focus moves into the dialog");
  assert.match(await text(dialog.locator(".admin-print-dialog__line")), /^Personal Unlimited · HX7D-2KQM · active until \w{3} \d{1,2} \w{3} · \d\d:\d\d$/);
  assert.deepEqual(await dialog.locator("[data-paper]").evaluateAll((all) => all.map((b) => [b.textContent, b.getAttribute("aria-pressed")])), [["Receipt printer · 58 mm", "true"], ["Receipt printer · 80 mm", "false"]]);
  assert.equal(await text(dialog.locator(".admin-print-dialog__slots")), "Both device slots are in use: to connect a new device, Amina frees one on their Devices screen, or you do it on the Devices tab.");
  assert.equal(await text(dialog.locator(".admin-print-dialog__warn")), "Hand it only to Amina. Anyone with this code can connect a device to their bundle while a slot is free. Like every slip, it has no name or number on it. Every print is logged in the audit trail.");
  const card = dialog.locator(".voucher-card");
  assert.equal(await text(card.locator(".voucher-card__tag")), "ACTIVE BUNDLE");
  assert.match(await text(card.locator(".voucher-card__active")), /^Active until \w{3} \d{1,2} \w{3} \d{4} · \d\d:\d\d Connects up to 2 devices\. Anyone with this code can use a free device slot on this bundle, so keep it safe\.$/);
  assert.match(await text(card.locator(".voucher-card__foot")), /^Keep this slip safe Printed \d{1,2} \w{3} \d{4} · \d\d:\d\d$/);
  assert.doesNotMatch(await text(card), /Amina|670001245|12 45|amina@/, "the slip has no name or number");
  for (const target of await dialog.locator("button").all()) assert.ok((await target.boundingBox()).height >= 44, "44 px targets");
  // Escape closes it and focus returns to Print voucher.
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => document.activeElement.hasAttribute("data-print-voucher")), true, "focus returns to Print voucher");

  // Print at 80 mm: the thermal print page opens for this customer and the print is logged against them.
  await button.click();
  await dialog.locator("[data-paper='80']").click();
  assert.equal(await dialog.locator("[data-paper='80']").getAttribute("aria-pressed"), "true");
  const [popup] = await Promise.all([context.waitForEvent("page"), dialog.locator("[data-print-go]").click()]);
  await page.getByRole("button", { name: "Sent to printer" }).waitFor();
  assert.equal(await text(dialog.locator("[data-print-close]")), "Done");
  await popup.locator("#printSurface .thermal-slip").waitFor();
  const slip = await text(popup.locator("#printSurface"));
  assert.match(slip, /Active bundle/);
  assert.match(slip, /Active until \w{3} \d{1,2} \w{3} \d{4} · \d\d:\d\d Connects up to 2 devices\./);
  assert.match(slip, /Keep this slip safe · Printed /);
  assert.doesNotMatch(slip, /Amina|670001245|amina@|3,500 FCFA/, "the printed slip has no name, number or price");
  assert.equal(await popup.locator("#paperWidth").inputValue(), "80");
  let printed; await store.transaction((s) => { printed = s.auditLogs.filter((a) => a.action === "voucher.printed").map((a) => structuredClone(a.meta)); });
  assert.ok(printed.length >= 2 && printed.every((meta) => meta.customerId === "c-amina"), "each entry names the customer");
  assert.ok(printed.some((meta) => meta.format === 80));
  await dialog.locator("[data-print-close]").click();
  assert.deepEqual(errors, []);
  await context.close();

  // French.
  ({ context, page, errors } = await open("/dashboard#customer/c-amina", { lang: "fr" }));
  await page.locator("[data-print-voucher]").click();
  const fr = page.locator("dialog.admin-print-dialog[open]");
  await fr.waitFor();
  assert.equal(await text(fr.locator(".admin-print-dialog__title")), "Imprimer le bon de Amina N.");
  assert.equal(await text(fr.locator(".voucher-card__tag")), "FORFAIT ACTIF");
  assert.match(await text(fr.locator(".voucher-card__foot")), /^Gardez ce ticket en lieu sûr Imprimé le /);
  assert.deepEqual(await fr.locator("button").allInnerTexts(), ["Imprimante à tickets · 58 mm", "Imprimante à tickets · 80 mm", "Imprimer", "Annuler"]);
  // The bundle ended meanwhile: the API's message shows in the dialog.
  await store.transaction((s) => { s.vouchers.find((v) => v.id === "va").status = "revoked"; });
  await Promise.all([context.waitForEvent("page"), fr.locator("[data-print-go]").click()]);
  await fr.locator("[data-print-message]:not([hidden])").waitFor();
  assert.match(await text(fr.locator("[data-print-message]")), /active voucher/);
  assert.deepEqual(errors, []);
  await context.close();
  // Without an active bundle: no code and no button.
  ({ context, page, errors } = await open("/dashboard#customer/c-amina"));
  await page.locator(".admin-support").waitFor();
  assert.equal(await page.locator("[data-print-voucher], .admin-row--code").count(), 0);
  await context.close();
});
