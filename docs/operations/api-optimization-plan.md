# API optimization plan

Status, 29 November 2026: phases 1–4 are done and deployed under
[#283](https://github.com/ImaJin14/Ndahi-Connect/issues/283) (steps 1–5 and
three follow-ups, PRs #573, #602–#604, #608, #612–#614 and the final one).
The customer routes #283 names, the signed-in pages and every worker on a
timer read only their own rows; see [#283 results](#283-results-29-november).
Phase 5 (retiring whole-state housekeeping) and the rest of the write routes
are not started; [What still reads everything](#what-still-reads-everything)
lists them. The phase text below is kept as the plan it was, with "Done"
notes where work landed.

## Why the API is slow

**Every request loads the whole database.** The store reads every row of every
collection (customers, all payments, all vouchers, all events…), parses it,
serializes it again to detect changes, and often deep-copies it, even to answer
`GET /api/plans`. Cost therefore grows with total stored data, not with the
request. On top of that:

- **One global lock.** 66 of the 76 request transactions, and all 55
  transactions that workers and services open directly, take the database-wide
  lock exclusively, so they queue behind each other; a slow full-state read holds
  everyone else up.
- **Polling multiplies it.** An open Home screen asks for bundle status every 15
  seconds; checkout asks for payment status every 3 seconds, and each payment
  status request ran five full-state reads (one snapshot, three billing checks,
  one write).
- **The billing worker never runs out of work.** Every 30 seconds it takes up to
  25 payments, at about seven full-state transactions each. A paid payment whose
  receipt email is not sent (for example, the customer has no confirmed email)
  stays a candidate on every pass, forever.
- **Distance is a fixed floor.** A request that never touches the database
  (`/api/authentication-policy`) takes about 150 ms end to end from Cameroon to
  the Frankfurt API. Code changes cannot remove that part.

### Production sample (16 Nov, one warm HTTP/2 connection, 10 requests each)

| Request | Median | Max | Above the no-database floor |
| --- | ---: | ---: | ---: |
| `GET /api/authentication-policy` (no database) | 153 ms | 160 ms | — |
| `GET /api/health` | 173 ms | 258 ms | +20 ms |
| `GET /api/plans` | 708 ms | 2,228 ms | +555 ms |
| `GET /api/status` | 558 ms | 3,120 ms | +406 ms |
| `GET /api/account/dashboard` (signed out, 401) | 460 ms | 1,176 ms | +307 ms |
| `GET /api/admin/dashboard` (signed out, 401) | 499 ms | 1,492 ms | +346 ms |

Even requests that are refused for having no session spend ~300 ms in the
database, because the session check itself loaded everything. These are spot
samples, not a production p95.

### Local measurement before phase 1 (origin/main `f9b060e`)

The real API code against PostgreSQL 17 on one machine, with synthetic data cloned
from records the real purchase flow produces. Median of sequential requests:

| Stored data | 300 payments (1.7 MB) | 2,400 (8.7 MB) | 12,000 (38 MB) | 40,000 (120 MB) |
| --- | ---: | ---: | ---: | ---: |
| `GET /api/plans` | 26 ms | 100 ms | 412 ms | 1,417 ms |
| `GET /api/account/dashboard` | 26 ms | 103 ms | 431 ms | 1,439 ms |
| `GET /api/account/bundle-status` | 24 ms | 101 ms | 415 ms | 1,352 ms |
| `GET /api/account/payments/:id/status` | 119 ms | 521 ms | 2,197 ms | 7,211 ms |
| 16 customers open their dashboard at once (wall) | 0.3 s | 1.3 s | 6.0 s | 20.9 s |

At 40,000 payments one request spent its time on: reading and transferring rows
444 ms, parsing them 297 ms, re-serializing for change detection 179 ms and
deep-copying 648 ms. The same answers from targeted, indexed reads took 0.2–1 ms.

## Plan

Each phase is a separate PR with its own measurement, and each keeps the old
path behind a switch until it has run through a busy period in production.

### Phase 1 — targeted reads for public and polled routes (implemented)

- Store: `read(steps)` and `transaction(fn, { load })` load only the rows a
  request names, by indexed columns, in dependent steps (session → customer →
  that customer's bundles → their payments). A targeted transaction takes the
  shared lock, so it runs beside other customers. If its callback would add a
  row to a partly loaded collection or write anything it did not load, the
  store reruns it once on the full state, so no write is lost or misplaced.
- Snapshots no longer deep-copy or track changes (each one is built fresh).
- Targeted: `GET /api/plans`, `GET /api/status`, the customer CSRF session check
  on every protected POST, `GET /api/account/bundle-status`, and payment status
  (`/api/payments/:id/status`, `/api/account/payments/:id/status`) including its
  billing checks. The billing worker's per-payment steps (stamp, checkout
  closing, verification and refund leases, receipt email) load one payment.
- Housekeeping (bundle expiry, quota cut-off, stale sessions) used to ride on
  every request, including the public catalogue. Targeted requests tidy only the
  rows they load; anything more reruns on the full state exactly as before. A
  new worker runs full housekeeping every 30 s
  (`HOUSEKEEPING_INTERVAL_SECONDS`, off with `HOUSEKEEPING_WORKER_ENABLED=false`).
- Switch: `STORE_TARGETED_READS=false` on the API service restores every
  original path (and turns the housekeeping worker off) after the restart.
- Tests: store tests and a route test on PostgreSQL that requires identical
  responses with the switch on and off; the full unit suite passes either way.
  `scripts/benchmark-api-reads.mjs` reproduces the numbers below.

Results: see [Phase 1 results](#phase-1-results).

### Phase 2 — account and admin pages

`GET /api/account/dashboard`, security, Wi-Fi devices, notifications and voucher
history; then the admin dashboard and records with filtering and pagination in
SQL. Each callback's reads must be audited before it gets a `load` (the
dashboard alone reads router jobs, device grants, revocations and Home links).
Target: the dashboard as flat as bundle status is after phase 1.

Done under #283 for the customer pages: the dashboard (step 3) and, on 29
November, security, notifications, Wi-Fi devices and their operation poll, this
device's connection, hotspot credentials, push settings and device controls.
Each names what it reads through `sessionScope(req, page)` in
`lib/api/services.mjs`: the session, its customer, the customer's own rows in
the collections listed, and the device commands found through their bundles (a
filter on a nested field, `device.voucherId`). Measured at 40,000 payments:
1,400–1,700 ms each before, 2–14 ms after. Still on the whole state: the
Rewards page, the Home router page, voucher downloads, and the admin overview
pages (dashboard, records, export, cash), which read everything by design.

### Phase 3 — workers

- Webhook processor, payment reconciliation, router queue, usage sync,
  notification delivery, store orders and security alerts claim their job with
  a targeted load, and pick candidates with an indexed query instead of a full
  snapshot.
- Done under #283 (29 November): every worker picks its candidates with a
  targeted read, and most claims run on a targeted load. The router's usage
  read was the last one on a timer: queueing it, claiming it and writing its
  readings back were three whole-state transactions a minute. They now load
  the commands waiting, the bundles the router reported, the saved device
  approvals and the hour's counters. So do the commands a purchase or an
  expiry queues (`sync_voucher`, `disconnect_voucher`, `sync_speed`). Kept on
  the whole state on purpose: a failed command (it opens an incident, which
  searches every open incident and command), the recovery that closes one, a
  read after the router's counters restarted (it writes the event log), and
  pairing, saved-device and single-switch commands.
- Usage-read scheduler (29 November): once a minute it decides whether to
  queue a read, and to decide it loaded every customer with a saved device
  and all of their bundles, twice (once to look, once to queue). It only asks
  about saved devices where their approvals expire and no bundle is active, so
  it now reads the active bundles and the read's own job, and the rest only
  in that case. The benchmark missed it because its customers had no saved
  devices; they have one each now. On 29 November I took this for the cause
  of production's pause once a minute. It was not: with the change live (30
  November, 600 requests to `GET /api/plans`) store time is still median
  4.2 ms, p95 34.5 ms and worst 734 ms, and requests still wait 50–730 ms
  every half minute, longer on every second beat. That pause is in
  [#617](https://github.com/ImaJin14/Ndahi-Connect/issues/617).
- Sign-in rate limit (29 November): the limiter in front of every sign-in and
  voucher code ran its own whole-state transaction to count one address's
  recent attempts. It loads that address's attempts only. Until then PIN
  sign-in and voucher codes took as long as the whole state did (about 1.5 s
  at 40,000 payments), whatever their own loads were.
- Logs (29 November, #283 step 5): `log`, `sec` and `audit` put each entry
  first and cut the log to its cap, so a request had to load the whole log
  (up to 2,000 rows across the three) to add one entry. A log may now gain
  entries in a transaction that loaded only some of it, or none
  (`{ id: [] }`): they are placed before every existing entry. Sign-in,
  voucher codes and the gift check load only the entries their limits count.
  Such a transaction cannot trim the log, so housekeeping holds the three logs
  every ten minutes and trims them, as every whole-state write still does.
- Deliveries (29 November): an email or a push is three short transactions
  (claim, recheck, settle). Each now loads what its checks read (`load` on
  `deliverEmail` and `deliverNotification`): a bundle email its bundle,
  customer and payment; a notification the customer's notification rows
  (`notificationRows` in `lib/notifications.mjs`, also the page's load).
- The notification workers ran every 15 seconds on a snapshot of sixteen whole
  collections. They now start from who could be sent anything: a settings row
  with push on, a usage alert waiting, a staff message in the last day, or
  email chosen as the fallback. With nobody, a pass is one small read. An
  administrator with push on is read from what their list shows (payments
  under review or with a refund, router commands that failed, were replayed
  or were resolved, open incidents). For a day after an outage notice, which
  goes to everyone it reached, the email worker reads the customers with a
  confirmed address and their rows; it used to read the sixteen collections
  whole, every 15 seconds, on the very day customers check the portal most.
- The email worker read every bundle whose email was not sent, on every pass,
  for good: a customer with no confirmed address never settles theirs. Its
  filters now leave those rows out until the customer has an address
  (`voucherEmailDue`, `customerEmailDue`); the email goes out on the next pass
  after they confirm one.
- Receipts blocked on a missing email or on transactional email being off were
  retried on every billing pass, forever. Owner-approved on 18 November and
  deployed in #291 (`ec7cbf2`): they are checked hourly, and
  on the next pass once the customer confirms an email or turns transactional
  email back on.

### Phase 4 — customer writes

Purchase, redemption, sign-in and the sign-in rate limiter add rows, which
targeted transactions cannot do yet. Allocate the new rows' position with one
indexed query so these can load only their customer's rows too.

### Phase 5 — retire full-state housekeeping

Run expiry and quota cut-off as indexed SQL (new expression indexes built with
`CREATE INDEX CONCURRENTLY`, outside the migration transaction), then remove the
full-state housekeeping worker and, finally, full-state transactions.

### Phase 6 — fewer requests from the apps

One shared bundle-status poll per app; stop optional polling on hidden pages
(already done for most); answer unchanged polls with `304 Not Modified`; split
the caller-independent catalogue from `GET /api/plans` so Cloudflare can cache it
for a short time.

### Phase 7 — hosting, once the code is flat

The API runs on Render's starter plan and PostgreSQL on basic-256mb in
Frankfurt. After phases 1–3, compare CPU and database load during a busy period
before paying for larger plans. Confirm the API uses the database's internal
connection.

## #283 results (29 November)

Local PostgreSQL 17, 1,000 customers × 40 bundles (40,000 payments, 190 MB),
`scripts/benchmark-api-reads.mjs --scales=1000x40 --routes=all --history=double`.
"Before" is the same code and data with `STORE_TARGETED_READS=false`, which is
the whole-state path every one of these ran on before #283. Milliseconds of
server time, p50 / p95 / p99.

| Route | Before | After |
| --- | ---: | ---: |
| `GET /api/account/payments/:id/status` (checkout poll) | 6,534 / 6,726 / 6,726 | **7.3 / 8.8 / 8.8** |
| `POST /api/vouchers/redeem` (voucher code) | 6,504 / 6,659 / 6,659 | **23.8 / 27.7 / 28.0** |
| `GET /api/account/device-management` | 5,433 / 6,710 / 6,710 | **7.8 / 10.9 / 11.3** |
| `GET /api/account/wifi-devices` | 4,921 / 6,350 / 6,350 | **8.0 / 10.0 / 10.5** |
| `POST /api/account/login/pin` (PIN sign-in) | 2,968 / 3,051 / 3,051 | **58.8 / 62.2 / 64.1** |
| `POST /api/account/gift/recipient` | 2,116 / 2,175 / 2,175 | **9.0 / 11.0 / 11.0** |
| `GET /api/account/notifications` | 1,476 / 1,531 / 1,531 | **10.5 / 12.0 / 12.8** |
| `GET /api/account/connectivity` | 1,421 / 1,618 / 1,618 | **6.2 / 7.3 / 9.4** |
| `GET /api/plans` | 1,449 / 1,605 / 1,605 | **1.5 / 2.6 / 2.7** |
| `GET /api/account/bundle-status` (Home poll) | 1,438 / 1,471 / 1,471 | **4.7 / 7.4 / 8.7** |
| `GET /api/account/dashboard` | 1,425 / 1,440 / 1,440 | **11.2 / 13.8 / 14.0** |
| `GET /api/account/security` | 1,394 / 1,470 / 1,470 | **5.1 / 5.9 / 6.2** |
| `GET /api/account/push` | 1,455 / 1,468 / 1,468 | **1.8 / 2.6 / 7.2** |
| `GET /api/account/rewards` (not changed) | 1,394 / 1,423 / 1,423 | 1,403 / 1,457 / 1,468 |
| `GET /api/account/home` (Home router page, not changed) | 1,400 / 1,422 / 1,422 | 1,400 / 1,474 / 1,487 |

- **Against the 30 ms p95 target:** met on session and Home (dashboard,
  security, notifications, Wi-Fi devices), bundle status, voucher codes and
  payment status. **PIN sign-in is 62 ms**, of which the store is 10 ms; the
  rest is checking the PIN's argon2id hash, which is slow on purpose and runs
  off the main thread. Making it faster would mean a weaker hash.
- **History.** With the audit, event and security logs doubled, no targeted
  route's p95 moved by more than 2 ms (dashboard 14.5 → 15.2, notifications
  15.0 → 13.1, bundle status 6.5 → 5.9, sign-in 60.3 → 61.8, voucher code
  31.7 → 31.4 in that run). Across scales, 300 payments to 40,000, the same
  routes stay within a few milliseconds.
- **Home's four requests at once** (dashboard, security, notifications, Wi-Fi
  devices): 31 ms for all four, against 5,000 ms and more before. One combined
  endpoint could save about 15 ms of that, so it was not built.
- **Workers**, one pass and the longest pause every request waits through:

| Worker | Before | After |
| --- | ---: | ---: |
| usage read: queue, claim, completion (every 60 s), a saved device per customer | 810 ms / 99 ms after #612 (6,540 ms / 573 ms before it, without saved devices) | 181 ms / 31 ms |
| usage alerts and notifications (every 15 s) | 731 ms / 110 ms | 1 ms / 0.2 ms |
| transactional emails (every 30 s) | 527 ms / 310 ms | 6 ms / 0.9 ms |
| housekeeping (every 30 s) | 1,417 ms / 417 ms | 25 ms / 0.8 ms |
| router reconciliation | 5,168 ms / 909 ms | 111 ms / 11 ms |
| billing (every 30 s) | 2,331 ms / 347 ms | 716 ms / 18 ms |
| store worker, router queue, webhook replay, payment reconciliation | 1,370–3,527 ms / 351–419 ms | 3–20 ms / under 1 ms |

The usage read's 31 ms is its own work (333 bundles' readings written back)
and grows with bundles online, not with history. Billing's 716 ms is mostly
waiting on the database for up to 25 payments; it pauses requests for 18 ms.

**Decided (owner, 29 November: follow the recommendations):**
- **No in-memory session cache** (#283 step 6). The session check is one
  indexed read and part of every figure above; a cache would save about a
  millisecond and could serve a session another instance had revoked.
  `GET /api/plans` takes 2.6 ms, so the catalogue is not cached either.
- **Payment start and webhooks keep answering after the work** (step 7).
  Answering first would change what the provider and the portal are told (a
  webhook that fails today is retried by the provider; a payment that cannot
  start says why at once). The provider calls already run outside any lock
  and off the main thread. Email and router commands were queued already.
- **No Home bootstrap endpoint** (see the 31 ms above).
- Compression and connection reuse are on in production: HTTP/2 through
  Cloudflare with Brotli on the API and the portal's files, HTTP/3 offered,
  and a second request reuses the connection (checked 29 November).

### What still reads everything

Each is a whole-state transaction when it runs; none is on a timer. Tracked in
[#617](https://github.com/ImaJin14/Ndahi-Connect/issues/617).

- **Writes that change an account or take money:** payment start and
  settlement (webhook, confirmation), refunds, profile, PIN, passkey and
  email changes, device actions (disconnect, forget, replace, pairing),
  rewards redemption, shop orders, and every admin action. Settlement was
  left on the whole state on purpose: it is the path where a mistake costs money.
- **Pages:** Rewards the first time it opens for a customer (it creates a
  referral code that must be unique across all customers; #678 moved the
  rest of Rewards, the Home router page and the downloads), and the admin
  overview pages not moved yet under
  [#683](https://github.com/ImaJin14/Ndahi-Connect/issues/683): the
  dashboard, the Customers, Vouchers, All payments, Live devices and
  Sessions lists, and the two exports. Payments, Security events, Events,
  the Audit log and Cash & settlements read their own rows since #683
  (batch 38); see [What the admin overview pages read](admin-overview-reads.md).
- **Router commands** for pairing, saved devices and single-device switching,
  any command that fails, and the recovery that closes an incident.
- **Housekeeping** still loads every active, unused and paused bundle every
  30 seconds (phase 5).

## Checking a targeted load

A load is right only if its callback reads nothing outside it. Three checks,
all of which a new load must pass:

1. **Guards.** Reading a collection or setting that was not loaded at all
   reruns the transaction on the whole state. That is always safe, only
   slower; `store.stats.fullFallbacks` counts it, and the tests of a targeted
   path assert the count did not move.
2. **`npm run test:targeted`** (also in CI). The guards cannot see a search of
   a *partly* loaded collection for a row the load left out: it reads as "no
   such row". With `STORE_VERIFY_TARGETED=1` the in-memory store runs every
   targeted transaction a second time on the whole state and fails it if what
   it returned, threw or left in the state differs. Ids, tokens and times each
   run makes up are not differences. Housekeeping is: a request tidies only the
   rows it loaded, so the transaction names its housekeeping (`tidy`) and the
   comparison allows the whole-state run to have tidied the other rows too.
   A difference names the row and field and where the transaction was called.
3. **Order.** Rows loaded in several steps come back in the collection's own
   order, on PostgreSQL and in memory, so code that takes the first match
   finds the row it would find in the whole state.
4. **The answer.** The check in 2 compares what the callback returns, and a
   route answers through `res`, which it returns nothing from: a page's
   answer is not compared there. A route test does it instead, asking the
   same store with `STORE_TARGETED_READS` on and off and requiring the same
   status and body (`test/targeted-reads.test.mjs`,
   `test/admin-overview-db-683.test.mjs`).

A list can also be paged by the store (#683): `{ $page: { page, pageSize,
equals, contains } }` loads one page of a collection's rows that match, and
`listedPage(state, key)` says which page, of how many, and how many rows
matched. PostgreSQL counts and cuts the page in one statement. Its search
keeps a superset in SQL (lower() follows the database's locale, not
JavaScript's) and checks those rows in JavaScript, as the list always has.

A test that inspects the targeted rows themselves (rather than the outcome)
creates its store with `verifyTargeted: false`.

One thing the checks above did not cover until 29 November: a row added under
an id the collection already holds, in a row the load left out. A router
command's id is made from what it is for, so the same id comes round again (a
bundle synced when it started and again when it resumes, a bundle disconnected
by staff and later expiring). The in-memory store used to add a second row;
PostgreSQL refused the insert, and the transaction failed after ten retries,
housekeeping and a customer's bundle-status poll included. Both stores now
rerun such a transaction on the whole state, which finds the row and changes
it. `test/targeted-writes.test.mjs` covers it on both.

## Rolling out phase 1

1. Done: merged as `f31cd8f`, live at 17:39 UTC on 18 November.
2. Done for one quiet period; see below. Repeat after deploy: compare the production sample above (same requests, same
   connection reuse) and watch `ndahi_request_duration_seconds` for the routes.
3. Pending: watch error rates, bundles expiring on time and pending-payment outcomes
   through one busy evening.
4. If anything is wrong, set `STORE_TARGETED_READS=false` on `ndahi-api`; the
   restart restores the original behaviour without a code change.

Unchanged by phase 1: payment settlement, voucher creation, redemption,
purchases and sign-in still run on the full state.

## Phase 1 results

Measured on 18 November with `scripts/benchmark-api-reads.mjs` (Node 22, local
PostgreSQL 17, one machine). Median milliseconds, `STORE_TARGETED_READS=false` →
**on**, same database and code:

| Median | 300 payments | 2,400 payments | 12,000 payments | 40,000 payments |
| --- | ---: | ---: | ---: | ---: |
| `GET /api/plans` | 18 → **1.1** | 93 → **0.7** | 392 → **0.8** | 1,279 → **0.7** |
| `GET /api/status` | 12 → **0.8** | 58 → **0.7** | 224 → **0.7** | 668 → **0.6** |
| `GET /api/account/bundle-status` (Home poll, every 15 s) | 17 → **2.3** | 90 → **1.9** | 390 → **2.4** | 1,278 → **3.2** |
| `GET /api/account/payments/:id/status` (checkout poll, every 3 s) | 81 → **4.3** | 422 → **3.5** | 1,852 → **3.7** | 5,870 → **2.9** |
| `POST /api/account/gift/recipient` (CSRF check targeted; its write is not yet) | 30 → **21** | 151 → **91** | 639 → **387** | 1,976 → **1,284** |
| `GET /api/account/dashboard` (phase 2, unchanged) | 19 → **19** | 90 → **90** | 428 → **388** | 1,298 → **1,274** |
| 16 customers poll Home at once (wall time) | 320 → **37** | 1,478 → **20** | 6,501 → **28** | 20,340 → **37** |
| One billing worker pass (25 payments) | 2,964 → **203** | 15,803 → **259** | 70,153 → **693** | 225,614 → **2,061** |

The targeted routes now take about the same time whatever is stored. The
dashboard and the routes that write customer data still grow with the data;
they are phases 2 and 4. The billing worker's remaining cost is the two
whole-state reads it makes to pick candidates (phase 3).

What this means in production: the server part of the polled and public
requests should fall to a few milliseconds, leaving roughly the ~150 ms network
floor from Cameroon. Pages that load the dashboard stay at today's speed until
phase 2. Requests also stop queueing behind each other during busy periods,
because the polls no longer hold the database-wide lock. Confirm with the
production sample after deploy; local numbers are not production latency.

## Production after phase 1

Same sample as above (10 rounds on one warm HTTP/2 connection), median ms. The
first sample right after each deploy was slower across the board while the new
instance started its workers, so samples were repeated five minutes later.

| Request | Before (18 Nov) | After #290 | After #291 and #292 too |
| --- | ---: | ---: | ---: |
| `GET /api/authentication-policy` (no database: network floor) | 155 | 159 | 276 |
| `GET /api/plans` | 821 (max 4,996) | **166** (max 401) | **271** (max 2,721) |
| `GET /api/status` | 620 (max 1,468) | **172** (max 284) | **282** (max 1,098) |
| `GET /api/account/bundle-status` (signed out) | 1,061 | **168** | **291** |
| `GET /api/account/dashboard` (signed out, not yet targeted) | 1,069 | **349** | **450** |
| `GET /api/admin/dashboard` (signed out, not yet targeted) | 1,095 | **446** | **571** |

The network floor itself varies (155–276 ms across these samples), so compare
each column with its own floor: the targeted routes now take within ~15 ms of
it. The dashboards are faster
too, because the polls no longer hold the database-wide lock ahead of them.
Single requests still spike to ~2 s while waiting behind a worker's exclusive
lock (phase 3). Signed-in timings, the busy-evening check and error-rate
monitoring are still to do.

