import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { mkdir } from "node:fs/promises";
import { createServer, createStore } from "../../server.mjs";
import { createStaticServer } from "../../static-server.mjs";
import QRCode from "qrcode";
import { lowContrastText } from "../../scripts/ui-checks.mjs";

// Get connected (#250, canvas: ConnectFlow, PhoneHotspot, PhoneVoucher): the
// Wi-Fi landing offers the four ways online, each carrying this device's Wi-Fi
// details, with the network's own state; "I have a code" opens the voucher
// sign-in. Local servers only, signed out, every non-local request aborted.

const listen = (server) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => resolve(server));
});
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const reservePort = async () => {
  const server = await listen(http.createServer());
  const port = server.address().port;
  await close(server);
  return port;
};
const secret = "redesign-get-connected-secret";
const OPTIONS = [
  ["I have an account", "Sign in with your phone and PIN", "/login"],
  ["I have a code", "A voucher slip or a gift — type it or scan the QR", "/voucher-entry.html"],
  ["Use a bundle from another phone", "Enter the pairing code from its owner", "/pair"],
  ["I'm new — buy a bundle", "Pay with MTN MoMo or Orange Money", "/referral.html"],
];

test("the Wi-Fi landing offers the four ways online with the network's state", { timeout: 180000 }, async (t) => {
  const store = createStore({ persistent: false });
  const apiPort = await reservePort(), api = `http://127.0.0.1:${apiPort}`;
  const staticServer = await listen(createStaticServer("customer", { apiUrl: api, hotspotLoginUrl: "https://hotspot.example.test/login", env: { NODE_ENV: "test" } }));
  const portal = `http://127.0.0.1:${staticServer.address().port}`;
  const apiServer = createServer({ store, validateConfig: false, env: {
    NODE_ENV: "test", CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false", CUSTOMER_APP_URL: portal,
    PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock",
    BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent",
  } });
  await new Promise((resolve) => apiServer.listen(apiPort, "127.0.0.1", resolve));
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  const screenshots = "/tmp/ndahi-get-connected";
  await mkdir(screenshots, { recursive: true });
  t.after(async () => { await browser.close(); await close(apiServer); await close(staticServer); });

  for (const width of [390, 1280]) {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    await context.route("**/*", (route) => [api, portal].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      await page.goto(`${portal}/hotspot?mac=AA%3ABB%3ACC%3ADD%3AEE%3A03&address=10.20.0.30`);
      await page.getByRole("heading", { name: "Connect to the internet.", exact: true }).waitFor();
      const options = page.locator(".portal-hotspot__opt");
      assert.equal(await options.count(), 4);
      for (const [index, [title, hint, path]] of OPTIONS.entries()) {
        const option = options.nth(index);
        assert.equal(await option.locator("strong").textContent(), title);
        assert.equal(await option.locator(".portal-hotspot__text span").textContent(), hint);
        const href = new URL(await option.getAttribute("href"), portal);
        assert.equal(href.pathname, path, title);
        assert.equal(href.searchParams.get("mac"), "AA:BB:CC:DD:EE:03", `${title} carries this device's Wi-Fi details`);
      }
      assert.match(await options.nth(3).getAttribute("class"), /portal-hotspot__opt--new/, "\"I'm new\" is the forest card");
      // The network's own state from /api/status: online in this store.
      await page.getByText("Network is working normally.", { exact: true }).waitFor();
      assert.equal(await page.locator("#hotspotStatus").getAttribute("data-status"), "online");
      assert.deepEqual(await lowContrastText(page), [], `contrast at ${width}`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `overflow at ${width}`);
      await page.screenshot({ path: `${screenshots}/hotspot-${width}.png`, fullPage: true });
      if (width === 390) {
        await options.nth(1).click();
        await page.waitForURL(/\/voucher-entry\.html\?/);
        await page.locator('#voucherEntryForm [name="code"]').waitFor();
      }
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }

  // "Scan the QR instead" explains scanning a slip with the phone's camera.
  const context = await browser.newContext({ viewport: { width: 390, height: 900 } });
  await context.route("**/*", (route) => [api, portal].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
  const page = await context.newPage();
  await page.goto(`${portal}/help#scan-qr`);
  const entry = page.locator("details#scan-qr");
  await entry.waitFor();
  assert.equal(await entry.evaluate((element) => element.open), true);
  await entry.getByText(/point it at the QR on your voucher slip/).waitFor();
  await context.close();

  // "Scan the QR instead" opens the camera and the scanned voucher link opens
  // here: read by the browser's BarcodeDetector, or by jsQR from a real QR in
  // the camera picture. Without a camera API (the Wi-Fi sign-in pop-up) it
  // stays on the code screen and its message line says why (owner, 6 Dec).
  const voucherLink = "https://portal.ndahiconnect.net/voucher-connect.html#qr=" + "a".repeat(43);
  const qrPicture = await QRCode.toDataURL(voucherLink, { margin: 4, width: 480 });
  for (const reader of ["barcode-detector", "jsqr", "none"]) {
    const scanning = await browser.newContext({ viewport: { width: 390, height: 900 } });
    await scanning.route("**/*", (route) => [api, portal].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort("blockedbyclient"));
    await scanning.addInitScript(({ reader, link, picture }) => {
      if (reader === "none") { Object.defineProperty(navigator, "mediaDevices", { value: undefined }); return; }
      let reads = 0;
      if (reader === "barcode-detector") window.BarcodeDetector = class { static async getSupportedFormats() { return ["qr_code"]; } async detect() {
        reads += 1;
        if (reads === 1) return [{ rawValue: "https://example.com/not-ndahi" }];
        return reads < 3 ? [] : [{ rawValue: link }];
      } };
      else delete window.BarcodeDetector;
      navigator.mediaDevices.getUserMedia = async () => {
        const canvas = Object.assign(document.createElement("canvas"), { width: 480, height: 480 }), image = new Image();
        image.src = picture;
        await image.decode();
        const draw = () => { canvas.getContext("2d").drawImage(image, 0, 0); requestAnimationFrame(draw); };
        draw();
        return canvas.captureStream(10);
      };
    }, { reader, link: voucherLink, picture: qrPicture });
    // The scanner dialog is open for only 0.5–1.2 s before the scanned link opens. Under a loaded
    // runner, polling for it can look after it has gone (#774), so the page reports it as it opens.
    const opened = [];
    await scanning.exposeBinding("reportScannerOpen", (_, shown) => { opened.push(shown); });
    await scanning.addInitScript(() => {
      const showModal = HTMLDialogElement.prototype.showModal;
      HTMLDialogElement.prototype.showModal = function () {
        const result = showModal.call(this);
        const label = document.getElementById(this.getAttribute("aria-labelledby") || "");
        window.reportScannerOpen?.({ name: label?.textContent.trim() || "", open: this.open, visible: this.getBoundingClientRect().height > 0 });
        return result;
      };
    });
    const scanPage = await scanning.newPage(), errors = [];
    scanPage.on("pageerror", (error) => errors.push(error.message));
    await scanPage.goto(`${portal}/voucher-entry.html`);
    await scanPage.getByRole("link", { name: "Scan the QR instead" }).click();
    if (reader === "none") {
      const noCamera = "This window can't use your camera. Type the code above, or scan the QR with your phone's camera app.";
      const status = scanPage.locator("#voucherStatus");
      await status.getByText(noCamera).waitFor();
      assert.equal(new URL(scanPage.url()).pathname, "/voucher-entry.html");
      assert.equal(await status.evaluate((element) => element.classList.contains("voucher-entry__status--quiet")), true);
      assert.equal(await status.getAttribute("role"), "status");
      // Claim a gift's scan link does the same in its alert line.
      await scanPage.goto(`${portal}/claim.html`);
      await scanPage.getByRole("link", { name: "Scan the QR instead" }).click();
      await scanPage.locator("#claimError").getByText(noCamera).waitFor();
      assert.equal(new URL(scanPage.url()).pathname, "/claim.html");
    } else {
      await scanPage.waitForURL((url) => url.pathname === "/voucher-connect.html" && url.hash === "#qr=" + "a".repeat(43));
      for (let i = 0; i < 50 && !opened.length; i++) await new Promise((resolve) => setTimeout(resolve, 100));
      assert.deepEqual(opened, [{ name: "Scan the voucher QR", open: true, visible: true }], `${reader}: the scanner dialog opened before the link`);
    }
    assert.deepEqual(errors, [], reader);
    await scanning.close();
  }
});
