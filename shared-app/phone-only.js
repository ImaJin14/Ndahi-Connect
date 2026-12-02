// Phone screens only (owner, 2 Dec; lib/phone-layout.mjs). Loaded first,
// as a classic script, on every customer page when the layout is "phone": the
// app's width checks in script answer as a phone would, as its stylesheets do.
(() => {
  const PHONE_WIDTH = 480, original = typeof window.matchMedia === "function" ? window.matchMedia.bind(window) : null;
  const phoneMedia = (query) => String(query).replace(/\(\s*(min|max)-width\s*:\s*([\d.]+)px\s*\)/g, (match, kind, value) => {
    const px = Number(value);
    if (kind === "min" && px > PHONE_WIDTH) return "(min-width: 100000px)";
    if (kind === "max" && px >= PHONE_WIDTH) return "(max-width: 100000px)";
    return match;
  });
  if (original) window.matchMedia = (query) => original(phoneMedia(query));
  document.documentElement.setAttribute("data-phone-only", "");
})();
