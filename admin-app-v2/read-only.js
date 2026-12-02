// Read-only screens for an auditor (#665; canvas: AdminFlow and AdminMap,
// "Who can do what": "Reads everything except customers' contacts and
// payments. Changes nothing.").
//
// The API refuses an auditor's every change; this keeps the screens honest
// about it. Inside a guarded host only the controls that choose what to look
// at stay (tabs, filters, periods, the row to open, an export of what is on
// screen). Every other button goes, every field is disabled, and links to the
// screens an auditor cannot open lose their address. Controls are removed by
// default, so one added to a screen later is not offered to an auditor until
// it is listed here as a way of looking.
const LOOKING = [
  "[role=tab]", "[data-services-tab]", "[data-promo-tab]", "[data-product-lang]",
  "[data-kit]", "[data-day]", "[data-order-pick]", "[data-promo-open]",
  "[data-cat-filter]", "[data-cash-period]", "[data-insights-period]", "[data-cash-export]",
  "#retryStore", "#servicesRetry",
].join(",");
const LOOKING_FIELDS = "#storeOrderStatus, #storeOrderSearch, input[type=search]";
// Screens an auditor cannot open: customers and payments, the owner's screens, and the editors.
const CLOSED = /#(customers?|payments|bundle|product|rewards|network-setup|router-backups)(\/|\?|$)/;

function strip(host) {
  for (const button of host.querySelectorAll("button, input[type=submit], input[type=button]")) {
    if (!button.matches(LOOKING)) button.remove();
  }
  for (const field of host.querySelectorAll("input, select, textarea")) {
    if (field.matches(LOOKING_FIELDS)) continue;
    if (field.type === "file") { field.remove(); continue; }
    if (!field.disabled) field.disabled = true;
  }
  for (const link of host.querySelectorAll("a[href]")) {
    if (!CLOSED.test(link.getAttribute("href"))) continue;
    // A button or a "see all" link goes; a name inside a row stays as text.
    if (link.matches(".nd-btn, .admin-link, [class*='__add'], [class*='__edit'], [class*='__btn']")) link.remove();
    else link.removeAttribute("href");
  }
}

// Guards each host now and whenever its screen draws itself again.
export function guardReadOnly(...hosts) {
  for (const host of hosts) {
    if (!host || host.dataset.readOnly) continue;
    host.dataset.readOnly = "true";
    strip(host);
    new MutationObserver(() => strip(host)).observe(host, { childList: true, subtree: true });
  }
}
