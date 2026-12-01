// What an admin page shows in its panel while its data loads, and when the
// request fails (#599): the kit's spinner with "Loading…", then the kit's
// error state with "Try again". One helper, so every page says the same thing.
import { format } from "/shared/i18n.js";
import { currentLanguage, h } from "/shared/ui/dom.js";
import { renderState } from "/shared/ui/states.js";

const L = (key) => format(key, {}, currentLanguage());

export function pageLoading(host) {
  host.setAttribute("aria-busy", "true");
  host.replaceChildren(h("p", { class: "admin-page-state", role: "status", "data-page-loading": "" },
    h("span", { class: "nd-spinner", "aria-hidden": "true" }), h("span", { text: L("adminLoading") })));
}

// `retry` loads the page again; `message` is the server's, or a general line.
export function pageError(host, message, retry) {
  host.removeAttribute("aria-busy");
  const again = h("button", { type: "button", class: "nd-btn nd-btn--secondary", "data-page-retry": "", text: L("adminTryAgain") });
  again.onclick = () => { again.disabled = true; void retry(); };
  host.replaceChildren(h("div", { "data-page-error": "" }, renderState({ tone: "error", compact: true, headingLevel: 2, title: L("adminPageFailed"), body: message || "", actions: [again], announce: true })));
}

export const pageLoaded = (host) => host.removeAttribute("aria-busy");
