# What the admin overview pages read (#683, step 1)

Issue #683 asks first for a list of what each admin overview page shows and filters on today, and whether paging in the database would change what a page shows. This is that list, written from the code on 2 December 2026. The build (step 2) has not started; the last section says what each page needs.

## Summary

- **No page's look needs to change.** Every list already shows one page of rows with a count ("Page 2 of 14 · 340 in all") and Previous and Next. Paging in the database gives the same rows and the same counts, so no board needs a new state such as **Show more**.
- **What makes the work large** is that every list filters, searches and words its rows in JavaScript, over rows joined from several collections. Each of those rules has to be written a second time as a query that gives the same answer, with a test that holds the two together (as the project's named filters do today).
- The dashboard and Cash & settlements are sums over everything, not lists. They need totals computed by the database, or kept up to date as payments and bundles change.

## The pages

Every admin page load is one transaction on the whole state, except Outages and Bundles, which already load only their collections (`pageLoads` in `lib/api/admin.mjs`).

### Lists (`GET /api/admin/records?collection=…`)

One function serves them all (`queryRecords` in `lib/admin-records.mjs`): take the collection's rows, keep those that match the search text and the status chip, count them, and return one page (25 rows unless asked otherwise).

| List | Rows | Search matches | Chip filters on | What a row adds from other collections |
| --- | --- | --- | --- | --- |
| Customers | every customer, newest first (a voucher's holder with no account is left out) | name, number, email, id | active or suspended; and an activity filter (active, stale, suspended, with a "stale after N days" choice) | a summary and an activity state worked out from all of that customer's bundles |
| Vouchers | every bundle, newest first; the caller's role narrows it (a reseller sees their own) | code, id, plan, payment, the customer's number and name, the number it is reserved for | the bundle's status (nine values); a date range | the customer's name and number, the plan, the reseller |
| Payments | every bundle payment | id, provider reference, payer's number, customer's name, provider, customer id | the payment's status (seven values) | none |
| All payments | bundle payments, store-order payments and reseller cash handoffs merged, newest first | a search of its own over the merged rows | which of the three groups | the merge itself (three collections) |
| Live devices | devices the router last reported on running bundles | name, Wi-Fi address, IP address, bundle, the customer's number | connected, stale, disconnecting, retrying, failed | the customer's name; a disconnection in progress from the router commands |
| Sessions (earlier design) | every device session, newest first | label, device id, bundle | online, inactive, disconnected | none |
| Events | the event log (capped) | type and details | none | none |
| Security events | the security log (capped at 500) | type, address | none | none |
| Audit log | the audit log (capped at 1,000), sorted newest first | action, who, address (not for an auditor) | the action's area, grouped into the drawn chips (money, store, vouchers, customers, sign-ins) | who (the staff member's current role and name) and what the action was on: a staff member, product, bundle, customer, payment, voucher batch or store order, each looked up by id |

### Export (`GET /api/admin/export`)

- Vouchers: the Vouchers list's own query and role scope, every page, as CSV.
- Customers (`?collection=customers`): the Customers list's query, every page, as CSV with each customer's activity.

Both build the whole file in memory from repeated calls to the same list function.

### Dashboard (`GET /api/admin/dashboard`)

Totals over everything: customers, bundles by status and by plan, sales by kind, cash collected (since 1 November and today), payments waiting, the last 7 days' cash report, live devices, record counts for each list, payment webhooks and reconciliation findings, router command queue, staff, the catalogue, service health and the internet links. A restricted role (reseller, auditor) gets the same shape from their own scope.

### Cash & settlements (`GET /api/admin/cash?period=…`)

Sums for a period (today, the last 7 days, the month): confirmed bundle payments and store-order payments by network and by source, refunds, and the cash resellers handed over.

## What step 2 needs, page by page

| Page | To page and filter in the database |
| --- | --- |
| Security events, Events, Audit log | Already small (capped). Load the one log and the rows its entries name, instead of the whole state. The quickest win. |
| Payments | Search and status are on the payment's own fields: one query with a count. The provider reference and customer are already indexed; the others match on the stored row. |
| Vouchers | Search reaches the customer's name and number, so the query joins customers; the role scope and date range become conditions. Then load only the 25 customers and plans the page names. |
| Customers | The activity filter is worked out from each customer's bundles (last bundle ended, days idle). Either a query that does the same per customer, or a stored "last bundle ended" on the customer kept up to date when a bundle starts or ends. The second is simpler to query and needs a backfill. |
| All payments | Three collections merged and sorted. A query that unions them, or paging each and merging the page. |
| Live devices | Only bundles that are running and have devices: a named filter, then the same code. |
| Exports | The same queries without the page limit, written to the response as they are read, not built in memory. |
| Dashboard | Counts and sums by query (bundles by status and plan, payments by state and day), or counters kept up to date. The record counts for each list are plain counts. |
| Cash & settlements | Sums over payments and store orders confirmed in the period: a query with a date range, plus the staff rows for cash handed over. |

Each needs what every targeted load needs (docs/operations/api-optimization-plan.md, "Checking a targeted load"): the suite's whole-state comparison, a PostgreSQL test that it did not fall back to the whole state, and a timing at 1,000 customers × 40 bundles.

## Suggested order

1. The three capped logs and Payments (own fields only).
2. Cash & settlements and the dashboard's sums, since Home opens the dashboard on every visit.
3. Vouchers and Live devices.
4. Customers, with the decision above on how "stale" is found.
5. All payments and the exports.
