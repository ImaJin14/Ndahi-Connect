import assert from "node:assert/strict";
import { useVoucherSignIn } from "./portal-tabs.mjs";
import { createStaticServer } from "../static-server.mjs";
import { uiV2 } from "./admin-nav.mjs";

// Browser-only fixtures: all API/router requests are intercepted; no live credentials or networks.
const api = "http://api.hotspot.test", login = "https://connect.hotspot.test/login",
  website = createStaticServer("customer", { apiUrl: api, hotspotLoginUrl: login });
await new Promise((resolve, reject) => { website.once("error", reject); website.listen(0, "127.0.0.1", resolve); });
const portal = `http://127.0.0.1:${website.address().port}`;
let browser, checks = 0;
try {
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  const device = (n) => ({ mac: `AA:BB:CC:DD:EE:0${n}`, address: `10.20.0.3${n}`, uptime: `${n}m`, usedBytes: n * 1e6, sessionId: `*${n}`, startedAt: new Date(Date.now() - n * 60000).toISOString() });
  async function scenario(name, work, { pending = false, unauthorized = false, fullSlots = false, exhausted = false, outside = false, storageDenied = false, missingModern = false, failedDisconnect = false, blockPasskeys = false, slowStart = false, invalidPin = false, brokenModule = false, lostCompletion = false, wrongRecoveryAccount = false } = {}) {
    const context = await browser.newContext(), page = await context.newPage(), posts = [], errors = [], disconnects = [];
    let devices = fullSlots ? [device(1), device(2)] : [device(1)];
    let credentials = 0, completions = 0, pendingMac = null, operation = null;
    if (storageDenied || missingModern) await context.addInitScript(({ storageDenied, missingModern }) => {
      if (storageDenied) Object.defineProperty(window, "sessionStorage", { configurable: true, get() { throw new DOMException("Storage denied", "SecurityError"); } });
      if (missingModern) {
        Object.defineProperty(AbortSignal, "timeout", { configurable: true, value: undefined });
        window.AbortController = undefined;
        Object.fromEntries = undefined;
        Element.prototype.replaceChildren = undefined;
      }
    }, { storageDenied, missingModern });
    page.on("pageerror", (error) => errors.push(error.message));
    await context.route("**/*", async (route) => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin === portal) {
        if (brokenModule && /\/login\.[a-f0-9]+\.js$/.test(url.pathname)) return route.abort("blockedbyclient");
        if (blockPasskeys && /webauthn/.test(url.pathname)) return route.abort("blockedbyclient");
        return route.continue();
      }
      if (request.url() === login) {
        posts.push({ method: request.method(), fields: Object.fromEntries(new URLSearchParams(request.postData())) });
        return route.fulfill({ status: 200, contentType: "text/html", body: "<p>Router accepted login</p>" });
      }
      if (url.origin !== api) return route.abort("blockedbyclient");
      const headers = { "access-control-allow-origin": portal, "access-control-allow-credentials": "true", "access-control-allow-headers": "content-type", "access-control-allow-methods": "GET, POST, OPTIONS" };
      if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
      let status = 200, body = {};
      if (url.pathname === "/api/authentication-policy") body = { authenticatorRetired: true, supportedCustomerMethods: ["pin", "passkey"], supportedAdminMethods: ["password", "passkey"] };
      if (url.pathname === "/api/account/connectivity") body = { version: 1, expiresAt: new Date(Date.now() + 45000).toISOString(),
        account: { state: unauthorized ? "signed-out" : "authenticated" }, network: { state: outside ? "unconfirmed" : "confirmed" },
        subscription: { state: "active" }, router: { state: "reachable" }, hotspot: { state: "unauthenticated" } };
      if (url.pathname === "/api/purchase/access") body = { allowed: !outside };
      if (url.pathname === "/api/account/access/begin") {
        if (slowStart) await new Promise((resolve) => setTimeout(resolve, 1200));
        body = { token: "fixture-token", mode: "login" };
      }
      if (url.pathname === "/api/account/access/complete") {
        completions++;
        if (lostCompletion) return route.abort("failed");
      }
      if (url.pathname === "/api/account/dashboard") body = { customer: { phone: wrongRecoveryAccount ? "670040002" : "+237670040001" } };
      if (url.pathname === "/api/account/access/complete" && invalidPin) { status = 401; body = { error: "Check the voucher and PIN and try again." }; }
      if (url.pathname === "/api/account/login/request-authenticator") { status = 410; body = { code: "AUTHENTICATOR_RETIRED" }; }
      if (url.pathname === "/api/network/status") body = { status: "up" };
      if (url.pathname === "/api/account/wifi-devices") {
        if (pendingMac) {
          operation = { ...operation, status: failedDisconnect ? "failed" : "disconnected", message: failedDisconnect ? "Could not disconnect this device. Try again or contact support." : "Disconnection confirmed." };
          if (failedDisconnect) devices = devices.map((d) => d.mac === pendingMac ? { ...d, disconnect: operation } : d);
          else devices = devices.filter((d) => d.mac !== pendingMac);
          pendingMac = null;
        }
        body = { deviceLimit: 2, devices, syncedAt: new Date().toISOString(), csrfToken: "csrf-fixture", disconnects: operation ? [operation] : [] };
      }
      if (url.pathname === "/api/account/wifi-devices/disconnect") {
        const { mac } = JSON.parse(request.postData());
        disconnects.push({ mac, csrf: request.headers()["x-csrf-token"] });
        pendingMac = mac;
        operation = { id: "fixture-disconnect", mac, status: "disconnecting", message: "Waiting for the router to confirm disconnection…" };
        devices = devices.map((d) => d.mac === mac ? { ...d, disconnect: operation } : d);
        status = 202;
        body = { operation, deviceLimit: 2, devices, syncedAt: new Date().toISOString(), disconnects: [operation] };
      }
      if (url.pathname === "/api/account/hotspot-credentials") {
        credentials++;
        if (unauthorized) { status = 401; body = { error: "Expired session" }; }
        else if (exhausted) { status = 409; body = { code: "QUOTA_EXHAUSTED", error: "Your bundle's data is used up. Renew or switch your plan to reconnect." }; }
        else if (pending && credentials === 1) { status = 202; body = { code: "HOTSPOT_PENDING" }; }
        else body = { username: "NC-TEST-1234", password: "NC-TEST-1234" };
      }
      return route.fulfill({ status, headers, contentType: "application/json", body: JSON.stringify(body) });
    });
    try {
      await work({ page, posts, disconnects, credentials: () => credentials, completions: () => completions });
      assert.deepEqual(errors, []);
      console.log(`PASS ${name}`); checks++;
    } finally { await context.close(); }
  }
  await scenario("portal sign-in waits for provisioning then posts credentials to the fixed HTTPS router", async ({ page, posts, credentials }) => {
    await page.goto(`${portal}/login?mac=AA%3ABB%3ACC%3ADD%3AEE%3A03&address=10.20.0.30`);
    await page.locator('[name="phone"]').fill("670040001");
    await useVoucherSignIn(page); await page.locator('[name="code"]').fill("NC-TEST-1234");
    await page.locator("#loginSubmit").click();
    await page.locator('[name="pin"]').fill("2468");
    await page.locator("#loginSubmit").click();
    await page.waitForURL(login);
    assert.ok(credentials() >= 2);
    assert.deepEqual(posts, [{ method: "POST", fields: { username: "NC-TEST-1234", password: "NC-TEST-1234", dst: `${portal}/dashboard`, popup: "false" } }]);
    assert.equal(new URL(page.url()).search, "");
  }, { pending: true });
  await scenario("router rejection waits for an explicit retry", async ({ page, posts, credentials }) => {
    await page.goto(`${portal}/hotspot?router-error=1`);
    await page.waitForFunction(() => document.getElementById("message").textContent.includes("not accepted"));
    assert.equal(credentials(), 0);
    assert.equal(posts.length, 0);
    await page.locator("#connect").click();
    await page.waitForURL(login);
    assert.equal(posts.length, 1);
  });
  await scenario("sign-in outside NDAHI Wi-Fi opens the account without contacting the local router", async ({ page, posts, credentials }) => {
    await page.goto(`${portal}/login?mac=AA%3ABB%3ACC%3ADD%3AEE%3A03&address=10.20.0.30`);
    await page.locator('[name="phone"]').fill("670040001");
    await useVoucherSignIn(page); await page.locator('[name="code"]').fill("NC-TEST-1234");
    await page.locator("#loginSubmit").click();
    await page.locator('[name="pin"]').fill("2468");
    await page.locator("#loginSubmit").click();
    await page.waitForURL(`${portal}/dashboard`);
    assert.equal(credentials(), 0);
    assert.deepEqual(posts, []);
  }, { outside: true });
  await scenario("a refused login with every device slot in use lets the customer free one", async ({ page, posts, disconnects }) => {
    await page.goto(`${portal}/hotspot?router-error=1`);
    await page.getByText("All 2 device slots on your bundle are in use", { exact: false }).waitFor();
    assert.equal(await page.locator("#wifiDevices button[data-wifi-device]").count(), 2);
    await page.locator('#wifiDevices button[data-wifi-device="AA:BB:CC:DD:EE:01"]').click();
    await page.getByText("Disconnection requested.", { exact: false }).waitFor();
    assert.equal(await page.locator("#wifiDevices button[data-wifi-device]").count(), 2, "slot remains occupied while pending");
    await page.waitForFunction(() => document.querySelectorAll("#wifiDevices button[data-wifi-device]").length === 1);
    assert.deepEqual(disconnects, [{ mac: "AA:BB:CC:DD:EE:01", csrf: "csrf-fixture" }]);
    assert.equal(await page.locator("#wifiDevices button[data-wifi-device]").count(), 1);
    assert.equal(posts.length, 0);
    await page.locator("#connect").click();
    await page.waitForURL(login);
    assert.equal(posts.length, 1);
  }, { fullSlots: true });
  await scenario("a refused login with free device slots keeps the general router message", async ({ page }) => {
    await page.goto(`${portal}/hotspot?router-error=1`);
    await page.waitForFunction(() => document.getElementById("message").textContent.includes("not accepted"));
    await page.waitForLoadState("networkidle");
    assert.equal(await page.locator("#wifiDevices").isHidden(), true);
  });
  await scenario("a used-up bundle offers renewal instead of sending credentials", async ({ page, posts }) => {
    await page.goto(`${portal}/hotspot?mac=AA%3ABB%3ACC%3ADD%3AEE%3A03&address=10.20.0.30`);
    await page.getByText("Your bundle's data is used up.", { exact: false }).waitFor();
    await page.getByRole("button", { name: "Renew or switch plan", exact: true }).waitFor();
    assert.equal(posts.length, 0);
  }, { exhausted: true });
  await scenario("expired customer sessions return to portal sign-in without sending credentials", async ({ page, posts }) => {
    await page.goto(`${portal}/hotspot?mac=AA%3ABB%3ACC%3ADD%3AEE%3A03&address=10.20.0.30`);
    // v2 shows the hotspot landing's choices first; sign-in keeps the device's Wi-Fi details.
    if (uiV2) {
      // The landing's four ways online (#250, canvas: PhoneHotspot).
      const signIn = page.getByRole("link", { name: /^I have an account Sign in/ });
      assert.match(await signIn.getAttribute("href"), /^\/login\?mac=AA%3ABB%3ACC%3ADD%3AEE%3A03&address=10\.20\.0\.30$/);
      await signIn.click();
    }
    await page.waitForURL(url => url.pathname === "/login");
    assert.equal(posts.length, 0);
  }, { unauthorized: true });
  await scenario("untrusted return destinations cannot redirect credentials or post-login navigation", async ({ page, posts }) => {
    await page.goto(`${portal}/hotspot?mac=AA%3ABB%3ACC%3ADD%3AEE%3A03&address=10.20.0.30&next=${encodeURIComponent("https://outside.test/steal")}`);
    await page.waitForURL(login);
    assert.equal(posts[0].fields.dst, `${portal}/dashboard`);
  });
  await scenario("older browsers can sign in without storage, newer timeout APIs or the optional passkey download", async ({ page, posts }) => {
    await page.goto(`${portal}/login?mac=AA%3ABB%3ACC%3ADD%3AEE%3A03&address=10.20.0.30`);
    await page.locator('[name="phone"]').fill("670040001");
    await useVoucherSignIn(page); await page.locator('[name="code"]').fill("NC-TEST-1234");
    await page.locator("#loginSubmit").click();
    await page.locator('[name="pin"]').fill("2468");
    await page.locator("#loginSubmit").click();
    await page.waitForURL(login);
    assert.equal(posts.length, 1);
  }, { storageDenied: true, missingModern: true, blockPasskeys: true, slowStart: true });
  await scenario("a failed router disconnect leaves the device and occupied slot visible with a retry", async ({ page }) => {
    await page.goto(`${portal}/hotspot?router-error=1`);
    await page.locator('#wifiDevices button[data-wifi-device="AA:BB:CC:DD:EE:01"]').click();
    await page.getByText("Disconnection requested.", { exact: false }).waitFor();
    await page.getByRole("button", { name: "Retry disconnect", exact: true }).waitFor();
    assert.equal(await page.locator("#wifiDevices button[data-wifi-device]").count(), 2);
    await page.getByText("2 of 2 device slots in use", { exact: false }).waitFor();
  }, { fullSlots: true, failedDisconnect: true });
  await scenario("a failed sign-in still shows a useful error without newer DOM APIs", async ({ page, posts }) => {
    await page.goto(`${portal}/login?mac=AA%3ABB%3ACC%3ADD%3AEE%3A03&address=10.20.0.30`);
    await page.locator('[name="phone"]').fill("670040001");
    await useVoucherSignIn(page); await page.locator('[name="code"]').fill("NC-TEST-1234");
    await page.locator("#loginSubmit").click();
    await page.locator('[name="pin"]').fill("1111");
    await page.locator("#loginSubmit").click();
    await page.getByText("Check the voucher and PIN and try again.", { exact: true }).waitFor();
    assert.equal(await page.locator("#loginSubmit").isEnabled(), true);
    assert.equal(posts.length, 0);
  }, { storageDenied: true, missingModern: true, invalidPin: true });
  await scenario("retired challenge pages never attempt authenticator sign-in with blocked storage or older DOM APIs",async ({page,posts,completions})=>{
    await page.goto(`${portal}/verify.html`);
    if(uiV2){// v2 (#762): the old page opens Sign in, which offers only a PIN, a passkey or a voucher code.
      await page.waitForURL(url=>url.pathname==="/login");await page.getByRole("heading",{name:"Welcome back",exact:true}).waitFor();
      assert.equal(await page.locator("#setupNotice").isHidden(),true);assert.equal(await page.locator('input[name="otp"],input[name="recoveryCode"],input[name="backupCode"]').count(),0);
    }else{await page.getByRole("heading",{name:"Sign in with PIN or passkey",exact:true}).waitFor();
      assert.equal(await page.locator("#verify").isHidden(),true);}
    assert.equal(await page.locator("#useRecoveryCode").count(),0);
    assert.equal(completions(),0);assert.equal(posts.length,0);
  },{storageDenied:true,missingModern:true});
  await scenario("a lost PIN completion response recovers the expected account without replaying its challenge", async ({ page, posts, completions }) => {
    await page.goto(`${portal}/login?mac=AA%3ABB%3ACC%3ADD%3AEE%3A03&address=10.20.0.30`);
    await page.locator('[name="phone"]').fill("670040001");
    await useVoucherSignIn(page); await page.locator('[name="code"]').fill("NC-TEST-1234");
    await page.locator("#loginSubmit").click();
    await page.locator('[name="pin"]').fill("2468");
    await page.locator("#loginSubmit").click();
    await page.waitForURL(login);
    assert.equal(completions(), 1);
    assert.equal(posts.length, 1);
  }, { lostCompletion: true });
  await scenario("a prior session for another account cannot recover an uncertain sign-in", async ({ page, posts, completions }) => {
    await page.goto(`${portal}/login?mac=AA%3ABB%3ACC%3ADD%3AEE%3A03&address=10.20.0.30`);
    await page.locator('[name="phone"]').fill("670040001");
    await useVoucherSignIn(page); await page.locator('[name="code"]').fill("NC-TEST-1234");
    await page.locator("#loginSubmit").click();
    await page.locator('[name="pin"]').fill("2468");
    await page.locator("#loginSubmit").click();
    await page.locator("#message .error-card").waitFor();
    assert.equal(new URL(page.url()).pathname, "/login");
    assert.equal(completions(), 1);
    assert.equal(posts.length, 0);
    assert.equal(await page.locator("#loginSubmit").isEnabled(), true);
  }, { lostCompletion: true, wrongRecoveryAccount: true });
  await scenario("failed module loading explains recovery and never submits credentials through a GET", async ({ page, posts }) => {
    await page.goto(`${portal}/login`);
    await page.locator("#startupHelp").waitFor({ state: "visible" });
    assert.equal(await page.locator("#loginSubmit").isDisabled(), true);
    assert.equal(new URL(page.url()).search, "");
    assert.equal(posts.length, 0);
  }, { brokenModule: true });
  console.log(`${checks} HotSpot browser journeys passed.`);
} finally {
  await browser?.close();
  await new Promise((resolve) => { website.close(resolve); website.closeAllConnections(); });
}
