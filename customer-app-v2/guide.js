import { getPreferredLanguage } from "/shared/i18n.js";
import { localize } from "/shared/ui/dom.js";
import { withWifiHint } from "./hotspot-path.js";

// The quick-start guide (owner, 10 Dec; canvas: PhoneGuide), opened from the
// Wi-Fi start page. It needs no bundle and no sign-in: the printed guide's four
// pages as pictures in the customer's language, and both PDFs. The files come
// from scripts/brochure-pdf.mjs (customer-app-v2/guide/).
const lang = getPreferredLanguage();
document.documentElement.lang = lang;
localize(document, lang);
const $ = (id) => document.getElementById(id);
$("guideBack").href = withWifiHint("/hotspot");
for (const pages of document.querySelectorAll("[data-guide-lang]")) pages.hidden = pages.dataset.guideLang !== lang;
if (lang === "fr") {
  // The page lists the English PDF first; in French the French one is the main button.
  const main = $("guidePdf"), other = $("guidePdfOther");
  const [href, name] = [main.getAttribute("href"), main.getAttribute("download")];
  main.setAttribute("href", other.getAttribute("href"));
  main.setAttribute("download", other.getAttribute("download"));
  other.setAttribute("href", href);
  other.setAttribute("download", name);
  other.lang = "en";
}
