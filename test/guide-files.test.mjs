// The portal's quick-start guide (owner, 10 Dec; canvas: PhoneGuide) is the
// printed guide: scripts/brochure-pdf.mjs writes the PDFs to docs/brochure/
// and the same files, with a picture of each page, to customer-app-v2/guide/.
// A guide printed again but only half copied would show customers one guide
// on the Wi-Fi and hand them another.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path, encoding) => readFile(new URL(`../${path}`, import.meta.url), encoding);
const PDFS = ["NDAHI-Connect-Pay-Get-Online-EN.pdf", "NDAHI-Connect-Pay-Get-Online-FR.pdf"];

test("the portal's guide PDFs are the printed ones", async () => {
  for (const name of PDFS) {
    const [printed, portal] = await Promise.all([read(`docs/brochure/${name}`), read(`customer-app-v2/guide/${name}`)]);
    assert.ok(printed.equals(portal), `customer-app-v2/guide/${name} matches docs/brochure/${name}: print the guide again with scripts/brochure-pdf.mjs`);
  }
});

test("the guide page shows a picture of each of the four pages in both languages, and links both PDFs", async () => {
  const html = await read("customer-app-v2/guide.html", "utf8");
  for (const lang of ["en", "fr"]) for (let n = 1; n <= 4; n += 1) {
    const path = `customer-app-v2/guide/page-${lang}-${n}.jpg`, bytes = await read(path);
    assert.equal(bytes.subarray(0, 3).toString("hex"), "ffd8ff", `${path} is a JPEG`);
    assert.match(html, new RegExp(`src="/guide/page-${lang}-${n}\\.jpg"`), `guide.html shows ${path}`);
  }
  for (const name of PDFS) assert.match(html, new RegExp(`href="/guide/${name.replace(/\./g, "\\.")}" download="${name.replace(/\./g, "\\.")}"`));
});
