#!/usr/bin/env node
// Builds the customer quick-start guide (#434) as print-ready A4 PDFs in
// English and French, from the design canvas boards `BrochureEN` and
// `BrochureFR` (the `Brochure` board in each language, as rendered in
// docs/redesign/screens/png), the way the first edition was printed
// (Chromium's PDF).
//
//   node scripts/brochure-pdf.mjs --whatsapp "+237 671 493 902" [--phone "+237 …"] [--api https://api.ndahiconnect.net] [--out docs/brochure]
//
// The board keeps its [SUPPORT NUMBER] and [WHATSAPP NUMBER] placeholders;
// the numbers are filled in at print time, so the board itself never changes.
// With only a WhatsApp number (owner, 27 Nov), the contact reads "WhatsApp …"
// and the phone line is left out.
//
// Prices always come from the bundles API (owner, 6 Dec): the catalogue on
// sale, `GET /api/plans` (production by default; --api for another), fills the
// price table and the Home WISP price in the printed copy. The board's own
// prices are only sample data. The script stops if a bundle on sale has no
// place in the guide's table (the board must change first), or if Home WISP
// isn't on sale.
//
// The portal shows the same guide on its Wi-Fi start page (owner, 10 Dec;
// canvas: PhoneGuide): the PDFs, and a picture of each page, also go to
// customer-app-v2/guide/, so printing again updates the portal with the next
// deploy. A trial copy (--out elsewhere) leaves the portal alone unless
// --portal names a folder.
import http from "node:http";
import { readFile, mkdir, copyFile } from "node:fs/promises";
import { join, resolve, extname, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const option = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const whatsapp = option("whatsapp") || process.env.BROCHURE_WHATSAPP || "", phone = option("phone") || process.env.BROCHURE_PHONE || "";
const out = resolve(ROOT, option("out") || "docs/brochure");
// The portal's copy: by default only when printing to docs/brochure itself.
const portal = option("portal") ? resolve(ROOT, option("portal")) : out === resolve(ROOT, "docs/brochure") ? resolve(ROOT, "customer-app-v2/guide") : null;
const api = (option("api") || process.env.BROCHURE_API || "https://api.ndahiconnect.net").replace(/\/+$/, "");
if (!whatsapp && !phone) {
  console.error("Give the support contact: --whatsapp \"+237 …\" and/or --phone \"+237 …\".");
  process.exit(1);
}

// The catalogue on sale, keyed the way the board's price cells are
// (data-price): personal-<hours>h-<devices> and home-wisp.
async function cataloguePrices() {
  let body;
  try {
    const response = await fetch(`${api}/api/plans`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    body = await response.json();
  } catch (error) {
    throw new Error(`The bundles API (${api}/api/plans) didn't answer: ${error.message}. Prices come only from the API.`);
  }
  const plans = Array.isArray(body?.plans) ? body.plans : [];
  if (!plans.length) throw new Error(`The bundles API (${api}/api/plans) lists no bundles.`);
  const prices = {}, problems = [];
  for (const plan of plans) {
    const key = plan.accessType === "home_wisp_unlimited" ? "home-wisp"
      : plan.accessType === "personal_unlimited" ? `personal-${plan.validityHours}h-${plan.deviceSlots}` : null;
    if (!key) { problems.push(`${plan.name || plan.id} is not an Unlimited bundle`); continue; }
    if (!Number.isInteger(plan.price) || plan.price <= 0) { problems.push(`${plan.name || plan.id} has no price`); continue; }
    if (key in prices) { problems.push(`two bundles on sale are ${key}`); continue; }
    prices[key] = plan.price;
  }
  if (!("home-wisp" in prices)) problems.push("Home WISP Unlimited is not on sale");
  if (problems.length) throw new Error(`The catalogue on sale doesn't fit the guide: ${problems.join("; ")}. Change the Brochure board first.`);
  return prices;
}
const prices = await cataloguePrices();
console.log(`Prices from ${api}/api/plans (${new Date().toISOString().slice(0, 10)}): ${Object.entries(prices).map(([k, v]) => `${k} ${v}`).join(", ")}`);

const screens = join(ROOT, "docs/redesign/screens"), TYPES = { ".html": "text/html", ".js": "text/javascript", ".png": "image/png", ".svg": "image/svg+xml", ".css": "text/css" };
const server = http.createServer(async (req, res) => {
  const name = new URL(req.url, "http://x").pathname.replace(/^\//, "");
  try {
    const body = name === "support.js" ? await readFile(join(ROOT, "scripts/redesign-preview-canvas.js")) : await readFile(join(screens, name));
    res.writeHead(200, { "content-type": TYPES[extname(name)] || "application/octet-stream" }); res.end(body);
  } catch { res.writeHead(404); res.end("not found"); }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const { chromium } = await import("playwright");
// Unhinted glyph widths, as the board was rendered and the first edition
// printed: headless Chromium's default hinting rounds every glyph's width,
// which sets DM Sans about 3% wider and re-wraps lines.
const browser = await chromium.launch({ headless: true, args: ["--font-render-hinting=none"] });
await mkdir(out, { recursive: true });
if (portal) await mkdir(portal, { recursive: true });
try {
  for (const [lang, board, file] of [["en", "BrochureEN", "NDAHI-Connect-Pay-Get-Online-EN.pdf"], ["fr", "BrochureFR", "NDAHI-Connect-Pay-Get-Online-FR.pdf"]]) {
    // 1.5× pixels for the portal's page pictures; the PDF itself is vector.
    const page = await browser.newPage({ viewport: { width: 794, height: 1123 }, deviceScaleFactor: 1.5 });
    // Only the board and its fonts; nothing else is fetched. The font
    // stylesheet is asked for as a plain client, so Google sends each weight as
    // a static TrueType file, embedded as such in the PDF (a browser gets the
    // variable font, which Chromium embeds as Type 3, which print checks flag).
    await page.route("**/*", (route) => {
      const url = route.request().url();
      if (url.startsWith("https://fonts.googleapis.com/")) return route.continue({ headers: { ...route.request().headers(), "user-agent": "brochure-pdf" } });
      return url.startsWith(base) || url.startsWith("https://fonts.gstatic.com/") ? route.continue() : route.abort();
    });
    await page.goto(`${base}/${board}.dc.html`);
    await page.waitForSelector("html[data-dc-ready]", { state: "attached", timeout: 20000 });
    // The board's typefaces (Google Fonts): wait for every face it uses, and
    // never print the fallback font.
    // The imported board adds its font stylesheet after the canvas is ready, so
    // wait for every stylesheet first. (document.fonts.check() can't tell: it
    // answers true while no face of the family is known yet.)
    const missing = await page.evaluate(async () => {
      const sheets = [...document.querySelectorAll('link[rel="stylesheet"]')].filter((link) => !link.sheet)
        .map((link) => new Promise((done) => { link.addEventListener("load", done, { once: true }); link.addEventListener("error", done, { once: true }); }));
      await Promise.race([Promise.all(sheets), new Promise((done) => setTimeout(done, 20000))]);
      const faces = [["DM Sans", "400"], ["DM Sans", "500"], ["DM Sans", "600"], ["DM Sans", "700"], ["Playfair Display", "600"], ["Playfair Display", "700"]];
      await Promise.all(faces.map(([family, weight]) => document.fonts.load(`${weight} 16px '${family}'`, "Aé").catch(() => [])));
      await document.fonts.ready;
      const loaded = new Set([...document.fonts].filter((face) => face.status === "loaded").map((face) => `${face.family.replace(/["']/g, "")} ${face.weight}`));
      return faces.map(([family, weight]) => `${family} ${weight}`).filter((face) => !loaded.has(face));
    });
    if (missing.length) throw new Error(`The ${lang} board's fonts didn't load: ${missing.join(", ")}.`);
    const filled = await page.evaluate(({ whatsapp, phone }) => {
      // The canvas keeps the board's source in <x-dc>; only the rendered copy is printed.
      const strong = [...document.querySelectorAll("strong")].find((el) => !el.closest("x-dc") && el.textContent.trim() === "[SUPPORT NUMBER]");
      if (!strong) return false;
      const box = strong.parentElement;
      if (phone) strong.textContent = phone;
      else strong.textContent = `WhatsApp ${whatsapp}`;
      // The "WhatsApp [WHATSAPP NUMBER]" line: filled, or left out (with its line break) when it's the only contact.
      for (const node of [...box.childNodes]) {
        if (node.nodeType !== Node.TEXT_NODE || !node.textContent.includes("[WHATSAPP NUMBER]")) continue;
        if (phone && whatsapp) node.textContent = node.textContent.replace("[WHATSAPP NUMBER]", whatsapp);
        else { if (node.nextSibling?.nodeName === "BR") node.nextSibling.remove(); node.remove(); }
      }
      const printed = document.body.cloneNode(true);
      printed.querySelectorAll("x-dc").forEach((el) => el.remove());
      return !/\[(SUPPORT|WHATSAPP) NUMBER\]/.test(printed.innerHTML);
    }, { whatsapp, phone });
    if (!filled) throw new Error(`The ${lang} board's contact placeholders weren't found or filled.`);
    // The prices, from the API: every cell of the table (a bundle not on sale
    // reads "—", as on the board) and Home WISP. Every bundle on sale must land
    // in a cell.
    const unplaced = await page.evaluate(({ prices, lang }) => {
      const group = (n, locale) => n.toLocaleString(locale).replace(/\u202f/g, "\u00a0");
      const cells = [...document.querySelectorAll("[data-price]")].filter((el) => !el.closest("x-dc"));
      const placed = new Set();
      for (const cell of cells) {
        const key = cell.getAttribute("data-price"), price = prices[key];
        if (price) placed.add(key);
        if (key === "home-wisp") { cell.textContent = `${price.toLocaleString("fr-FR").replace(/\s/g, " ")} XAF`; continue; }
        cell.textContent = price ? group(price, lang === "fr" ? "fr-FR" : "en-US") : "—";
        cell.classList.toggle("no", !price);
      }
      return Object.keys(prices).filter((key) => !placed.has(key));
    }, { prices, lang });
    if (unplaced.length) throw new Error(`The guide's price table has no place for: ${unplaced.join(", ")}. Change the Brochure board first.`);
    // The portal's pictures: each A4 page of the printed copy, as on screen.
    if (portal) {
      // The canvas keeps the board's source in <x-dc>; picture the rendered pages only.
      const count = await page.evaluate(() => [...document.querySelectorAll("section.page")].filter((el) => !el.closest("x-dc"))
        .map((el, i) => el.setAttribute("data-guide-page", String(i + 1))).length);
      const pages = page.locator("[data-guide-page]");
      if (count !== 4) throw new Error(`The ${lang} board has ${count} pages; the portal's guide shows 4.`);
      for (let n = 0; n < count; n += 1) {
        await pages.nth(n).screenshot({ path: join(portal, `page-${lang}-${n + 1}.jpg`), type: "jpeg", quality: 82 });
      }
    }
    await page.emulateMedia({ media: "print" });
    await page.pdf({ path: join(out, file), format: "A4", printBackground: true, margin: { top: 0, right: 0, bottom: 0, left: 0 }, preferCSSPageSize: true });
    if (portal) await copyFile(join(out, file), join(portal, file));
    console.log(`${file}: written${portal ? `, with the portal's copy and pictures in ${portal}` : ""}`);
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}
