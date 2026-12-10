import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer, createStore } from '../server.mjs';
import { createStaticServer } from '../static-server.mjs';
import { MockEmailAdapter } from '../lib/email.mjs';
import { totpSecret, totpCode } from '../lib/security.mjs';
import { setDefaultResultOrder } from 'node:dns';
import { openPortalView, portalNavDesktopWidth, portalTab, portalTabBadge, uiV2, openEditProfile, openSecurityManager, openSessions, openSecurityHistory, notificationLink, waitForAccount, afterPaidAccount } from "./portal-tabs.mjs";
import { lowContrastText } from './ui-checks.mjs';

// Isolated services and synthetic accounts only; no live provider or router.
const apiPort = Number(process.env.PORTAL_TOOLS_API_PORT || 8798), portalPort = Number(process.env.PORTAL_TOOLS_PORT || 8797);
// WebAuthn requires a domain RP ID; localhost is trusted for local testing.
setDefaultResultOrder('ipv4first');
const api = `http://localhost:${apiPort}`, portal = `http://localhost:${portalPort}`;
const store = createStore({ persistent: false });
let now = new Date();
const email = new MockEmailAdapter(), verificationCodes = new Map();
// v2 (#398) sends a link token for a new address; older requests send a code.
const verificationLinks = new Map();
email.sendVerification = async ({ to, code, token }) => { if (token) verificationLinks.set(to, token); else verificationCodes.set(to, code); return { messageId: 'fixture-email-code' }; };
const server = createServer({ store, email, now: () => now, env: {
  NODE_ENV: 'test', PAYMENT_MODE: 'mock', EMAIL_MODE: 'mock', MIKROTIK_MODE: 'mock', OMADA_MODE: 'mock',
  CUSTOMER_APP_URL: portal, SESSION_COOKIE_SECURE: 'false', BILLING_WORKER_ENABLED: 'false',
  NETWORK_QUEUE_ENABLED: 'false', SECURITY_ALERTS_ENABLED: 'false',
} });
const website = createStaticServer('customer', { apiUrl: api, supportEmail: 'support@example.test', supportPhone: '+237 670000001' });
const listen = (app, port) => new Promise((resolve, reject) => { app.once('error', reject); app.listen(port, '127.0.0.1', resolve); });
const close = (app) => new Promise((resolve) => { app.close(resolve); app.closeAllConnections(); });
const post = async (path, input, cookie = '') => {
  const response = await fetch(api + path, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(input) });
  const body = await response.json(); assert.ok(response.ok, JSON.stringify(body)); return { response, body };
};
const makePurchaseEligible = () => store.transaction((s) => {
  const active = s.vouchers.find((v) => v.status === "active");
  if (active) active.usedBytes = active.quotaBytes;
});
let browser, checks = 0;
const screenshots = '/tmp/ndahi-portal-account-checks';
try {
  await listen(server, apiPort); await listen(website, portalPort); await mkdir(screenshots, { recursive: true });
  const purchased = await post('/api/purchase', { phone: '670050101', name: 'Portal Customer', email: 'portal@example.test', planId: 'weekly' });
  await store.transaction((s) => { s.customers[0].emailVerifiedAt = now.toISOString(); });
  const paid = await post(`/api/payments/${purchased.body.payment.id}/confirm`, {});
  const setup = await post('/api/account/setup/pin', { phone: '670050101', code: paid.body.access.code, pin: '2468', confirmPin: '2468' });
  const cookie = setup.response.headers.get('set-cookie').split(';')[0];
  await store.transaction((s) => { s.vouchers.push({ ...structuredClone(s.vouchers[0]), id: 'historical', code: 'NC-HIST-0001', status: 'expired',
    paymentId: undefined, activatedAt: new Date(+now - 20 * 864e5).toISOString(), expiresAt: new Date(+now - 13 * 864e5).toISOString() }); });
  const baseline = await store.snapshot();
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
  browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  async function scenario(name, work, width = 390) {
    now = new Date();
    await store.transaction((s) => Object.assign(s, structuredClone(baseline)));
    const context = await browser.newContext({ viewport: { width, height: 900 }, acceptDownloads: true });
    await context.route('**/*', (route) => [api, portal].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort('blockedbyclient'));
    await context.addCookies([{ name: 'customer_session', value: cookie.split('=')[1], domain: 'localhost', path: '/api/account', httpOnly: true, sameSite: 'Lax' }]);
    const page = await context.newPage(), errors = [];
    page.setDefaultTimeout(20000);
    page.on('pageerror', (error) => errors.push(error.message));
    try { await work(page, context); assert.deepEqual(errors, []); console.log(`PASS ${name}`); checks++; }
    catch (error) { console.error(JSON.stringify({pageErrors:errors})); await page.screenshot({ path: `${screenshots}/failure-${checks}.png`, fullPage: true }).catch(() => {}); throw error; }
    finally { await context.close(); }
  }
  // Redesigned Home (v2 only): hero, bundle card, quick actions, shop suggestion, recent activity.
  const storeCatalogue = (open) => ({ settings: { open }, categories: [], products: [
    { id: 'router', name: { en: 'Travel router', fr: 'Routeur de voyage' }, price: 100000, available: 3, images: [] },
    { id: 'cpe', name: 'Outdoor CPE', price: null, available: 1, images: [] },
    { id: 'gone', name: 'Sold out', price: 5000, available: 0, images: [] },
  ] });
  if (uiV2) for (const width of [390, 1280]) {
    await scenario(`redesigned Home shows the hero, bundle card, quick actions and catalogue suggestion at ${width}px`, async (page) => {
      const phone = width < 768;
      await page.route('**/api/store/catalogue', (route) => route.fulfill({ json: storeCatalogue(true) }));
      await page.goto(`${portal}/dashboard#home`);
      await page.locator('[data-portal-tab="home"][aria-current="page"]').waitFor();
      assert.equal(await page.getAttribute('body', 'data-current-tab'), 'home');
      assert.equal(await page.locator('#portalEyebrow').isVisible(), !phone, 'the date shows on desktop Home only, as on the canvas');
      assert.ok((await page.locator('#portalEyebrow').textContent()).trim(), 'the date is filled in');
      const card = page.locator('.home-bundle');
      await card.locator('#dataBalance [data-remaining-data]').waitFor();
      assert.equal(await page.locator('#dataBalance a, #dataBalance button').count(), 0, 'the balance itself holds no controls');
      assert.equal(await card.getByRole('link', { name: 'Bundle details', exact: true }).getAttribute('href'), '/dashboard#internet');
      assert.equal(await card.getByRole('link', { name: phone ? 'Devices' : 'Manage devices', exact: true }).getAttribute('href'), '/dashboard#devices');
      const shop = page.locator('#homeShop');
      await shop.waitFor();
      assert.equal(await shop.locator('.home-shop__item').count(), 2, 'only products in stock are suggested');
      assert.equal(await shop.locator('.home-shop__item:visible').count(), phone ? 1 : 2);
      const first = shop.locator('.home-shop__item').first();
      assert.match(await first.innerText(), phone ? /Travel router[\s\S]*100,000 FCFA · Collect locally/ : /Travel router[\s\S]*100,000 FCFA · 3 in stock/);
      // Suggestions open the product in the portal's Shop tab.
      assert.equal(await first.getAttribute('href'), '/dashboard#product/router');
      assert.equal(await first.getAttribute('target'), null);
      assert.match(await shop.locator('.home-shop__item').nth(1).innerText(), phone ? /Price to be confirmed · Collect locally/ : /Price to be confirmed · Only 1 left/);
      if (!phone) await page.getByRole('link', { name: 'Bundles & vouchers', exact: true }).waitFor();
      assert.equal(await page.locator('#bundlePurchaseActions').isVisible(), false, 'no purchase links while a bundle is active');
      const activity = page.getByRole('heading', { name: 'Recent activity', exact: true });
      if (phone) assert.equal(await activity.isVisible(), false, 'recent activity is a desktop panel');
      else { await activity.waitFor(); await page.locator('.home-activity .nd-row').first().getByText(/^Bundle · /).waitFor(); }
      assert.deepEqual(await lowContrastText(page), [], 'rendered text contrast');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      await page.screenshot({ path: `${screenshots}/home-${width}.png`, fullPage: true });
      await page.getByRole('link', { name: phone ? 'Enter voucher' : 'Enter a voucher code', exact: true }).click();
      await page.waitForURL('**/dashboard#redeem');
      // v2's Voucher page hides the tab bar (canvas: PhoneVoucher); its tab is still current.
      await page.locator(`${portalTab('vouchers')}[aria-current="page"]`).first().waitFor(uiV2 ? { state: 'attached' } : {});
      assert.equal(await page.locator('#differentCode').evaluate((details) => details.open), true, 'Enter voucher opens the code form');
    }, width);
  }
  if (uiV2) await scenario('redesigned Home hides the shop suggestion while the store is closed', async (page) => {
    await page.route('**/api/store/catalogue', (route) => route.fulfill({ json: storeCatalogue(false) }));
    const read = page.waitForResponse('**/api/store/catalogue');
    await page.goto(`${portal}/dashboard#home`);
    await read;
    await page.locator('#dataBalance [data-remaining-data]').waitFor();
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 50)));
    assert.equal(await page.locator('#homeShop').isVisible(), false);
  });
  if (uiV2) await scenario('Shop tab lists the catalogue, opens a product and checks out with the account details', async (page) => {
    const cors = { 'access-control-allow-origin': portal, 'access-control-allow-credentials': 'true' };
    const catalogue = { ...storeCatalogue(true), settings: { open: true, pickup: 'NDAHI office.' }, categories: [{ id: 'routers', name: 'Routers', position: 1 }] };
    catalogue.products = catalogue.products.map((product) => ({ ...product, categoryId: 'routers' }));
    const order = (status, paymentStatus, extra = {}) => ({ id: 'order-1', reference: 'NS-TEST1', product: { name: { en: 'Travel router' }, images: [] }, quantity: 2, amount: 200000, status, paymentStatus, receiptAvailable: false, pickup: 'NDAHI office.', ...extra });
    let checkout;
    await page.route('**/api/store/catalogue', (route) => route.fulfill({ json: catalogue }));
    await page.route('**/api/account/store/checkout', (route) => { checkout = route.request().postDataJSON(); return route.fulfill({ headers: cors, json: { order: order('awaiting_payment', 'pending') } }); });
    // Paid once Check status asks the provider.
    let paid = false;
    const current = () => (paid ? order('ready', 'paid', { collectionCode: 'ABC123' }) : order('awaiting_payment', 'pending'));
    await page.route('**/api/account/store/order', (route) => route.fulfill({ headers: cors, json: { order: current() } }));
    await page.route('**/api/account/store/verify', (route) => { paid = true; return route.fulfill({ headers: cors, json: { order: current() } }); });
    await page.goto(`${portal}/dashboard#shop`);
    await page.locator(`${portalTab('shop')}[aria-current="page"]`).waitFor();
    await page.locator('.portal-shop__item').first().waitFor();
    assert.equal(await page.locator('.portal-shop__item').count(), 3, 'every published product is listed, in stock or not');
    assert.match(await page.locator('.portal-shop__note').last().textContent(), /collect at NDAHI office\. Your details/);
    await page.getByRole('link', { name: /Travel router/ }).click();
    await page.waitForURL('**/dashboard#product/router');
    await page.getByRole('button', { name: 'Increase quantity', exact: true }).click();
    await page.getByRole('link', { name: 'Buy now', exact: true }).click();
    await page.waitForURL('**/dashboard#checkout/router/2');
    // The mocked catalogue carries no fee quote (no PAYMENT_FEE_* rule), so the fee is "in the prompt" (#297).
    await page.locator('.portal-shop__cost-row', { hasText: 'Shown in the operator prompt' }).waitFor();
    await page.getByRole('button', { name: 'Pay Now', exact: true }).click();
    // The drawn waiting screen (PhoneCheckout, #397), then Order placed.
    await page.waitForURL('**/dashboard#checkout/router/2/order-1');
    assert.deepEqual([checkout.productId, checkout.quantity, checkout.expectedPrice, checkout.network], ['router', 2, 100000, 'mtn']);
    assert.ok(checkout.name && checkout.phone && checkout.payerPhone, 'details come from the account');
    await page.getByRole('heading', { name: 'Approve on your phone', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Check status', exact: true }).click();
    await page.getByRole('heading', { name: 'Order placed', exact: true }).waitFor();
    await page.getByRole('link', { name: 'View order', exact: true }).click();
    await page.waitForURL('**/dashboard#order/order-1');
    await page.getByText('ABC123', { exact: true }).waitFor();
    assert.equal(await page.locator('.portal-shop__steps [aria-current="step"]').textContent(), 'Ready to collect');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  });
  for (const width of [320, 390, 768, 1280]) {
    await scenario(`portal navigation supports dedicated views, Back and refresh at ${width}px`, async (page) => {
      await page.goto(`${portal}/dashboard#home`);
      await page.locator('[data-portal-tab="home"][aria-current="page"]').waitFor();
      assert.equal(await page.locator('#portalNav a').count(), 5);
      assert.equal(await page.locator('#billing').isVisible(), false);
      const layout = await page.evaluate(() => {
        const nav = document.querySelector('#portalNav').getBoundingClientRect(), main = document.querySelector('main').getBoundingClientRect();
        return { nav: { x: nav.x, y: nav.y, width: nav.width, height: nav.height }, mainX: main.x, mainY: main.y,
          overflow: document.documentElement.scrollWidth > innerWidth, height: innerHeight };
      });
      assert.equal(layout.overflow, false);
      if (width < portalNavDesktopWidth) assert.ok(Math.abs(layout.nav.y + layout.nav.height - layout.height) < 2);
      else if (uiV2) assert.ok(layout.nav.y + layout.nav.height <= layout.mainY, 'the redesigned nav sits in the header above the content');
      else assert.ok(layout.nav.x + layout.nav.width <= layout.mainX);
      await openPortalView(page, "vouchers");
      await page.locator('[data-portal-view="vouchers"]').first().waitFor({ state: 'visible' });
      await page.reload();
      await page.locator(portalTab("vouchers") + '[aria-current="page"]').waitFor();
      await page.goBack();
      await page.locator('[data-portal-tab="home"][aria-current="page"]').waitFor();
      await openPortalView(page, 'account');
      if (uiV2) await waitForAccount(page); else await page.getByRole('heading', { name: 'Your profile', exact: true }).waitFor();
      await page.screenshot({ path: `${screenshots}/account-${width}.png`, fullPage: true });
    }, width);
  }
  await scenario('personal welcome, name editing and safe fallback work without changing receipts', async (page) => {
    await page.goto(`${portal}/dashboard#home`);
    // v2 Home says "Welcome back." as drawn, without the name (#352, owner 27 Nov).
    const welcome = (name) => uiV2 ? 'Welcome back.' : 'Welcome back, ' + name;
    await page.getByRole('heading', { name: welcome('Portal'), exact: true }).waitFor();
    const before = (await store.snapshot()).payments;
    await openPortalView(page, 'account');
    await openEditProfile(page);
    await page.locator('#profileEdit [name="name"]').fill('Marie Ndongo');
    await page.locator('#profileEdit [type="submit"]').click();
    if (uiV2) await page.locator('#profileEditMessage', { hasText: 'Saved.' }).waitFor();
    else await page.getByText('Your profile was updated.', { exact: true }).waitFor();
    await openPortalView(page, 'home');
    await page.getByRole('heading', { name: welcome('Marie'), exact: true }).waitFor();
    assert.deepEqual((await store.snapshot()).payments, before);
    await store.transaction((s) => { s.customers[0].name = '<img src=x onerror=alert(1)>'; });
    await page.reload(); await page.getByRole('heading', { name: welcome('<img'), exact: true }).waitFor();
    assert.equal(await page.locator('#portalTitle img').count(), 0);
  });
  await scenario('public FAQs work without login and open the requested answer with configured support', async (page, context) => {
    await context.clearCookies(); await page.goto(`${portal}/help#payment`);
    if (uiV2) {
      // v2 Help is drawn (#361, owner 27 Nov): five questions, plus the answers
      // other pages link to, hidden until linked; Call and WhatsApp.
      await page.getByRole('heading', { name: 'Common questions', exact: true }).waitFor();
      assert.equal(await page.locator('details:visible').count(), 5);
      assert.equal(await page.locator('#payment').getAttribute('open'), '');
      assert.equal(await page.locator('a[href="tel:+237670000001"]').count(), 1);
      await page.getByRole('link', { name: 'WhatsApp', exact: true }).waitFor();
    } else {
      await page.getByRole('heading', { name: 'Frequently asked questions', exact: true }).waitFor();
      assert.equal(await page.locator('details').count(), 13);
      assert.equal(await page.locator('#payment').getAttribute('open'), '');
      await page.getByRole('link', { name: 'Email support: support@example.test', exact: true }).waitFor();
      assert.equal(await page.locator('a[href="tel:+237670000001"]').count(), 1);
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.screenshot({ path: `${screenshots}/help-mobile.png`, fullPage: true });
  }, 320);
  await scenario('pending history shows server deadlines and closes automatically after its window', async (page) => {
    await makePurchaseEligible();
    const created = await post('/api/account/plan/purchase', { action: 'renew', planId: 'weekly', requestKey: 'clock' }, cookie);
    await store.transaction((s) => {
      const p = s.payments.find((p) => p.id === created.body.payment.id);
      p.paymentExpiresAt = new Date(+now + 1000).toISOString(); p.paymentClosesAt = new Date(+now + 2500).toISOString();
    });
    await page.goto(`${portal}/dashboard#payments`);
    const row = page.locator(`[data-payment-row="${created.body.payment.id}"]`);
    await row.locator('[data-payment-clock]').waitFor();
    now = new Date(+now + 5000);
    await page.waitForFunction((id) => document.querySelector(`[data-payment-row="${id}"]`).textContent.includes('expired'), created.body.payment.id);
    assert.equal((await store.snapshot()).payments.find((p) => p.id === created.body.payment.id).status, 'expired');
    assert.equal(await row.getByRole('button', { name: 'Check payment status', exact: true }).count(), 0);
    await row.getByRole('button', { name: 'Copy reference', exact: true }).waitFor();
  });
  await scenario('customers copy and download current and historical voucher codes', async (page, context) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto(`${portal}/dashboard#vouchers`);
    if (uiV2) {
      // v2 (#761, canvas PhoneInternet tab=vouchers): the voucher in use is a card;
      // a used voucher is a row that opens to Copy code and Download PDF.
      const tab = page.locator('#voucherHistory [data-voucher-tab]'), card = tab.locator('.portal-vouchers__card');
      await card.waitFor();
      assert.equal(await tab.locator('.portal-vouchers__used-row').count(), 1);
      const row = tab.locator('.portal-vouchers__used-row[data-voucher-id="historical"]');
      assert.equal(await row.locator('.portal-vouchers__pill').innerText(), 'Expired');
      await row.locator('summary').click();
      await row.getByRole('button', { name: 'Copy code', exact: true }).click();
      await row.getByRole('button', { name: 'Copied', exact: true }).waitFor();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'NC-HIST-0001');
      const downloaded = page.waitForEvent('download');
      await row.getByRole('button', { name: 'Download PDF', exact: true }).click();
      const file = await downloaded;
      assert.match(file.suggestedFilename(), /^ndahi-voucher-historical\.pdf$/);
      assert.equal((await readFile(await file.path())).subarray(0, 5).toString(), '%PDF-');
      assert.ok(!page.url().includes('NC-HIST'));
      await card.getByRole('button', { name: 'Copy code', exact: true }).click();
      await card.getByRole('button', { name: 'Copied', exact: true }).waitFor();
      assert.match(await page.evaluate(() => navigator.clipboard.readText()), /^NC-/);
      await page.screenshot({ path: `${screenshots}/vouchers-mobile.png`, fullPage: true });
      return;
    }
    const cards = page.locator('[data-portal-view="vouchers"] .voucher-card'); await cards.first().waitFor();
    assert.equal(await cards.count(), 1);
    await page.getByLabel('Voucher status', { exact: true }).selectOption('expired');
    assert.equal(await cards.count(), 1);
    assert.equal(await cards.last().locator('[data-voucher-code]').inputValue(), 'NC-HIST-0001');
    await cards.last().getByRole('button', { name: 'Copy code', exact: true }).click();
    await cards.last().getByText('Voucher code copied.', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'NC-HIST-0001');
    const downloaded = page.waitForEvent('download');
    await cards.last().getByRole('button', { name: 'Download PDF', exact: true }).click();
    const file = await downloaded;
    assert.match(file.suggestedFilename(), /^ndahi-voucher-historical\.pdf$/);
    assert.equal((await readFile(await file.path())).subarray(0, 5).toString(), '%PDF-');
    assert.ok(!page.url().includes('NC-HIST'));
    await page.screenshot({ path: `${screenshots}/vouchers-mobile.png`, fullPage: true });
  });
  await scenario('voucher history pages, empty Active view and expiry preserve records at 320px', async (page) => {
    await store.transaction((s) => {
      s.vouchers[0].expiresAt = new Date(+now + 30000).toISOString();
      for (let n = 0; n < 14; n++) s.vouchers.push({ ...structuredClone(s.vouchers[0]), id: 'history-page-' + n, code: 'NC-PAGE-' + String(n).padStart(4, '0'), status: n % 2 ? 'expired' : 'exhausted', activatedAt: '2026-09-01T12:00:00Z', expiresAt: '2026-09-02T12:00:00Z' });
    });
    await page.clock.install({ time: now });
    await page.goto(`${portal}/dashboard#vouchers`);
    if (uiV2) {
      // v2 (#761): used vouchers 6 a page with All · Expired · Used up and
      // Newer/Older; when the voucher in use runs out it joins the used list.
      const tab = page.locator('#voucherHistory [data-voucher-tab]'), rows = tab.locator('.portal-vouchers__used-row');
      const pageLine = tab.locator('[data-voucher-page]'), older = tab.locator('[data-voucher-older]');
      await tab.locator('.portal-vouchers__card').waitFor();
      assert.equal(await rows.count(), 6); assert.equal(await pageLine.innerText(), 'Page 1 of 3');
      await older.click(); assert.equal(await pageLine.innerText(), 'Page 2 of 3');
      await tab.getByRole('button', { name: 'Used up', exact: true }).click();
      assert.equal(await pageLine.innerText(), 'Page 1 of 2'); assert.equal(await rows.count(), 6);
      await older.click(); assert.equal(await rows.count(), 1);
      await tab.getByRole('button', { name: 'All', exact: true }).click();
      // Exercise the page lifecycle used by a browser-history cache restore.
      // Expiry must keep updating afterwards without another navigation.
      await page.evaluate(() => {
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
      });
      now = new Date(+now + 31000);
      await page.clock.fastForward(31000);
      await tab.locator('.portal-vouchers__card').waitFor({ state: 'detached' });
      assert.equal(await pageLine.innerText(), 'Page 1 of 3');
      await tab.getByRole('button', { name: 'Expired', exact: true }).click();
      assert.ok(await rows.count() > 0);
      // The voucher that just ran out is the newest used one.
      assert.equal(await rows.first().getAttribute('data-voucher-id'), (await store.snapshot()).vouchers[0].id);
      assert.equal((await store.snapshot()).vouchers.length, 16);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      return;
    }
    await page.locator('#voucherHistory .voucher-card').first().waitFor();
    assert.equal(await page.locator('#voucherHistory .voucher-card').count(), 1);
    await page.getByRole('button', { name: 'View voucher history', exact: true }).click();
    assert.equal(await page.locator('#voucherHistory .voucher-card').count(), 6);
    await page.getByRole('button', { name: 'Next vouchers', exact: true }).click();
    assert.match(await page.locator('[data-voucher-page]').textContent(), /Page 2/);
    await page.getByLabel('Voucher status', { exact: true }).selectOption('exhausted');
    assert.equal(await page.locator('#voucherHistory .voucher-card').count(), 6);
    await page.getByRole('button', { name: 'Next vouchers', exact: true }).click();
    assert.equal(await page.locator('#voucherHistory .voucher-card').count(), 1);
    await page.getByLabel('Voucher status', { exact: true }).selectOption('active');
    // Exercise the page lifecycle used by a browser-history cache restore.
    // Expiry must keep updating afterwards without another navigation.
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    now = new Date(+now + 31000);
    await page.clock.fastForward(31000);
    await page.getByText('No current active voucher. View your voucher history or choose a package.', { exact: true }).waitFor();
    assert.equal(await page.locator('#voucherHistory .voucher-card').count(), 0);
    await page.getByLabel('Voucher status', { exact: true }).selectOption('expired');
    assert.ok(await page.locator('#voucherHistory .voucher-card').count() > 0);
    assert.equal((await store.snapshot()).vouchers.length, 16);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  }, 320);

  await scenario('alternate renewal payers stay with their transaction and new checkouts reset to the account number', async (page) => {
    await makePurchaseEligible();
    await page.goto(`${portal}/onboarding.html?action=renew`);
    await page.locator('[data-plan="weekly"]').click();
    const payer = page.locator('[name="payerPhone"]');
    assert.equal(await payer.inputValue(), '670050101');
    const modal = await page.locator('#checkout .card').boundingBox();
    assert.ok(modal.y >= 0 && modal.y + modal.height <= 900, 'the payment form stays within the viewport and scrolls internally');
    await payer.fill('670050199'); await page.locator('[name="network"]').selectOption('orange');
    await page.locator('[name="acknowledge"]').check(); await page.locator('#requestPayment').click();
    await page.locator('#confirm').waitFor();
    const transaction = (await store.snapshot()).payments.find((p) => p.id !== purchased.body.payment.id);
    assert.equal(transaction.payerPhone, '670050199');
    assert.equal(transaction.network, 'orange');
    assert.equal((await store.snapshot()).customers[0].phone, '670050101');
    await page.locator('#closeCheckout').click(); await page.locator('#viewPayment').click();
    assert.equal(await payer.inputValue(), '670050199');
    await page.reload(); await page.locator('#checkExisting').waitFor();
    assert.match(await page.locator('#planNotice').innerText(), /670050199/);
    await post(`/api/payments/${transaction.id}/confirm`, {});
    await makePurchaseEligible();
    await page.goto(`${portal}/onboarding.html?action=renew`); await page.locator('[data-plan="weekly"]').click();
    assert.equal(await page.locator('[name="payerPhone"]').inputValue(), '670050101');
    assert.equal((await store.snapshot()).payments.find((p) => p.id === transaction.id).receipt.payerPhone, '670050199');
    await page.screenshot({ path: `${screenshots}/renewal-payment-mobile.png`, fullPage: true });
  });
  await scenario('account-number changes verify the PIN, retain history and sign out other portal sessions', async (page) => {
    const other = await post('/api/account/login/pin', { phone: '670050101', pin: '2468' });
    const otherCookie = other.response.headers.get('set-cookie').split(';')[0];
    await page.goto(`${portal}/dashboard#account`);
    await openEditProfile(page);
    const form = page.locator('#profileEdit');
    if (uiV2) {
      // v2 (canvas: PhoneEditProfile, #398): the sign-in number is read-only and
      // support changes it; v1 keeps its own form until it retires.
      await form.locator('#profilePhone').waitFor();
      assert.equal(await form.locator('#profilePhone').getAttribute('readonly'), '');
      assert.equal(await form.locator('[name="phone"], [name="pin"]').count(), 0);
      assert.equal(await form.getByRole('link', { name: 'contact support', exact: true }).getAttribute('href'), '/help#support');
      return;
    }
    await form.locator('[name="phone"]').fill('670050103'); await form.locator('[name="pin"]').fill('0000');
    await form.locator('[type="submit"]').click();
    await page.locator('#profileEditMessage .error-card').waitFor();
    assert.equal(new URL(page.url()).hash, uiV2 ? '#editProfile' : '#account', 'an error keeps the form open');
    now = new Date(+now + 2000);
    await form.locator('[name="pin"]').fill('2468'); await form.locator('[type="submit"]').click();
    await page.getByText('Your profile was updated.', { exact: true }).waitFor();
    const s = await store.snapshot();
    assert.equal(s.customers[0].phone, '670050103');
    assert.equal(s.customers[0].id, baseline.customers[0].id);
    assert.deepEqual(s.vouchers, baseline.vouchers);
    assert.equal(s.payments[0].payerPhone, '670050101');
    assert.equal((await fetch(api + '/api/account/dashboard', { headers: { cookie: otherCookie } })).status, 401);
    await makePurchaseEligible();
    await page.goto(`${portal}/onboarding.html?action=renew`); await page.locator('[data-plan="weekly"]').click();
    assert.equal(await page.locator('[name="payerPhone"]').inputValue(), '670050103');
  });
  await scenario('an alternate-payer renewal survives a lost response without creating another charge', async (page) => {
    let submissions = 0;
    await page.route('**/api/account/plan/purchase', async (route) => {
      submissions++; await route.fetch(); await route.abort('failed');
    });
    await makePurchaseEligible();
    await page.goto(`${portal}/onboarding.html?action=renew`); await page.locator('[data-plan="weekly"]').click();
    await page.locator('[name="payerPhone"]').fill('670050199');
    await page.locator('[name="acknowledge"]').check(); await page.locator('#requestPayment').click();
    await page.getByRole('button', { name: 'Check payment again', exact: true }).waitFor();
    assert.equal(submissions, 1);
    assert.equal((await store.snapshot()).payments.length, baseline.payments.length + 1);
    assert.equal(await page.locator('[name="payerPhone"]').inputValue(), '670050199');
    assert.equal(await page.locator('[name="payerPhone"]').isDisabled(), true);
    await page.reload(); await page.locator('#checkExisting').waitFor();
    assert.match(await page.locator('#planNotice').innerText(), /670050199/);
  });
  await scenario('a real passkey authorizes an account-number change despite stale authenticator data', async (page, context) => {
    const cdp = await context.newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true,
      hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
    await page.goto(`${portal}/dashboard#account`);
    await openSecurityManager(page); await page.locator('[data-security-panel="passkeys"]').click(); await page.locator('#addCustomerPasskey').click();
    await page.locator('[data-passkey-owner-proof] [name="pin"]').fill('2468');
    await page.locator('[data-passkey-owner-proof]').getByRole('button', { name: 'Confirm with PIN', exact: true }).click();
    await page.waitForFunction(() => !!document.querySelector('#accountSecurity [data-remove-passkey]'));
    const key = totpSecret();
    await store.transaction((s) => { s.customers[0].totpSecret = key; });
    await page.reload(); await openEditProfile(page);
    if (uiV2) { await page.locator('#profilePhone').waitFor(); assert.equal(await page.locator('#profileEdit [name="phone"]').count(), 0); return; }
    await page.locator('#profileEdit [name="phone"]').fill('670050104');
    assert.equal(await page.locator('#profileEdit [name="otp"]').count(), 0);
    await page.locator('#profileEditPasskey').click();
    await page.getByText('Your profile was updated.', { exact: true }).waitFor();
    assert.equal((await store.snapshot()).customers[0].phone, '670050104');
    assert.equal((await store.snapshot()).customers[0].passkeys.length, 1);
  });
  await scenario('a real passkey sign-in creates one scoped security-history entry and opens active sessions', async (page, context) => {
    const cdp = await context.newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true,
      hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
    await page.goto(`${portal}/dashboard#account`);
    await openSecurityManager(page); await page.locator('[data-security-panel="passkeys"]').click(); await page.locator('#addCustomerPasskey').click();
    await page.locator('[data-passkey-owner-proof] [name="pin"]').fill('2468');
    await page.locator('[data-passkey-owner-proof]').getByRole('button', { name: 'Confirm with PIN', exact: true }).click();
    await page.waitForFunction(() => !!document.querySelector('#accountSecurity [data-remove-passkey]'));
    // Stop authenticated polling before clearing cookies; its 401 redirect can
    // otherwise race the explicit login navigation on slower CI runners.
    await page.goto('about:blank');
    await context.clearCookies();
    await page.goto(`${portal}/login?account=1`);
    await page.locator('#login [name="phone"]').fill('670050101');
    await page.locator('#customerPasskeyLogin').click();
    await page.waitForURL(/\/dashboard#account$/);
    await openSecurityHistory(page);
    const centre = page.getByRole('dialog', { name: 'Notifications', exact: true });
    await centre.getByRole('heading', { name: /Passkey sign-in/ }).waitFor();
    assert.equal((await store.snapshot()).securityEvents.filter((e) => e.type === 'customer.passkey_login.succeeded').length, 1);
    await notificationLink(centre, /Passkey sign-in/, 'Review sessions').click();
    await page.waitForURL(/#sessions$/);
    assert.equal(await page.locator('#sessionActivity').evaluate((el) => el.open), true);
  }, 320);
  await scenario('signup without email reaches the portal and the owner can link a confirmed email later', async (page, context) => {
    await context.clearCookies();
    await page.goto(`${portal}/onboarding.html`); await page.locator('[data-plan="weekly"]').click();
    await page.locator('[name="name"]').fill('No Email Customer');
    await page.locator('[name="phone"]').fill('670050188');
    assert.equal(await page.locator('[name="email"]').getAttribute('required'), null);
    await page.locator('#requestPayment').click(); await page.locator('#confirm').click();
    await page.waitForURL('**/verify.html?setup=checkout');
    await page.locator('#primary').fill('2468'); await page.locator('#confirm').fill('2468');
    await page.locator('#submitLabel').click(); await afterPaidAccount(page);
    await openPortalView(page, 'account'); await openEditProfile(page); await page.locator('#profileEdit').waitFor();
    const before = (await store.snapshot()).customers.find((c) => c.phone === '670050188');
    assert.equal(before.email, ''); assert.equal(before.emailVerificationRequired, true);
    await page.locator('#profileEdit [name="email"]').fill('linked@example.test');
    if (uiV2) {
      // v2 (#398): the PIN after Save, then a link to the new mailbox.
      await page.locator('#profileEdit [type="submit"]').click();
      await page.locator('#profilePinDialog [name="pin"]').fill('2468');
      await page.locator('#profilePinDialog [type="submit"]').click();
      await page.getByText('Saved. Check linked@example.test to confirm it.', { exact: true }).waitFor();
      await page.reload(); await page.getByText('Saved. Check linked@example.test to confirm it.', { exact: true }).waitFor();
      await page.screenshot({ path: `${screenshots}/email-confirm-mobile.png`, fullPage: true });
      await server.listeners("request")[0].transactionalEmails.run();
      const mailbox = await context.newPage();
      await mailbox.goto(`${portal}/confirm-email#${encodeURIComponent(verificationLinks.get('linked@example.test'))}`);
      await mailbox.getByRole('button', { name: 'Confirm email', exact: true }).click();
      await mailbox.getByRole('heading', { name: 'Email confirmed', exact: true }).waitFor();
      await mailbox.close();
      // Every session ended: sign in again to go on.
      const again = await post('/api/account/login/pin', { phone: '670050188', pin: '2468' });
      await context.addCookies([{ name: 'customer_session', value: again.response.headers.get('set-cookie').split(';')[0].split('=')[1], domain: 'localhost', path: '/api/account', httpOnly: true, sameSite: 'Lax' }]);
      // A new fragment alone would not reload the page.
      await page.goto('about:blank'); await page.goto(`${portal}/dashboard#account`);
    } else {
    await page.locator('#profileEdit [name="pin"]').fill('2468');
    await page.locator('#profileEdit [type="submit"]').click(); await page.locator('#confirmEmail').waitFor();
    await page.reload(); await page.locator('#confirmEmail').waitFor();
    await page.screenshot({ path: `${screenshots}/email-confirm-mobile.png`, fullPage: true });
    await server.listeners("request")[0].transactionalEmails.run();
    await page.locator('#confirmEmail [name="code"]').fill(verificationCodes.get('linked@example.test'));
    await page.locator('#confirmEmail [type="submit"]').click();
    await page.getByText('Email linked. Email updates are enabled. Your other portal sessions were signed out.', { exact: true }).waitFor();
    }
    const after = (await store.snapshot()).customers.find((c) => c.id === before.id);
    assert.equal(after.email, 'linked@example.test'); assert.ok(after.emailVerifiedAt);
    assert.equal(after.pendingEmail, undefined);
    await openPortalView(page, "payments");
    // The new design opens the receipt from the payment's row and has no Email receipt (#652).
    if (process.env.NDAHI_UI_VARIANT === 'v2') { await page.locator('[data-view-receipt]').first().click(); await page.locator('#receiptDialog[open] #receiptDownload:not([hidden])').waitFor(); assert.equal(await page.getByText('Email receipt').count(), 0); }
    else { await page.getByRole('button', { name: 'Email receipt', exact: true }).click(); await page.getByText('Receipt sent to your account email.', { exact: true }).waitFor(); }
  }, 320);
  await scenario('a passkey can link an email and a lost confirmation response recovers the completed change', async (page, context) => {
    const cdp = await context.newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true,
      hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
    await page.goto(`${portal}/dashboard#account`); await openSecurityManager(page); await page.locator('[data-security-panel="passkeys"]').click(); await page.locator('#addCustomerPasskey').click();
    await page.locator('[data-passkey-owner-proof] [name="pin"]').fill('2468');
    await page.locator('[data-passkey-owner-proof]').getByRole('button', { name: 'Confirm with PIN', exact: true }).click();
    await page.waitForFunction(() => !!document.querySelector('#accountSecurity [data-remove-passkey]'));
    await openEditProfile(page);
    await page.locator('#profileEdit [name="email"]').fill('passkey@example.test');
    if (uiV2) {
      // v2 (#398): the passkey is offered in the dialog Save opens; the link page
      // recovers a lost reply, since the same link again reports the change done.
      await page.locator('#profileEdit [type="submit"]').click();
      await page.locator('#profileEditPasskey').click();
      await page.getByText('Saved. Check passkey@example.test to confirm it.', { exact: true }).waitFor();
      await server.listeners("request")[0].transactionalEmails.run();
      const mailbox = await context.newPage();
      let lost = 0;
      await mailbox.route('**/api/account/profile/email/confirm-link', async (route) => { lost++; await route.fetch(); await route.abort('failed'); }, { times: 1 });
      await mailbox.goto(`${portal}/confirm-email#${encodeURIComponent(verificationLinks.get('passkey@example.test'))}`);
      await mailbox.getByRole('button', { name: 'Confirm email', exact: true }).click();
      await mailbox.locator('#message .error-card').waitFor();
      assert.equal((await store.snapshot()).customers[0].email, 'passkey@example.test', 'confirmed although the reply was lost');
      await mailbox.getByRole('button', { name: 'Confirm email', exact: true }).click();
      await mailbox.getByRole('heading', { name: 'Email confirmed', exact: true }).waitFor();
      assert.equal(lost, 1);
      await mailbox.close();
      return;
    }
    await page.locator('#profileEditPasskey').click(); await page.locator('#confirmEmail').waitFor();
    let submissions = 0;
    await page.route('**/api/account/profile/email/confirm', async (route) => {
      submissions++; await route.fetch(); await route.abort('failed');
    });
    await server.listeners("request")[0].transactionalEmails.run();
    await page.locator('#confirmEmail [name="code"]').fill(verificationCodes.get('passkey@example.test'));
    await page.locator('#confirmEmail [type="submit"]').click();
    await page.getByText('Email linked. Email updates are enabled. Your other portal sessions were signed out.', { exact: true }).waitFor();
    assert.equal(submissions, 1);
    assert.equal((await store.snapshot()).customers[0].email, 'passkey@example.test');
  });
  await scenario('Flutterwave checkout collects a transaction email without linking it to the account', async (page) => {
    await store.transaction((s) => { s.customers[0].email = ''; s.customers[0].emailVerificationRequired = true; delete s.customers[0].emailVerifiedAt; });
    await page.route('**/api/plans', async (route) => {
      const response = await route.fetch(), body = await response.json(); body.paymentProvider = 'flutterwave';
      await route.fulfill({ response, json: body });
    });
    await makePurchaseEligible();
    await page.goto(`${portal}/onboarding.html?action=renew`); await page.locator('[data-plan="weekly"]').click();
    const emailInput = page.locator('[name="email"]');
    assert.equal(await emailInput.isVisible(), true);
    assert.equal(await emailInput.getAttribute('required'), '');
    await emailInput.fill('payment-contact@example.test');
    await page.locator('[name="acknowledge"]').check(); await page.locator('#requestPayment').click();
    await page.locator('#confirm').waitFor();
    const s = await store.snapshot(), payment = s.payments.find((p) => p.id !== purchased.body.payment.id);
    assert.equal(payment.email, 'payment-contact@example.test');
    assert.equal(s.customers[0].email, ''); assert.equal(s.customers[0].pendingEmail, undefined);
  });
  await scenario('pending payments have a visible navigation badge', async (page) => {
    await makePurchaseEligible();
    await post('/api/account/plan/purchase', { action: 'renew', planId: 'weekly', payerPhone: '670050199', requestKey: 'badge' }, cookie);
    await page.goto(`${portal}/dashboard`);
    await page.locator(portalTabBadge("payments")).waitFor();
    assert.equal(await page.locator(portalTabBadge("payments")).innerText(), '1');
    await openPortalView(page, "payments");
    await page.getByText('Payment number: 670050199', { exact: true }).waitFor();
  });
  for (const protection of ['payment', 'unsaved', 'offline']) {
    await scenario(`app updates wait safely for ${protection} recovery and apply when ready`, async (page) => {
      let newer = false, offline = protection === 'offline';
      const current = await (await fetch(portal + '/version.json')).json();
      await page.route('**/version.json', (route) => offline ? route.abort('internetdisconnected')
        : route.fulfill({ contentType: 'application/json', body: JSON.stringify({ revision: newer ? 'fixture-next-release' : current.revision }) }));
      await page.goto(`${portal}/billing-terms.html`);
      await page.evaluate(async (protection) => {
        window.releaseReloads = 0; window.releaseBusy = protection === 'payment';
        if (protection === 'unsaved') {
          const form = document.createElement('form'); form.id = 'draft';
          form.innerHTML = '<input name="phone" aria-label="Draft number">'; document.body.appendChild(form);
        }
        const { startUpdates } = await import('/updates.js');
        startUpdates({ intervalMs: 80, isBusy: () => window.releaseBusy, reload: () => { window.releaseReloads++; } });
      }, protection);
      if (protection === 'unsaved') await page.locator('#draft input').fill('670050199');
      newer = true;
      await page.waitForTimeout(300);
      assert.equal(await page.evaluate(() => window.releaseReloads), 0);
      if (protection === 'payment') {
        await page.locator('.update-notice').waitFor({ state: 'visible' });
        assert.equal(await page.locator('.update-notice button').isDisabled(), true);
        await page.evaluate(() => { window.releaseBusy = false; });
      } else if (protection === 'unsaved') await page.evaluate(() => document.querySelector('#draft').remove());
      else { offline = false; await page.evaluate(() => window.dispatchEvent(new Event('online'))); }
      await page.waitForFunction(() => window.releaseReloads === 1);
    });
  }
  console.log(`${checks} portal account browser journeys passed. Screenshots: ${screenshots}`);
} finally {
  await browser?.close(); await close(website); await close(server);
}
