import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import { hashSecret } from "../../lib/security.mjs";
import { accountRewardsView } from "../../lib/rewards.mjs";

// A customer's points for staff (#632; canvas AdminCustomerDetail Overview and
// tab="points"): the Points strip, the Points tab after Usage (four figures, the
// history the customer sees in Rewards, friends invited) and, for owners only,
// Correct points and the Rewards ledger link. Auditors get neither and the API
// refuses them. Local servers only.

const listen = (server) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => { const server = await listen(http.createServer()); const port = server.address().port; await close(server); return port; };
const text = async (locator) => (await locator.evaluate((el) => el.innerText)).replace(/[\s  ]+/g, " ").trim();
const secret = "redesign-customer-points-632", DAY = 864e5;
// The board's month for one customer (MB; null where no bundle ran) and for the network (GB).
const MB = [null, null, null, 600, 420, 610, 780, 850, 560, 640, 690, 450, 220, 380, 300, 0, 260, 330, 310, null, null, null, null, null, 290, 510, 640, 760, 290, 420];
const GB = [52, 48, 55, 61, 79, 92, 84, 50, 53, 57, 66, 72, 95, 88, 54, 51, 60, 69, 74, 96, 90, 56, 58, 63, 71, 80, 96, 89, 61, 66];

test("staff see a customer's points on Overview and the Points tab; owners correct them", { timeout: 300000 }, async (t) => {
  const store = createStore({ persistent: false }), now = Date.now();
  const date = (i) => new Date(now - (29 - i) * DAY).toLocaleDateString("en-CA", { timeZone: "Africa/Douala" }), at = (d) => new Date(now + d * DAY).toISOString();
  const noon = (i) => new Date(Date.parse(date(i) + "T12:00:00+01:00")).toISOString();
  await store.transaction((s) => {
    for (const role of ["owner", "operator", "auditor", "reseller"]) { s.adminUsers.push({ id: role, username: role, displayName: role, role, active: true, passkeys: [] });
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
  // Points as on the board: AMINA-7K2, two friends joined and one invited, 100 redeemed, 180 expiring on 12 Feb 2027.
  await store.transaction((s) => {
    s.rewardsSettings = { points: { enabled: true, enabledAt: at(-400), xafPerPoint: 100, pointValueXaf: 5, expiryMonths: 12, startWithinDays: 60 }, referrals: { enabled: true, enabledAt: at(-400), referrerPoints: 200, welcomePoints: 100, monthlyCap: 10 }, offers: [] };
    s.customers.find((c) => c.id === "c-amina").referralCode = "AMINA-7K2";
    for (const [id, phone] of [["f1", "670008821"], ["f2", "670004019"], ["f3", "670007731"]]) s.customers.push({ id, name: "Friend", phone, status: "active", createdAt: at(-20), pinHash: "x", passkeys: [] });
    const iso = (value) => new Date(value).toISOString(), row = (id, kind, points, when, extra = {}) => ({ id, customerId: "c-amina", kind, points, at: iso(when), ...(points > 0 ? { expiresAt: extra.expiresAt || iso("2099-11-01T10:00:00Z") } : {}), ...extra });
    s.pointsLedger = [row("r1", "welcome", 100, "2026-09-01T10:00:00Z", { invitedBy: { name: "J. Fon" } }), row("r3", "earned", 60, "2026-10-28T10:00:00Z", { bundle: { validityHours: 720, deviceSlots: 1 } }),
      row("r4", "redeemed", -100, "2026-11-05T10:00:00Z", { bundle: { validityHours: 24, deviceSlots: 1 } }), row("r5", "referral", 200, "2026-11-12T10:00:00Z", { friend: "6•• •• 88 21" }),
      row("r6", "earned", 40, "2026-11-18T10:00:00Z", { bundle: { validityHours: 168, deviceSlots: 2 } }), row("r7", "earned", 180, "2026-02-12T10:00:00Z", { expiresAt: iso("2099-02-12T10:00:00Z"), bundle: { validityHours: 720, deviceSlots: 1 } }),
      row("r8", "referral", 200, "2026-11-03T10:00:00Z", { friend: "6•• •• 40 19" }), row("r9", "earned", 560, "2026-03-01T10:00:00Z", { bundle: { validityHours: 720, deviceSlots: 1 } })];
    s.referrals = [{ id: "ref1", referrerId: "c-amina", friendId: "f1", code: "AMINA-7K2", status: "paid", at: iso("2026-11-11T10:00:00Z"), paidAt: iso("2026-11-12T10:00:00Z"), points: { referrer: 200, friend: 100 } },
      { id: "ref2", referrerId: "c-amina", friendId: "f2", code: "AMINA-7K2", status: "paid", at: iso("2026-11-02T10:00:00Z"), paidAt: iso("2026-11-03T10:00:00Z"), points: { referrer: 200, friend: 100 } },
      { id: "ref3", referrerId: "c-amina", friendId: "f3", code: "AMINA-7K2", status: "pending", at: iso("2026-11-20T10:00:00Z") }];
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

  const get = (role, path) => fetch(api + path, { headers: { cookie: `admin_session=${role}-token` } });
  // The API: owners and operators; the same balance and history as the customer's Rewards; friends masked.
  for (const role of ["auditor", "reseller"]) assert.equal((await get(role, "/api/admin/customers/c-amina/points")).status, 403, role);
  assert.equal((await get("owner", "/api/admin/customers/nobody/points")).status, 404);
  const answer = await get("operator", "/api/admin/customers/c-amina/points");
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get("cache-control"), "no-store");
  const data = await answer.json();
  let mine; await store.transaction((s) => { mine = structuredClone(accountRewardsView(s, s.customers.find((c) => c.id === "c-amina"), new Date())); });
  assert.equal(data.balance, mine.balance);
  assert.equal(data.balance, 1240);
  assert.deepEqual(data.history, mine.history, "the history the customer sees");
  assert.deepEqual(data.redeemed, { points: 100, bundles: 1 });
  assert.equal(data.referral.code, "AMINA-7K2");
  assert.equal(data.referral.link, undefined);
  assert.doesNotMatch(JSON.stringify(data), /670008821|670004019|670007731/, "never a friend's full number");

  // Operator: the strip on Overview, then the tab after Usage, without Correct points or the ledger link.
  let { context, page, errors } = await open("/dashboard#customer/c-amina", { role: "operator" });
  const strip = page.locator("[data-customer-points-strip]");
  await strip.waitFor();
  assert.equal(await text(strip), "POINTS 1,240 Worth about 6,200 XAF in bundles Expiring next 80 on 12 Feb 2099 Referral code AMINA-7K2 · 2 friends joined See points");
  assert.deepEqual(await page.locator("[data-customer-tab]").allInnerTexts(), ["Overview", "Usage", "Points", "Payments & orders", "Devices"]);
  await page.locator("[data-see-points]").click();
  const panel = page.locator("#customer-panel-points");
  await panel.locator(".admin-points__cols").waitFor();
  assert.equal(await page.locator("#customer-tab-points").getAttribute("aria-selected"), "true");
  assert.deepEqual((await panel.locator(".admin-usage__figure").allInnerTexts()).map((x) => x.replace(/\s+/g, " ")), ["1,240 points Balance · worth about 6,200 XAF in bundles", "80 Expire on 12 Feb 2099 · points last 12 months",
    "2 friends Joined with AMINA-7K2 · 1 invited, not bought yet", "100 Redeemed · 1 bundle"]);
  const rows = (await panel.locator(".admin-points__cols > section .admin-row").allInnerTexts()).map((x) => x.replace(/\s+/g, " "));
  assert.deepEqual(rows.slice(0, 4), ["Bundle payment 18 Nov · 7 days · 2 devices +40", "Friend joined 12 Nov · 6•• •• 88 21 +200", "Redeemed 5 Nov · 24 hours · 1 device −100", "Friend joined 3 Nov · 6•• •• 40 19 +200"]);
  assert.equal(rows.at(-1), "Bundle payment 12 Feb · 30 days · 1 device +180");
  assert.ok(rows.includes("Welcome bonus 1 Sep · invited by J. Fon +100"));
  assert.deepEqual((await panel.locator(".admin-points__side > section .admin-row").allInnerTexts()).map((x) => x.replace(/\s+/g, " ")),
    ["6•• •• 88 21 Joined 12 Nov +200", "6•• •• 40 19 Joined 3 Nov +200", "6•• •• 77 31 Invited · hasn’t bought a first bundle yet Pending"]);
  assert.equal(await text(panel.locator(".admin-points__cols > section > .admin-points__note")), "The same history the customer sees in Rewards. Points are never cash.");
  assert.equal(await panel.locator("[data-correct-points], .admin-points__ledger").count(), 0, "operators can't correct points");
  // A real tab: arrow keys move between tabs.
  await page.locator("#customer-tab-points").focus();
  await page.keyboard.press("ArrowLeft");
  assert.equal(await page.locator("#customer-tab-usage").getAttribute("aria-selected"), "true");
  await page.keyboard.press("ArrowRight");
  assert.equal(await page.locator("#customer-tab-points").getAttribute("aria-selected"), "true");
  for (const target of await page.locator("[data-customer-tab]").all()) assert.ok((await target.boundingBox()).height >= 44, "44 px targets");
  assert.deepEqual(errors, []);
  await context.close();

  // Owner: the ledger link and Correct points; both fields are required.
  ({ context, page, errors } = await open("/dashboard#customer/c-amina/points"));
  const form = page.locator("[data-correct-points]");
  await form.waitFor();
  assert.equal(await page.locator(".admin-points__ledger").getAttribute("href"), "/dashboard#rewards");
  assert.equal(await text(form.locator(".admin-points__correct-head")), "Correct points Owners");
  await form.locator("button").click();
  assert.equal(await text(form.locator("[data-correct-message]")), "Enter the points to add or take off, for example +50 or −50.");
  await form.locator("#correctPoints").fill("+50");
  await form.locator("button").click();
  assert.equal(await text(form.locator("[data-correct-message]")), "Give the reason the customer will see.");
  assert.equal(await form.locator("#correctReason").getAttribute("aria-invalid"), "");
  await form.locator("#correctReason").fill("Goodwill after the outage on 21 Nov");
  await form.locator("button").click();
  await page.getByRole("button", { name: "Saved · +50 points" }).waitFor();
  assert.match(await text(page.locator("#customer-panel-points .admin-usage__figure").first()), /^1,290 points/);
  assert.match(await text(page.locator("#customer-panel-points .admin-points__cols > section .admin-row").first()), /^Adjustment \d{1,2} \w{3} · Goodwill after the outage on 21 Nov \+50$/);
  await page.locator("#customer-tab-overview").click();
  assert.match(await text(page.locator("[data-customer-points-strip]")), /^POINTS 1,290 /);
  let audit; await store.transaction((s) => { audit = structuredClone(s.auditLogs.filter((a) => a.action === "rewards.points_adjusted").map((a) => a.meta)); });
  assert.deepEqual(audit.map((m) => [m.customerId, m.points, m.reason]), [["c-amina", 50, "Goodwill after the outage on 21 Nov"]]);
  assert.deepEqual(errors, []);
  await context.close();

  // An operator's correction is refused by the API.
  assert.equal((await fetch(api + "/api/admin/rewards/adjust", { method: "POST", headers: { cookie: "admin_session=operator-token", "x-csrf-token": "csrf", "content-type": "application/json", origin: admin }, body: JSON.stringify({ customerId: "c-amina", points: 5, reason: "x" }) })).status, 403);

  // An auditor sees neither the strip nor the tab.
  ({ context, page, errors } = await open("/dashboard#customer/c-amina", { role: "auditor" }));
  await page.waitForTimeout(1500);
  assert.equal(await page.locator("[data-customer-points-strip], #customer-tab-points").count(), 0);
  await context.close();

  // French, then the programme off: "Points are off." and nothing else.
  ({ context, page, errors } = await open("/dashboard#customer/c-amina/points", { lang: "fr" }));
  await page.locator(".admin-points__cols").waitFor();
  assert.match(await text(page.locator("#customer-panel-points .admin-usage__figure").first()), /^1 290 points Solde · valeur environ 6 450 XAF en forfaits$/);
  assert.equal(await text(page.locator("#customerPointsCorrect")), "Corriger les points");
  assert.deepEqual(errors, []);
  await context.close();
  await store.transaction((s) => { s.rewardsSettings.points.enabled = false; });
  ({ context, page, errors } = await open("/dashboard#customer/c-amina"));
  await page.locator("[data-customer-points-strip]").waitFor();
  assert.equal(await text(page.locator("[data-customer-points-strip]")), "POINTS Points are off.");
  await page.locator("#customer-tab-points").click();
  assert.equal(await text(page.locator("#customer-panel-points")), "Points are off.");
  assert.deepEqual(errors, []);
  await context.close();
});
