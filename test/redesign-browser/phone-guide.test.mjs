import assert from "node:assert/strict";
import test from "node:test";
import { createStaticServer } from "../../static-server.mjs";
import { lowContrastText } from "../../scripts/ui-checks.mjs";

// The quick-start guide on the Wi-Fi (owner, 10 Dec; canvas: PhoneGuide): the
// printed guide's four pages as pictures in the customer's language, the PDF
// in that language first, and the other language's PDF beside it. It needs no
// API: the page is the portal's own files.

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
const API = "https://api.guide.test";

test("the guide shows the four pages in the customer's language with both PDFs", { timeout: 180000 }, async (t) => {
  const site = await listen(createStaticServer("customer", { apiUrl: API, env: { NODE_ENV: "test", CUSTOMER_UI_DEFAULT: "v2" } }));
  const portal = `http://127.0.0.1:${site.address().port}`;
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAN_CHROME_PATH ? { executablePath: process.env.PLAN_CHROME_PATH } : {}) });
  t.after(async () => { await browser.close(); await new Promise((r) => { site.close(r); site.closeAllConnections(); }); });
  const open = async (lang) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await context.route("**/*", (route) => new URL(route.request().url()).origin === portal ? route.continue() : route.abort("blockedbyclient"));
    await context.addInitScript((lang) => { try { localStorage.setItem("ndahi-lang", lang); } catch {} }, lang);
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${portal}/guide.html?mac=AA%3ABB%3ACC%3ADD%3AEE%3A07&address=10.20.0.70`);
    await page.locator(`[data-guide-lang="${lang}"]:not([hidden]) img`).first().waitFor();
    await page.waitForFunction((lang) => [...document.querySelectorAll(`[data-guide-lang="${lang}"] img`)].slice(0, 1).every((img) => img.complete && img.naturalWidth > 0), lang);
    return { context, page, errors };
  };
  const fetchType = async (path) => (await fetch(portal + path)).headers.get("content-type");

  let { context, page, errors } = await open("en");
  assert.equal(await page.locator("h1").innerText(), "Quick-start guide");
  assert.equal(await page.locator("[data-guide-lang=fr]").isVisible(), false, "the other language's pages stay hidden");
  assert.deepEqual(await page.locator("[data-guide-lang=en] .guide__label").allInnerTexts(), ["Page 1 of 4 · Join the official NDAHI Wi-Fi", "Page 2 of 4 · Choose your bundle",
    "Page 3 of 4 · Pay with Mobile Money · Get online", "Page 4 of 4 · If something goes wrong"]);
  assert.equal(await page.locator("[data-guide-lang=en] img").first().evaluate((img) => img.naturalWidth), 1191);
  const main = page.locator("#guidePdf"), other = page.locator("#guidePdfOther");
  assert.equal(await main.innerText(), "Download PDF");
  assert.match(await main.getAttribute("href"), /NDAHI-Connect-Pay-Get-Online-EN\.[0-9a-f]{20}\.pdf$/);
  assert.equal(await main.getAttribute("download"), "NDAHI-Connect-Pay-Get-Online-EN.pdf");
  assert.equal(await other.innerText(), "PDF en français");
  assert.match(await other.getAttribute("href"), /Online-FR\.[0-9a-f]{20}\.pdf$/);
  assert.equal(await fetchType(await main.getAttribute("href")), "application/pdf");
  assert.equal(await fetchType(await page.locator("[data-guide-lang=en] .guide__sheet").first().getAttribute("href")), "image/jpeg");
  assert.match(await page.locator("#guideBack").getAttribute("href"), /^\/hotspot/);
  await page.evaluate(() => { document.activeElement?.blur(); scrollTo(0, 0); });
  assert.deepEqual(await lowContrastText(page), []);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no sideways scroll");
  await page.screenshot({ path: "/tmp/ndahi-phone-guide-390.png" });
  assert.deepEqual(errors, []);
  await context.close();

  ({ context, page, errors } = await open("fr"));
  assert.equal(await page.locator("h1").innerText(), "Guide de démarrage");
  assert.equal(await page.locator("[data-guide-lang=en]").isVisible(), false);
  assert.equal(await page.locator("[data-guide-lang=fr] .guide__label").first().innerText(), "Page 1 sur 4 · Rejoindre le Wi-Fi officiel NDAHI");
  assert.equal(await page.locator("#guidePdf").innerText(), "Télécharger");
  assert.match(await page.locator("#guidePdf").getAttribute("href"), /Online-FR\.[0-9a-f]{20}\.pdf$/);
  assert.equal(await page.locator("#guidePdf").getAttribute("download"), "NDAHI-Connect-Pay-Get-Online-FR.pdf");
  assert.equal(await page.locator("#guidePdfOther").innerText(), "English PDF");
  assert.equal(await page.locator("#guidePdfOther").getAttribute("lang"), "en");
  assert.match(await page.locator("#guidePdfOther").getAttribute("href"), /Online-EN\.[0-9a-f]{20}\.pdf$/);
  await page.screenshot({ path: "/tmp/ndahi-phone-guide-390-fr.png" });
  assert.deepEqual(errors, []);
  await context.close();
});
