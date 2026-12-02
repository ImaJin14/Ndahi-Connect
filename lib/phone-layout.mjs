// Phone screens only (owner, 2 Dec: "switch off desktop mode, leaving only the
// mobile screens for now"). With the customer layout set to "phone" (the
// production default; CUSTOMER_LAYOUT on ndahi-customer), every width gets the
// phone screens: width conditions above a phone are rewritten so a computer
// answers as a phone would, in the stylesheets (lib/static-assets.mjs) and in
// matchMedia (shared-app/phone-only.js); shared-app/phone-frame.css then shows the app as one
// phone-width column. Conditions at or under a phone's width are left alone,
// so a small phone still gets its own rules.
export const PHONE_WIDTH = 480;
export function phoneMedia(query) {
  return String(query).replace(/\(\s*(min|max)-width\s*:\s*([\d.]+)px\s*\)/g, (match, kind, value) => {
    const px = Number(value);
    if (kind === "min" && px > PHONE_WIDTH) return "(min-width: 100000px)";
    if (kind === "max" && px >= PHONE_WIDTH) return "(max-width: 100000px)";
    return match;
  });
}
export const phoneStylesheet = (css) => String(css).replace(/@media([^{;]+)\{/g, (_, query) => `@media${phoneMedia(query)}{`);
