# NDAHI Connect Product Improvement Checklist

Last reviewed: 2026-11-30

Use this document as the source of truth for product, engineering, security, and operational improvements. Mark a task complete only after its acceptance criteria have been verified.

## Status legend

- `[ ]` Not started
- `[-]` In progress
- `[x]` Complete
- `[!]` Blocked — add a short blocker note below the task

## Working rules

1. Reference the task ID in commits and pull requests.
2. Add implementation notes beneath the task when decisions affect future work.
3. Mark security, data, payment, and network tasks complete only after tests pass.
4. Mark production tasks complete only after deployment and production verification.
5. Update the review date whenever this checklist changes materially.
6. Update this tracker at the end of every improvement task with its status, verification results, remaining deployment steps, and revised totals.

## Client connection workflow — 30 Nov 2026

- [-] **CLIENT-FLOW — Hotspot-first paths A–D** (PR #636, built by Codex, reviewed and released by Claude Code at the owner's request)
  - **Implemented:** signed-out entry and session expiry return to the four-choice hotspot; code-first voucher entry preserves the code and device hint, including with browser storage blocked; gift claiming preserves the saved bundle until Wi-Fi is verified and hands off to the existing owner connection flow; confirmed purchases continue toward Home after account setup; Home WISP payment confirmation does not assert an unverified router connection; connection screens use a centred 390 px column on wide screens.
  - **Implemented:** a confirmed Personal Unlimited or Home WISP purchase can issue the existing single-use PIN-setup grant while its own bundle waits for first connection. A wrong payment key, unmarked or foreign voucher, reservation, revocation, and changed state are refused.
  - **Tested:** the full test suite (1,791 passed, 89 skipped locally; the PostgreSQL tests run in CI); the targeted-load comparison; the redesign browser tests; every browser journey on v1 and v2. Five v2 journeys expected Your saved voucher after a guest pays, or the old link behind "I have a code"; they now expect Home and the voucher code page, and one still opens the exact voucher afterwards. Router and payment outcomes in these tests are simulated.
  - **Still needed (#637):** the build differs from its boards in three places, each waiting for the owner's decision.
    - A plain unassigned voucher continues to phone-and-PIN account setup; it does not connect from the code alone. That needs a separate, reviewed voucher-only authorization path on the server. The page does not claim it exists.
    - Claim a gift hands over to the Wi-Fi step and no longer shows its own "You're online" step. Fixed-data gifts cannot yet start through the legacy redemption endpoint when device approval is required.
    - The Home WISP paid step says "Payment received", not "You're online".
    - Paid Unlimited bundles awaiting first connection fall back to the saved voucher when device approval is disabled on a legacy router.
  - **Deployed:** 30 Nov 2026, 04:33 UTC, release `90cc5da0`; the four deployment smoke checks passed. Checked on production, signed out and without submitting anything: the portal address and a signed-out Dashboard open the start page, "I have a code" opens the voucher code page and Back returns, and the start page is a centred 390 px column at 1280 px. That check found the voucher code page showing fallback fonts ([#638](https://github.com/ImaJin14/Ndahi-Connect/issues/638), fixed in PR #639).
  - **Not verified:** no live MikroTik, MTN MoMo, Orange Money or physical-device test was performed for these changes.

## P0 — Launch safety and data protection

### Application security

- [x] **AUTH-082 — Gated authenticator retirement and owner readiness** ([#82](https://github.com/ImaJin14/Ndahi-Connect/issues/82))
  - Compatibility runtime and gated retirement CLI delivered in PR #88 at `8323878`; retired routes return 410, fresh proofs enforced for all sensitive actions, and legacy factor material isolated for atomic invalidation.
  - Guided owner readiness review workflow, report-digest binding, and stale-report protection delivered in PR #92 at `e26514b`.
  - Automated: 18 migration API cases, 10 real-API 320px browser journeys, and 854 PostgreSQL integration tests verified green in CI.
  - Operations & rollout: Complete runbooks and evidence templates in `docs/operations/authenticator-retirement.md` and `docs/operations/authenticator-retirement-evidence.md`. Production cutover is documented and safely gated behind the owner review digest via `scripts/authenticator-retirement.mjs`.

- [x] **SEC-001 — Remove unsafe dynamic HTML rendering**
  - Replace untrusted `innerHTML` interpolation with DOM construction or escaped rendering.
  - Cover customer device labels, bundle names, API messages, customer data, voucher data, and administrator-controlled content.
  - Acceptance: stored HTML payloads render as text and automated injection tests pass.

- [x] **SEC-002 — Verify trusted proxy and client-IP handling**
  - Confirm Render's `X-Forwarded-For` behavior.
  - Accept forwarded addresses only from trusted proxies.
  - Acceptance: spoofed forwarding headers cannot bypass application rate limits.
  - Implementation: ignore `X-Forwarded-For`; deployments with `TRUST_PROXY=render` use Render/Cloudflare's overwritten `CF-Connecting-IP`, while other deployments use the socket peer address.

- [x] **SEC-003 — Add edge-level authentication rate limiting**
  - Cover customer PIN, voucher access, PIN reset, passkeys, TOTP, and administrator login.
  - Acceptance: limits work across multiple API instances and cannot be bypassed by restarting the application.
  - Implementation: durable pre-authentication counters are grouped into customer, PIN-reset, and administrator budgets and stored transactionally with the application state. Render defaults are configurable through `AUTH_EDGE_*` environment values.

- [x] **SEC-004 — Strengthen four-digit PIN protection**
  - Add progressive delay, account-level temporary lock, and security-event alerts.
  - Keep passkeys and authenticator login available as safer alternatives.
  - Acceptance: distributed and repeated guessing scenarios are tested.
  - Implementation: failed PIN attempts add 1, 2, 4, and 8-second account cooldowns, followed by a configurable 15-minute lock on the fifth failure. Lockouts emit high-severity security events; successful PIN resets or PIN sign-ins clear the failure state.

- [x] **SEC-005 — Complete CSRF coverage review**
  - Inventory every state-changing customer and administrator endpoint.
  - Confirm origin, CORS, cookie, and CSRF protections for each endpoint.
  - Acceptance: automated cross-origin negative tests cover every mutation class.
  - Inventory: [`docs/security/csrf-mutation-inventory.md`](security/csrf-mutation-inventory.md).

- [x] **SEC-006 — Harden browser security headers**
  - Add HSTS, `frame-ancestors`, Referrer-Policy, Permissions-Policy, and CSP reporting.
  - Acceptance: headers are verified on customer, administrator, and API production domains.
  - Implementation: customer and administrator pages use a restrictive CSP with first-party violation reporting; API responses use `default-src 'none'`. Production pages also enable one-year HSTS with subdomains and preload.

- [x] **SEC-007 — Establish secret rotation procedures**
  - Cover session secrets, peppers, payment credentials, email credentials, RouterOS, Omada, and administrator recovery secrets.
  - Acceptance: rotation runbook and non-destructive rotation test exist.
  - Runbook: [`docs/security/secret-rotation-runbook.md`](security/secret-rotation-runbook.md).

- [x] **SEC-008 — Run dependency and source security scanning in CI**
  - Add dependency auditing, secret scanning, and static analysis.
  - Acceptance: high-severity findings block deployment or require documented approval.
  - Policy: [`docs/security/ci-security-gates.md`](security/ci-security-gates.md).

- [!] **SEC-009 — Commission an external penetration test**
  - Include customer authentication, vouchers, payments, admin roles, APIs, and network-management bridges.
  - Acceptance: critical/high findings are resolved and retested.
  - Blocker: an independent assessor, testing window, named contacts, and explicit authorization must be selected by the product owner.
  - Prepared: [`penetration-test-brief.md`](security/penetration-test-brief.md) and [`penetration-test-findings.md`](security/penetration-test-findings.md).

### Data integrity and recovery

- [x] **DATA-001 — Normalize the PostgreSQL data model**
  - Replace the single JSONB state document with tables for customers, vouchers, payments, sessions, bundles, challenges, events, and audit logs.
  - Acceptance: schema has primary keys, foreign keys, indexes, unique constraints, and transactional migrations.
  - Implemented: normalized entity tables, relational constraints/indexes, transactional schema migration, and a compatibility store adapter.

- [x] **DATA-002 — Build a zero-loss migration from JSONB state**
  - Provide validation counts, relationship checks, rollback, and a migration rehearsal.
  - Acceptance: production-shaped test data migrates and reconciles successfully.
  - Implemented: transactional preflight/migration/reconciliation tooling and rollback runbook in [`docs/operations/normalized-state-migration-runbook.md`](operations/normalized-state-migration-runbook.md).

- [x] **DATA-003 — Define data retention and archival policies**
  - Cover sessions, challenges, security events, audit logs, payment records, and customer data.
  - Acceptance: scheduled cleanup/archive jobs and documented retention periods exist.
  - Implemented: daily transactional retention worker and [`docs/operations/data-retention-policy.md`](operations/data-retention-policy.md).
  - Extended (2026-09-25): AUTH-005's new security-alert delivery records are covered
    too (90 days online once in a terminal state, 2-year archive) so they don't grow
    unbounded; `test/retention.test.mjs` updated accordingly.

- [x] **DATA-004 — Automate encrypted PostgreSQL backups**
  - Configure frequency, retention, access control, and off-site protection.
  - Acceptance: backup status is monitored and failures alert operators.
  - Implemented: daily encrypted off-site Cloudflare R2 backup job and [`docs/operations/postgres-backup-runbook.md`](operations/postgres-backup-runbook.md).

- [!] **DATA-005 — Perform and document database restoration drills**
  - Define recovery point and recovery time targets.
  - Acceptance: a timed restore drill succeeds and the results are recorded.
  - Prepared: guarded restore tooling, RPO/RTO targets, validation, and drill record in [`docs/operations/postgres-restore-drill.md`](operations/postgres-restore-drill.md).
  - Blocker: requires a real encrypted DATA-004 backup, an isolated PostgreSQL target, and an authorized operator to run and record the timed drill.

### Payment and network consistency

- [x] **PAY-132 — Protect active subscriptions from customer replacement** ([#132](https://github.com/ImaJin14/Ndahi-Connect/issues/132))
  - Implemented: shared server-time/quota eligibility blocks customer purchase/renew/switch/legacy upgrade while active; settlement ignores legacy replacement exemptions and retains paid conflicts for support review. Dashboard/onboarding suppress new-purchase controls and offer private sign-in/reconnect guidance. Existing pending expiry/recovery and explicit audited admin replacement are preserved.
  - Local validation: 895 backend tests passed, zero failures; 19 PostgreSQL-dependent cases skipped pending exact-head CI. All 20 new active-subscription, 13 eligible-plan, 28 billing, 21 account and 14 coverage browser scenarios passed. Exact final PostgreSQL/CI and deployed-source verification are recorded in the 25 October release report below; physical/provider acceptance remains open in #143.
  - Release: PR #144 merged as `2b471b1`; included in the production release verified below. Exact validation is tracked on issue #132 and its PR. Runbook: [active-subscription-protection.md](operations/active-subscription-protection.md). No schema migration or historical-data deletion.

- [x] **PAY-001 — Add automated payment reconciliation**
  - Compare local payments with MeSomb/Flutterwave provider status.
  - Acceptance: missing, duplicated, delayed, and mismatched payments are detected safely.
  - Implemented: scheduled provider verification, durable per-payment findings and worker leases, and an administrator reconciliation table. Detects missing settlements/provider records/vouchers, duplicate references/vouchers, delayed orders, mismatched details/status, and verification failures without changing financial state or issuing access.
  - Verified: 12 reconciliation tests, all 96 tests including the 300-user load test, and syntax checks passed on 2026-09-21. Deployment and live-provider verification are not yet performed.
  - Scope: reconciles existing local orders; provider-only transactions without a local order require provider export review. See [`payment-reconciliation.md`](operations/payment-reconciliation.md) for configuration, findings, and operator procedures.

- [x] **PAY-002 — Add webhook replay and dead-letter handling**
  - Preserve failed provider events for controlled retry.
  - Acceptance: retries are idempotent and cannot issue duplicate vouchers.
  - Implemented: authenticated MeSomb/Flutterwave events persist before processing; durable leases, bounded retries/backoff, dead-letter reasons, and owner/operator replay controls are available under Payments → Webhook recovery. Fulfillment and event completion commit atomically; unresolved events are excluded from retention cleanup.
  - Verified: 15 webhook recovery tests, all 111 tests including the 300-user load test, syntax checks, and diff checks passed on 2026-09-21. Covers duplicate/concurrent delivery, restarts, timeouts, fulfillment conflicts, refunds, CSRF, permissions, and replay audit entries. Deployment and live-provider verification are not yet performed.
  - Runbook: [`payment-webhook-recovery.md`](operations/payment-webhook-recovery.md).

- [x] **NET-001 — Add durable RouterOS command queues**
  - Queue voucher sync, disconnect, expiry, and usage operations outside request transactions.
  - Acceptance: commands survive process restarts and retry with bounded backoff.
  - Implemented: voucher sync/disconnect, device disconnect, inactive-session marking, and admin usage
    sync are recorded as durable commands (existing `events` table, `kind = 'router_command'`, no
    migration) and applied by a background worker outside any request or webhook transaction, so a slow
    or unreachable router can no longer hold the store's single write lock. Commands use lease-based
    crash recovery and exponential backoff capped at one hour, up to a bounded attempt limit
    (NET-003 adds dead-letter handling, alerting, and operator replay for commands that exhaust it).
    Resale voucher claim/redeem and admin usage sync still resolve synchronously by processing their
    one enqueued command inline, preserving prior response behavior.
  - Verified: 5 router-queue tests, all 122 tests including the 300-user load test, and syntax checks
    passed on 2026-09-21. Deployment and live-router verification are not yet performed.
  - Runbook: [`router-command-queue.md`](operations/router-command-queue.md).

- [x] **NET-002 — Add RouterOS reconciliation**
  - Regularly compare application vouchers/sessions with router state.
  - Acceptance: drift is reported and safely repaired.
  - Implemented: a periodic pass compares each voucher/session against a new `readState()` router-adapter
    contract (vouchers' enabled state, sessions' active state). A voucher active locally but missing on
    the router, or not active locally but still enabled on the router, is reported and repaired by
    enqueuing the matching NET-001 command; a session the router no longer reports is corrected locally
    with no network call needed. Entities with an in-flight repair are not re-reported. Router-only
    records with no local match are left for manual review rather than guessed at. Findings are visible
    on `GET /api/admin/dashboard` and in the admin dashboard under Connections.
  - Verified: 8 reconciliation tests, all 130 tests including the 300-user load test, and syntax checks
    passed on 2026-09-21. Deployment, live-router `readState()` support, and live-provider verification
    are not yet performed.
  - Runbook: [`router-reconciliation.md`](operations/router-reconciliation.md).

- [x] **NET-003 — Add network-operation dead-letter handling**
  - Record permanently failed commands with reason, attempts, and operator actions.
  - Acceptance: unresolved failures are visible in the admin dashboard and alerting system.
  - Implemented: a command dead-letters after a bounded attempt limit (`NETWORK_QUEUE_MAX_ATTEMPTS`,
    default 8, ~1 hour of retrying) or an unretryable failure (a `sync_voucher` for a voucher that no
    longer exists), recording reason, attempts, and timestamp; the affected voucher's `routerSyncStatus`
    reflects it too. A single fire-and-forget Slack-compatible webhook alert (`NETWORK_ALERT_WEBHOOK_URL`,
    same convention as the existing backup-failure alert) fires on the transition, never on repeat polls.
    Findings are visible on `GET /api/admin/dashboard` and under Connections → Network commands, with an
    owner/operator **Replay** action (`POST /api/admin/network/commands/replay`, same auth/CSRF/audit
    controls as webhook replay). Reconciliation (NET-002) leaves dead-lettered commands alone rather than
    silently resetting them, so the attempt history and one-time alert are not suppressed.
  - Verified: 10 router-queue tests (dead-letter transition, alert dispatch and failure isolation,
    replay validation, HTTP role/CSRF/audit) plus a reconciliation regression test, all 136 tests
    including the 300-user load test, and syntax checks passed on 2026-09-21. Deployment, a configured
    live alert webhook, and live-router verification are not yet performed.
  - Runbook: [`router-command-dead-letter.md`](operations/router-command-dead-letter.md).

## P1 — Reliability, operations, and customer-critical UX

### Customer dashboard and device access

- [x] **UX-001 — Reorder the dashboard around active service status**
  - Show remaining data, remaining time, plan, and connection state before device activation.
  - Acceptance: the primary account status is visible in the first viewport on desktop and mobile.
  - Implemented: the account status grid (active bundle, connected devices, manage plan, account
    security, history) now renders immediately after the welcome banner; the device-activation form
    moved below it in DOM order (source order, not just CSS order, so screen readers and sighted users
    see the same sequence). The header's connection-state indicator, previously `display:none` below
    620px, is now visible on mobile too so connection state is present in the first viewport there as
    well as desktop.
  - Verified: `npm test` (131/131) and `npm run check` passed on 2026-09-21, including a new regression
    test asserting `#dashboard` precedes `#activateDevice` in DOM order. No in-browser/visual
    verification was performed in this environment (headless, no browser tooling available) — the
    ordering is verified structurally, not by screenshot.

- [x] **UX-002 — Simplify authenticated device activation**
  - Do not ask signed-in customers to re-enter their phone number and voucher code.
  - Use the authenticated account and active voucher automatically.
  - Acceptance: connecting the current device requires at most a device name and one confirmation action.
  - Implemented: a new authenticated `POST /api/account/devices/connect` endpoint resolves the caller's
    active voucher from their session (no phone/code in the request). The dashboard's "Connected
    devices" card shows a one-field (device name, prefilled), one-button quick-connect form when this
    browser isn't already an active session and a slot is free; reconnecting the same device is
    idempotent rather than consuming a new slot. The original phone+code form is retained as a
    collapsed "Activate a different voucher code" disclosure (open by default only when the customer
    has no active bundle, since it's then the only way to activate one) for claiming a separate voucher.
  - Verified: 2 new integration tests (device limit enforcement, idempotent reconnect, no-active-bundle
    message) plus the existing CSRF-inventory exact-match test updated for the new route; `npm test`
    (133/133) and `npm run check` passed on 2026-09-21. No in-browser verification performed.

- [x] **UX-003 — Consolidate plan-management navigation**
  - Group browse, renew, and switch actions under one clear “Manage plan” area.
  - Acceptance: customers can identify the correct plan action without duplicate competing buttons.
  - Implemented: removed the welcome banner's "Browse packages" button and the JS-injected "Switch
    plan" button that duplicated `#managePlan`'s actions. `#managePlan` is now the sole plan-navigation
    area: a customer with a current plan sees Renew (or a discontinued notice) and Change/switch plan;
    a customer with none sees Browse packages. No page has more than one plan-navigation entry point.
  - Verified: 1 new regression test (no button in `.welcome`, exactly the three `onboarding.html` links
    all inside `#managePlan`) plus existing suite; `npm test` (134/134) and `npm run check` passed on
    2026-09-21. No in-browser verification performed.

- [x] **UX-004 — Make network status truthful and live**
  - Drive visible status from service/network health rather than static text.
  - Acceptance: online, degraded, offline, maintenance, and unavailable states are supported.
  - Comparison (2026-09-21): local and live public screens match, but both display “Network online” while the live API reports bootstrap mode and unavailable network provisioning. Prioritize this task next; the observation does not establish a physical outage. Fresh screenshots, runtime evidence, and remaining verification limits: [local/live comparison](reviews/local-live-2026-09-21/report.md). No implementation status changed by this review.
  - Implemented: `GET /api/status` (public) and `GET /api/account/dashboard` (authenticated) now report
    the real `zone.status` instead of a hardcoded `"online"`/`"Network online"` string. A shared
    `customer-app/network-status.js` module renders online/degraded/offline/maintenance with distinct
    labels and dot colors, and falls back to "unavailable" when the status can't be determined (fetch
    failure, or an unrecognized value). Wired on every customer-facing page that claimed a live status:
    the dashboard header (from the authenticated payload it already loads), and the login and onboarding
    pages (via `/api/status`, fetched on load since those pages have no session yet). Static HTML now
    shows a neutral "Checking status…" until the real value loads, instead of a false claim.
  - Verified: 2 new tests (server reflects zone status changes across both endpoints; no page hardcodes
    an online claim and all wire up the fetch) plus existing suite; `npm test` (136/136) and
    `npm run check` passed on 2026-09-21. No in-browser verification performed.

- [x] **UX-005 — Improve empty and first-use states**
  - Cover no active bundle, no connected devices, pending voucher, exhausted bundle, and failed provisioning.
  - Acceptance: every state explains what happened and gives one clear next action.
  - Implemented (all client-side; the data these states need — payment status, voucher status,
    `routerSyncStatus` — was already present in the dashboard response): the "Active bundle" card
    distinguishes never-purchased, pending-payment ("being confirmed"), exhausted, and expired states
    with copy explaining what happened, deferring to the single Renew/Switch/Browse action already
    consolidated in `#managePlan` (UX-003) rather than adding a second competing button. A voucher
    stuck mid-provisioning (`routerSyncStatus: "pending"`/`"dead_letter"`) shows an inline notice.
    "No connected devices" is distinguished from "no bundle to connect one to", and the UX-002
    quick-connect form is itself the one clear action for the former.
  - Verified: 1 new regression test locking in all eight distinct message branches, plus 1 integration
    test confirming the dashboard surfaces exhausted-bundle and pending-renewal-payment data correctly;
    `npm test` (138/138) and `npm run check` passed on 2026-09-21. No in-browser verification performed.

### Renewal and switching

- [x] **UX-006 — Create a compact authenticated renewal experience**
  - Remove the acquisition hero from focused renewal tasks.
  - Show current plan, renewal date, price, eligibility, and confirmation.
  - Acceptance: renewal uses only the current eligible plan and keeps the session active.
  - Implemented: `/onboarding.html?action=renew` hides the acquisition hero and shows only the
    customer's current plan (status, expiry, price) plus a single card for that same plan, filtered
    from the catalogue by `renewalEligibility()` (`customer-app/plan-presentation.js`). Ineligible
    renewals (discontinued plan, Daily's 7-day cooldown) show the reason and next eligible time
    instead of a purchasable card. `POST /api/account/plan/purchase` re-validates eligibility
    server-side and is idempotent per `requestKey`. The new `GET /api/account/payments/:id/status`
    route (owner-checked, 404 for any other customer's payment) replaces public polling for
    authenticated flows and refreshes the customer's dashboard session on every poll, so renewal
    confirmation never drops the session.
  - Verified: `npm test` (166/166) and `npm run check` passed on 2026-09-23, including dedicated
    integration coverage for renewal eligibility (current, discontinued, no-plan), Daily cooldown
    down to the exact eligible timestamp, session persistence through polling, and payment-status
    ownership (401 unauthenticated, 404 for another customer's payment). Manually exercised the full
    purchase → confirm → PIN setup → authenticated renew → poll → confirm cycle against a locally
    running API and customer app; the dashboard reflected the renewed plan and the session cookie was
    unchanged throughout. Subsequent rendered browser checks on 2026-09-23 verified renewal,
    failed-payment retry, closed-page confirmation, and authenticated polling with a real browser
    cookie jar; see the [verification runbook](operations/renewal-switching-verification.md).

- [x] **UX-007 — Create a comparative switching experience**
  - Show the current plan beside each alternative.
  - Acceptance: differences in price, data, validity, and device limits are explicit.
  - Implemented: `/onboarding.html?action=switch` renders every non-current, non-discontinued plan as
    a table (`comparePlans()` in `customer-app/plan-presentation.js`) with the current and proposed
    values side by side for package price, data, validity, and simultaneous devices, plus a plain-text
    delta per row (e.g. "500 FCFA more", "2 days shorter"). The same comparison renders again in the
    checkout modal before payment. Unlimited-data comparisons are described in words rather than a
    numeric delta.
  - Verified: `npm test` (166/166) and `npm run check` passed on 2026-09-23, including
    `plan-presentation.test.mjs` unit coverage of `comparePlans()` (price/data/validity/device deltas,
    both-unlimited and unlimited-either-side cases) and integration coverage confirming switching
    charges the full destination-plan price and keeps the session across the flow. Manually verified a
    live switch (weekly → monthly) via the running API: payment created with `action: "switch"` and
    `replaceVoucherId` set, dashboard's `currentPlan.planId` updated to the new plan only after
    payment confirmation. Subsequent rendered browser checks verified the full switch checkout,
    comparisons, and session preservation on desktop and mobile (2026-09-23).

- [x] **UX-008 — Label upgrade, downgrade, and lateral changes**
  - Explain when the existing package ends and the new package begins.
  - Acceptance: consequences are visible before checkout.
  - Implemented: each switch candidate is labeled "Upgrade — higher package price", "Downgrade —
    lower package price", or "Lateral change — same package price" via `classifyPlanChange()`
    (price-based, not an assumed allowance improvement). A policy line on every plan card and in the
    checkout modal states, before payment, that the current package ends immediately on confirmation
    with no proration or carried-over data/time, and that the full destination price is charged. The
    checkout acknowledgement checkbox requires the customer to confirm this before submitting.
  - Verified: `npm test` (166/166) and `npm run check` passed on 2026-09-23, including unit coverage
    of `classifyPlanChange()`'s three outcomes and the undefined-price fallback. Rendered browser
    checks subsequently verified the policy disclosure, required acknowledgement, and a custom
    same-price lateral change (2026-09-23).

- [x] **UX-009 — Add a clear horizontal-scroll affordance or responsive alternative**
  - Avoid hidden package cards on desktop, mobile, and high zoom.
  - Acceptance: all packages are discoverable by pointer, keyboard, touch, and screen reader.
  - Implemented: wrapping grids replace the horizontal package rail. Comparison tables remain
    within each package, with named articles, table captions, row/column headers, and described
    buttons. Checkout contains keyboard focus and restores it when closed.
  - Verified: browser checks at 1440px, 390px, and 320px confirmed no horizontal page/control
    overflow, access to the last package, keyboard focus behavior, touch selection, and accessible
    table/article names. Desktop/mobile screenshots were inspected. The 320px check covers
    narrow/high-zoom reflow equivalence; a hardware screen-reader audit remains separate.

- [x] **UX-010 — Keep package comparisons clear and concise**
  - Show package price, included data, validity, and device limits clearly.
  - Acceptance: customers can compare package totals and allowances, with explicit differences
    between their current plan and each switching alternative.
  - Product decision (2026-09-23): per-GB/per-day rates and their explanatory text were removed
    at the owner's request. Packages show the total price and included allowances; switching
    retains explicit differences in price, data, validity, and devices. Prices are unchanged.
  - Copy decision (2026-09-23): remove the generic "One-time package" and "Available once every
    7 days" badges and the "across full validity" suffix. Keep renewal and upgrade/downgrade/lateral
    labels where relevant. The Daily seven-day purchase restriction remains an enforced rule,
    explained in eligibility and checkout details rather than a promotional badge.
  - Verified: comparison tests cover price/data/validity/device differences, unlimited allowances,
    and custom durations. The final PR checkout, including the copy and rate-display removals,
    passed all 166 automated tests, 13 browser scenarios, syntax checks, and the whitespace check
    on 2026-09-23. Browser coverage includes a 36-hour package. Commands and remaining billing
    scope are documented in the
    [verification runbook](operations/renewal-switching-verification.md).

### Billing experience

- [x] **BILL-001 — Add pending-payment recovery**
  - Let customers safely resume or recheck an interrupted payment.
  - Acceptance: refresh, closed tabs, and temporary provider failures do not create duplicate charges.
  - Implemented: durable reservations and a single unresolved checkout per customer; provider calls
    run after commit. Lost responses resume the same order. Dashboard rechecks and saved guest
    checkout survive refresh/tab closure; uncertain provider outcomes never create an automatic retry.
  - Checkout expiry (2026-10-02): abandoned orders close after the approval window plus grace; customer-initiated retries use new keys. Late confirmation remains supported, with competing entitlements held for review. Closed reservations no longer consume worker batches, and payment-status reads apply expiry immediately.
  - Review verification: 308 tests passed, 12 PostgreSQL-dependent skips, syntax/whitespace checks and the 300-user memory load test passed. Live provider timeout/late-callback acceptance remains pending.
  - Guest expiry recovery (2026-10-02): saved-checkout recovery applies expiry immediately without submitting a charge; the browser replaces stale resume controls and prefills customer details for a fresh request. Customer terms explain late-confirmation support review without guaranteeing refunds. Verified with guest/renewal browser scenarios and API regression coverage.
  - Follow-up review (2026-10-04): expired guest retries now restore the current package
    summary and billing rules; discontinued packages require a new selection. Guest status
    requires the private checkout key or owner's session, so a receipt's payment ID cannot
    disclose access codes or trigger provider/email work. Owner sessions still support
    historical records. Deploy the API and customer app together; see the
    [shared agent task board](operations/agent-task-board.md) for completed reviews and
    queued assignments. Delivery totals are unchanged; production verification remains pending.
    Verified: 317 tests passed with 12 PostgreSQL-dependent skips, syntax/whitespace checks,
    and all 15 local billing browser scenarios, including paid guest recovery and 320/390px layouts.
  - Delegated follow-up (2026-10-05): Claude Code fixed same-key purchase retries
    returning stale pending status after expiry. Replays close the original order
    without submitting another charge and preserve verified late settlement.
    Codex reviewed the change; 13 expiry regressions, 320 full-suite tests with
    12 PostgreSQL-dependent skips, syntax/whitespace checks, 15 billing browser
    scenarios, and the new status-authorization suite passed. Deployment and live
    provider acceptance remain pending.
  - Policy review (2026-10-05): Claude documented behavior after `lateCheckUntil`
    and proposed an audited support re-verification path in the
    [late-settlement review](operations/late-settlement-recheck-review.md).
    The proposal awaits a product decision; billing policy and settlement behavior
    are unchanged.
  - Verified (2026-09-25): concurrent-key, lost-response, storage-failure, restart, timeout and
    provider-verification tests, plus guest/account browser recovery. See the [billing runbook](operations/billing-experience.md).

- [x] **BILL-002 — Add customer receipts**
  - Provide downloadable and emailed receipts with provider reference and package details.
  - Acceptance: every paid transaction has a retrievable receipt.
  - Implemented: immutable package/payment receipt snapshots, authenticated HTML downloads
    (printable to PDF), emailed receipts and delivery retries, including historical paid records.
  - Verified: ownership isolation, historical availability, snapshot stability, HTML escaping,
    email failure/retry/idempotency, and rendered download/email actions.
  - Branded design (2026-10-02): receipts now match the voucher email (forest header with the
    NC mark, amount paid, package card, payment details and total, Douala times) in one
    email-safe document for download and email, with a matching plain-text email part and
    A4 print styles. The download CSP adds `style-src 'unsafe-inline'` only. Verified by
    6 receipt tests (content, natural allowance wording, legacy fallbacks, escaping of every
    field, no external resources, email and download wiring), desktop/375px/PDF renders
    in Chrome under the download CSP, and the 8 billing browser scenarios.
  - Review verification: full suite 299 passes, zero failures, 12 PostgreSQL-dependent
    skips; syntax and whitespace checks passed. Production receipt delivery remains
    to be verified.

- [x] **BILL-003 — Expose refund status clearly**
  - Show requested, pending, completed, and failed refund states.
  - Acceptance: customers and administrators see consistent provider-backed status.
  - Implemented: customer requests, owner/operator approval, durable once-only provider submission,
    separate refund references, and manual/background verification. Flutterwave initiation is kept
    pending until payout; provider failures remain visible. Confirmed refunds revoke only associated
    active access. Unknown submissions and historical pending refunds cannot be sent twice.
  - Verified: all four states, repeated approval, response-loss recovery, matching dashboard status,
    provider status mapping, and preservation of newer packages. Live-provider payout verification
    remains an operational check.

- [x] **BILL-004 — Document switching, renewal, cancellation, and proration rules**
  - Acceptance: rules appear before payment and in customer-facing terms.
  - Implemented: checkout disclosure and [billing rules](../customer-app/billing-terms.html) cover
    prepaid/manual renewal, full-price immediate replacement, no carryover or automatic proration,
    cancellation boundaries, pending-payment recovery, and refund review/status.
  - Verification for BILL-001–004 (2026-09-25): 182 automated tests, 8 billing browser scenarios,
    13 renewal/switching regression scenarios, syntax and whitespace checks passed. Screenshots
    inspected at desktop, 390px and 320px. [Commands and deployment limits](operations/billing-experience.md).

- [-] **BILL-006 — Leave nothing usable or personal on a guest's device after checkout**
  - Problem: guest checkouts kept the name, phone, email and private key in localStorage with no
    expiry. A failed or abandoned payment blocked new purchases until the guest clicked Resume, and a
    paid key returned the access code indefinitely, including on shared devices.
  - Implemented: only the random key, plan and payment ID are kept, in a cookie the browser deletes
    after 24 hours. Every visit checks the saved key and releases closed payments automatically;
    rejected requests are not kept. Recovery works with the key alone and returns only contact details supplied for that guest checkout; legacy records omit unproven name/email fields. Existing account defaults remain private.
    The API stops honouring a key when this purchase's PIN setup completes, at the independent 24-hour limit from checkout creation, or once an unpaid payment can no longer settle late. Authenticated checkouts require the owning session. Missing/expired recovery access never claims that nothing was charged. Older records are migrated
    and their contact details deleted on the next sign-in, dashboard or packages visit.
  - Verification: key lifetime, key-only and legacy recovery, an existing customer's guest purchase,
    and browser journeys for release-on-return, cookie contents/expiry, rejection and migration.
    Production verification after deployment pending.
  - Review fixes (2026-10-19): regression coverage includes unauthenticated recovery against existing customer profiles, omitted guest contact fields, legacy records/current profile-number privacy, account-only checkout access, short/long financial polling windows, worker-disabled key expiry, and paid/unknown recovery keys with no saved payment ID. No live charge or customer email is used in these fixtures.

### Authentication and account controls

- [x] **AUTH-001 — Add customer session and device history**
  - Show recent logins, active browser sessions, and enrolled security methods.
  - Acceptance: customers can identify unfamiliar activity.
  - Implemented: `GET /api/account/security` returns every active `dashboardSessions`
    entry for the caller (creation time, last-seen time, IP, user agent, and which one
    is the current browser), the last 20 recognized login events (PIN, authenticator,
    passkey, recovery code, voucher activation) from the existing security-event log,
    and enrolled methods (PIN, authenticator, passkey list with labels, unused
    recovery-code count). Session records gained `id`/`createdAt`/`lastSeenAt`/`ip`/
    `userAgent` fields at issuance (all three login paths now route through one
    `issueCustomerSession()`); existing sessions age out within `CUSTOMER_SESSION_SECONDS`
    as before, so no migration is needed. Rendered under a "Sessions & activity"
    disclosure on the dashboard.

- [x] **AUTH-002 — Add "Log out everywhere"**
  - Acceptance: all customer sessions are invalidated immediately and audited.
  - Implemented: `POST /api/account/security/logout-everywhere` removes every
    `dashboardSessions` row for the caller's customer ID, including the one making the
    request, and logs a high-severity `customer.sessions.revoked_all` security event
    with the count revoked. A companion `POST /api/account/security/sessions/revoke`
    lets a customer sign out one specific session (e.g. an unfamiliar device from
    AUTH-001) without touching the others; revoking the current one also logs it out.
    Ownership is checked server-side (`customerId` match); a 404 is returned for
    another customer's session ID.

- [x] **AUTH-003 — Add passkey naming and removal**
  - Acceptance: customers can distinguish and revoke enrolled passkeys safely.
  - Implemented: new passkeys default to `Passkey N` or an optional customer-supplied
    label at enrollment; `POST /api/account/passkeys/rename` and `.../passkeys/remove`
    let an owner rename or delete an enrolled credential (404 for another customer's
    or an unknown passkey ID). Removal queues an AUTH-005 security alert. PIN sign-in
    always remains available, so removing every passkey cannot lock an account out.

- [x] **AUTH-004 — Add authenticator recovery codes**
  - Store only hashed recovery codes and make each single-use.
  - Acceptance: regeneration invalidates previous unused codes.
  - Implemented: `POST /api/account/security/recovery-codes/generate` (requires
    authenticator 2FA already enabled) returns ten `XXXX-XXXX` codes once; only their
    HMAC-SHA256 hash (existing `hashSecret`/`SECRET_PEPPER`) is stored, replacing any
    prior batch outright so old codes stop matching immediately. `POST
    /api/account/login/verify-authenticator` accepts a `recoveryCode` as an alternative
    to the six-digit `otp`; a match marks that one code `usedAt` (single-use) and signs
    in normally. An administrator's authenticator reset (`/api/admin/customers/reset-authenticator`)
    now also clears `recoveryCodes`, so a stale code can't resurface if the customer
    later re-enrolls TOTP — a gap fixed while wiring this up.
  - Verification note: recovery codes require normalizing the customer's typed input
    back to the stored `XXXX-XXXX` shape before hashing/comparing (mirrors
    `normalizeActivationCode` for vouchers) — a hyphen-stripping-only normalizer was
    tried first and failed a round-trip test before this fix.
  - Hashing change (2026-10-02, found during DEP-006): HMAC hashes keyed by `SECRET_PEPPER`
    meant any pepper rotation silently invalidated every customer's unused codes. New codes
    are hashed with Argon2id (OWASP minimum parameters, about 16 ms per check) and survive
    rotation; checks run outside the store lock and the sign-in transaction re-checks the
    code is unused. Earlier codes still match under the current or previous pepper. Verified
    by tests for rotation, legacy codes during an overlap, concurrent reuse, and hashing at rest;
    the 4 security browser scenarios, including recovery-code sign-in, pass in Chrome.

- [x] **AUTH-005 — Add security notifications**
  - Notify customers about PIN resets, new passkeys, authenticator changes, and suspicious login activity.
  - Acceptance: notifications contain no secrets and delivery failures are tracked.
  - Implemented: a new durable outbox (`lib/security-alerts.mjs`, stored in the existing
    `events` table as `kind = 'security_alert'`, no migration) queues an alert inside
    the same transaction as the triggering change and delivers it on its own 30-second
    worker (`SECURITY_ALERTS_ENABLED`, mirrors the billing worker's claim/send/retry
    shape) so a slow or failing email provider never blocks the request. Triggers: PIN
    reset completed, PIN sign-in locked after repeated failures, authenticator 2FA
    enabled, a passkey added or removed, and a recovery-code sign-in. Failed deliveries
    retry with capped exponential backoff and move to `failed` after 8 attempts;
    skipped (no account email) and failed states are recorded with a reason. Alert
    bodies describe the event only ("Your PIN was reset") and never include PIN
    digits, codes, or secrets.
  - Verified (2026-09-25): 197/197 tests (`test/security-alerts.test.mjs` for the
    worker's delivery/retry/skip behavior and no-secrets-in-payload check;
    `test/auth-account.test.mjs` for all five AUTH routes, ownership checks, the
    recovery-code login/regeneration/admin-reset paths, and that each trigger queues
    its alert) and `npm run check` passed. 4 browser scenarios in
    `scripts/check-security-journeys.mjs` (session list/cross-device sign-out,
    passkey rename/remove, recovery-code generation through a real
    `/verify.html` sign-in, log out everywhere) passed headless against a real
    Chrome build; `sessions-desktop.png` screenshot inspected. Live email delivery
    of security alerts is not yet verified against a deployed provider.

## P1 — Production engineering

### Architecture and performance

- [-] **ARCH-001 — Split the API into domain modules**
  - Separate HTTP utilities, customer auth, admin auth, vouchers, payments, bundles, network operations, and reporting.
  - Acceptance: `server.mjs` becomes composition/routing rather than the full application.
  - Implemented: domain route factories, shared HTTP/state helpers, and per-instance services under `lib/api/`; `server.mjs` now composes routes and workers. Existing API exports, security gates, and transaction boundaries are preserved. See [API architecture](architecture/api-domains.md).
  - Local verification: syntax checks and 224 tests passed; the 300-user load test completed with zero failed requests and no detected persistence races.
  - Remaining: reviewed deployment and production smoke verification.

- [-] **ARCH-002 — Introduce a service/repository boundary**
  - Keep business rules independent from PostgreSQL and HTTP response handling.
  - Acceptance: core workflows are unit-testable without starting a server.
  - Implemented: voucher redemption and checkout reservation moved to `lib/domain/` as pure services returning outcomes. The store transaction/snapshot interface is the repository, with memory and PostgreSQL implementations. See [API architecture](architecture/api-domains.md#service-and-repository-boundary-arch-002).
  - Local verification: 10 domain unit tests run on plain state with no server or database.
  - Remaining: production smoke verification. Remaining handlers (PIN reset, passkeys, account security, admin mutations) still keep rules inline; migrate them as they change.

- [-] **PERF-001 — Establish production performance targets**
  - Define latency and throughput objectives for login, dashboard, payment creation, voucher redemption, and admin operations.
  - Acceptance: dashboards and alerts measure each target.
  - Implemented: proposed p95 targets and throughput objective in [performance](operations/performance.md). The API exports a latency histogram per operation and target gauges at `/api/metrics` (bearer token). Prometheus scrape config, alert rules with responders, and a Grafana dashboard are in `monitoring/`.
  - Local verification: metrics, authentication, and operation mapping tests; `promtool check rules` and `promtool test rules` pass for the warning, critical, and no-alert cases.
  - Remaining: deploy with `PERFORMANCE_METRICS_ENABLED=true`, point Prometheus/Alertmanager at production, assign named responders, and review targets after four weeks of data.

- [-] **PERF-002 — Replace global write serialization**
  - Use targeted row locking and transactions after normalization.
  - Acceptance: unrelated customer operations execute concurrently.
  - Implemented: PostgreSQL writes only changed rows, with payload-guarded updates and deletes. Customer checkout, redemption, PIN login, dashboard, and auth throttling lock only their customer scope under a shared global lock, and retry on conflict with buffered responses. Other transactions stay exclusive. Migration 004 allows prepend ordinals; the pre-deploy check requires it.
  - Local verification: 11 PostgreSQL 17 store tests (different customers run concurrently, the same customer serializes, no lost updates, trimming without conflicts); 300-user load test on PostgreSQL in 16 s vs 6 min 15 s before, with zero failures.
  - Remaining: apply migration 004 and verify production latency.
  - 18 November 2026: every transaction still read the whole state, and 66 of 76 request transactions plus all worker transactions still took the global lock exclusively. Measured and planned in `docs/operations/api-optimization-plan.md`; phase 1 (targeted reads under the shared lock) merged in #290 and deployed 18 November. See "API optimization phase 1" at the end of this checklist.

- [-] **PERF-003 — Add pagination and server-side filtering**
  - Cover customers, vouchers, payments, sessions, events, and audit logs.
  - Acceptance: admin pages remain responsive with production-scale datasets.
  - Implemented: `GET /api/admin/records` with search, status filters, and pages of up to 100 for customers, vouchers, payments, sessions, events, security events, and audit logs. The admin UI uses paged tables and a server-side customer picker. The dashboard now returns only totals, and read-only admin views no longer take the global write lock.
  - Local verification: queries over 20,000 customers, 50,000 vouchers, and 30,000 sessions complete within 250 ms. The dashboard payload stays under 50 KB with 6,000 vouchers. Browser checks cover paging, search, filters, the customer picker, the refund journey, and 390 px without overflow.
  - Remaining: production verification with real data volumes.

- [-] **PERF-004 — Optimize and cache static assets**
  - Add compression, immutable asset caching, versioned filenames, and image optimization.
  - Acceptance: repeat visits avoid unnecessary transfers and stale deployments.
  - Implemented: content-revisioned `/static/` URLs rewritten in HTML, CSS, and JS; immutable caching for versioned assets; ETag revalidation for pages; Brotli/gzip; WebP hero images (47 KB desktop and 9 KB mobile instead of a 1.36 MB PNG).
  - Local verification: on Slow 4G at 390 px, repeat-visit transfer fell from 33.8 KB to 2.7 KB on `/login` and from 65.2 KB to 2.7 KB on onboarding; every browser journey passes.
  - Remaining: confirm deployed caching headers and 304 revalidation.

- [-] **PERF-005 — Measure Core Web Vitals on mobile networks**
  - Acceptance: agreed LCP, CLS, and INP targets are monitored in production.
  - Implemented: proposed p75 mobile targets (LCP ≤ 2.5 s, INP ≤ 200 ms, CLS ≤ 0.1). A privacy-preserving `web-vitals` collector reports fixed categories to `/api/telemetry/vitals` (trusted origins only, size- and rate-limited). Histograms, alerts, and dashboard panels are split by app, page, device, and network class.
  - Local verification: injection, validation, origin, rate-limit, and alert-rule tests. Local LCP on Slow 4G was 948 ms for `/login` and 920 ms for onboarding.
  - Remaining: agree the targets, enable collection in production, and record the first production p75 values.

### Observability

- [-] **OBS-001 — Add structured application logging**
  - Include severity, service, event, request ID, and safe identifiers.
  - Acceptance: secrets, PINs, vouchers, and personal data are excluded.
  - Implemented (2026-10-02): `lib/logger.mjs` writes one JSON line per event with `time`, `level`, `service`, `event` and allowlisted fields only; raw exception messages are excluded; string values are redacted for email addresses, phone/account numbers, voucher and recovery codes, bearer tokens, URL credentials and API keys before truncation. Every API request gets a UUID request ID (`x-request-id` header) and one access log with a route template (identifiers become `:id`; no query strings). The API, both frontends, the retention job and the network bridge use it; `LOG_LEVEL` sets the threshold. See [application logging](operations/logging.md).
  - Gap closed: the API's top-level error handler logged raw `Error` messages, and payment and email adapters embed provider error text that can echo phone numbers or email addresses.
  - Local verification: 9 logger tests (allowlist, in-place redaction, UUID preservation across 500 IDs, redact-before-truncate, levels/streams, route templates, request-ID header, query/body/error-message exclusion over HTTP); full suite 273 passes, 0 failures, 11 PostgreSQL skips; 300-user load test with zero failed requests; syntax and whitespace checks passed.
  - Remaining: confirm structured lines and request IDs in Render's API logs after deployment.

- [-] **OBS-002 — Add request correlation IDs**
  - Propagate IDs across API, payment, email, and network adapters.
  - Acceptance: one customer operation can be traced end to end.
  - Implemented (2026-10-02): async request context, persisted operation IDs on payments/router commands/security alerts, restored worker contexts, and authenticated bridge propagation. Third-party providers receive no correlation header.
  - Review verification: concurrent context isolation, durable router-job restoration, API headers/log IDs, privacy tests and the full suite (273 passes, 11 PostgreSQL skips) passed. Raw exception messages are excluded from error fields to prevent PIN/name leakage.
  - Remaining: trace a real payment/email/router operation in Render and verify physical bridge logs.

- [ ] **OBS-003 — Add centralized error tracking**
  - Acceptance: frontend and backend failures are grouped, alerted, and linked to releases.

- [-] **OBS-004 — Add service dashboards and alerts**
  - Monitor API health, database, payments, email, RouterOS, Omada, authentication, and queue backlogs.
  - Acceptance: warning and critical thresholds have named responders.
  - Implemented (2026-10-02): `lib/service-metrics.mjs` wraps the payment, email, RouterOS and Omada adapters to count each call's outcome, records readiness-probe database health, counts login responses by actor and outcome, and refreshes queue backlog, oldest-age, dead-letter and payments-needing-review gauges every 60 seconds from a partial snapshot (payments, provider events, router commands and security alerts only). Omada is probed every fifth sample when live. 20 new alert rules in five groups carry warning/critical severities and responder roles (`platform-on-call`, `payments-owner`, `network-operations`, `security-owner`); Alertmanager routes each role to its own channel with critical repeats hourly and critical-over-warning inhibition. Adds the `ndahi-services` Grafana dashboard and a CI job that validates rules, rule tests, Alertmanager config and dashboard queries with pinned, checksum-verified promtool 3.15.0 and amtool 0.34.1. See [service monitoring](operations/service-monitoring.md).
  - Gap closed: the existing PERF-001 rule tests were documented but never run in CI.
  - Local verification: 5 service-metrics tests (queue statistics, adapter instrumentation preserving private fields and `instanceof`, monitor sampling/failure/Omada cadence, login outcome mapping, metrics endpoint without customer data) plus a CI-only PostgreSQL partial-snapshot test; 10 promtool scenarios in which every new alert fires, plus minimum-volume and no-alert cases, mutation-checked; amtool routing for every role and severity; full suite 278 passes, 0 failures, 12 PostgreSQL skips; 300-user load test with zero failed requests; syntax and whitespace checks passed.
  - Remaining: name a primary and backup for each responder role, deploy Prometheus, Alertmanager and the dashboards against production, create the role webhooks, and send a routing test alert to each role.

- [-] **OBS-005 — Define service-level objectives**
  - Cover portal availability, payment completion, voucher provisioning, and network enforcement.
  - Acceptance: objectives and error budgets are reviewed regularly.
  - Implemented (2026-10-02): five proposed 30-day objectives in [service-level objectives](operations/service-level-objectives.md): availability of the portal, admin and API from external blackbox probes (99.5% per endpoint), API requests without server errors (99.5%), provider-confirmed payments issuing a voucher within 10 minutes of checkout without review (99%), vouchers reaching the router within 2 minutes (99%), and disconnects within 5 minutes (99%). New indicators: checkout-to-voucher time and review failures (counted once per payment), router command delivery time from the latest queuing and dead letters, and API request outcomes excluding probes. `monitoring/prometheus/slo.yml` records error ratios over 5 minutes to 30 days, objectives and remaining budget, with multi-window fast-burn (critical) and slow-burn (warning) alerts routed to each objective's responder, plus budget-exhausted and missing-prober alerts. Adds `monitoring/blackbox/blackbox.yml` with a probe job, the `ndahi-slo` dashboard, `npm run slo:report` for the monthly review, an error-budget policy and a review log.
  - Local verification: 4 tests (fulfillment timing and once-only review failures through a real purchase and retried webhook, delivery timing across requeue/dead-letter/replay, probe-excluding request outcomes, the review report including HTTPS enforcement and no token output); 7 promtool scenarios checking recorded ratios, budgets and every alert, including per-endpoint paging, minimum-volume and no-traffic cases, mutation-checked; blackbox, promtool and amtool checks replayed from the CI job; full suite 282 passes, 0 failures, 12 PostgreSQL skips; 300-user load test with zero failed requests; syntax and whitespace checks passed.
  - Remaining: agree the proposed objectives with the product owner, deploy the prober and SLO rules with 31-day retention, and hold the first monthly review after 30 days of production data; reviews then continue monthly per the documented policy.

### Deployment safety

- [-] **DEP-001 — Introduce a production-like staging environment**
  - Acceptance: migrations, provider sandboxes, and critical flows are tested before production.
  - Prepared (2026-10-05): separate `render.staging.yaml` with isolated service/database names, staging origins, manual deploys, and production configuration validation. Four isolation/CLI/smoke-target regressions pass. [Release runbook](operations/staging-release-runbook.md). Provisioning, DNS, dedicated test credentials/hardware, migration and authenticated sandbox smoke execution remain pending.

- [-] **DEP-002 — Add database migration gates**
  - Acceptance: incompatible application versions cannot deploy before required migrations.
  - Prepared (2026-09-21): read-only `npm run check:database` checks connectivity, required normalized tables, and SELECT access. The Render API Blueprint runs it as a pre-deploy command. Missing tables fail early with their names; no automatic data migration is performed. Full schema-version compatibility and production verification remain pending.
  - PR #6 integration verification: merged main `0ae49d6`, preserving UX-001–005 and deployment checks; all 149 tests, syntax checks, and diff checks passed.
  - Confirmed incident cause: the Render Shell connects to PostgreSQL but reports `customers`, `payments`, `vouchers`, `events`, `audit_logs`, and `app_settings` absent. Its running commit is `b29b289`, so the earlier missing `healthCheck()` method came from the old instance. Prepared a Node-based `npm run migrate:postgres` runner to apply schema migrations and the existing guarded legacy-data conversion without relying on `psql`. All 141 local tests and syntax checks pass. Production migration requires the documented backup/write-pause procedure and remains outstanding.

- [-] **DEP-003 — Add post-deployment smoke tests**
  - Cover health, plans, customer login, admin login entry, CORS, and provider configuration.
  - Implemented (2026-10-02): read-only `npm run check:deployment`, regression coverage and a manual/deployment-status GitHub workflow. Checks include service separation, frontend API configuration and ETag/immutable caching. Remaining: production execution, Render event integration and release rollback verification; authenticated journeys and real provider/hardware tests remain separate.
  - Acceptance: failed smoke tests stop or roll back a release.
  - Deployment-timeout remediation (2026-09-21): readiness now uses a dedicated, bounded PostgreSQL schema/connectivity probe instead of loading or rewriting application state. Both bootstrap and operational health routes return `503` within four seconds on failure. Node is constrained to `22.x`, matching CI, instead of the open-ended `>=20` range that selected Node 26 in the supplied Render log.
  - Confirmed evidence (2026-09-21): Render deployed `9542aa5` on Node 22 but still timed out. A Render Shell probe confirmed database connectivity and missing normalized tables; the Shell was on old commit `b29b289`. Missing schema is the confirmed blocker, not the Node version or physical router.
  - Verification: all 141 local tests, syntax checks, and diff checks pass. Safe database failure codes/hints and a read-only pre-deploy gate are prepared. Production migration, redeployment, and smoke-test automation remain outstanding. See [API deployment readiness](operations/api-deployment-readiness.md).

- [-] **DEP-004 — Add automatic rollback procedures**
  - Acceptance: application rollback and database forward-fix procedures are documented and rehearsed.
  - Prepared (2026-10-05): [release/rollback runbook](operations/staging-release-runbook.md) records prior deploy IDs, artifact retention, disabling auto-deploys, application/schema compatibility and database forward fix. The smoke workflow now selects staging or production explicitly. Automated rollback orchestration and an actual rollback drill remain pending.

- [-] **DEP-005 — Add environment-drift validation**
  - Reconcile Render Blueprint defaults with live environment settings.
  - Acceptance: unexpected `BOOTSTRAP_MODE`, mock adapters, URLs, and missing secrets are detected before deployment.
  - Implemented (2026-10-02): `npm run check:environment -- <service>` runs as the pre-deploy command on all three web services (before `check:database` on the API). It compares the live environment with `render.yaml`: pinned values (including `BOOTSTRAP_MODE`, `*_MODE`, `NODE_ENV`), generated/database values, exact HTTPS origins, Blueprint `domains` for app URLs, admin CORS origins and WebAuthn RP IDs, and the full `lib/config.mjs` production rules. While `BOOTSTRAP_MODE=true`, launch blockers and temporary hosts are warnings; after launch they fail the deploy. Launch therefore requires committing `BOOTSTRAP_MODE: "false"` to `render.yaml`. Output never includes live values. Adds the `yaml` dependency. See [environment drift validation](operations/api-deployment-readiness.md#environment-drift-validation-dep-005).
  - Gap closed: startup validation accepted `https://portal.ndahiconnect.net/` (trailing slash), which would silently break exact-match CORS and passkey origin checks.
  - Local verification: 9 drift tests against the real `render.yaml`; full suite 261 passes, 0 failures, 11 PostgreSQL skips; syntax and whitespace checks passed.
  - Remaining: reconcile dashboard values listed in the runbook, then observe the pre-deploy command pass on Render for all three services.

- [-] **DEP-006 — Document incident response and ownership**
  - Acceptance: payment, security, database, and network incidents have clear escalation paths.
  - Implemented (2026-10-02): [incident response](operations/incident-response.md) defines proposed SEV1–SEV3 severities with acknowledgement and customer-update targets; incident lead, responder and product-owner roles; an escalation path per incident type (payment, security, database, network, API/email/monitoring, portal speed) through the OBS-004 responder roles, product owner and external providers; playbooks with signals, containment, diagnosis and recovery that link the existing runbooks; a customer-status procedure; an emergency-controls table; a post-incident review template; and an external-contacts table. Named people stay in the single OBS-004 roster.
  - Gaps found: administrators could not be deactivated, and recovery codes broke on any pepper rotation. Both are fixed: owner-only `POST /api/admin/users/deactivate` ends the account's sessions at once, refuses self-deactivation and is audited, and admin authentication now rejects inactive accounts; recovery codes moved to Argon2id (see AUTH-004). Still open, with documented workarounds: no checkout-only pause, and no admin screens for the service status or deactivation (console procedures using the audited endpoints). A dashboard-only `BOOTSTRAP_MODE` change is rejected by the DEP-005 pre-deploy check, so stopping the API requires a `render.yaml` commit or suspending the Render service.
  - Local verification: 4 ownership tests now guard the escalation paths in CI: all 31 alerts have a severity and responder, every responder role is routed in Alertmanager and listed in the roster and escalation table, each incident type has a playbook and path, every alert has a documented first action, and every link and section anchor in the operations and security docs and this checklist resolves (mutation-checked). Full suite 286 passes, 0 failures, 12 PostgreSQL skips; syntax and whitespace checks passed.
  - Remaining: name the responders and vendor contacts, agree the severity targets with the product owner, and run a tabletop exercise for each incident type.

## P2 — Accessibility, quality, and design consistency

### Accessibility

- [ ] **A11Y-001 — Complete a WCAG 2.2 AA contrast audit**
  - Include lime text, muted text, borders, disabled controls, focus rings, and status colors.
  - Acceptance: automated and manual contrast results are recorded.

- [-] **A11Y-002 — Verify keyboard-only operation**
  - Cover login, PIN visibility, passkeys, checkout, plan cards, modals, dashboard, and admin tabs.
  - Acceptance: focus order is logical and no keyboard trap exists.
  - Initial review (2026-10-05): Google Antigravity returned a partial source
    review. Codex confirmed focus loss after expired guest recovery closes; the
    [finding and remaining audit](operations/receipt-recovery-accessibility-review.md)
    are recorded. The checkout UI correction is implemented and browser-verified; the full keyboard audit remains open.

- [-] **A11Y-003 — Verify focus management**
  - Cover progressive login fields, modal open/close, errors, success states, and redirects.
  - Acceptance: focus moves to the changed state or relevant heading.
  - Focus correction (2026-10-05): Google Antigravity delivered recovery-aware focus restoration; Codex reviewed it and added actual Chrome checks for normal close/Escape/backdrop, failed saved recovery on desktop/mobile, expired saved recovery, discontinued packages, pending-payment return and Tab/Shift+Tab trapping. The full login/error/redirect focus audit remains pending.

- [ ] **A11Y-004 — Test screen-reader announcements**
  - Cover errors, payment progress, voucher activation, connection state, and dynamic dashboards.
  - Acceptance: VoiceOver or TalkBack testing is documented.

- [ ] **A11Y-005 — Test zoom and responsive reflow**
  - Cover 200% and 400% zoom without clipped content or two-dimensional scrolling.
  - Acceptance: package comparison remains operable at high zoom.

- [ ] **A11Y-006 — Verify touch targets and mobile form behavior**
  - Acceptance: controls meet target-size guidance and correct mobile keyboards appear.

- [ ] **A11Y-007 — Support reduced motion and timing needs**
  - Acceptance: nonessential motion can be reduced and timed states provide recovery.

### Testing

- [-] **TEST-001 — Add browser-driven customer journey tests**
  - Cover voucher/PIN setup, returning login, passkey fallback, forgot PIN, checkout, payment recovery, renewal, switching, and device connection.
  - Acceptance: tests run in CI against desktop and mobile viewports.
  - Delegated coverage (2026-10-05): Copilot delivered a focused status-authorization
    suite; Codex corrected fixture assumptions and verified it in Chrome. It
    covers guest keys, owner/foreign/expired sessions, and paid guest recovery
    through PIN setup to the dashboard at 390px. See the
    [repeatable command](operations/status-authorization-browser-tests.md).
    Extended (2026-10-05): pinned Playwright development dependency and separate CI browser job run status recovery at 1440px/390px, billing at desktop/390px/320px, and all four admin roles at 1440px/390px, with screenshots on failure. [CI instructions](operations/browser-ci-verification.md). Broader returning-login/passkey/forgot-PIN/switching/device journeys remain open.

- [-] **TEST-002 — Add administrator browser tests**
  - Cover authentication, bundle management, voucher generation, suspension, refunds, integrations, and audit logs.
  - Acceptance: critical role restrictions have positive and negative tests.
  - Implemented subset (2026-10-05): Copilot delivered real admin login/UI/API role journeys; Codex corrected selectors, CSRF handling and viewport coverage. Owner/operator/reseller voucher generation succeeds, auditor is denied, and only owner can create an administrator. Denied requests cannot create an account. All roles pass at 1440px and 390px; remaining bundle/suspension/integration/audit/MFA journeys are open. Existing billing suite covers customer/admin refund approval and completion.

- [-] **TEST-003 — Add provider sandbox contract tests**
  - Acceptance: MeSomb, Flutterwave, and Resend request/response assumptions are tested regularly.
  - Prepared (2026-10-05): Claude Code delivered an offline/sandbox runner for the actual adapters; Codex reviewed network guards, bounded transports, secret-safe summaries and concurrent fetch cleanup and added 11 regression tests. Offline fixtures run in CI; a manual workflow uses dedicated `CONTRACT_*` test credentials and pre-existing synthetic transactions/emails. [Verification instructions](operations/provider-contract-verification.md). Actual provider sandbox execution, charge/refund and webhook delivery evidence remain pending.
  - Follow-up prepared (2026-10-05): Claude's request/response fixtures, SDK signing, refund/webhook and Resend retry contracts are integrated with a local sandbox exercise tool. All 25 new offline checks pass. Codex added explicit provider/write selection, request/body bounds, endpoint/recipient guards, private redacted recordings and shared fetch serialization. Fixtures remain synthetic. Actual sandbox charges/collections/email sends, refund creation and webhook delivery evidence remain pending; the Flutterwave v3 header scheme needs confirmation against a test-account delivery.

- [ ] **TEST-004 — Add automated accessibility testing**
  - Acceptance: severe accessibility violations fail CI while manual verification remains documented.

- [ ] **TEST-005 — Add visual regression testing**
  - Cover customer and administrator critical screens at representative viewports.
  - Acceptance: intentional visual updates require reviewed baselines.

- [ ] **TEST-006 — Add failure and chaos scenarios**
  - Cover delayed webhooks, provider outages, database disconnects, email failures, RouterOS failures, process restarts, and duplicate requests.
  - Acceptance: customer data and payment state remain consistent.

- [ ] **TEST-007 — Add sustained and larger-scale load tests**
  - Move beyond the current 300-user burst test.
  - Acceptance: soak tests demonstrate stable latency, memory use, and database behavior.

### Design consistency

- [ ] **DES-001 — Create documented design tokens**
  - Cover color, typography, spacing, radius, elevation, breakpoints, and interaction states.
  - Acceptance: customer and admin styles consume shared documented values where appropriate.

- [ ] **DES-002 — Build reusable interface components**
  - Standardize buttons, fields, alerts, cards, tables, tabs, modals, and status badges.
  - Acceptance: equivalent components have consistent states and accessibility behavior.

- [ ] **DES-003 — Review responsive package presentation**
  - Acceptance: package discovery and comparison work without hidden affordances across supported screens.

- [ ] **DES-004 — Improve loading, success, warning, and empty states**
  - Acceptance: every asynchronous customer and admin operation has a consistent state model.
  - Partial implementation (2026-10-13): shared pending controls prevent duplicate submissions
    and restore labels after failures across customer/admin sign-in, PIN recovery, MFA,
    dashboard and admin actions. Network activation stays disabled after success;
    record searches clear stale results, lock pagination and offer retry; saved-checkout
    errors appear on the visible surface. Thirteen isolated browser scenarios cover these
    regressions through `npm run check:pending`. The broader state-design review remains open.

## P2 — WISP operations and administration

### Multi-site WISP capabilities

- [-] **WISP-001 — Replace remaining student-zone runtime terminology**
  - Implemented: Updated internal zone defaults from `student-zone-1` to `ndahi-wisp-main` in `lib/api/state.mjs`. Enabled dynamic zone ID reporting on `/api/status` derived from active state (`s.zone?.id || "ndahi-wisp-main"`). Extended `POST /api/admin/zone` configuration endpoint in `lib/api/network.mjs` to validate and update zone `id`, auditing `zoneId`.
  - Tested: Independent review passes default/stored zone reporting, valid administrator updates, rejection of invalid IDs without changing zone state, adapters and admin record queries. Existing saved IDs remain unchanged until an explicit administrator update; no automatic identity migration.
  - Deployed: No. Separate reviewed draft on `feat/wisp-runtime-terminology-001`; not part of the deployed Home release.
  - Physical verification: Not performed. Zone IDs are metadata; this change does not configure radio coverage, SSIDs or multi-site isolation. Fixed coverage descriptions still require a separate verified update.
  - Acceptance: public, administrative, and operational runtime language consistently reflects a managed public Wi-Fi WISP.

- [ ] **WISP-002 — Support multiple sites and coverage zones**
  - Acceptance: customers, vouchers, routers, access points, bundles, and reports can be scoped by site.

- [ ] **WISP-003 — Support multiple routers, SSIDs, and access points**
  - Acceptance: device inventory and health are visible per network component.

- [ ] **WISP-004 — Add outage and maintenance management**
  - Acceptance: operators can publish scoped notices with start time, updates, and resolution.

- [ ] **WISP-005 — Add bandwidth and fair-use policy profiles**
  - Acceptance: package limits map predictably to RouterOS enforcement and customer-facing descriptions.

- [ ] **WISP-006 — Add network capacity and coverage reporting**
  - Acceptance: operators can identify congestion, weak coverage, and overloaded access points.

- [ ] **WISP-007 — Conduct physical network resilience testing**
  - Test UPS, surge protection, grounding, uplink failure, walls, roofing, interference, and weather exposure.
  - Acceptance: findings and remediation are documented per site.

### Administrator workflows

- [ ] **ADMIN-001 — Add approval workflows for sensitive operations**
  - Cover refunds, large voucher batches, privilege changes, and destructive actions.
  - Acceptance: configurable two-person approval exists where required.

- [ ] **ADMIN-002 — Refine role permissions**
  - Define owner, operator, reseller, support, finance, and read-only capabilities.
  - Acceptance: every endpoint has explicit permission tests.

- [ ] **ADMIN-003 — Add pagination, search, filters, and saved views**
  - Cover customers, vouchers, payments, devices, events, and audit records.
  - Acceptance: operators can find production records quickly without loading the full dataset.

- [ ] **ADMIN-004 — Add safe bulk operations**
  - Acceptance: previews, validation, partial-failure reporting, confirmation, and audit trails exist.

- [ ] **ADMIN-005 — Improve audit-log investigation tools**
  - Acceptance: logs can be filtered by actor, customer, action, date, IP, and correlation ID.

- [-] **ADMIN-007 — Repair live Wi-Fi session reporting and obsolete disconnect recovery**
  - Implemented: shared router-derived live count/list, stale-read states, coalesced device refresh, scoped disconnection, API/UI replay rejection for obsolete jobs and audited resolution without deleting attempt history. Live reconciliation no longer generates unscoped UUID disconnects.
  - Verification: API/queue/records and browser regressions; physical-router pilot remains pending. [Admin operation notes](operations/admin-app.md).
- [-] **ADMIN-008 — Installable admin app and persistent navigation**
  - Implemented: distinct admin manifest/icons, browser installation/manual Apple instructions, offline retry without record caching, responsive Home/Devices/Vouchers/Payments/More navigation, and shared release checks that defer updates during unfinished work.
  - Verification: role/navigation, narrow-screen, install/offline and update-deferral browser journeys. Physical-device installation checks remain pending.

- [ ] **ADMIN-006 — Add operational reports and exports**
  - Cover revenue, active customers, voucher inventory, failed payments, network usage, reseller activity, and refunds.
  - Acceptance: exports respect role permissions and privacy rules.

## P3 — Growth, support, and governance

### Localization

- [ ] **I18N-001 — Complete French localization**
  - Cover customer UI, admin UI, validation, payment states, emails, dates, currency, and support content.
  - Acceptance: language switching persists across sessions.

- [ ] **I18N-002 — Introduce a maintainable translation system**
  - Acceptance: user-facing copy is not duplicated across templates and scripts.

### Privacy and compliance

- [ ] **PRIV-001 — Publish privacy and service terms**
  - Cover personal data, network metadata, payments, vouchers, acceptable use, refunds, and service limitations.
  - Acceptance: legal review for applicable Cameroon requirements is complete.

- [ ] **PRIV-002 — Add customer data export and deletion workflows**
  - Acceptance: identity verification, retention exceptions, audit history, and completion records are defined.

- [ ] **PRIV-003 — Minimize personal data collection and exposure**
  - Acceptance: every stored field has a documented purpose and retention period.

- [ ] **PRIV-004 — Document breach-response procedures**
  - Acceptance: detection, containment, notification, evidence preservation, and post-incident review are assigned.

### Customer support

- [ ] **SUP-001 — Add in-product help and support contacts**
  - Acceptance: customers can reach support from login, payment, voucher, and dashboard screens.

- [ ] **SUP-002 — Add payment troubleshooting guidance**
  - Cover pending prompts, rejected payments, duplicate concerns, provider downtime, and refunds.
  - Acceptance: guidance links to the relevant recovery action.

- [ ] **SUP-003 — Add voucher recovery and ownership procedures**
  - Cover lost codes, incorrect phone linkage, resale disputes, expired codes, and transfers.
  - Acceptance: support actions are identity-verified and audited.

- [ ] **SUP-004 — Add customer-facing outage information**
  - Acceptance: affected customers see current status and estimated restoration information.

- [ ] **SUP-005 — Build administrator support tooling**
  - Acceptance: support staff can diagnose account, payment, voucher, device, and provisioning state without unrestricted access.

### Product analytics

- [ ] **AN-001 — Define privacy-conscious product events**
  - Cover package views, checkout starts, payment results, voucher claims, renewals, switches, connection failures, and support-triggering errors.
  - Acceptance: events exclude PINs, voucher codes, secrets, and unnecessary personal data.

- [ ] **AN-002 — Build conversion and reliability funnels**
  - Acceptance: operators can identify where acquisition, payment, activation, and reconnection fail.

- [ ] **AN-003 — Measure retention and plan health**
  - Track renewal, switching, exhaustion, inactivity, churn, and package utilization.
  - Acceptance: metrics have documented definitions and owners.

### Documentation

- [ ] **DOC-001 — Align authentication documentation with voucher-first login**
  - Acceptance: README, operator guidance, support content, and diagrams match implemented behavior.

- [-] **DOC-002 — Remove stale campus/student terminology**
  - Implemented: Scrubbed legacy student/campus references across `docs/project-report.md`, `docs/render-deployment.md`, `docs/operations/performance.md`, and test suites (`test/adapters.test.mjs`, `test/load-300.mjs`, `test/admin-records.test.mjs`, `test/integration.test.mjs`).
  - Tested: Reviewed the changed documentation and fixture names; focused automated tests pass. This is not a claim that every repository asset was audited. Dated historical documents remain historical evidence.
  - Deployed: No. Separate reviewed draft on `feat/wisp-runtime-terminology-001`.
  - Physical verification: Not applicable to text changes. Broader runtime coverage descriptions and documentation alignment remain pending.
  - Acceptance: runtime status, RouterOS notes, deployment docs, reports, and public copy use approved WISP terminology.

- [ ] **DOC-003 — Document business rules**
  - Cover voucher ownership, activation, expiry, stacking, renewal cooldown, switching, devices, refunds, and reseller inventory.
  - Acceptance: each rule has an owner and corresponding automated tests.

- [ ] **DOC-004 — Document APIs and external integrations**
  - Acceptance: endpoint contracts, authentication, idempotency, webhook signatures, and failure behavior are versioned.

- [ ] **DOC-005 — Maintain operational runbooks**
  - Cover deployment, rollback, migrations, backups, restore, payment incidents, email incidents, and network incidents.
  - Acceptance: each runbook has been exercised and dated.

## Existing verified foundations

These are already implemented and should remain protected by regression tests.

- [x] **BASE-001 — Separate customer, administrator, and API services**
- [x] **BASE-002 — Use distinct hashed customer and administrator sessions**
- [x] **BASE-003 — Hash customer PINs with Argon2id**
- [x] **BASE-004 — Support voucher-first account setup and returning login**
- [x] **BASE-005 — Provide single-use email PIN recovery**
- [x] **BASE-006 — Support passkeys and authenticator verification**
- [x] **BASE-007 — Sanitize customer-facing WebAuthn errors**
- [x] **BASE-008 — Preserve and roll authenticated plan-management sessions**
- [x] **BASE-009 — Verify provider-backed payments before voucher issuance**
- [x] **BASE-010 — Sign and validate payment webhooks**
- [x] **BASE-011 — Enforce voucher quota, expiry, and device limits**
- [x] **BASE-012 — Maintain administrator roles, MFA, CSRF checks, and audit events**
- [x] **BASE-013 — Validate production configuration at startup**
- [x] **BASE-014 — Run automated integration, separation, security, and 300-user tests**

## Progress summary

Update these totals whenever tasks are completed.

Recounted from the task list on 2026-10-05. Delivery totals are unchanged.
DEP-001/004 and TEST-002/003 are now in progress; A11Y-002/003 and TEST-001 remain in progress.

- P0 pending: 2 (blocked: SEC-009 and DATA-005)
- P1 pending: 18 (15 implemented awaiting production verification, 2 prepared/in progress, 1 not started)
- P2 pending: 31
- P3 pending: 19
- Verified foundations complete: 14
- Recommendation tasks complete: 36

Recorded task checkboxes on 2026-11-03: 71 marked complete, 47 in progress, 2 blocked and 46 not started. These are recorded statuses, not a new production or physical acceptance audit.

## Implementation tracker

| Task | Status | Verification | Remaining work |
| --- | --- | --- | --- |
| ARCH-001 | Implemented; production verification pending | 224 tests, syntax checks, and 300-user activation/redemption load test passed on 2026-09-27 | Deploy reviewed change and verify readiness, customer/admin flows, and network setup status/preview |
| ARCH-002 | Implemented; production verification pending | Domain unit tests without a server or database passed on 2026-09-28 | Production smoke test; migrate remaining inline handlers as they change |
| PERF-001 | Implemented; production verification pending | Metrics tests and promtool rule tests passed on 2026-09-28 | Enable metrics, connect Prometheus/Alertmanager, name responders, review targets |
| PERF-002 | Implemented; production verification pending | PostgreSQL 17 store tests and PostgreSQL load test (16 s vs 6 min 15 s) passed on 2026-09-28 | Apply migration 004 and verify production latency |
| PERF-003 | Implemented; production verification pending | 50,000-voucher query tests and admin browser checks passed on 2026-09-28 | Verify with production data volumes |
| PERF-004 | Implemented; production verification pending | Caching/compression tests and Slow 4G measurements passed on 2026-09-28 | Confirm deployed caching headers |
| PERF-005 | Implemented; production verification pending | Telemetry and alert tests passed on 2026-09-28 | Agree targets, enable collection, record first production p75 |
| DEP-002 | Implemented; production verification pending | Read-only database gate and 141 tests passed on 2026-09-21 | Apply migrations through the backup/write-pause procedure; observe the gate on Render |
| DEP-003 | Implemented; production verification pending | 252 tests passed; live run passed with bootstrap opt-in on 2026-10-02 | Strict run after launch; confirm Render deployment-status events; rehearse rollback on failure |
| DEP-003 recovery (2026-10-21) | Implemented; release verification in progress | Full CI gains a manual recovery trigger; smoke recognizes actual Render production environments. actionlint 1.7.12, five deployment regressions, repository syntax and diff checks pass | Run full CI on main, record deployed revisions/IDs and strict smoke results; physical acceptance and rollback drill remain separate |
| DEP-003 historical scan (2026-10-21) | Implemented; main CI verification in progress | The first manual main CI run exposed the public RFC 6238 SHA-1 vector in one historical TOTP test. A single commit/file/rule/line fingerprint is documented in `.gitleaksignore`; Gitleaks 8.24.3 full-history scan passes with zero findings | Run main CI before recording deployment; physical acceptance and rollback drill remain separate |
| DEP-005 | Implemented; production verification pending | 9 drift tests and 261-test suite passed on 2026-10-02 | Reconcile dashboard values; observe pre-deploy checks pass on all three services |
| OBS-001 | Implemented; production verification pending | 9 logger tests, 273-test suite and 300-user load test passed on 2026-10-02 | Confirm structured logs and request IDs in Render after deployment |
| OBS-002 | Implemented; production verification pending | Correlation tests, 273-test suite and 300-user load test passed on 2026-10-02 | Trace a real purchase through Render and bridge logs |
| OBS-004 | Implemented; named responders and production deployment pending | 5 metrics tests, 10 promtool scenarios, amtool routing and 278-test suite passed on 2026-10-02 | Name role owners, deploy Prometheus/Alertmanager/Grafana, send routing test alerts |
| OBS-005 | Proposed objectives implemented; agreement and first review pending | 4 SLI/report tests, 7 promtool scenarios and 282-test suite passed on 2026-10-02 | Agree objectives, deploy prober and SLO rules (31-day retention), hold monthly reviews |
| DEP-006 | Documented; named owners, agreement and exercise pending | 4 ownership/link tests, 5 deactivation and recovery-code tests, 291-test suite passed on 2026-10-02 | Fill roster and vendor contacts, agree severities, run a tabletop exercise per incident type |

Pending totals above include these tasks until production verification is recorded.

Review verification (2026-10-02): fixed missing failure logs on router dead-letter
transitions and incomplete SLO data being reported as met. Added regressions for
both. The reviewed snapshot passes 293 local tests, with 12 PostgreSQL-dependent
skips, syntax and whitespace checks, and the 300-user memory load test with zero
failures. Monitoring configuration/rule validation is also enforced by the new CI
job; production installation, named responders and incident exercises remain pending.

## Portal follow-ups (2026-10-18)

- [-] **PORTAL-001 — Personal welcome, display name and public FAQs**
  - Implemented: personalized Home, Account name editor, public `/help`, contextual tips, support contacts and existing service notes. Historical receipt names are unchanged.
  - Verification: owner/CSRF/history tests and responsive public-help/name browser journeys; rollout verification pending.
- [-] **PORTAL-002 — Visible payment deadlines and support escalation**
  - Implemented: server deadline snapshots/time, countdowns, automatic visible-history refresh, owner-scoped expiry on dashboard reads and bulk worker expiry before provider IO. Overdue refunds retain their provider state and show support attention.
  - Verification: expiry, slow-provider, ownership and browser countdown regressions; production billing-worker and provider checks pending.

- [-] **PORTAL-003 — Account recovery without email and in-app PIN change**
  - Implemented: single-use Argon2id hashed account backup codes, in-app PIN change with credential proof/passkey, `/forgot-pin` backup-code and support recovery journeys, constant-time verification against timing attacks, owner recovery approval with audited identity check, security notices in dashboard, and alerting previous email on email replacement.
  - Verification: 7 automated regressions covering code generation, Argon2id storage, in-app PIN update, backup-code PIN recovery, owner identity verification & support token issuance, rate limits, and previous-email alerting.
- [-] **BILL-005 — Support payment recheck beyond cutoff and missing settlement reconciliation**
  - Implemented: audited admin provider payment verification past the 24-hour cutoff (`POST /api/admin/payments/verify`), 1-minute rate-limiting with busy outcome, admin dashboard payment records "Check provider" action, and reconciliation reporting of expired/cancelled orders found paid as `settlement_missing`.
  - Verification: regressions covering cutoff bypass, throttling, settlement activation, audit events, and reconciler issue classification.

- [-] **PORTAL-004 — Announced device names, main-device control and assisted Wi-Fi pairing**
  - Implemented: the device's own DHCP name is matched to its actual MAC/IP; verified main-browser controls (PR #48) protect approval and main-device replacement. Initial assisted pairing was delivered in PR #49. The revised main-issued approval codes and mandatory additional-device policy are tracked in PORTAL-006 below. Approval does not create an account session on the guest.
  - Safety and recovery: fresh router mappings/readings, remaining data, bundle status and slot reservations are checked; the worker rechecks approval and the live router enforces its device profile and quota. Expired requests cannot replay; lost responses recover without duplicate requests/logins. Pairing traffic has a separate rate budget. Explicit owner enablement is disabled by default and tied to the verified saved router revision.
  - Verification (2026-10-20): 531 automated tests passed, with 12 PostgreSQL-dependent tests skipped; syntax checks and the full customer/admin browser suite passed. Pairing API/router regressions cover CSRF, main replacement/PIN reset, stale host mappings, competing last-slot approvals, finite leases and expiry. Two independent Chromium browsers verify approval, decline, expiry, lost-response/reload recovery with storage blocked, escaped hostnames and 320px layouts.
  - Deployment check (2026-10-20): PR #49 is merged, the live portal serves `/pair`, and the live API reports pairing disabled. Remaining: install regenerated router pages, verify pre-login API access, and run the physical Note 8/iPad Air 2/router pilot before enabling assisted connections. No production setting or physical router was changed by local validation. Runbook: [assisted Wi-Fi pairing](operations/assisted-wifi-pairing.md).

- [-] **PORTAL-005 — Usable authenticator setup with optional sign-in and device linking**
  - Implemented: server-generated QR, manual setup/copy instructions, confirmation before activation, cancellation/restart, ten-minute browser-session binding, bounded confirmation attempts and setup starts, and prevention of stale pending keys replacing an enabled authenticator.
  - Product policy confirmed by the user: authenticator sign-in remains an alternative to PIN/passkey. Main-device selection/replacement and assisted Wi-Fi approval do not require an authenticator code; existing checks for main-device removal and sensitive account changes remain.
  - Verification (2026-10-20): all 550 API/unit tests passed in CI, including PostgreSQL, with both 300-customer load checks. The full customer/admin browser suite passed locally; the coverage fixture now waits for response interception to finish before closing, correcting a shutdown race found in CI. Independent RFC 6238 vectors and isolated API tests exercise enrollment, PIN/authenticator sign-in, CSRF, session/customer isolation, expiry, cancellation, attempt limits and optional device linking. Chromium independently decodes the rendered QR and checks copying, invalid-code retry, expiry, cancellation, enrollment and recovery-code sign-in at 320px. The security journeys are now part of the standard browser suite.
  - PR #50 is merged. Remaining: verify the deployed API/portal changes and scan with a real authenticator app using a test account. No live account or router was changed. Runbook: [customer authenticator](operations/customer-authenticator.md).

- [-] **PORTAL-006 — Main-issued codes, first-device choice and enforced additional-device approval**
  - Implemented: the first confirmed owner connection gets a Yes/skip main-device prompt; additional voucher/number entries open a restricted access request. The main browser issues a single-use, five-minute code for that exact request, and the requesting device redeems it before a bounded router connection is queued. Missing-main setup, fresh PIN/passkey recovery, browserless-device approval and remembered approved reconnects are included. Authenticator verification remains optional for linking.
  - Enforcement: private router credentials and dedicated approval profiles preserve shared voucher quotas/device limits while blocking direct public-voucher login. Legacy simulated connection endpoints and public credential retrieval cannot bypass the policy. Pausing approvals does not restore public credentials; disconnect revokes grants and unused codes. First-enable migration retains currently observed connections without selecting a main browser.
  - Offline removal: Saved device approvals includes a verified Forget device action even without an active bundle. It revokes grants/unused codes, cancels unclaimed reconnects and queues scoped current-bundle router session/cookie cleanup. In-flight connections must finish first; reapproval waits for confirmation, slots remain occupied until confirmed, and failed cleanup is visible for support replay. Forgetting the main device removes controller access too. Local API/router regressions cover authentication, isolation, cancellation, retries, revision changes and scoped cookie cleanup; the 320px browser journey covers expired bundles and owner verification.
  - Final verification (2026-10-20, implementation `6e7ca4f`, [PR #51](https://github.com/ImaJin14/Ndahi-Connect/pull/51)): all 589 API/unit tests passed in CI, including PostgreSQL, with no skips. Both 300-customer memory/PostgreSQL load checks passed with zero failed requests or detected persistence races. Syntax/whitespace, desktop/mobile browser journeys, monitoring rules, CodeQL, GitGuardian and secret scanning passed. Regressions cover first-connection races, wrong/expired/cancelled codes, main transfer, pepper rotation, revocation, private-profile provisioning/reconciliation, legacy bypasses, initial provisioning waits and offline removal. All ten [independent review regressions](operations/approval-inbox-review.md) pass; the integrated test file exactly matches review commit `1db3c8c`, including the customer/admin failed-commit cases. Browsers verify main-to-guest code transfer, restricted sign-in, Yes/skip, offline removal after expiry and 320px layouts.
  - Live check (2026-10-20): PR #51 is merged and the portal serves its revisioned login code. The initial public pairing check returned `enabled=false` and `approvalRequired=false`, explaining the reported legacy PIN flow. A later check during the investigation returned both flags true: activation changed outside this task. Read-only production smoke checks passed API/PostgreSQL readiness, both frontends/configuration/cache and authentication/CORS gates. The physical captive page was not reachable from this PC's network; an on-site retest was requested. This task did not change any live account, router or setting.
  - Follow-up implemented: missing captive MAC/IP hints keep additional devices on the restricted request screen and offer Wi-Fi sign-in instead of exposing the PIN form. Explicit account sign-in opens Account without an automatic Wi-Fi attempt, including passkey/authenticator paths. Admin status distinguishes never-enabled approval from an enforced policy with new requests paused. Local verification: 58 focused API/compatibility cases, syntax checks and 320px real-API browser journeys passed; the complete local suite passed 579 tests with 12 PostgreSQL cases reserved for CI. Browser cases cover onboarding-to-login hints with storage blocked, no-hint requests, explicit owner settings and all three admin activation states.
  - Release verification (2026-10-20, [PR #52](https://github.com/ImaJin14/Ndahi-Connect/pull/52), merge `4077543`): merged and deployed after explicit user approval. All 591 tests, PostgreSQL/load, desktop/mobile browser and security checks passed. Render reports successful customer/admin/API deployments `7195760201` / `7195760169` / `7195760147` at that commit. Public portal/admin asset hashes exactly match the tested build; read-only readiness/catalogue/frontend/cache/authentication/CORS smoke checks passed, and both pairing policy flags remain true. Chromium checked the served 320px login page with locally intercepted additional-device responses: PIN stays hidden with and without device hints, missing hints offer Wi-Fi sign-in, and account settings are an explicit choice. All production POSTs were intercepted or blocked; no customer login or router connection was exercised.
  - Physical retest: the user's iOS captive screenshot reaches the restricted gate but lacks MAC/IP identity, so no request can be submitted. The user also reports inability to reconnect after a MikroTik/AP restart and an unnamed-device label. The installed router landing files remain uninspected/unreplaced; preparing their ZIP on both PCs did not install it. The physical flow is **not complete**.
  - Reboot/retry follow-up ([PR #54](https://github.com/ImaJin14/Ndahi-Connect/pull/54)): an active, read-only Codex review on imajin PC confirmed lost hints on storage-blocked pairing navigation/retry, hidden permanent read failures, stale success from completed reconnect keys and lost display names. Implemented URL-hint retention, bounded fresh-key reconnect with live authorization, honest `ROUTER_READ_FAILED`, and sanitized same-MAC/router saved-name fallback marked **Last reported name**. Four regressions failed before implementation; the focused 48-case API suite, complete local suite (583 passed, 12 PostgreSQL cases reserved for CI), and extended pairing/notification browser journeys pass. The new persistence case constructs a fresh server/store, drops router sessions, changes IP/host/session IDs, omits browser cookies and reconnects the approved MAC while preserving main selection; an unknown MAC with the same hostname remains pending. Independent fix review also caught a manual/browserless-device lost-response retry, now fixed and exercised in Chromium. These are pre-release results; CI/deployment evidence is recorded in the linked PR.
  - Coordinated signup follow-up: reviewed and integrated imajin PC's `93a4ea6` through Git, preserving its older drafts. Paid signup, checkout recovery and PIN setup now carry validated MAC/IP candidates in same-origin navigation when storage is denied. No account credentials enter those URLs; API/router verification still authorizes access. The new real-API browser journey passes signup/payment/PIN reload/main selection, independent secondary approval without an account session, reconnecting both approved devices after synthetic router-session loss, and rejection of an unknown third device at the shared two-device limit. Local syntax and the complete affected HotSpot/device-management/pairing/signup browser suite pass. CI at `815c97b` passed all 595 tests including PostgreSQL, load/browser/security checks; final CI for the integrated signup change is tracked separately in PR #54. Runbook: [signup and connection verification](operations/signup-connection-verification.md).
  - Review hold (2026-10-20): the user explicitly requested **keep PR #54 open for review**. It remains unmerged and undeployed; no rollout is authorized by the earlier PR #52 approval. Inspection of the installed pages was completed on 2026-10-21 as recorded below; replacement and physical restart verification remain outstanding. After approval, install the validated pages only in the verified effective directory and physically verify request → main code → connection and approved reconnect after separate router/AP restarts, including the Note 8/iPad Air 2 pilot. Automated/synthetic results do not establish physical success. Runbook: [main-device Wi-Fi approval](operations/assisted-wifi-pairing.md).
  - Live router inspection (2026-10-21): used the wired peer PC's existing authenticated WinBox session. Confirmed `ndahi-hotspot` → `ndahi-profile`, HTML Directory `hotspot`, empty override. Read all three installed landing pages: normal redirects go to `/login`, error redirects to `/hotspot?router-error=1`; every path omits MAC/IP candidates. This confirms the missing-identity handoff defect on the actual router. Preserved original copies reconstructed from the earlier Git template, with all three MD5 values matching the router's read-only output, in `Downloads/ndahi-hotspot-backup` on both PCs. Prepared a scoped replacement/rollback review package. No router file, network setting or account was changed; scripts are unexecuted, PR #54 remains held open, and actual browsing/reboot success remains unverified. Evidence and checksums: [live captive inspection](operations/router-captive-inspection.md).

- [-] **PORTAL-007 — Shared notification bell and management for portal/admin**
  - Implemented: unread badges, Unread/Action required/All/Archived views, category filters, read-all/read/archive/restore and durable per-user preferences across sessions. Domain state updates notification versions; read does not resolve actions, and pending actions cannot be archived. Alerts are scoped by customer/staff role and repeated router failures/recovery are grouped.
  - Delivery: opt-in generic activity push on each app's service worker, validated subscriptions, leases/deduplication/backoff and expired-endpoint cleanup; customer settings also control security email and existing data-usage push. The inbox works without push permission/configuration and exposes no approval codes or credentials.
  - Verification: included in the successful 589-test CI suite and desktop/mobile browser checks above. Coverage includes API isolation/CSRF/role and delivery, both bells, saved preferences, keyboard focus, Escape after saving, dialog scrolling and 320px layouts. Independent regressions verify customer/admin failed-commit responses, archive suppression and current staff/subscription authority at push delivery. Actual browser push/email delivery remains a rollout check. Runbook: [notifications](operations/notifications.md).

- [-] **PORTAL-008 — Finish approved-device captive Wi-Fi sign-in ([#63](https://github.com/ImaJin14/Ndahi-Connect/issues/63))**
  - Implemented: one native RouterOS success handoff after recent, still-authorized current-device confirmation; a fixed public destination, secret cleanup, Done/native-close instructions and a public fallback without account sign-in or reload loops. Historical Connected results, session loss, revoked grants, router/address changes, pending disconnects and unavailable bundles cannot initiate completion.
  - Verification: nine new API/URL regressions; 15 focused 320px browser scenarios including keyboard Done when the window stays open; real-API approval, paid signup and approved guest reconnect after simulated router-session loss. Complete local suite: 592 passed, zero failed, with 12 PostgreSQL cases reserved for CI. Full syntax checks and the complete browser suite passed. Initial CI found an existing restart-fixture race: old background workers could keep writing its temporary JSON file after HTTP close. The fixture now disables queue/webhook workers so it tests serialized restart persistence; final CI results are recorded in the PR.
  - Release: application PR for review only; no merge, deployment, account or router changes performed for this issue. Physical iPhone/iPad/Android/laptop dismissal, actual browsing, Wi-Fi retention, effective `alogin.html`, advertised CAPPORT status and real OS probes remain unverified. Follow [captive completion acceptance](operations/captive-completion.md) before declaring the live issue resolved. Earlier PR #53/#54 review-hold notes are historical: GitHub now reports both merged, and this work starts from main `5fa04c0`; their live rollout is not inferred here.

- [-] **PORTAL-009 — Truthful current-device connection and session-only disconnect ([#57](https://github.com/ImaJin14/Ndahi-Connect/issues/57))**
  - Implemented: a current-device Home card with fresh exact-session confirmation, Connecting/Connected/Disconnecting/Disconnected/unknown/stale/failure, last-checked time and refresh/re-identification. Verified associations are scoped to a dashboard session; owner connections bind only after router confirmation, including with browser storage denied. Missing hints, other account sessions and saved grants alone never indicate Connected.
  - Disconnect explicitly ends an exact session while retaining approval and main designation; Forget remains a distinct owner-verified revocation. Pending operations retain their slot, block conflicting reconnects and cancel queued reconnects. An in-flight connection must finish first. Main disconnect verification, legacy revocation behavior and concurrent Forget remain protected.
  - Verification: full local suite 603 passed, zero failed, 12 PostgreSQL cases reserved for CI; 41 focused current-device/approval/reliability cases and all browser journeys pass, including the new real-API 320px storage-denied/lost-response card journey. CI is recorded in the review PR. Physical phone/router checks, actual browsing, disconnect/reconnect after router/AP restart and deployment remain pending. Runbook: [current-device connection](operations/current-device-connection.md). This issue's PR is stacked after #64; review/merge the parent first.
  - Return-to-portal regression ([#74](https://github.com/ImaJin14/Ndahi-Connect/issues/74), 2026-10-21): renew expired browser associations through a fresh router identification on load, foreground return, page-cache return and polling. Failed identification retains only an unverified retry candidate; saved candidates cannot cross router revisions and delayed replies cannot replace a newer association. Overlapping client reads share one request and automatic identification retries wait at least 30 seconds. No login, approval or device-slot change is triggered by renewal.
  - #74 verification: 14 focused API cases pass, including expiry, session/coverage isolation, router replacement, retry without URL hints, delayed replies and existing disconnect protections. Complete local API/unit suite: 698 tests, 685 passed, zero failed, 13 PostgreSQL-dependent skips reserved for CI. The 320px real-API browser journey passes background return after 15 minutes, simultaneous foreground/page-cache events, visible-page expiry, router outage/backoff/recovery, no-hint reload and lost-response disconnect with storage blocked. Foreground/page-cache events are simulated; deployment and physical iPhone/browser-cache acceptance remain pending under [#73](https://github.com/ImaJin14/Ndahi-Connect/issues/73).

- [-] **PORTAL-010 — Discoverable authenticator management and protected replacement ([#60](https://github.com/ImaJin14/Ndahi-Connect/issues/60))**
  - Implemented: enrolled accounts expose Manage authenticator, verification, replacement and lost-access paths. Replacement needs fresh PIN/passkey plus the current factor, an unused recovery code or an owner-issued verified support permit. The old app stays active until new-code confirmation. Cancellation/expiry preserve it; pending setup resumes after reload and lost replies recover the same intent. Recovery-code generation cannot bypass factor verification.
  - Verification: 11 API regressions and blocked-storage 320px browser journeys pass. The complete local suite passes 614 tests with 12 PostgreSQL cases reserved for CI; the full customer/admin browser suite passes. Rollback, replay/session isolation, private-field projections, support authorization and optional PIN sign-in are covered.
  - Deployment and physical Google Authenticator setup/replacement/recovery remain pending. Runbook: [customer authenticator](operations/customer-authenticator.md).

- [-] **PORTAL-011 — Shared notification delivery lifecycle ([#62](https://github.com/ImaJin14/Ndahi-Connect/issues/62))**
  - Implemented: activity and usage delivery share durable per-recipient/version/subscription leases, bounded backoff and exact subscription-key checks. Partial failures retry only failed devices. Claims recheck authority/consent and cancel stale usage events; removed subscriptions and staff cannot receive new sends. Legacy sent records survive upgrade. Read/archive remain independent of business actions, and push navigation never grants access.
  - Verification: concurrency, restart/lease expiry, rollback, partial retry, role/consent/subscription races, old-event cancellation, lost provider responses and service-worker navigation have focused regressions. The 320px real-API browser journey covers explicit permission, denied/unsupported push and synthetic subscribe/unsubscribe.
  - Deployment and real provider/phone push acceptance remain pending. Coordinated worker rollout and duplicate-delivery limits are documented in [notifications](operations/notifications.md).

- [-] **PORTAL-012 — Filterable notification centres with reachable history ([#55](https://github.com/ImaJin14/Ndahi-Connect/issues/55))**
  - Implemented: shared readable, role-aware category names, inclusive UTC dates, all/unread/action/archived views and bounded keyset history pages. Filters apply before pagination; older matching records remain accessible beyond the former cap. Read-all covers the selected history without resolving its actions. Loading/errors preserve filters and provide retry; settings/date edits and keyboard focus survive refresh.
  - Verification: seven API regressions cover page/date/timestamp boundaries, inserts, malformed/cross-recipient cursors and cross-browser/staff scoping. Both apps pass 320px real-API history, error/retry and keyboard journeys. Existing notification/security/delivery regressions pass.
  - Deployment and physical-device accessibility acceptance remain pending. Details: [notifications](operations/notifications.md).

- [-] **PORTAL-013 — Central security notices and sign-in history ([#59](https://github.com/ImaJin14/Ndahi-Connect/issues/59))**
  - Implemented: historical security notices/sign-ins move from duplicate Account cards to the Security / sign-ins centre filter. Active-session configuration/sign-out stays in Account; Review sessions opens it. Session issuance records one actual method event transactionally. Routine recognized browser sign-ins stay quiet; unrecognized/recovery sign-ins qualify for configured delivery without leaking credentials or treating IP/browser hints as device/location proof.
  - Verification: nine sign-in/history API regressions plus existing authentication/email tests cover isolation, rollback, replay, muted channels, browser hints and retention identity. Real-API 320px history/session navigation and a real virtual-WebAuthn passkey sign-in browser journey pass.
  - Deployment and physical/provider acceptance remain pending. Details: [notifications](operations/notifications.md).

- [-] **PORTAL-014 — Meaningful grouped operational incidents ([#56](https://github.com/ImaJin14/Ndahi-Connect/issues/56))**
  - Implemented: actual router failures group by revision/operation/problem with count and first/latest times. Retry counts do not trigger duplicate unread/push versions. Dead letters require action; manual replay shows recovering; actual completion resolves, obsolete work is distinguished from router recovery, and later failures create new incidents. Partial success cannot hide unresolved work. Owner/operator details link scoped commands; customers receive only relevant service impact, without raw errors/credentials.
  - Verification: nine incident regressions and existing queue/migration tests pass; the final combined local suite passes 661 tests with 13 PostgreSQL cases reserved for CI; normalized-store restart/rollback coverage is added for CI. Real-API 320px review/history/recovery journeys pass. Deployment and physical-router/provider verification remain pending.
  - Coordinated review correction: integrated peer commit `abb2641` into this dependent branch through reviewed Git. PIN/phone/email session rotations no longer invent setup sign-ins; genuine initial setup still records one. Thirteen sign-in regressions pass. PR #68/#55 implementation was merged/closed by the peer's user-authorized review; its physical acceptance remains distinct.
  - Review follow-up (2026-10-21): real processor regressions exposed a replaced-session disconnect incorrectly reported as confirmed incident recovery and missing account scope for per-session commands. Exact-session outcomes now precede incident resolution, and affected ownership is derived from the scoped voucher. Superseded, disconnected and already-absent outcomes preserve any replacement session; unrelated customers receive no entry.
  - Details and rollout limits: [notifications](operations/notifications.md).

- [-] **PORTAL-015 — Useful pre-exhaustion data warnings ([#58](https://github.com/ImaJin14/Ndahi-Connect/issues/58))**
  - Implemented: shared confirmed usage warns at 90% and a positive balance ≤2,000,000 bytes; exhaustion remains at actual quota. Counter jumps supersede lower pending warnings, unlimited bundles are excluded, per-allocation identity supports reused records, and old 50/75% pending sends are cancelled. Stale/delayed/replaced warnings cannot send; delivery retains shared leases/consent rules. Home refresh/polling shows meaningful MB and labels stale/unavailable readings; Renew only opens plans.
  - Verification: eleven new policy/processor regressions plus existing delivery tests pass. Real-API 320px balance/centre checks cover 90% → positive 2 MB → zero, stale/error recovery and one exhaustion notice. No early quota reduction/disconnection or automatic purchase is introduced.
  - Follow-up validation: PR70's CI browser race was corrected in a75050b by leaving the authenticated fixture before clearing cookies; all 20 affected portal journeys pass. A second CI restart failure exposed admin authentication responses sent before commit; buffered responses and a rollback regression pass, alongside 20 repeated restart checks. Final CI is tracked in its PR. Deployment and real router/provider/phone acceptance remain pending; warning timing is best effort.
  - Details: [notifications](operations/notifications.md).

- [-] **PORTAL-016 — Current voucher first with retained filtered history ([#61](https://github.com/ImaJin14/Ndahi-Connect/issues/61))**
  - Implemented: the default Vouchers view shows the current active code with Copy/PDF, balance and expiry. Active/Expired/Exhausted/All filters and bounded history pages retain other statuses and older codes. Expiry removes a code from the Active display without deleting or reactivating source records. Admin date/status/search filters combine before paging; financial/support/router references and role checks remain intact.
  - Verification: six new history/model/API regressions and existing record/voucher tests pass. Real-API 320px journeys cover current/historical Copy/PDF, pagination, no-active/expiry states and admin date/status/search combinations. Deployment and physical-device acceptance remain pending.
  - Prior queue status: PR70 latest correction and PR71 data warnings now have all CI checks passing, including PostgreSQL, full browser/security and provider/load checks. Their production/physical acceptance remains separate.
  - Runbook: [voucher history](operations/voucher-history.md).
  - Review follow-up: a cached-page restore regression reproduced an expiry timer that stopped after Back/Forward navigation. Page lifecycle now pauses/resumes the timer with an immediate expiry refresh; the 320px journey verifies expiry after restore without extra navigation.

Release acceptance for PORTAL-008–PORTAL-016 is consolidated in [#73](https://github.com/ImaJin14/Ndahi-Connect/issues/73). Implementation and automated evidence are recorded in PRs #64–#72; production rollout and real phone/router/authenticator/provider checks remain open in #73 when the implementation issues close.

These are seventeen additional P1 tasks in progress beyond the legacy totals above. Details and rollout: [portal help and payment deadlines](operations/portal-help-payments.md), [account recovery and payment support](operations/account-recovery-payment-support.md), [assisted Wi-Fi pairing](operations/assisted-wifi-pairing.md), [customer authenticator](operations/customer-authenticator.md), and [notifications](operations/notifications.md). The broader tracker still distinguishes shipped implementation from verified production operation.

## Dependency maintenance (2026-10-21)

- [-] **PORTAL-017 — Installed-app identity across fresh sign-ins ([#78](https://github.com/ImaJin14/Ndahi-Connect/issues/78))**
  - Implemented: a hashed, account/router-scoped app cookie association survives account-session replacement. New sessions restore a candidate and require fresh router verification. Explicit first-use MAC confirmation and re-identification work inside a separate app context; no main/only-device guessing or controller/approval grant is introduced. Forget/revocation clears associations; unique confirmed DHCP changes can be rechecked automatically.
  - Automated verification: 691 local API/unit tests pass; 14 PostgreSQL-dependent cases require CI, including the new store-restart/invalidation regression. All eleven current-device browser scenarios pass, including actual PIN and WebAuthn passkey re-login, isolated app context, 15-minute resume, outage/backoff and lost disconnect response. Syntax/whitespace checks pass.
  - Release: PR/CI review pending; not merged or deployed by this task. Physical installed-phone/router acceptance remains pending and is not established by browser automation.

- [-] **PORTAL-018 — Compact Home and retained device history ([#79](https://github.com/ImaJin14/Ndahi-Connect/issues/79))**
  - Implemented: Home keeps the current-device card with collapsed Manage devices. The management view deduplicates connected/saved approvals and retains capacity/freshness and verified Disconnect/Forget controls. Explicit setup and notification deep links open the management controls. Only pending/awaiting-code/connecting requests appear as cards; retained terminal requests and scoped disconnect outcomes appear in Notifications with stable source IDs, safe summaries and no historical push burst.
  - Automated verification: 694 local API/unit tests pass, 0 fail; 14 PostgreSQL cases require CI. Relevant current-device, Manage devices, pairing and notification browser journeys cover fresh PIN/passkey login, separate-context linking, terminal-card removal, history access, read/archive stability, safe labels and quota/ownership controls. Required CI and physical narrow-phone acceptance remain separate.
  - Release: the identity base is PR #84 (all required CI passed). This history change is a separate stacked PR; not merged or deployed by this task.

- **Playwright 1.64.1 coverage fixture repair — [PR #53](https://github.com/ImaJin14/Ndahi-Connect/pull/53):** the original browser CI failed with `route.fulfill: Route is already handled!` during coverage navigation/cleanup. The fixture now reserves its actual portal origin before configuring API CORS and continues each API request once with the synthetic coverage header. This removes the asynchronous response-rewriting race while exercising the API's actual CORS policy and retaining all 14 coverage scenarios. The Playwright update remains at 1.64.1.
- **Verification:** syntax/whitespace checks, all 14 focused coverage journeys, the complete desktop browser suite and both mobile authorization suites pass locally with the locked PR dependencies. Final PostgreSQL/unit/load/browser/security CI results are recorded in the linked PR. The original failure was intermittent; a standalone baseline coverage run passed, while the original failed CI job preserves the error evidence.
- **Release status (2026-10-21):** GitHub confirms PR #53 and PR #54 are merged into main (`5fa04c0`), superseding the earlier review holds. Their deployment is not reverified by the #63 implementation task; physical router/phone acceptance remains separate. The new captive-completion changes are for PR review only.

- [-] **DEVICE-080 — Guarded secondary saved-approval expiry** (issue #80, source prepared)
  - Implemented: 30 minutes of trusted observed absence; main exemption, grant/reconnect fencing, router uptime/reboot and outage baselines, durable scoped cleanup, app invalidation and one Devices notification with pending/confirmed/failed cleanup. Exact `WIFI_SECONDARY_EXPIRY_ENABLED=true` opt-in; default off, including accurate customer policy wording.
  - Automated: focused boundary/race/router/rollout tests and existing API/browser regressions. PostgreSQL CI must verify persistence, competing workers and rollback on the exact PR revision. A locally skipped database test does not establish persistence acceptance.
  - Rollout: source/PR work only; not merged, enabled or physically verified. See [rollout and pilot](operations/secondary-approval-expiry.md). Actual API/bridge/frontend revisions, strict deployed smoke and physical router/device acceptance remain pending.

- [x] **UX-094 — Customer Home data fuel gauge and truthful network state banner ([#94](https://github.com/ImaJin14/Ndahi-Connect/issues/94))**
  - Implemented: glanceable circular SVG data progress ring on Customer Home showing remaining vs. quota with status classes (`fuel-good`, `fuel-warning`, `fuel-danger`, `fuel-unlimited`), contextual expiry countdown pill (`formatExpiryCountdown`), and truthful network state banner distinguishing Active Starlink Wi-Fi, Pre-Auth Captive, and Off-network Mobile Data with deep links. Fallback `<progress>` and `data-` attributes preserved for full accessibility; reduced motion supported.
  - Automated verification: 871 local unit and integration tests pass, including new `test/data-fuel-gauge.test.mjs` verifying boundary conditions, countdown formatting, and state truthfulness. Mobile and captive AST syntax constraints verified.
  - Release: Delivered in PR #98 and merged into `main` at `4e95871`.

- [x] **UX-095 — Bilingual French/English switcher, WhatsApp voucher sharing and QR code ([#95](https://github.com/ImaJin14/Ndahi-Connect/issues/95))**
  - Implemented: bilingual English/French toggle in header persisting preference in `localStorage`, full translation dictionary in `shared-app/i18n.js` covering navigation, portal headings, bundle cards and voucher controls; one-tap WhatsApp share link generating formatted voucher text and redemption deep-link; session-authenticated `/api/account/vouchers/:id/qr` endpoint and accessible "Show QR Code" modal for camera scanning by secondary devices; MTN MoMo and Orange Money visual brand badges on checkout payment selectors.
  - Automated verification: new `test/bilingual-whatsapp-qr.test.mjs` verifying translations, URL encoding, and QR endpoint session security. All AST syntax checks pass without unsupported syntax.
  - Release: Delivered in PR #99 and merged into `main` at `640e321`.

- [x] **UX-096 — Mobile package comparison carousel, bottom sheets, and touch accessibility ([#96](https://github.com/ImaJin14/Ndahi-Connect/issues/96))**
  - Implemented: horizontal CSS scroll-snap carousel for package comparison on mobile viewports (< 640px) with center card alignment; per-GB unit pricing breakdown (`planValue`) and "Popular" (Weekly) / "Best Value" (Unlimited) highlight badges on package cards; mobile modal transformations into swipe-down bottom sheets with top grab handles; minimum 44x44px touch bounding boxes across all interactive controls (buttons, navigation tabs, inputs, selects, language toggles, header links); platform-specific PWA installation guidance distinguishing iOS Safari step-by-step instructions from Chromium native prompts.
  - Automated verification: `test/mobile-experience.test.mjs` unit and CSS structure tests pass; `npm run check` and `test/connection-reliability.test.mjs` AST syntax constraints verified.
  - Release: Delivered in PR #100 and merged into `main` at `5e2791b`.

- [x] **UX-097 — Admin dashboard mobile inspection cards, debounced search, and live session pulse ([#97](https://github.com/ImaJin14/Ndahi-Connect/issues/97))**
  - Implemented: responsive table-to-card reflow on mobile/tablet viewports (< 768px) with rounded card borders, background contrast, and 100% full-width action buttons; debounced search across voucher codes, customer phones, and MAC addresses with 250ms delay; quick filter chips for voucher status (All, Active, Expired, Revoked) synchronizing bidirectionally with the status dropdown; live visual activity pulse animation on active router devices and on the Active Wi-Fi sessions metric overview.
  - Automated verification: `test/admin-mobile-ux.test.mjs` unit and CSS structure tests pass; all 15 real browser journeys in `scripts/check-admin-app-journeys.mjs` verified green.
  - Release: Delivered in PR #101 and merged into `main` at `59d8440`.

- [x] **UX-104 — Active bundle guidance at checkout and voucher redemption ([#104](https://github.com/ImaJin14/Ndahi-Connect/issues/104))**
  - Implemented: structured `ACTIVE_BUNDLE_EXISTS` 409 responses with current package metadata across guest checkout (`/api/purchase`), resale voucher claiming (`/api/account/access/confirm`), and voucher redemption (`/api/vouchers/redeem`); actionable "Sign in to Dashboard" call-to-action in onboarding checkout UI guiding active customers directly to renew or switch in `/dashboard#managePlan`; pruned dead `upgradeFromVoucherId` references in payment settlement logic.
  - Automated verification: `test/domain.test.mjs` and `test/integration.test.mjs` verify structured active bundle error payloads and metadata.
  - Release: Delivered in PR #106 and merged into `main` at `8d5749d`. Superseded by #132: unauthenticated rejections omit private bundle metadata and guide sign-in to use existing access; active customer replacement is blocked.

- [x] **ADM-105 — Admin replacement/gifted voucher issuance for active bundle accounts ([#105](https://github.com/ImaJin14/Ndahi-Connect/issues/105))**
  - Implemented: supported optional `replaceActive: true` flag in `/api/admin/vouchers/generate`; blocks active bundle customers by default with structured 409 `ACTIVE_BUNDLE_EXISTS` containing active bundle metadata; when `replaceActive: true` is supplied, transitions previous voucher to `status: "replaced"`, records `replacedAt`, `replacedByAdminId`, and `replacedByVoucherId`, queues `disconnect_voucher` on the old voucher and `sync_voucher` on the new voucher, records audit event `voucher.admin_replaced`, and returns replacement confirmation; added confirmation checkbox toggle in admin UI voucher builder (`admin-app/app.js`).
  - Automated verification: `test/admin-vouchers.test.mjs` unit tests verify 409 guard by default, successful replacement with commands and audit logs on `replaceActive: true`, and form string boolean conversion.

- [x] **AUTH-102 — Standardize authentication on PIN and Passkey across customer and admin apps ([#102](https://github.com/ImaJin14/Ndahi-Connect/issues/102))**
  - Implemented: replaced administrator password with administrator PIN (Argon2id-hashed `pinHash` / `passwordHash` compatibility), supporting numeric PIN input and passkeys on admin login screen (`admin-app/login.html`, `admin-app/login.js`), and updating initial bootstrap handling (`ADMIN_BOOTSTRAP_PIN` / `ADMIN_PIN` / `ADMIN_BOOTSTRAP_PASSWORD`); completely retired authenticator (TOTP/MFA) challenges across both customer and admin portals returning 410 `AUTHENTICATOR_RETIRED` on `/api/admin/login/mfa` and `/api/admin/profile/mfa*`; standardized sensitive action step-up verifications (`lib/admin-sensitive-actions.mjs`, `lib/admin-proof.mjs`, `admin-app/action-proof.js`) on PIN and passkey; updated public authentication policy to return `supportedAdminMethods: ["pin", "passkey"]`.
  - Automated verification: 904 tests (887 passed, 17 skipped for Postgres/external services, 0 failed), `npm run check` clean, deployment smoke tests and admin proof/login test suites pass.

- [x] **AUTH-109 — Customer portal MFA removal (PIN & Passkey only) ([#109](https://github.com/ImaJin14/Ndahi-Connect/issues/109))**
  - Implemented: retired legacy TOTP forms, QR codes, recovery codes, and inline authenticator verification across customer portal (`customer-app/login.html`, `customer-app/login.js`, `customer-app/account-recovery.js`, `customer-app/device-controls.js`, `customer-app/portal-content.js`, `customer-app/app.js`); standardized customer authentication policy on PIN and passkey only; customer sign-in landing page updated to always default to Home (`/dashboard`) instead of Account (`/dashboard#account`).
  - Automated verification: `npm run check`, `npm run check:hotspot`, `npm run check:portal`, and all 887 passing unit/integration tests.
  - Deployed: deployed to production via commit `94b301c`, certified with release hash `6a30bff8dd66ab8ae980`, and passed production deployment smoke checks.

- [x] **UX-110 — Custom device nicknames and per-device data usage breakdown ([#110](https://github.com/ImaJin14/Ndahi-Connect/issues/110))**
  - Implemented: added `POST /api/account/device-management/nickname` endpoint to assign/clear custom friendly labels for Wi-Fi devices stored on `customer.deviceNicknames[mac]`; updated `lib/wifi-devices.mjs` to prioritize customer nickname in device views; updated `customer-app/wifi-devices.js` to display individual device data consumption (`size(device.usedBytes)`) and inline "Rename" form for connected and saved devices; handled in `customer-app/app.js`.
  - Automated verification: `npm run check` and `npm test` verified clean.
  - Deployed: deployed to production via commit `94b301c`, certified with release hash `6a30bff8dd66ab8ae980`, and passed production deployment smoke checks.

- [x] **UX-111 — 1-tap quick renewal and interactive USSD Mobile Money waiting screen ([#111](https://github.com/ImaJin14/Ndahi-Connect/issues/111))**
  - Implemented: added prominent 1-tap "Quick renew" CTA button on the Home active bundle fuel gauge card (`#dataBalance`) triggering `/onboarding.html?action=renew&plan=${planId}&quick=1` which auto-scrolls and focuses payment checkout; added interactive USSD instructions component (`ussdInstructions`) in `customer-app/payment-timing.js` displaying animated pulse and explicit manual USSD authorization instructions for MTN MoMo (`*126#`) and Orange Money (`*150#`) on payment wait screens in `customer-app/onboarding.js` and `customer-app/app.js`.
  - Automated verification: `test/ui-controls.test.mjs` and full test suite passing. #132 restricts quick renewal to eligible inactive bundles; the active-bundle CTA is removed.
  - Deployed: deployed to production via commit `94b301c`, certified with release hash `6a30bff8dd66ab8ae980`, and passed production deployment smoke checks.

- [x] **UX-112 — Direct WhatsApp support deep link with prefilled diagnostics ([#112](https://github.com/ImaJin14/Ndahi-Connect/issues/112))**
  - Implemented: added `whatsappSupportUrl` diagnostic helper in `customer-app/errors.js` formatting pre-populated phone, voucher, MAC, context, and error details; added direct WhatsApp support button in `customer-app/help.html` and `customer-app/help.js`; integrated optional WhatsApp support deep link in friendly error dialogs.
  - Automated verification: `test/connection-reliability.test.mjs` AST syntax constraints verified without unsupported syntax.
  - Deployed: deployed to production via commit `94b301c`, certified with release hash `6a30bff8dd66ab8ae980`, and passed production deployment smoke checks.

- [x] **PWA-113 — Offline PWA service worker caching for zero-balance bundle repurchase ([#113](https://github.com/ImaJin14/Ndahi-Connect/issues/113))**
  - Implemented: precaching of core app shell assets in `customer-app/sw.js` (`CACHE_NAME = "ndahi-shell-v2"`); Stale-While-Revalidate network-fallback caching for navigation requests so exhausted-balance users can open `/onboarding.html` without live WAN; cached `/api/plans` response in `localStorage` inside `customer-app/onboarding.js` so plan catalogue displays offline even if upstream internet is cut.
  - Automated verification: `test/installable-portal.test.mjs` verified.
  - Deployed: deployed to production via commit `94b301c`, certified with release hash `6a30bff8dd66ab8ae980`, and passed production deployment smoke checks.

- [x] **NET-114 — In-portal connection health and latency ping diagnostics ([#114](https://github.com/ImaJin14/Ndahi-Connect/issues/114))**
  - Implemented: added `runConnectionDiagnostics` in `customer-app/network-status.js` measuring 3-ping average latency, jitter, and packet loss to `/api/status`; provides categorized connection health ratings (Good, Fair, Poor, Offline) and contextual advice distinguishing weak local Wi-Fi from upstream internet outages; added interactive diagnostic tool in `customer-app/help.html` and `customer-app/help.js`.
  - Automated verification: `npm run check` and full test suite passing.
  - Deployed: deployed to production via commit `94b301c`, certified with release hash `6a30bff8dd66ab8ae980`, and passed production deployment smoke checks.

- [x] **UX-115 — Dark mode and battery saver theme toggle ([#115](https://github.com/ImaJin14/Ndahi-Connect/issues/115))**
  - Implemented: added CSS variables for dark theme (`:root[data-theme="dark"]` and `@media (prefers-color-scheme: dark)`) in `customer-app/styles.css` with brand-aligned forest/lime palette, high contrast, and reduced OLED battery consumption; added `mountThemeToggle` in `customer-app/portal-nav.js` persisting preference to `localStorage`; added theme toggle button in headers of `customer-app/index.html`, `customer-app/login.html`, `customer-app/onboarding.html`, and `customer-app/help.html` with zero-flash early script in `<head>`.
  - Automated verification: `npm run check` clean, zero banned syntax AST constraints verified.
  - Deployed: deployed to production via commit `94b301c`, certified with release hash `6a30bff8dd66ab8ae980`, and passed production deployment smoke checks.







- [-] **PAYMENT-126 — Gateway expiry and recoverable new-user checkout**
  - Implemented: one request/countdown/recovery deadline, no extra grace; terminal gateway expiry normalization; bounded fresh provider check on retry; activation/refund review separated from live-request blocking; owner-safe recovery and private guest responses; canonical suspension at reservation and fulfillment.
  - Verification: boundary, gateway expiry/outage, concurrent retry, callbacks/late money, lost-key, setup and browser regressions. PR and merged-main CI passed: 917 tests with PostgreSQL enabled, zero failures/skips; full desktop/mobile browser, provider, security and load checks passed. Real Mobile Money/iPhone acceptance remains separate.
  - Release: PR #126 merged as fb521922cb8318808659b24ad2d20c73876b824e; Render API/customer/admin deployments succeeded 2026-10-23 08:50–08:51 UTC. Live checkout revision 1caf6b07142866f8a4b0 and changed script hashes match tested source; API/PostgreSQL ready and five production smoke checks passed. Financial records and late reconciliation are preserved. Runbook: [gateway/request recovery](operations/billing-experience.md).

- [x] **ACCOUNT-CLEANUP — Simplify Account and remove remaining runtime authenticator flows**
  - Implemented: grouped profile/email/security/recovery/sessions; expandable editing; PIN/passkeys for customers and password/passkeys for admins; authenticator setup/login/replacement/extra-factor paths removed, with terminal responses for old clients. Theme/language controls and initialization commented out; stored preferences and automatic dark mode disabled.
  - Local verification: Final local run: 894 tests, 877 passed, zero failed, 17 PostgreSQL-dependent skips for CI; security/password/pending-intent changes also passed 99 focused regressions; final administrator alias/readiness hardening passed 88 focused regressions; 13 focused browser journeys including four layout widths, signed passkeys, PIN fallback, legacy challenges and audited recovery; 14 pending-action and three session/security browser scenarios passed. Final full-browser and exact-revision CI evidence belong in the cleanup PR.
  - Release: PR #127 merged as `c233e794324faedc8b8460c900933f380ff4777b`; runtime authenticator retirement is confirmed by the live authentication policy. Private legacy credential purge and actual affected-account recovery/readiness remain separate operator checks. Account backup/email recovery and Wi-Fi approval codes remain supported. [Operations note](operations/account-security-cleanup.md).

- [x] **NOTIFICATIONS-137 — Persistent Account notification settings**
  - Implemented: Account opens the existing notification preference form; removed the Dashboard Usage Alerts card. Supported data thresholds, low balance, opt-in one-hour expiry warnings, subscription updates and channel consent share existing durable rows and delivery workers. Permission denial never disables the inbox or changes bundle/payment state.
  - Verification: dedicated API/worker, PostgreSQL persistence/concurrency/rollback and 320/1280px browser journeys added; exact executed checks and CI evidence are recorded in the PR and [operations note](operations/account-notification-settings.md).
  - Release: PR #153 merged as `4e354fd`; included in the production release verified below. Physical/browser-provider delivery remains unverified.

- [x] **EMAIL-141 — Verified account association and branded transactional delivery**
  - Implemented: optional email retains mailbox ownership confirmation and separate payer contact identity; verification, welcome, voucher PDF, activation, receipt and security delivery use existing durable rows with committed leases, stable identities, bounded retries and consent checks. Voucher provider I/O is removed from payment settlement. Account exposes the shared transactional email preference and safe queued/failure status.
  - Verification: eleven new ownership/race/timeout/retry/template tests pass; local full suite977tests955pass0fail22PostgreSQL skips. PostgreSQL rollback/multi-worker/reopen tests and320/1280px browser replacement/preferences/outage journeys added; exact CI evidence belongs in the PR. [Operations contract](operations/transactional-email.md).
  - Release: PR #154 merged as `8c48cfe`; included in the production release verified below. Real provider/domain/inbox/bounce and physical delivery acceptance are unverified. Combined profile editing is now merged separately through #160.

### Issue #138 — optional PWA / secure captive continuation (2026-10-24)

- Implemented: Dashboard manifest start; server-authenticated restore and existing safe destination/connectivity flow; optional browser/iOS/WebView install guidance; rejected prompt/storage fallback; network-only navigation with public inline offline recovery; removal of legacy `ndahi-shell-*` caches without touching other apps; no credential/private API/PDF cache or forced app/window transition.
- Verified locally: 9 manifest/mobile/offline unit checks, 15 Dashboard entry journeys (including PIN/passkey/setup, separate app cookie jars and blocked storage), 5 PWA browser journeys (install prompt fixtures, offline recovery and update deferral during payment); syntax checks pass. Full-suite/hosted CI evidence is recorded in the PR.
- Release: PR #155 merged as `f6414a6`; deployed source/asset evidence is recorded below. Native Android/iOS/iPad/Windows/desktop installation, captive/standalone storage, older devices, cold-cache/pre-auth/zero balance and genuine internet acceptance remain physical operator checks. Chromium UA/prompt fixtures are not native OS verification.

### Issue #139 — background push and verified-email fallback (2026-10-24)

- Implemented: committed paid voucher and router-confirmed transition events in existing history/workers; canonical subscription fingerprints with legacy sent-record migration; allowlisted credential-free worker navigation; explicit consent and opt-in verified-email fallback for current usage/expiry when push is unavailable, reusing email leases and consent/retry bounds.
- Validation: focused API/worker, PostgreSQL rollback/concurrency/reopen and 320/1280 px browser cases added. Exact counts and CI evidence are in the PR; synthetic closed-dashboard server dispatch is separate from actual browser/provider arrival.
- Release: PR #156 merged as `414cc9e`; deployed source/asset evidence is recorded below. Real closed-app OS display, offline/TTL and configured push/email inbox delivery remain operator acceptance; see [delivery contract](operations/background-notifications.md).

### Issue #142 — retained purchase voucher and safe PDF delivery (2026-10-24)

- Implemented: authenticated exact-purchase voucher retention step after guest PIN setup/owner sign-in and account renewal/swap; private repeatable Download Voucher fallback, PDF signature check and honest browser-offer status; constrained once-per-session standalone auto-offer; explicit Dashboard/Wi-Fi continuation, optional installation and unchanged verified-email worker from #141.
- Verified locally: 20 focused voucher/destination/checkout cases; new eight browser delivery cases at 320/1280px; real local paid signup with blocked storage/main selection/secondary approval/reconnect; renewal/swap/billing regressions include the retained step. Full suite/hosted CI evidence belongs in the PR.
- Release: PR #157 merged as `4cefefd`; deployed source/asset evidence is recorded below. No real payment or email send was performed for acceptance. Native captive downloads, actual saved files and configured inbox acceptance remain physical/provider checks; see [voucher delivery contract](operations/voucher-delivery.md).

- [x] **PORTAL-131 — Retire WhatsApp voucher/account sharing** ([#131](https://github.com/ImaJin14/Ndahi-Connect/issues/131))
  - Implemented: removed voucher sharing controls, URL/payload builder, translations and styling. Retained authenticated PDF/history, code copy, QR and verified-email delivery. Unrelated WhatsApp support remains with generic text that excludes account/voucher/device/error data.
  - Verification: source/QR/API regressions and320/1280px browser journeys cover history states, reload, copy/PDF/QR/email and support. Exact executed/CI evidence is recorded in the PR and [operations note](operations/voucher-sharing.md).
  - Release: PR #159 merged as `4a6be43`; included in the production release verified below. No live provider/physical acceptance claimed.

- [x] **ACCOUNT-130 — One atomic Edit profile flow** ([#130](https://github.com/ImaJin14/Ndahi-Connect/issues/130))
  - Implemented: one prepopulated name/phone/optional-email form; all field combinations, normalized uniqueness, PIN/passkey proof, stale-version protection, pending/cancelled email verification and atomic confirmation retain account/history/device ownership. Per the user's25October clarification, phone changes use automatic MTN/Orange suggestions and existing credential proof; no SIM/SMS verification is claimed.
  - Verification: focused API and PostgreSQL rollback/race/reopen coverage plus14browser cases exercise every field combination at320/1280px, provider suggestions, invalid/lost replies and retained domain data. Exact executed/CI evidence is in the PR and [operations contract](operations/profile-editing.md).
  - Release: PR #160 merged as `dac2fb6` and verified live below. Real mailbox, physical device and captive acceptance remain separate; `phoneVerified:false` remains truthful.


### Platform release verification — 25 October 2026 (#143)

- Implemented and merged: the fourteen feature workstreams #129–#142 have their own reviewed PRs. The correct profile editor is PR #160 and WhatsApp-sharing retirement is PR #159; PR #145 is security, PR #149 removes a duplicate connection banner and PR #150 adds reduced-motion verification.
- Automated verification: exact PR #160 head `4c4da7fe040afeac3db228f1bc026bd42a721c03` passes all seven CI checks and **1,023 tests with PostgreSQL enabled, zero failures/skips**. An independent local continuation passed 44 focused API/security tests and 14 profile-edit browser journeys at 320/1280 px. Merged code tree is `93c365d68eea746cee629314e24b0d5a40e52550`.
- Production: feature merge `dac2fb6` is live on API/customer/admin; PostgreSQL ready, all 20 checked asset hashes match, and strict public smoke checks pass. Source integration, deployed revisions, immutable asset hashes and smoke results are recorded in the [release report](releases/portal-upgrade-2026-10-25.md) and [PR #158 final release evidence](https://github.com/ImaJin14/Ndahi-Connect/pull/158). A successful test or provider fixture is not a real charge, mailbox receipt, OS push notification or router connection.
- Still open: issue #143 and parent #128 retain real router/browsing, captive/native installation, actual payment/email/push and saved-file acceptance. No real message, charge, account mutation or router change was performed for this release verification.


### Issue #161 — matching-code and QR Wi-Fi approval (25 October 2026)

- Implemented: signed-in requests use the server's current account/bundle without repeated phone/voucher or owner recovery. Captive sign-in carries its existing details forward once. Both devices display one six-digit request reference; only the trusted main browser can explicitly confirm a match. The QR/notification opens an exact read-only review destination before approval. New requests need no code entry on the guest.
- Enforcement: distinct protocol-3 pending state rejects old id-only approval and reference redemption; exact customer/controller/CSRF/origin/expiry checks preserve fresh router mapping, quota, last-slot races, removal barriers and committed queued access. The reference/QR is never a credential. Existing first-main selection/defer, recovery, saved reconnects, browserless addition and in-flight legacy requests remain supported.
- Local verification: all nine new browser journeys pass at 320/1280px, including decoding the actual QR image, signed-in HotSpot and notification navigation, transient errors, lost replies, blocked storage, rapid reload, expiry, decline, explicit main confirmation and exact router-confirmed completion. Focused authorization/destination tests and syntax checks pass. Existing notification, paid-signup/reconnect/last-slot, 15 captive-completion, Dashboard/PWA/voucher-delivery and current-Wi-Fi suites pass. Hosted PostgreSQL verification exercises rollback, independent-handler last-slot races, store reopen and multi-worker admission. The user-approved handoff also updates the exact CSRF inventory for the new route. Final frozen-head complete test counts and hosted checks are recorded in the PR; earlier partial runs are not substituted for that evidence.
- Release: [PR #162](https://github.com/ImaJin14/Ndahi-Connect/pull/162) tracks the reviewed implementation; exact merge, deployment revisions and live verification are recorded in its release evidence. Real MikroTik/phone captive closure, camera scanning in the registered main browser, physical/private-MAC behavior and provider/native acceptance remain operator checks under #143/#128. No production account, message, charge or router change was made.


## Device entitlement follow-up (#165)

- [-] **WIFI-165 — Main-device setup only for multi-device purchases**
  - Implemented: shared issued-voucher capability across account, device management, current-device and pairing views. One-device owners connect directly, with ordinary PIN/passkey proof for a returning unapproved device; setup/manual/legacy approvals are rejected by the server and queued main approvals cannot run after a downgrade. Old setup links are removed and signed-in pairing links go to direct connection. Private router access remains enabled.
  - Automated: new single-device API cases and six real-API browser journeys at 320/1280px pass. Full local suite passes: 1,061 tests, 1,036 passed, 0 failed, 25 PostgreSQL-dependent skips. Existing paid signup/reconnect/two-slot browser scenarios pass; additional browser and hosted PostgreSQL results are recorded in the PR.
  - Release: implementation for #165; not merged or deployed. Review and release with dependent #166 safe replacement/transitions. Physical router/device acceptance remains pending; see [access contract](operations/single-device-access.md).
  - Tracker: one additional implemented task awaiting release, separate from historical milestone totals.



## Safe one-device replacement and transitions (#166)

- [-] **WIFI-166 — Confirm removal before switching a one-device connection**
  - Implemented: authenticated occupied-slot notice names the exact current device. Explicit Switch connection to this device requires fresh PIN/passkey proof bound to that router session and purchased voucher. One atomic reservation queues an exact-session disconnect and a dependent connection; uncertain/failed/superseded removal retains the slot. Old workers ignore the new command kinds during rolling release.
  - Enforcement: current account/session, PIN version, router revision, purchased capacity, expiry/quota and confirmed disconnection are rechecked by workers. Single-device allowances make main registration dormant, retain it for a valid upgrade, and avoid secondary-approval expiry for that dormant allowance. Paid quota, expiry, payment history and receipts are unchanged.
  - Automated: full local suite 1,077 tests, 1,051 passed, 0 failed, 26 PostgreSQL-dependent skips. All eight single-device browser journeys pass at 320/1280px, alongside paid multi-device signup/reconnect/last-slot regressions. New PostgreSQL rollback/independent-handler race/store-reopen/multi-worker verification runs in CI. Queued admission now requires a current router observation; existing bounded-expiry fixtures explicitly provide one.
  - Release: dependent PR after #165; review and release both device PRs together. Not merged or deployed. Physical router/device and real provider acceptance remain pending.
  - Tracker: one additional implemented task awaiting release, separate from historical milestone totals.


## Bundle pricing update (2026-11-03)

- [-] **BILL-20261103 — Apply the approved bundle catalogue and retain Connect 75**
  - Implemented locally: Daily 250 FCFA/1 GB/24h; Weekly 1,000 FCFA/5 GB/7 days; Monthly 3,000 FCFA/15 GB/30 days; Connect 30 6,000 FCFA/30 GB; Family 10,000 FCFA/50 GB; Connect 75 15,000 FCFA/75 GB; Max 20,000 FCFA/100 GB; Unlimited Home 30,000 FCFA. All larger plans retain 30-day validity and existing simultaneous-device limits.
  - Scope: catalogue amounts/allowances and accurate purchase displays. Daily's seven-day eligibility restriction, active-bundle protection, payment timing and renewal rules remain unchanged; repeatable Daily and the broader commercial rollout proposal were not included in this instruction.
  - Historical purchases: customer balance/history and admin voucher views use recorded payment terms, receipt snapshots or issued allowance/face value. Previously reserved payments settle their recorded price and allowance. Existing quotas, device limits, expiry and receipts are not rewritten.
  - Automated: `npm run check` and `git diff --check` pass. Integrated onto current production base `d38aba6`: full local suite 1,050 tests, 1,025 passed, 0 failed, 25 PostgreSQL-dependent skips; offline provider contracts pass. The original focused pricing/payment suite also passed all 46 cases. All 13 plan browser scenarios and 28 billing browser scenarios pass using installed Chrome and isolated mock providers. The payment gateway expiry fixture now returns the amount actually requested instead of the obsolete 500 FCFA Weekly amount.
  - Release: reviewed integration prepared on latest production code; CI and deployment verification pending. Physical router/device and real Mobile Money verification: not performed. Before release, inspect any persisted admin bundle overrides because explicit overrides take precedence over catalogue defaults; update those through the existing authorized admin workflow if necessary.
  - Tracker: one additional implemented task awaiting production verification; this is separate from the historical milestone totals above.


## Repeatable Daily bundle (#164)

- [-] **BILL-164 — Remove the Daily seven-day repurchase restriction**
  - Implemented: purchase reservation, verified settlement, account eligibility and portal renewal/checkout use expiry or data exhaustion without an extra wait. Daily remains 250 FCFA / 1 GB / 24 hours from verified payment; no recurring debit or stacking of usable allowances. New terms use policy version 2026-11-03; historical receipts and purchased terms remain intact.
  - Validation: syntax checks and full local suite pass: 1,052 tests, 1,026 passed, 0 failed, 26 PostgreSQL-dependent skips. All 13 renewal/switching browser scenarios pass. Added Daily-specific same-key races and late/duplicate callback coverage in memory and PostgreSQL; hosted PostgreSQL verification pending.
  - Release: separate PR for #164; not merged or deployed. Physical router/device and real Mobile Money acceptance not performed. Supersedes historical Daily-cooldown requirements in UX-006/UX-010.
  - Tracker: one additional implemented task awaiting verification and release, separate from historical milestone totals.


## NDAHI Home self-service WISP household access (#170)

- [-] **WISP-170 — Self-service Home linking and shared bundle enforcement** ([#170](https://github.com/ImaJin14/Ndahi-Connect/issues/170), children #171–#178)
  - Implemented for review: normalized payload collections and additive indexes; single-use local gateway linking; owner-verified replacement; exclusive direct/Home assignment with final usage reconciliation; shared remaining quota/calendar expiry; verified-payment renewal and recoverable activation; EN/FR customer flow and audited masked admin controls.
  - Reviewed Antigravity additions: accepted UI/test-command wiring; corrected unsupported schema/test/compatibility claims and replaced the global IPv6 change with a scoped review template. Corrected repeated mode-switch accounting and narrowed firewall-guard acceptance during review. Existing unrelated checkout drafts remain untouched.
  - Tested locally: syntax and diff checks; hosted suite 1,120 tests passed with zero failures/skips, including PostgreSQL and both 300-customer load tests (run 41903679541); latest focused Home suite 38 passed. Home PostgreSQL claim/reload/uniqueness tests passed in initial CI; final full CI tracked in [PR #179](https://github.com/ImaJin14/Ndahi-Connect/pull/179). Home browser journeys: 20 checks at 320px/1280px with local API, synthetic gateway and mock payments, including PIN-less passkey revocation through a virtual authenticator; screenshots inspected. These results do not verify RouterOS hardware behavior.
  - Delivery evidence: `docs/issues/ndahi-home-170.md`; configuration, customer setup, rollback, pilot/KPI measurements and residual limitations in `docs/operations/ndahi-home.md`; blocked-from-import scoped RouterOS template in `docs/operations/ndahi-home-network.rsc`.
  - Pending: target production Home index verification, production backup recovery acceptance, real Mobile Money acceptance, a capability-compatible WISP/NAT router and RB5009 physical pilot, independent quota/cutoff/IPv6/FastTrack/cap/reconnect/outage measurements and old-device acceptance. RB5009 reboot/counter loss currently fails closed for support review; automatic recovery is not implemented. Read-only ether2 observation on 5 November shows 1 Gbps/full duplex, unchanged historical link-down count and zero observed errors; root cause and load/long-term stability remain unverified.
  - Deployment verified 2026-11-05: PR #179 merged as `011b75d46c8ec27d96c3d637e64862d3af878ac7`; Render API/customer/admin deploy records succeeded for that exact revision. Live API revision matches, PostgreSQL is ready, and `/api/home/config` returns `enabled: false`. Strict production smoke checks pass. No physical pilot verification claimed; hardware-dependent criteria remain open. See `docs/releases/ndahi-home-2026-11-05.md`.
  - User-provided pilot hardware: D-Link DAP-1360 C1, firmware 3.00. Official RevC documentation describes WISP routing, but D-Link advisory SAP10495 lists RevC firmware 3.04 and earlier as affected and end-of-support. Limit this device to isolated functionality evaluation; it is not a supported production acceptance unit. The isolated UI check did not establish independent private Wi-Fi controls or NAT/isolation. A wired NAT topology with a separate LAN AP is an evaluation option; actual compatibility and long-term ether2 stability remain unverified.
  - Tracker: software issues #172/#173/#174/#176 are closed; parent #170 and database/gateway/operations/pilot issues #171/#175/#177/#178 retain their remaining acceptance gates.

### Edit profile (#398, batch 9, 26 November 2026)

- [-] **CUS-398 — Edit profile, redesigned (batch 9)** ([#398](https://github.com/ImaJin14/Ndahi-Connect/issues/398)). Owner decisions: [#398 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/398#issuecomment-7180265409); build note: [#398 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/398#issuecomment-7181641253).
  - **Implemented, tested, merged and deployed** (PR #489):
    - the drawn page: full name, email with "We send a link to confirm a new address", the sign-in number read-only and masked with "To change it, contact support", and "Save changes" at the bottom; English and French;
    - a name change saves at once. When the email changes, Save asks for the PIN (or a passkey) in a dialog, and the page then says "Saved. Check <email> to confirm it.";
    - the new address gets a link (`/confirm-email`), single use and good for 30 minutes. It confirms on a tap, never on opening, and every portal session then ends so the customer signs in again. The same link again shortly after (a lost reply) reports the change done. Requests made with a code before this keep their code form;
    - Admin's customer page has "Change number" for owners: a support case, the reason, the identity check, and the owner's fresh PIN or passkey tied to the new number. The customer keeps their PIN and account, their portal sessions end, and their linked email is told.
  - **Not yet:** a real link email opened from a phone's mail app, or a number changed by the owner in the live admin.

## Thermal POS slip and printable bulk voucher sheet layout (#116)

- [-] **ADMIN-116 — Thermal POS slip (58mm/80mm) and printable bulk A4 voucher sheet (3×7 grid)** ([#116](https://github.com/ImaJin14/Ndahi-Connect/issues/116), [#196](https://github.com/ImaJin14/Ndahi-Connect/issues/196))
  - Implemented: added [`admin-app/voucher-print.js`](../admin-app/voucher-print.js) and print styles in [`admin-app/styles.css`](../admin-app/styles.css), wired directly into `#generated` after voucher generation in [`admin-app/app.js`](../admin-app/app.js), and extended with `POST /api/admin/vouchers/print` in [`lib/api/admin-vouchers.mjs`](../lib/api/admin-vouchers.mjs) plus single-voucher printing from the **Vouchers** table (`Print voucher`), the expanded voucher **Details** panel (`Print voucher slip` in [`admin-app/voucher-details.js`](../admin-app/voucher-details.js)), and the **Customers** tab (`Print active voucher`). Supports switching between `Thermal POS slip (58mm)`, `Thermal POS slip (80mm)`, and `Bulk A4 cuttable sheet (3×7 grid, 21 cards/page)` and launching `window.print()`. Includes NDAHI branding, plan name, FCFA price, data allowance, validity, device limit, high-contrast voucher code block, a server-encoded monochrome PNG QR with a four-module quiet zone, and connection instructions, while `sanitizePrintableVoucher` and the print endpoint strip all customer/payment PII (`customerId`, `name`, `phone`, `payerPhone`, `email`, `paymentId`).
  - Automated: unit tests in [`test/voucher-print.test.mjs`](../test/voucher-print.test.mjs) and Playwright browser journeys in [`scripts/check-voucher-print-journeys.mjs`](../scripts/check-voucher-print-journeys.mjs) pass alongside `npm run check` and `npm run check:admin:app`.
  - Review: replaced the decorative, non-encoded QR fallback with the existing `qrcode` encoder on authorized generation and single-voucher print responses; no QR/URL/PII is stored on the voucher. Removed raw SVG insertion, added safe missing-QR text, configured named A4/58mm/80mm print pages, and hid admin page chrome across all print-hosting tabs (`#panel-voucher-create`, `#panel-vouchers`, `#panel-customers`). Actual rendered PNG pixels decode to the correct code-only redemption URL. Chromium PDFs produce 2 A4 pages for 24 cards, 24 thermal pages for 24 slips, and 1 thermal page for a single active voucher slip at the selected widths; focused tests pass.
  - Release: #116 merged and deployed; single active/available voucher printing follow-up ready for CI, merge and deployment. Physical 58mm/80mm printer and A4-paper legibility, QR scanning and driver calibration remain unverified. This uses browser printing through the installed printer driver; raw ESC/POS device commands are not implemented.

## Private randomized MAC address detection and guidance (#124)

- [-] **UX-124 — Detect and advise on iOS/Android private randomized MAC addresses** ([#124](https://github.com/ImaJin14/Ndahi-Connect/issues/124))
  - Implemented: IEEE 802 locally administered unicast MAC detection (`customer-app/private-mac-advisory.js`, matching second hexadecimal digit `2`, `6`, `A`, or `E` on `XX:XX:XX:XX:XX:FF` / `XX-XX-XX-XX-XX-FF`) wired into `customer-app/onboarding.html` (`customer-app/onboarding.js`) and `customer-app/login.html` (`customer-app/login.js`) with responsive styling in `customer-app/styles.css`. Displays optional platform-aware guidance for a possible private/locally assigned address, without claiming the address rotates or granting access. iOS 18+ offers a stable private "Fixed" address before optional "Off"; Android explains optional "Use device MAC" for this network. Includes visual hints and session dismissal via `sessionStore`; blocked storage supports in-page dismissal only (reload persistence needs session storage). Guidance sources: [Apple](https://support.apple.com/en-ie/102509), [Android](https://source.android.com/docs/core/connect/wifi-mac-randomization-behavior).
  - Tested: unit/DOM/AST compatibility tests in `test/private-mac-advisory.test.mjs`, `test/connection-reliability.test.mjs`, and `test/ui-controls.test.mjs`; full local suite passes 1,124 tests (1,095 passed, 0 failed, 29 PostgreSQL-dependent skips reserved for CI); real Chromium browser journeys at 320px/1280px across iOS/Android user agents and blocked-storage contexts in `scripts/check-private-mac-journeys.mjs`.
  - Review validation (5 November): corrected address-detection certainty and current iOS Fixed/Off guidance; focused unit checks and real Chromium iOS/Android, 320px/1280px and blocked-storage journeys passed.
  - Release: PR #181 merged after all seven checks and1,125 PostgreSQL-enabled tests passed. Production rollout verification remains pending at this capture.
  - Physical verification: Not performed. On-site captive redirect verification on physical iOS and Android devices remains pending.
  - Tracker: one additional implemented task awaiting CI/review, deployment, and physical device acceptance; separate from historical milestone totals.


## Home readiness and vendor-independent WISP support (#171/#175/#177/#178)

- [-] **WISP-READINESS — Database, gateway, support and pilot evidence**
  - Implemented: capability contract for wireless upstream, IPv4 NAT, private LAN and stable upstream MAC, with integrated Wi-Fi, Ethernet or a separate LAN AP. No vendor/model allow-list or router-management API is required. Bridging/repeating without NAT does not meet this contract.
  - Implemented: exact read-only Home index checks through the API's private PostgreSQL connection; production enrollment/activation schema guards; acknowledged, additive-only migration command; isolated native dump/restore tooling. External database traffic remains disabled.
  - Implemented: read-only gateway configuration checks, queue/freshness/activation/accounting diagnostics, confirmed cutoff observations and bounded terminal worker behavior. Audited pilot import stores safe summaries and report hashes. Synthetic/incomplete evidence cannot certify a physical pilot; reported passes require independent review and cannot enable Home.
  - Tested: full local suite 1,152 passed, zero failures/skips, using isolated PostgreSQL 18.6; 24 Home browser checks at 320/1280 pixels, including blocked storage, submit-button fallback, readiness failure/retry and pilot import. Native PostgreSQL custom dump/restore preserved synthetic paid history, four Home collections and both Home/direct counters. Production encrypted-backup recovery and RPO/RTO are unverified.
  - Deployed: pending review and exact-head CI. Existing production revision is `91ad174` from merged #180–#182; Home remains disabled. No production schema, payment, router or network writes were made for this task.
  - Physically verified: pending actual firmware/topology, local HTTPS/captive portal, two-client aggregate usage, at least 100 quota/activation trials, IPv6/FastTrack bypass negatives, outage/reboot/reconnect, provider payment and old-device accessibility acceptance. No universal model certification is claimed.
  - Evidence and next steps: `docs/issues/ndahi-home-170.md`, `docs/operations/ndahi-home-readiness.md` and its deliberately incomplete pilot template. Keep the remaining parent/hardware acceptance gates open.

## Returning account details and purchase matching (2026-11-07)

- [x] **ACCOUNT-IDENTITY — Reuse the original phone account across purchases**
  - Implemented: signed-in users opening the general Packages page reuse their saved name, account number and email, with authenticated renewal/switch checkout and voucher delivery. A different Mobile Money payer remains specific to the transaction and does not transfer bundle ownership or change the account profile.
  - Implemented: a fresh guest checkout matching an established account, paid purchase or owned voucher requires sign-in before another payment. Active-bundle protection still directs users to their existing access. Original checkout-key retries/recovery and unfinished PIN setup remain available; public responses do not expose saved profile details. Sign-in returns to the selected package without submitting payment automatically.
  - Tested: `npm run check`, diff/syntax checks and all 1,157 automated tests pass with disposable local PostgreSQL, zero failures or skips. Ten new real-API Chromium journeys pass at 320/1280px, covering conflicting details, sign-in return, original-profile renewal/switch, alternate payers and lost-response recovery. Existing plan, billing, paid signup, dashboard/PWA and voucher-delivery browser regressions also pass.
  - Integrated: account fix and reconciliation merged in [PR #185](https://github.com/ImaJin14/Ndahi-Connect/pull/185) as `f813bf2`, with all seven exact-head CI checks green. Deployed to API/customer/admin at `f813bf2`; main CI, all three service events, exact API/asset comparisons, six strict smoke groups and six read-only mobile/desktop checks pass. [Release evidence](releases/account-identity-2026-11-07.md). Live account reconciliation is tracked separately in the subsequent release. Existing peer drafts remain untouched; no real charge, outbound notification or router mutation was performed.
  - Physically verified: pending real customer/device and Mobile Money acceptance after deployment; local router/payment fixtures do not establish physical behavior.

## Existing account reconciliation (7 November 2026)

- [-] **ACCOUNT-RECONCILIATION — Audit and reconcile conflicting saved account identities**
  - Implemented locally: private normalized-number inventory; historical guest-detail differences remain transaction evidence. Safe repairs retain the earliest credentialed original account and its profile, move eligible unclaimed duplicate payment/voucher ownership together, normalize unambiguous numbers, revoke affected browser authority and record an audit trail. Payer numbers never establish account ownership.
  - Safeguards: exact keyed inventory digest checked under the exclusive store transaction; private new-file backup before commit; rollback on backup failure; ambiguous credentials, verified email, additional account state, active bundle overlap, unsettled payments and device/Home authority require individual review.
  - Tested locally: all 1,178 tests pass with disposable PostgreSQL 18.6, zero failures/skips; 39 focused API/reconciliation/store cases include foreign-key-safe reparenting, backup rollback, JSONB round trips/reopen, stale credentials and concurrent application. All ten account-purchase browser journeys, required syntax and offline provider contracts pass.
  - Deployed and audited: PR #185 deployed at `f813bf2`; PR #183 deployed at `826481a` on API/customer/admin. The authorized version-1 inventory completed at 18:37:36 UTC: zero changed/merged customers, zero review cases, six retained historical checkout-detail differences. No unsafe ownership merge was required. See [runbook](operations/account-reconciliation.md) and [release evidence](releases/account-identity-2026-11-07.md).

### Public store on phones (#403, batch 10, 26 November 2026)

- [-] **CUS-403 — NDAHI Store on phones, redesigned (batch 10)** ([#403](https://github.com/ImaJin14/Ndahi-Connect/issues/403)). Owner decisions: [#403 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/403#issuecomment-7182528320).
  - **Implemented, tested, merged and deployed** (PR #492):
    - the drawn phone shop: the forest head with "No account needed. Pay with Mobile Money, collect locally.", the short category chips in one row (the full name when a category has no short name), rows with an 80 px photo and a centred chevron, and "Looking for internet packages?" at the foot;
    - the head shows the boards' fixed words on phones and desktop, so Admin's store "Introduction" field is removed (a save keeps the stored text);
    - no footer, on phones or desktop: the store's warranty and returns texts now show in each product's details;
    - offer cards (Black Friday, #302) keep their own layout until the offer ends; the store stays English-only, as the owner asked, with French kept for later.
  - **Not yet:** the short category names entered by the owner on the live admin.

## Device store (8 November 2026)

- [x] Implemented locally: storefront language toggle temporarily removed; English is used even with an old French preference, while translations and bilingual catalogue/policy fields remain saved. Store management now opens on Overview with order-work cards, product/stock shortcuts, low-stock visibility, and compact section navigation. Orders support status filters and clear empty states; checkout control stays separate from daily work. Verified 38 store browser checks at 320px/1280px, six navigation/role journeys, syntax/diff checks and mobile/desktop screenshots. Not yet deployed; no live settings or policies were changed.

- [x] Implemented locally: Store tab opens management directly with loading/error/retry states; removed the extra Open store management button. Added visible open/closed status, explicit checkout controls, configuration requirements, published-product/stock/order counts, settings and storefront shortcuts. Store 503 errors stay in the panel instead of redirecting to login. Settings edits preserve checkout state; API version checks remain in force. Verified 36 store browser checks at 320px/1280px (mock payments), six navigation/role journeys, syntax/diff checks and a mobile screenshot. This follow-up is not yet deployed; no live checkout state was changed.

- [x] Icons/navigation release [PR #188](https://github.com/ImaJin14/Ndahi-Connect/pull/188) merged at `0d9f1b4`; all PR and main CI checks passed. All four Render services deployed successfully. Exact store/admin revisions and asset bytes, live 320px/1280px store rendering, NS/NA favicons and production smoke checks passed. Policy draft remains unpublished, checkout closed; physical/payment acceptance pending.

### Reminder — complete these before public store launch

Owner requested all unknown business details remain blank for now. Review this list before publishing policies or opening checkout. Policy draft: [review copy](store-policies-draft.md). No timed notification has been scheduled.

- [ ] Confirm legal seller name, business address and applicable registration/tax details.
- [ ] Fill public support phone/email, privacy contact, service hours, pickup address and collection hours.
- [ ] Confirm preparation estimates, complaint response time and uncollected-order handling.
- [ ] Review the official-law policy audit: use at least 15 working days for withdrawal, preserve missing-disclosure extensions, and track refund deadlines from notice; approve return-cost and model-warranty commitments with local counsel.
- [ ] Confirm privacy retention periods, hosting/payment/email providers, processing locations, transfer arrangements and actual browser storage/analytics.
- [ ] Implement/verify full-terms consent/version evidence, contract acceptance and acknowledgment, downloadable bilingual contract copies for guests, and an integrity-protected contract archive/access process (including applicable ten-year preservation).
- [ ] Resolve data-processing and international-transfer authorisation requirements, minors’ safeguards, breach response, provider contracts and rights handling; verify current regulatory procedures with local counsel.
- [ ] Approve English/French policy versions after legal review, then publish footer links and align admin returns/warranty settings with them.
- [ ] Add actual products, images, prices, stock, package contents and compatibility/setup details.
- [ ] Physically test every model advertised as compatible and complete real payment, refund, collection and notification acceptance.
- [ ] Check whether any email addresses used @store.ndahiconnect.net before its mail DNS was disabled; resolve any affected mailbox/forwarding service.
- [x] Production API accepts https://store.ndahiconnect.net; live store/admin revision and logo/icon/navigation asset checks pass after PR #188.
- [ ] Review all launch checks before the owner enables checkout.


- [x] Store NS favicon, Apple touch icon and app manifest added using the established forest/lime app icon design; NA favicon linked on admin login/dashboard/router pages. Build plus Chromium favicon/manifest asset checks passed; deployed through PR #188 and live NS/NA favicon bytes verified.

- [x] Admin Store now has its own navigation tab beside Home. Customers, Bundles and Connections also have dedicated tabs; More retains Generate voucher, owner-only Network setup, Audit and installation. The mobile bar scrolls horizontally and keeps the active tab visible. Verified admin browser journeys at 320/390/1280px, Back/reload and role restrictions; deployed through PR #188 with exact live admin revision/assets verified; physical-device verification is pending.

- [x] Store header uses the **NS** logo alongside the customer **NC** and admin **NA** branding. Verified the HTML change and retained existing styling; deployed through PR #188; live NS header checked at 320px/1280px.

- [x] Implemented locally: dedicated EN/FR `store-app` frontend and store APIs; guest/account checkout, private order tracking and account history; full editable store CRUD through Admin → More → Store for products, categories, images, prices, stock and store content/policies. Includes collection verification, after-sales notes, contact corrections and owner-only full refunds. The catalogue starts empty and checkout closed.
- [x] Implemented locally: separate hardware order/payment records, transactional stock reservations and immutable product/price/policy snapshots, verified settlement, late-payment review, safe payment/refund retries, optional-email status updates, zero-loss migration mappings and additive PostgreSQL uniqueness indexes. Hardware sales never issue vouchers or modify account identity/bundles.
- [x] Tested locally: repository syntax/build and diff checks; all 1,221 hosted automated tests with disposable PostgreSQL passed with no failures/skips; 32 focused store tests and 30 mobile/desktop browser checks passed at 320px/1280px, including EN/FR guest checkout, tracking/reload, catalogue/content CRUD, inventory and lost-response recovery. Payment providers were mocked; screenshots inspected. Exact final counts are recorded in the store operations runbook.
- [-] Deployment in progress: [PR #187](https://github.com/ImaJin14/Ndahi-Connect/pull/187) merged at `62cb67e`; API deployment is verified at that revision with PostgreSQL ready, exact store CORS and a closed/empty catalogue. Admin/customer deployments and delivered revisions/assets are verified, and production smoke checks pass. The store service is live with the correct API URL. The user saved the IONOS CNAME, disabling the listed store-subdomain mail records; mailbox usage was not established. Public DNS points to Render, and custom-domain HTTPS now passes public health checks. [Release evidence](releases/device-store-2026-11-08.md).
- [ ] Physically verified: real Mobile Money purchases/refunds, pickup fulfilment, stock reconciliation and each advertised compatible model remain pending. Delivery, multi-product carts and bundled internet offers remain later phases. [Proposal](../store-app/readme.md) · [Operations](operations/device-store.md).

- [-] **ADM-391 — Store orders, redesigned (batch 6)** ([#391](https://github.com/ImaJin14/Ndahi-Connect/issues/391))
  - **Implemented, tested, merged and deployed** (PR #467):
    - the drawn screen: open orders (paid, ready and payment review, oldest first; a guest by their masked number) beside the chosen order and its next step;
    - Refund (owner only) is one confirmation with no reason field for an order not yet handed over. The reason recorded is "Refunded before collection", and the device goes back into stock once the provider confirms;
    - "Find an order" and "More order actions" kept, collapsed (owner, 25 Nov);
    - English and French.
  - **Not yet:** used by the owner on the live admin.

### Scan with no active bundle (#412, batch 10, 26 November 2026)

- [-] **CUS-412 — Scan to connect without a bundle, redesigned (batch 10)** ([#412](https://github.com/ImaJin14/Ndahi-Connect/issues/412)). Owner decision: [#412 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/412#issuecomment-7182529569).
  - **Implemented, tested, merged and deployed** (PR #491):
    - the drawn screen: the scanned account as "Amina N." with its masked number (shown before any PIN, as the owner decided), the no-Wi-Fi icon, "No active bundle", when the last bundle ended, then Buy a bundle and "I have a voucher code" at the foot; English and French;
    - the scan bar as drawn on every scan board (76 px, Help in soft white);
    - a QR from a bundle that has ended now connects the same account's current bundle, still after the PIN or passkey and still tied to the scanned QR (replacing that QR stops it); before, it said there was no active bundle on that voucher;
    - a purchase started from this screen comes back to the scan once paid (also after signing in), so the new bundle connects this device without a second scan. The scan is kept in the tab for 30 minutes.
  - **Not yet:** tried on a phone at the hotspot with a real payment.

### Guest checkout (#400, batch 11, 26 November 2026)

- [-] **STORE-400 — Guest checkout in four steps, redesigned (batch 11)** ([#400](https://github.com/ImaJin14/Ndahi-Connect/issues/400)). Owner decisions: [#400 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/400#issuecomment-7193169291).
  - **Implemented, tested, merged and deployed** (PR #500):
    - the drawn steps in the store's checkout sheet: "How would you like to check out?" (Continue as guest, or Sign in to NDAHI), the details, "Approve on your phone" and "Order placed"; the bar's title follows the step; Back goes from the details to the choice; once a request is sent the bar has no back and Escape opens the order;
    - one number: the Mobile Money number that pays is also the order's contact; email is optional; "Collect at <pickup>"; MTN MoMo or Orange Money; Item, Mobile Payment Fee (2%), Total to Pay and the wallet note at the foot with Pay Now (the server's quote, as in the portal);
    - Check status, and Change payment for guests: the unpaid request is cancelled with the order's private link (a new `/api/store/cancel` route, guest orders only, the provider asked first so a payment approved a moment ago is kept), then the details come back as typed;
    - "Order placed" with the order reference, the private-link note, "Want this in an account?" with Save to an account, and Track my order; on desktop the same steps in a centred sheet;
    - the Black Friday offer's note and free-month line show in the details step; `store-app/promo.js` is unchanged.
  - **Not yet:** a real Mobile Money payment made from a phone.

### Admin vouchers with custom gifts (#343, batch 12, 26 November 2026)

- [-] **ADM-343 — Vouchers, redesigned, with custom gift bundles and numbers with no account (batch 12)** ([#343](https://github.com/ImaJin14/Ndahi-Connect/issues/343)). Owner decisions: [#343 comments](https://github.com/ImaJin14/Ndahi-Connect/issues/343#issuecomment-7197231995).
  - **Implemented, tested, merged and deployed** (PR #509):
    - For one customer: the search finds accounts ("6•• •• 12 45 · [PLAN 2] active") and, for a full number with no account, offers to reserve the voucher for it; the Bundle has From the catalogue and, for owners only, Custom bundle (Personal or Home WISP Unlimited, 1 hour to 365 days, 1 to 10 slots, a required reason and "They'll see: Gift from NDAHI · …"); the done state shows the code, who has it and, for a replacement, the old bundle ended;
    - a voucher staff give an account now also sends a notification ("A bundle was added to your account") and the usual voucher email (owner); a reserved voucher waits for its claim;
    - custom gifts are named as the customer sees them: "Gift from NDAHI · Unlimited · 10 days · 3 devices" or "… · Home WISP Unlimited · 10 days";
    - Recent vouchers as drawn: Code, Bundle ("Custom · 10 days · 3 devices"), For (the customer, "6•• •• 57 03 · no account yet" or the batch and reseller), Type, Status; one search that also finds a customer's name or a reserved number; actions live on each voucher's page;
    - Batch to print or sell as drawn: no More options; the result is "Batch B-… ready · N codes" with Print slips (owner).
  - **Not yet:** a custom gift and a reserved voucher given on the live admin and claimed on a phone.

## Reseller ledger and automatic account repair (7 November 2026)

- [x] Implemented: scoped reseller stock/sales balances, prospective commissions, immutable cash/correction retries, retained credits, owner correction UI and reload recovery.
- [x] Implemented: versioned conservative production account repair with transactional encrypted before-images and public aggregate results. Ambiguous ownership is held for review.
- [x] Tested: all 1,187 tests pass with PostgreSQL, no failures/skips; owner/reseller browser flows pass at 320px and 1280px, including uncertain-response reload and corrections.
- [x] Deployed: PR #183 merged as `826481a`; all seven PR checks and main CI pass. API/customer/admin Render deployments succeeded at 18:37 UTC. Exact API revision, seven asset comparisons, six strict smoke groups and six read-only browser checks pass. Account audit: complete, zero repairs required, zero review cases; six historical checkout differences retained. See [release evidence](releases/reseller-ledger-2026-11-07.md).
- [ ] Physically verified: no real cash entry, purchase or router operation performed in verification.


### Passkey sign-in (#408, batch 11, 26 November 2026)

- [-] **CUS-408 — Passkey sign-in, redesigned (batch 11)** ([#408](https://github.com/ImaJin14/Ndahi-Connect/issues/408)). Build note and owner decision: [#408 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/408#issuecomment-7195297195).
  - **Implemented, tested, merged and deployed** (PR #499):
    - the drawn page: the forest card, "Your passkeys" with each passkey's name, "Added <date> · last used <day>" and Remove, the sage note when there are none, and "Add a passkey on this phone" at the foot; English and French;
    - the server records when each passkey last signed in or confirmed a change; new passkeys are named after the device (Android phone, iPhone, Windows computer…); no Rename on the rows (owner).
  - **Not yet:** a passkey added and used on a real phone.

### Admin profile and security (#389, batch 12, 26 November 2026)

- [-] **ADM-389 — Admin profile and security, redesigned (batch 12)** ([#389](https://github.com/ImaJin14/Ndahi-Connect/issues/389)). Owner decisions: [#389 comments](https://github.com/ImaJin14/Ndahi-Connect/issues/389#issuecomment-7197231105).
  - **Implemented, tested, merged and deployed** (PR #508):
    - You: Name (each administrator sets the name staff see; no fresh verification, audited), Email (still verified), Save, and Change PIN, which opens a dialog;
    - Passkeys: each with "added 19 Aug · used today" and Remove, the one-left warning and "Add a passkey on this device"; the server now records when an admin passkey was last used, and new passkeys are named after the device;
    - Staff (owner only): active staff as "Name · role" with Remove, which opens a choice: "Remove their passkeys (lost device)" or "Remove from staff" (owner); "Invite an operator" opens today's add form (owner);
    - no install card on the page (owner): staff install the admin app from the browser menu.
  - **Not yet:** a passkey added and a staff member managed on the live admin.

## Customer bundle expiry message (8 November 2026)

- [x] Implemented locally: confirmed expiry now shows “No active bundle” and “You don’t have an active bundle. Subscribe to get connected.” with guidance to the existing package selection below; the expired balance gauge is hidden. Accounts without a bundle get the same invitation. Unknown/unavailable status is kept separate, and expiry confirmation/purchase eligibility rules are unchanged.
- [x] Verified 14 active-bundle browser scenarios at 320px/1280px, including server-confirmed expiry, local expiry uncertainty, stale/offline reads, exhaustion, reload and no-bundle accounts; syntax/diff and existing UI checks pass.
- [ ] Deployment and physical-device acceptance of this message change remain pending.

### Shop tab on phones (#414, batch 8, 26 November 2026)

- [-] **CUS-414 — Shop, redesigned (batch 8)** ([#414](https://github.com/ImaJin14/Ndahi-Connect/issues/414)). Owner decisions: [#414 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/414#issuecomment-7178824016).
  - **Implemented, tested, merged and deployed** (PR #479):
    - the drawn phone list: "My orders" beside the title, the category chips in one row, 80px photo boxes, and the stock line ("Only 2 left" from two units down);
    - each category has an optional short name (English and French) in Admin → Products → Categories. Phone chips use it, or the full name when it is blank; desktop keeps the full names, as its board does. Saving a category from the frozen v1 admin keeps the short name;
    - English and French.
  - **Not yet:** the short names (Travel / Outdoor / Wi-Fi and the French) entered by the owner on the live admin.

### Shop on desktop (#417, batch 9, 26 November 2026)

- [-] **CUS-417 — Shop on desktop, redesigned (batch 9)** ([#417](https://github.com/ImaJin14/Ndahi-Connect/issues/417)).
  - **Implemented, tested, merged and deployed** (PR #485):
    - the drawn page in 1200 px: the 12 px eyebrow, 40 px title and the lede "Devices we have tested on our network. Internet access is bought separately in Internet.", with an outlined "My orders" beside them (the head's action, as Home's "Bundles & vouchers" is);
    - the trust strip with its three icons, "All devices" and the full category names on 44 px chips;
    - cards with the kicker, name and description, then the price and stock beside a lime View at their foot;
    - the friends banner with an outlined "See the public store";
    - English and French.
  - **Not yet:** the products' photos and short descriptions entered by the owner.

### Guest order and the short private link (#401, batch 11, 26 November 2026)

- [-] **STORE-401 — A guest's order, redesigned, with a short private link (batch 11)** ([#401](https://github.com/ImaJin14/Ndahi-Connect/issues/401)). Owner decisions: [#401 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/401#issuecomment-7193170186).
  - **Implemented, tested, merged and deployed** (PR #501):
    - the drawn order page: the bar (Back to the shop), the item with how it was paid and its status, the code shown "739 204", each step with when it happened and "Held for you until <date>", "Keep this private link" with Copy (which says Copied), and Receipt with Save to an account at the foot; no Local pickup or Store policies sections;
    - short private links: `store.ndahiconnect.net/o/<token>` opens the order with the same private token, without the order id; the page shows it, and a guest's order emails carry it with a Track my order button; long `#order/<id>/<token>` links keep working;
    - new orders' tokens are derived from data the server keeps (with its secret), so emails can rebuild the link; orders placed before this, and links staff rotated, keep the link they were given and their emails keep the old wording.
  - **Not yet:** a real order email opened on a phone.

## Email setup, provider settlements and store receipts (8 November 2026)

- [x] Implemented locally: optional signup-email completion popup after PIN setup, prefilled email, PIN proof and mailbox code, resend/change and dismiss/reopen. Existing unverified accounts get a setup reminder. Arbitrary signup email is never marked verified automatically; original account identity remains unchanged.
- [x] Implemented locally: admin headline uses completed payment-provider net settlements after fees/deductions, with provider-account scope and date window. It does not substitute orders, offline voucher records, mock payments or balances. Flutterwave history is paginated/validated and briefly cached. MeSomb's current adapter has no supported complete net-settlement history: the total remains **Unavailable** until a supported source is integrated.
- [x] Implemented locally: immutable NS-branded paid store PDF receipts, private-token/account-protected customer downloads and authorized admin downloads; original purchase details retained with current refund status. Store emails cover pending payment, preparation, pickup, collection, review, cancellation/expiry and refund progress; verified-payment emails attach the PDF. Retry/deduplication includes payment/refund state and does not starve older orders.
- [x] Tested locally: 33 targeted store/payment/reporting/receipt API tests passed; 20 follow-up report/receipt tests include unauthorized settlement access and mock-money exclusion. Store browser suite passes 40 checks at 320px/1280px including saved PDF signature/filename, admin controls and guest checkout. Email setup passes mobile/desktop PIN/code flows with mocked delivery. Syntax/build and diff checks pass.
- [ ] Deployment of these follow-ups remains pending. Real provider settlement reconciliation, real mailbox delivery/attachment opening, real Mobile Money purchase/refund, saved receipt inspection on a physical phone and pickup acceptance remain unverified. Policies remain unpublished and store checkout remains closed.

### Sign in (#405, batch 11, 26 November 2026)

- [-] **CUS-405 — Sign in, redesigned (batch 11)** ([#405](https://github.com/ImaJin14/Ndahi-Connect/issues/405)). Owner decisions: [#405 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/405#issuecomment-7193168371).
  - **Implemented, tested, merged and deployed** (PR #498):
    - the drawn sign-in page: the back arrow to the hotspot page, the +237 chip beside the number, the PIN (4 to 6 digits) with Show and "Forgot PIN?" (which takes the typed number to Forgot PIN), Sign in, "or", the passkey and voucher-code buttons, the Claim link and "New to NDAHI? Buy your first bundle" at the foot;
    - no Wi-Fi status line, help link or footer note (owner); the buy and hotspot pages keep the Wi-Fi status.
  - **Not yet:** signed in on a phone at the hotspot.

### Admin sign in (#383, batch 12, 26 November 2026)

- [-] **ADM-383 — Admin sign in, redesigned (batch 12)** ([#383](https://github.com/ImaJin14/Ndahi-Connect/issues/383)). Build note: [#383 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/383#issuecomment-7197236628).
  - **Implemented, tested, merged and deployed** (PR #505):
    - Step 1 of 2 as drawn: Email (still accepts a staff username) and PIN with no Show toggle, then Continue;
    - Step 2 of 2 as drawn: "Confirm with your passkey." with the key, Use passkey, "Use a different account" as a link, and the lost-device note, which now shows on step 2 only (not when a new admin is adding a first passkey);
    - the forest bar and card measure as the board at 1280 px (the frozen v1 stylesheet no longer stretches the bar).
  - **Not yet:** an admin sign-in with a real passkey on the live site.

## Cash collected from November 2026 onward (8 November 2026)

- [x] Implemented: fixed 1 November 2026 Africa/Douala baseline; saved real gateway-confirmed internet/store XAF collections less completed full refunds. Before fees, not gateway net settlements or balance. Excludes older/future/unconfirmed/mock/offline-voucher/gift values; rejects invalid/conflicting confirmed evidence.
- [x] Tested locally: 27 cash/API/settlement tests and four integrated owner/reseller dashboard browser journeys at 320px/1280px; build and diff checks pass. Peer voucher-print integration retained.
- [ ] Release: matching issue #198; merge/deployment evidence recorded in [cash release notes](releases/cash-collected-2026-11-08.md). Real provider statement reconciliation and physical-device acceptance remain pending.
- [ ] MeSomb completed net settlements still need a supported provider reporting interface (#191); see [provider requirements](operations/provider-net-settlements.md).

### Forgot PIN and the PIN rule (#399, batch 11, 26 November 2026)

- [-] **CUS-399 — Forgot PIN, redesigned; PINs of 4 to 6 digits (batch 11)** ([#399](https://github.com/ImaJin14/Ndahi-Connect/issues/399)). Owner decisions: [#399 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/399#issuecomment-7193167473).
  - **Implemented, tested, merged and deployed** (PR #497):
    - customer PINs are 4 to 6 digits everywhere (sign-in, setup, claim, change PIN, reset, Home sign-up, the QR and device checks); existing 4-digit PINs keep working; one shared rule in `lib/pin-policy.mjs`; staff PINs unchanged;
    - the drawn Forgot PIN: the number typed on Sign in comes along, "No email on your account? Visit <the shop's pickup place> with your ID, or contact support", "Check your email" with Send again, "Reset your PIN" from the emailed link (the token leaves the address bar) and "PIN changed";
    - the support recovery code from Admin's PIN recovery stays below the request; account backup codes are no longer offered here; no footer note or help link.
  - **Not yet:** a real reset email opened on a phone.

## Initial store catalogue intake (8 November 2026)

- [x] Recorded owner-requested stock: TP-Link AX1500 travel router10, CPE210 six, Wavlink AC1200 two and Wavlink Mini four (22 units). Checked official manufacturer sources and prepared [catalogue intake](store-catalogue-intake.md) with CPE210 EN/FR copy and conditional TP-Link travel-router copy.
- [ ] Confirm exact travel-router/Wavlink model codes, hardware revisions and all four FCFA selling prices; finish model-specific official descriptions, real package contents and local warranty.
- [ ] Apply through an authorized admin session using draft products and inventory ledger entries; review/publish approved listings. No live catalogue/stock change or physical compatibility test performed by intake preparation. Checkout remains closed.

- [-] **ADM-388 — Products and stock, redesigned (batch 6)** ([#388](https://github.com/ImaJin14/Ndahi-Connect/issues/388))
  - **Implemented, tested, merged and deployed** (PR #468):
    - the drawn checkout switch, which asks before opening or closing; the change is audited, and a missing store setting is named before opening;
    - the drawn catalogue: price, − count +, Shown/Hidden and Edit, in English and French;
    - stock history, categories and store settings kept, collapsed below; the search, row Delete, Refresh and View storefront removed (owner, 25 Nov).
  - **Not yet:** used by the owner on the live admin.

### Public store on desktop (#418, batch 10, 26 November 2026)

- [-] **CUS-418 — NDAHI Store on desktop, redesigned (batch 10)** ([#418](https://github.com/ImaJin14/Ndahi-Connect/issues/418)). Owner decisions: [#418 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/418#issuecomment-7182527943).
  - **Implemented, tested, merged and deployed** (PR #493):
    - the drawn desktop store: a 1200 px page, the forest bar with soft links and the current one in lime, the board's line beside the three steps, four 4:3 photo cards a row with the price and stock beside View, and the "Already an NDAHI customer?" banner;
    - no category chips on desktop, as drawn (phones keep them), and no footer.
  - **Not yet:** the products' own photos seen on the live store.

### Change PIN (#396, batch 12, 26 November 2026)

- [-] **CUS-396 — Change PIN, redesigned (batch 12)** ([#396](https://github.com/ImaJin14/Ndahi-Connect/issues/396)). Owner decision: [#396 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/396#issuecomment-7197229439).
  - **Implemented, tested, merged and deployed** (PR #503):
    - the drawn page: Current PIN, New PIN, "Type the new PIN again", "4 to 6 digits. Other devices stay signed in unless you sign them out." and Save new PIN at the foot; the browser says when the two new PINs differ; English and French;
    - after saving, "PIN updated. Use it next time you sign in." with "Sign out other devices too →" to Signed-in devices;
    - the customer's other devices now stay signed in after a PIN change in the redesigned portal (owner); pending sign-in and reset requests and old backup codes still end, and the security email says the other devices stay signed in. The frozen v1 portal still signs them out, as its screen says;
    - a PIN holder confirms with the current PIN only; an account with no PIN yet sets one with its passkey (not drawn);
    - every sub-page bar now matches the boards (65 px, the back arrow 10 px in, the title after an 8 px gap).
  - **Not yet:** a PIN changed on a real phone.

## Owner-approved live initial catalogue (8 November 2026)

- [x] Implemented: publish the four requested products with 10/6/2/4 units (22 total), conservative EN/FR descriptions, null prices displayed as “Price to be confirmed”, editable admin fields and server-side purchase rejection until a positive price is set. Exact model details/warranty remain unconfirmed where not supplied.
- [x] Implemented: one-time audited, transactional inventory publication; restart/concurrency protection, SKU conflict checks and preservation of later admin edits/deletions. No checkout-open, payment, customer or policy changes.
- [x] Tested locally: 17 store/publication/API unit tests, including inventory idempotency and unpriced purchase protection; mobile/desktop catalogue and existing store regressions checked before release.
- [ ] Deployment and exact live product/stock verification tracked in the release PR. User will update selling prices, exact travel/Wavlink models, photos, package details and warranty later; physical compatibility remains unverified.

- [-] **ADM-387 — Edit product, redesigned (batch 6)** ([#387](https://github.com/ImaJin14/Ndahi-Connect/issues/387))
  - **Implemented, tested, merged and deployed** (PR #469):
    - name, description and warranty edited one language at a time with the drawn EN/FR switch; both languages saved together;
    - the drawn photo slots (main outlined, "+ Add", still up to 30), price as a whole number of FCFA, SKU, category, stock and visibility;
    - "Saved · live in the store" beside Save product;
    - More product details, Photo details and More settings kept, collapsed (owner, 25 Nov); English and French.
  - **Not yet:** used by the owner on the live admin.

### Product page on phones, public store (#402, batch 10, 26 November 2026)

- [-] **CUS-402 — Product for guests on phones, redesigned (batch 10)** ([#402](https://github.com/ImaJin14/Ndahi-Connect/issues/402)). Owner decisions: [#402 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/402#issuecomment-7182528746).
  - **Implemented, tested, merged and deployed** (PR #494):
    - the drawn phone product page: the bar, the 240 px photo, the price with its stock pill at the row's end, the "Needs" tile (the product's Needs line from Admin) beside "Internet: Sold separately", "Specifications, box contents, warranty" (now also holding the store's warranty and returns texts), and the quantity with "Buy now" on the bottom bar;
    - "Buy now" replaces "Buy this device" on phones and desktop; an offer that includes internet (#302) leaves out the Internet tile.
  - **Not yet:** the products' Needs lines entered by the owner on the live admin.

### Signed-in devices (#413, batch 12, 26 November 2026)

- [-] **CUS-413 — Signed-in devices, redesigned (batch 12)** ([#413](https://github.com/ImaJin14/Ndahi-Connect/issues/413)). Owner decision: [#413 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/413#issuecomment-7197230239).
  - **Implemented, tested, merged and deployed** (PR #504):
    - the drawn page: the lede, this device first with a forest border and "You", the others with "Last active 2 h ago" and Sign out, and "Sign out all other devices" at the foot; English and French;
    - no town on the rows (owner): we keep the IP address and browser, not a place;
    - "Sign out all other devices" keeps this device signed in (the server gains that option; the v1 "Log out everywhere" still ends every session) and then shows "Signed out everywhere else."; no confirmation boxes, as drawn;
    - the "View security history" button is gone, as drawn: security history is in Notifications (Security, All).
  - **Not yet:** tried with two real phones.

## MoMo customer payment message (9 November 2026)

- [x] Implemented: send MeSomb’s documented customer `message` field with “NDAHI Connect - Internet bundle payment” or “NDAHI Connect - Store purchase”. Existing transaction references/signing retained; store descriptions no longer use an undefined plan ID.
- [x] Verified outgoing signed HTTP payloads through the real SDK with offline fixtures for MTN/Orange and internet/store cases. No real payment request or phone popup was triggered.
- [ ] Deployment and actual MTN/Orange popup display remain to verify. Operator/gateway merchant display may use the configured MeSomb application/business name; its production value is not established by a synthetic fixture.

### Product page on desktop, public store (#415, batch 10, 26 November 2026)

- [-] **CUS-415 — Product page on desktop, redesigned (batch 10)** ([#415](https://github.com/ImaJin14/Ndahi-Connect/issues/415)). Owner decisions: [#415 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/415#issuecomment-7182529177).
  - **Implemented, tested, merged and deployed** (PR #495):
    - the drawn desktop product page: the 4:3 photo (with thumbnails when a product has several photos) beside the details, the 40 px title, the price with its pill, the words, quantity with Buy now, the pickup note and the spec rows;
    - **key specs:** each product can have up to 12 label/value rows (English required, French optional), edited in Admin → Edit product → More product details; they fill the drawn rows, followed by the store's warranty and returns. Without key specs, the product's texts show as rows, as before. On phones, key specs lead "Specifications, box contents, warranty".
  - **Not yet:** the key specs entered by the owner for the four products.

### Voucher page for Unlimited bundles (#344, batch 13, 26 November 2026)

- [-] **ADM-344 — Voucher page, redesigned for Unlimited (batch 13)** ([#344](https://github.com/ImaJin14/Ndahi-Connect/issues/344)). Owner decisions: [#344 comments](https://github.com/ImaJin14/Ndahi-Connect/issues/344#issuecomment-7202629546).
  - **Implemented, tested, merged and deployed** (PR #511):
    - an Unlimited voucher's ticket reads "Unlimited data · 7 days · 2 device slots" and "Valid until [date] if not used"; Usage shows time left with a validity bar ("4.5 of 7 days used") and "2 of 2 device slots used"; one whose time ran out reads "Used up" here and in Recent vouchers (owner); data-capped vouchers keep their own terms and usage;
    - the code shows without "NC-" ("K7PM-42XQ"), as drawn; typed either way it works (owner);
    - History says "Created in batch B-1029-01 by Owner" and "Redeemed by J. Fon on an Android phone at AP-Market · receipt emailed"; Details shows "B-1029-01 · 20 codes"; amounts read XAF, as drawn;
    - codes made in Admin from now on (batches and single vouchers) can be used for 90 days, then stop working; codes made before keep working with no date (owner); a reserved code keeps its claim window;
    - the device kind comes from the browser that redeemed the code; the access point comes from the Omada controller, read once a minute when `DEVICE_PLACES_ENABLED=true` and a live controller is saved; the on-site check is `docs/operations/device-places-onsite-test.md`;
    - Print slip, Mark as sold, Resend receipt email and Revoke voucher show in every state; one that can't act says why (owner). Resend receipt email now really sends again (it used to report a failure every time).
  - **Not yet:** a place shown from the live controller, or an admin code past 90 days refused at the HotSpot.

### Voucher print formats and follow-up work (9 November 2026)

- Implemented: removed A4 voucher sheet rendering, selector, CSS and named page size (#208). Bulk and single vouchers default to the same 58mm thermal slip; 80mm remains available. Retired/unknown layout values safely fall back to 58mm.
- Tested: voucher format/authorization unit tests and browser journeys verify bulk/single slips, real QR decoding, 58mm/80mm PDF paper widths, one slip per page and print invocation. Native phone printer selection and physical paper output remain unverified.
- Tracked: shared admin/customer/email voucher design (#205), reliable mobile native printing (#206), and active-voucher account-aware PIN/passkey connection (#207). Those three changes are proposed/tracked, not implemented by the A4 removal.
- Deployment: pending release verification; see the matching PR for final deployment evidence.

- [-] **ADM-392 — Print a batch, redesigned (batch 6)** ([#392](https://github.com/ImaJin14/Ndahi-Connect/issues/392))
  - **Implemented, tested, merged and deployed** (PR #470):
    - every resale batch gets a reference from the server ("B-2511-01": the day in Douala and the batch's number that day), shown as "Print batch B-2511-01";
    - the drawn head, note and tray; the slips stay 58/80 mm thermal, chosen as "Slip width" (owner, 25 Nov);
    - the note says codes work as soon as they're made; Print then reads "Sent to printer", with the preview link kept; English and French.
  - **Not yet:** a batch printed on the real thermal printer from the new screen.

### Use a voucher for Unlimited (#366, batch 14, 27 November 2026)

- [-] **CUS-366 — Use a voucher, updated for Unlimited (batch 14)** ([#366](https://github.com/ImaJin14/Ndahi-Connect/issues/366)). Owner decisions: [claim link only](https://github.com/ImaJin14/Ndahi-Connect/issues/366#issuecomment-7210694424), [done screen without the save card](https://github.com/ImaJin14/Ndahi-Connect/issues/366#issuecomment-7210892609).
  - **Implemented, tested, merged and deployed** (PR #518):
    - the signed-in voucher page adds "Someone bought this for your number? Claim it with your number →" (to Claim a gift); "Have an account? Sign in instead" is left out, since the page is for signed-in customers (owner);
    - after a code works: the tick, "You're connected", "Voucher K7PM-42XQ is active: unlimited data for 7 days on 1 device." from the voucher's own terms, and Start browsing, which signs this phone in to the Wi-Fi when the portal runs on it (it used to redirect straight away); no save-to-account card (owner);
    - the page now sits on the board's 22 px margins and the code's letters are spaced as drawn;
    - a fixed-data voucher keeps its own terms ("5 GB for 7 days on 1 device"); English and French.
  - **Not yet:** a voucher used on a real phone on NDAHI Wi-Fi.

### Unified voucher slip design — issue #205 (9 November 2026)

- Implemented: Generate Vouchers thermal slip is the shared presentation model/HTML for admin and reseller print previews, customer PDF downloads, and voucher emails. PDFs use the same branding, boxed code, QR, package/price, allowance, validity, device/Home access, activation/status and instructions. Only 58mm/80mm widths; customer downloads and email attachment default to 58mm.
- Implemented: email embeds its QR with a CID attachment and includes the canonical thermal PDF. Purchase snapshots win over changed catalogue details. Slips exclude phone/customer/payment identifiers; email greeting and delivery address remain outside the slip. Issued versus print/download status is explicit; current expired/exhausted access is labelled without mutating or reactivating vouchers. Retry payloads remain byte-identical.
- Tested: 74 focused model/PDF/email/provider/ownership tests and all three voucher-print browser scenarios pass, including QR decode, both PDF widths, single-page thermal pagination, privacy and role boundaries. Build/diff checks pass; final release evidence belongs in the matching PR.
- Deployed: PR #210 merged at 216ab3f; all four Render services, exact live API/admin assets and six production smoke groups verified. Physical printer selection, printed-paper appearance, real email inbox/client rendering and real phone/router QR connection remain unverified. #206/#207 remain separate follow-ups.

### Claim a gift for Unlimited (#365, batch 14, 27 November 2026)

- [-] **CUS-365 — Claim a gift, updated for Unlimited (batch 14)** ([#365](https://github.com/ImaJin14/Ndahi-Connect/issues/365)).
  - **Implemented, tested, merged and deployed** (PR #517):
    - an Unlimited gift shows its own terms on the claim page: "Unlimited data · 7 days · 2 device slots. The 7 days start when you choose." (Home WISP: "Unlimited data · 30 days · household sharing."); the server now sends the voucher's access type and device slots with the gift;
    - starting it says "Personal Unlimited started on this phone. It ends 4 Dec." with no data line;
    - a gift shorter than a day reads in hours ("5 hours"), where it used to round to "0 days";
    - the code field is drawn in bold monospace as on the board (a more general input rule had been overriding it);
    - the page follows the customer's language choice (it was always English);
    - a fixed-data gift keeps its own terms ("5 GB · 7 days · 1 device"); English and French.
  - **Not yet:** an Unlimited gift claimed and started on a real phone.

### Mobile voucher printing — issue #206 (9 November 2026)

- Implemented: dedicated authenticated admin/reseller/customer print page; opens synchronously from Print voucher and includes a same-tab fallback. Print is enabled only after QR images/fonts finish and invokes the native dialog directly from the tap. Explicit 58mm/80mm selection and protected single/bulk PDF download, with one slip per page.
- Implemented: iPhone Safari Share → Print/AirPrint network guidance, Android/PDF fallback, no automatic printing, no voucher code in the preview URL, no-store private responses, customer ownership/CSRF and reseller scope checks. Back/forward restoration clears and rechecks private preview content.
- Tested: 44 focused print/PDF/email/provider tests and all three print browser journeys pass. Browser test exercises dedicated preview at 390px, direct print invocation and actual bulk PDF download. Physical phone printer picker and paper output remain unverified and tracked under #116.
- Deployed: PR #211 merged at ea2a3fb; main CI and all four Render deployments passed. Exact live API/admin/customer revisions and print assets verified; six production smoke groups passed. Physical acceptance remains unverified. Account-aware QR connection is separate issue #207.

### Wi-Fi page with the hotspot's name (#404, batch 9, 26 November 2026)

- [-] **CUS-404 — Connect to Wi-Fi, redesigned (batch 9)** ([#404](https://github.com/ImaJin14/Ndahi-Connect/issues/404)). Owner decisions: [#404 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/404#issuecomment-7180266029).
  - **Implemented, tested, merged and deployed** (PR #486):
    - the owner names the hotspot (English and French, up to 40 characters) in Admin → Network setup → More network tools; the change is audited, and the public `/api/status` gives the name to the Wi-Fi page;
    - the page reads "Choose how you'd like to get online at <name>.", or "…to get online." without one; on NDAHI Wi-Fi it still says "You're on NDAHI Wi-Fi";
    - the option hints and the store link measured to the board;
    - English and French.
  - **Not yet:** the name entered by the owner, or the page opened from the RB5009's Wi-Fi sign-in on a real phone.

### Voucher slip as a colour card (#368, batch 13, 26 November 2026)

- [-] **ADM-368 — The voucher slip, redesigned as the colour card (batch 13)** ([#368](https://github.com/ImaJin14/Ndahi-Connect/issues/368)). Owner decisions: [#368 comments](https://github.com/ImaJin14/Ndahi-Connect/issues/368#issuecomment-7202630710).
  - **Implemented, tested, merged and deployed** (PR #512, built on #344):
    - on screen (the batch print page and the voucher page's print preview) each slip is the drawn card: NDAHI Connect, WI-FI VOUCHER and the price; the QR beside the plan, "Unlimited · 7 days · 2 devices", the code without "NC-" and its three steps ("tap I have a voucher", as drawn); "Use before [date] · single use" and "Batch B-1105-02 · [reseller]" (owner);
    - the voucher's own PDF (the account download and the email attachment) is the same card on an A6 page, with the board's fonts bundled (DM Sans and Playfair Display, open licence; owner);
    - printing stays thermal (owner): the Print button's preview, its Download PDF (which phones open in a thermal printer's app) and printing the page itself give the 58 or 80 mm thermal slips as before;
    - one model (`shared-app/voucher-card.js`) gives the screen and the PDF the same words; a long plan name ends in an ellipsis; phones get the card without sideways scrolling.
  - **Not yet:** a PDF printed and a slip read on paper.

### Your saved voucher, as drawn (#367, batch 15, 27 November 2026)

- [-] **CUS-367 — Your saved voucher, redesigned for Unlimited (batch 15)** ([#367](https://github.com/ImaJin14/Ndahi-Connect/issues/367)). Owner decision: [exactly as drawn](https://github.com/ImaJin14/Ndahi-Connect/issues/367#issuecomment-7212012909).
  - **Implemented, tested, merged and deployed** (PR #523):
    - the forest card: "Personal Unlimited · 7 days · 2 devices" (a fixed-data voucher keeps "Weekly · 5 GB · 7 days"), the code without NC- as on the slip, its QR, "Not used yet · valid until 10 Feb 2027" (or "In use · ends …"), and "See what scanning opens →", the page its QR opens;
    - Copy code and Print slip (the slip page has Download PDF), the note, and "Use it on this device now", which resumes this device's connection as Continue did;
    - Download Voucher, the automatic download, "Continue to Dashboard / Wi-Fi", the two links, the long note and the install card are gone (owner);
    - a Personal Unlimited voucher not yet used now opens here (it used to say no voucher was found); the page follows the customer's language; English and French;
    - journeys reach the page through new helpers in `scripts/portal-tabs.mjs`; v1 keeps its page.
  - **Not yet:** a voucher bought, printed and used on a real phone.

### Active-voucher QR connection — issue #207 (9 November 2026)

- Implemented: account-specific, replaceable QR locators open a dedicated connection page. Scanning alone grants no account session; fresh owner PIN or user-verified passkey signs in and issues a single-use, 90-second connection authorization bound to the account, voucher, device and attempt. Main-device designation and existing device limits remain enforced.
- Implemented: ownership/credential changes and QR replacement invalidate locators and queued authorizations. Inactive, exhausted, suspended, preparing and Home bundles have clear outcomes. Legacy printed active-voucher links use the same proof flow; unassigned vouchers keep activation. Missing Wi-Fi identification offers hotspot sign-in, and interrupted router confirmation resumes without duplicate connection requests.
- Tested: 41 focused QR/security/connection/server tests and five QR browser journeys pass, including a signed passkey assertion, replay/expiry/device/account checks, explicit account switching and reload recovery. Full isolated suite previously passed 1,275 tests with 41 conditional local skips; hosted release checks remain pending.
- Deployment: pending PR and hosted verification. Physical phone scanning, printer selection/paper output, real email inbox rendering and real router connection remain unverified.
- Release blocker fixed: record-pager permission/error messages and retry buttons now wrap on narrow admin screens. The existing cash browser check waits for record requests to settle and reports overflowing elements on failure; owner/reseller checks pass at 320px and 1280px.

### Customer portal and public store redesign — PR #227 (12 November 2026)

- Implemented: all 33 customer artboards from `docs/redesign/screens/` in the opt-in v2 portal (`customer-app-v2`, `?ui=new` or the `ndahi_ui` cookie). Account is a hub whose sections open as their own pages. Activity rows expand to the existing payment actions. The in-portal shop uses the existing account store API. Every screen was compared with its artboard a second time and brought closer, and the local preview lists every customer and store artboard beside the build. Deviations from the canvas (no Language control, no location data, catalogue fields in place of spec rows, the thermal voucher slip) are noted per screen in the PR.
- Implemented: the public store (`store-app`) is restyled in place to the guest artboards with the kit's tokens only. It has no v2 opt-in, so it changes for every visitor on merge; the owner asked for this.
- Tested: the full v2 browser suite (18 npm scripts, including voucher print, store and authentication journeys), v1 runs of every edited journey (12 scripts), `npm run check` and `npm test` (1,266 pass, 0 fail). Journeys reach v2 sub-pages through `scripts/portal-tabs.mjs` helpers.
- Deployment: not deployed; draft PR #227, stacked on #226. Not yet tried on a real phone, including the new hotspot choice page on NDAHI Wi-Fi.

### Activity on phones (#395, batch 8, 26 November 2026)

- [-] **CUS-395 — Activity, redesigned (batch 8)** ([#395](https://github.com/ImaJin14/Ndahi-Connect/issues/395)). Owner decisions: [#395 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/395#issuecomment-7178822585).
  - **Implemented, tested, merged and deployed** (PR #482):
    - the drawn phone list: the filter in its sage track, the waiting banner ("Approve it on your phone, then tap here to check", which opens the waiting payment), and rows with their date and how they were paid ("Today · MTN MoMo", "5 Nov · MTN MoMo · Receipt", "8 Nov · Orange Money") and their status pills;
    - payments still open in place, with the status check, receipt and refund request (owner, 26 Nov). A waiting row the customer has opened now updates when its payment window ends;
    - "Voucher redeemed" rows for the codes the customer entered (not those bought with their own payment, a store order's free month or a bulk gift from staff), dated when first used, opening Internet's vouchers;
    - the rules link under the list removed, as drawn; status words capitalised on the first letter only, so French reads "En attente";
    - English and French.
  - **Not yet:** checked by the owner on a phone with real payments and orders.

### Activity on desktop (#394, batch 8, 26 November 2026)

- [-] **CUS-394 — Activity on desktop, redesigned (batch 8)** ([#394](https://github.com/ImaJin14/Ndahi-Connect/issues/394)). Owner decisions: [#394 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/394#issuecomment-7178823165).
  - **Implemented, tested, merged and deployed** (PR #483):
    - the drawn desktop page: the 12 px eyebrow and 40 px "Payments and orders." with the filter beside them, the banner in the desktop's words ("1 payment waiting for approval. Approve the prompt on your phone, then check it here."), and the table card with the board's column widths;
    - the rows named as drawn ("Order NS-2611-0088 · TP-Link CPE210", "Voucher K7PM-42XQ redeemed"), with a last column of Check, Track, Receipt or View: Check and Receipt open the payment in place, Track and View open the order, View opens Internet's vouchers for a code (owner, 26 Nov);
    - between 768 and 1280 px every row shares the same columns, and long names are cut short with an ellipsis;
    - English and French.
  - **Not yet:** checked by the owner on a desktop browser with real payments and orders.

### Sign-in cutover to PIN and passkey — redesign Phase 6 (13 November 2026)

- Implemented: administrators sign in with email (or username) + PIN, then confirm with a passkey. The passkey step is single use, expires after five minutes and is bound to current credentials. Administrators without a passkey add one on the sign-in page; this is required after the retirement marker and offered before it. Passkey-only sign-in is refused after the cutover. Self-service sign-in email; owner removal of a staff member's lost passkeys; owner removal of a customer's lost passkeys through the audited support-recovery form. v2 customer sign-in leads with phone + PIN, with the voucher code as the second path. v1 admin sign-in handles the passkey step. See `docs/operations/phase6-sign-in.md`.
- Tested: `test/phase6-sign-in.test.mjs`, updated retirement tests, `scripts/check-phase6-sign-in-journeys.mjs` (virtual authenticator), the full v2 browser suite, v1 runs of the edited journeys, `npm run check` and `npm test`.
- Not deployed. The cutover (`scripts/authenticator-retirement.mjs --apply`) has not run on staging or production. Not tried with a real phone or security key.

### Customer detail for Unlimited (#341, batch 13, 26 November 2026)

- [-] **ADM-341 — Customer detail, redesigned for Unlimited (batch 13)** ([#341](https://github.com/ImaJin14/Ndahi-Connect/issues/341)). Owner decisions: [#341 comments](https://github.com/ImaJin14/Ndahi-Connect/issues/341#issuecomment-7203772390).
  - **Implemented, tested, merged and deployed** (PR #513, built on #344):
    - the head shows the number masked ("+237 6•• •• 12 45"), as drawn (owner); Overview has Time left ("2 days 14 h"), Device slots ("2 of 2 used"), Ends and Home WISP router ("None registered"); data-capped bundles keep data left and devices;
    - the board's support actions, each confirmed and audited: Send PIN reset email (the customer's own Forgot PIN link to their confirmed email, or the reason it can't; owner), Remove lost passkeys (for every customer; with none it says so), Give a voucher, Revoke current subscription and Suspend; Change number stays for owners (owner, after a correction: it's the only place to change a customer's number); Print active voucher and the support code left (the voucher's page prints; the support code is in the old admin);
    - Devices lists each Personal Unlimited slot as drawn ("Slot 1 · Android phone · ••:••:••:4F:A2:10 · online at AP-Market since 08:12" or "offline, last seen 09:40") with Revoke device (a reason, then "being removed" until the router confirms) and the customer's replacements; the last time a device was seen is kept when the router's device list drops it.
  - **Not yet:** a reset link received on a phone, or a slot revoked on the live router.

### API optimization phase 1 — PR #290 (18 November 2026)

- Cause measured: every request loaded, re-serialized and often copied the whole database, so cost grew with stored data; most transactions held the global lock exclusively; the Home (15 s) and checkout (3 s) polls multiplied it; the billing worker re-checked unsendable receipts on every pass. Production sample on 18 November before the change: `GET /api/plans` median 821 ms (max 5.0 s), signed-out bundle status 1,061 ms and dashboards ~1,070–1,100 ms, against a 155 ms floor for a request that never touches the database.
- Implemented: targeted reads and transactions in the PostgreSQL store (dependent row selection, shared lock, full-state rerun if a callback writes outside what it loaded). Snapshots are no longer deep-copied. Targeted: plans, status, the customer CSRF check, bundle status, payment status with its billing checks, and the billing worker's per-payment steps. A 30-second housekeeping worker replaces cleanup on public reads. Switch: `STORE_TARGETED_READS=false`.
- Tested: `npm test` with PostgreSQL 17, 1,380 of 1,380 (0 skipped). On/off response equivalence on one database. Security regressions (`test/targeted-reads-security.test.mjs`, in-memory and PostgreSQL): own-cookie session lookup, CSRF, payment and bundle ownership, parameterized filters; CodeQL and secret scanning pass. v2 billing, plan, pending, subscription, payment-network, status, payment-failed and gift journeys pass. Hosted CI and redesign regressions pass. Local PostgreSQL 17 at 40,000 payments: bundle status 1,278 → 3 ms, payment status 5,870 → 3 ms, plans 1,279 → 0.7 ms, 16 simultaneous Home polls 20.3 s → 37 ms, one billing pass 225.6 → 2.1 s (`scripts/benchmark-api-reads.mjs`).
- Deployed: merged as `f31cd8f`, live on all four services at 17:39 UTC on 18 November; production smoke checks pass. Production sample after warm-up (median, before → after): plans 821 → 166 ms, status 620 → 172 ms, signed-out bundle status 1,061 → 168 ms, signed-out dashboards ~1,070–1,100 → 349–446 ms, against a 155–159 ms network floor. Occasional ~2 s spikes remain behind workers' exclusive lock (phase 3).
- Not yet verified: signed-in timings in production, a busy evening, and error-rate or expiry monitoring after the switch. The dashboard, account/admin pages, workers and customer writes are later phases in the plan.

### Home WISP routers and the reconcile pass (#340, batch 13, 26 November 2026)

- [-] **ADM-340 — Home WISP routers, redesigned, with a reconcile pass (batch 13)** ([#340](https://github.com/ImaJin14/Ndahi-Connect/issues/340)). Owner decisions: [#340 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/340#issuecomment-7202632406).
  - **Implemented, tested, merged and deployed** (PR #514):
    - the drawn page (Admin → Network → Home WISP routers, now in every owner's and operator's menu): Reconcile now and when it last ran, the four counts, each router with its MAC masked to the last three octets, Online / Offline / Disconnected, Sharing / Sharing (idle) / Withheld / Removed with why, Revoke (a reason, confirmed, audited), recent changes and the rule; the NDAHI Home pilot import and readiness check left the new admin (owner; still in the old admin);
    - the reconcile pass (`lib/home-reconcile.mjs`): every 5 minutes, within a minute after a failed Home change and on Reconcile now, it reads the router's Home users (read only), revokes stale exceptions (ended, revoked or an older router's) and retries withheld changes, all through the Home worker's existing operations; off while Home WISP is off (owner: router work, no mock-router tests);
    - on-site plan: `docs/operations/home-wisp-reconcile-onsite-test.md`.
  - **Not yet:** Home WISP turned on, or the reconcile checked on the test HotSpot.

### Receipt emails waiting on the customer — PR #291 (18 November 2026)

- Implemented (owner-approved): a receipt blocked on a missing email or on transactional email being off is checked hourly instead of every 30-second billing pass, and on the next pass once the customer confirms an email or turns transactional email back on. Receipts whose delivery stopped for good, or that wait for a retry or a live lease, are no longer picked.
- Tested: new receipt backoff tests including the real notification-settings route; security regressions (own session and CSRF required, no cross-customer release, never to an unconfirmed address); `npm test` with PostgreSQL 1,383 of 1,383 before the security test.
- Deployed: merged as `ec7cbf2` on 18 November; CI and redesign regressions pass on `main`; live with #292 from 18:00 UTC. Not yet observed in production data.

### Buy a bundle on a phone (#348, batch 13, 26 November 2026)

- [-] **BUY-348 — Buy a bundle on a phone, redesigned (batch 13)** ([#348](https://github.com/ImaJin14/Ndahi-Connect/issues/348)). Owner decisions: signed out [exactly as drawn](https://github.com/ImaJin14/Ndahi-Connect/issues/348#issuecomment-7202633144), [stay in Buy a bundle after paying](https://github.com/ImaJin14/Ndahi-Connect/issues/348#issuecomment-7204422528), [Home WISP and no Wi-Fi details](https://github.com/ImaJin14/Ndahi-Connect/issues/348#issuecomment-7204666631).
  - **Implemented, tested, merged and deployed** (PR #515), once the Unlimited catalogue is on sale (the legacy catalogue keeps today's page):
    - step 1: Personal Unlimited / Home WISP tabs, How long? and How many devices? (combinations not offered are disabled), the bundle's card, the rule and Continue with the price; 7 days for 2 devices first;
    - step 2, Review and pay: Pay with MTN MoMo / Orange Money, the Mobile Money number (the account's masked until used), Bundle Price, Mobile Payment Fee (2%) and Total to Pay from the server's quote (or the fee in the operator prompt), the wallet notice and Pay Now; no name field, policy text or acknowledgement (as drawn);
    - step 3, Approve on your phone, with Check status and "Payment didn't go through?"; then Payment received while this device's Wi-Fi starts the bundle, and You're online with Go to my home, View receipt and, for Home WISP, Register my home router; without this device's Wi-Fi details the voucher page connects it, as before; signed out, PIN setup follows as before;
    - signed out exactly as drawn: no Customer login link.
  - **Not yet:** the Unlimited catalogue switched on, or a bundle bought and connected on a real phone.

### Low Mobile Money balance notice — PR #292 (18 November 2026)

- Constraint: no provider lets NDAHI read a payer's balance before the request (MeSomb's and MTN's balance endpoints report the merchant's own account).
- Implemented: an operator refusal for the balance (MeSomb HTTP 400 `subscriber-insufficient-balance`, or balance-or-limit answers such as `CUSTOMER_BALANCE_INVALID`, recorded as `check_balance`) closes the payment at once as a confirmed failure with no money taken, shows the canvas "Not enough Mobile Money" screen, and lets the customer pay again immediately. Other submission errors stay uncertain. Refusals do not count towards provider-failure alerts. Screens match the canvas exactly (owner decision, 18 November): no pre-payment reminder and no extra failure view.
- Tested: provider-code mapping, the real MeSomb SDK with a stubbed 400, billing, purchase API, a live browser refusal at 390 px plus every failure view at 390/1280 px; security regressions (refusals cannot be forged, wording alone never closes a payment, a later confirmed payment still activates); `npm test` with PostgreSQL 1,388 of 1,388; v2 billing, plan, pending, payment-network, gift and French journeys pass.
- Deployed: merged as `83e5567`, live at 18:00 UTC on 18 November; CI, redesign regressions and deployment smoke checks pass. The live portal serves the canvas failure screen with no reminder. Not yet verified with a real low-balance MTN or Orange Money payment.

### Usage tracking through router restarts — PR #294 (18 November 2026)

- Problem reported by the owner: staff could not see customers' actual consumption, and usage was not tracked properly on fixed-quota plans. Causes found in code: (1) RouterOS restarts hotspot user counters on reboot or user re-creation; readings below recorded usage were ignored, so usage froze and the router's `limit-bytes-total` allowed the whole quota again; (2) a usage read dead-lettered after about an hour of router outage and was never queued again without an operator replay; (3) admin Customers showed only "data left" for fixed plans and nothing showed when usage was last read.
- Implemented: readings carry the user's own counters; a restart (counters went down, or a total below recorded usage for 45 s or more) keeps prior usage in `routerUsageOffset`, adds new readings, and re-syncs the router limit to the data left. Usage reads back off to at most 5 minutes and resume 15 minutes after dead-lettering. Admin Customers shows data used on every plan; voucher detail shows when usage was last read and warns after ten minutes.
- Tested: 6 new usage-tracking tests (restart, single dip not counted twice, earlier restarts found, limit validation, backoff and recovery, adapter counters); `npm test` with PostgreSQL 1,405 of 1,405; admin and connection browser journeys pass.
- Deployed: merged as `543be72`, live at 18:56 UTC on 18 November; CI, redesign regressions and deployment smoke checks pass; live admin assets verified.
- Not yet verified: on the real router. That hotspot counters restart on reboot comes from MikroTik forum reports. Reboot the router once with an active test voucher and confirm usage keeps rising and the router's limit drops to the data left.

### API surface verification audit & contract coverage (18 November 2026)

- Implemented: added static frontend-to-backend route/link auditor ([`scripts/check-api-surface.mjs`](../scripts/check-api-surface.mjs)) wired into `npm run check` (`check:api-surface`) and documented the Page→Action→API inventory in [`docs/reviews/api-verification-plan-and-matrix-2026-11-18.md`](reviews/api-verification-plan-and-matrix-2026-11-18.md).
- Implemented (bug fixes): added `POST /api/account/device-management/current/reset` and `POST /api/account/device-management/nickname` to `customerCsrfPaths` (`lib/api/state.mjs`), and added `/api/admin/profile/password` and `/api/admin/profile/pin` to `selfServicePaths` (`lib/api/admin.mjs`) so `operator`, `reseller`, and `auditor` roles can update their own password/PIN. Extended [`scripts/check-deployment.mjs`](../scripts/check-deployment.mjs) and `.github/workflows/deployment-smoke.yml` with optional `STORE_APP_URL` / store-app and public-config checks (`main - ndahi-store`).
- Tested (in-memory & Chromium): `node scripts/check-api-surface.mjs --strict` reports 0 unmatched `/api/*` paths, 0 broken HTML links, and 0 findings across 18 `customer-app-v2`, 15 `customer-app`, 4 `admin-app-v2`, 4 `admin-app`, and 1 `store-app` HTML pages (147 frontend endpoints, 161 backend literals, 67 `customerCsrfPaths`). Added [`test/api-contract-matrix.test.mjs`](../test/api-contract-matrix.test.mjs) (8 tests, including PostgreSQL contract matrix guarded by `TEST_DATABASE_URL`) and [`test/redesign-browser/api-smoke-actions.test.mjs`](../test/redesign-browser/api-smoke-actions.test.mjs) (Playwright Chromium flows covering customer/store/admin cold routes, simulated `503` recovery, 5-tab mobile nav + profile edit, admin operator password/PIN change + re-login, and owner 12-view sweep + bundle create/delete). Local `npm test`, `npm run check`, `npm run check:ui-v2`, and `npm run check:providers` pass after code changes (`55` PostgreSQL tests skipped locally because `TEST_DATABASE_URL` is unset; CI runs them against `postgres:17`).
- Live smoke (not yet deployed from this branch): `check-deployment.mjs` against production (`portal`, `admin`, `store`, `api`) passed all 6 checks prior to committing; staging (`staging-portal`, `staging-admin`, `staging-api`) failed with `ENOTFOUND` (staging services not yet provisioned). Live real-router / live Mobile Money / physical handset verification remains unexercised by this audit.

### Mobile Money fee and total before paying — PR #299, issue #297 (19 November 2026)

- Problem: MeSomb is asked with `fees: false`, so customers approve the price plus a fee they were never shown. A balance that covered the price but not the fee failed with a message that named only the price.
- Fee source: MeSomb has no fee quote before a charge (SDK 3.0.2 and its API schema: `getPricing()` documents only the application key and name). It reports `fees` and `trxamount` on a transaction. The owner chose a per-network rule on the API (`PAYMENT_FEE_MTN`, `PAYMENT_FEE_ORANGE`), checked against MeSomb's real fees with the read-only `scripts/check-payment-fees.mjs`.
- Implemented:
  - one server quote (`lib/payment-fees.mjs`), carried by the plan lists and the store catalogue (per quantity);
  - the quoted `fee` and `total` saved on payments and store orders, with `amount` still the price sent;
  - MeSomb's fee recorded from successful transactions, with mismatches logged;
  - v2 buy, gift, renew, failure and both store checkouts per `docs/redesign/screens/`, plus a minimal v1 change;
  - low-balance and check-balance wording with the total, receipts with the fee line, EN and FR strings.
  - Without a rule, screens say "plus the Mobile Money fee shown in your prompt".
- Tested:
  - unit and API tests (`test/payment-fees.test.mjs`, `test/payment-fee-disclosure.test.mjs`);
  - browser test `test/redesign-browser/payment-fee-disclosure.test.mjs` at 390 px in English and French;
  - updated gift, renewal and payment-failed browser tests.
  - Full results are in the PR.
- Deployed: merged as `ebb67c8` (with the designs, #298 `d23dada`) and live on 19 November; CI, redesign regressions and deployment smoke checks pass. No fee rule is set, so screens show "plus the Mobile Money fee shown in your prompt".
- Not verified against MeSomb: the owner observed 600 FCFA on 30,000 (2.00%) and 102 FCFA on 5,000 (2.04%), which no single simple rule explains. Run `node scripts/check-payment-fees.mjs` in the API's Render shell before setting `PAYMENT_FEE_MTN` and `PAYMENT_FEE_ORANGE`. A staging payment with a balance between the price and the total is still to be done.
- Not fixed here, found in passing: the decorative MTN/Orange badges over the network list on the v2 buy page fail contrast (white on orange, 2.63:1). The v2 buy and gift pages, and the public store, are English-only today, so their French fee strings are reached only when the page language is French.

### Card payments through Flutterwave (PR #728, 6 December 2026)

- [-] **PAY-728 — Pay by card on Flutterwave's card page, beside MTN MoMo and Orange Money** (PR [#728](https://github.com/ImaJin14/Ndahi-Connect/pull/728); owner's request of 6 Dec, rules in `docs/redesign/decisions.md`, "Card payments through Flutterwave").
  - Implemented: a Card choice on Buy a bundle, Buy for someone else, Renew and both store checkouts, with an email for the receipt, a "Card Payment Fee" line and Flutterwave's notice; the "Pay with your card" wait screen; "Card payment not finished" and "Card declined"; the card on the receipt, in Activity and in admin ("Card · Visa •••• 4242"); a card row in the cash report.
  - Off by default: card is offered only with `CARD_PAYMENTS=on`, a valid `PAYMENT_FEE_CARD` rule and `FLW_SECRET_KEY` + `FLW_SECRET_HASH`. Flutterwave's dashboard needs the webhook `<API_URL>/api/webhooks/flutterwave` with the same hash (`docs/operations/billing-experience.md`).
  - **Implemented and tested:** unit and API tests (`test/card-payments.test.mjs`, payment fee checks) and the card browser journey (`npm run check:card:browser`, seven flows on v2, also run with #725 and #729 merged in). Captures of every card state next to its board, in English and French, are on the PR.
  - **Merged and deployed** (PR #728, merge `36830761`, served on production from 07:17 UTC on 6 Dec; smoke checks passed).
  - **Switched on in production.** The API's settings were already in place, so Card is offered from this deploy. `/api/plans` quotes a card price for all 20 plans, with a fee of about 5.724% of the total collected (16 XAF on 250 XAF, 243 XAF on 4,000 XAF).
  - **Not verified against Flutterwave:** no real card has been charged, declined or refunded, and the webhook in Flutterwave's dashboard has not been confirmed.

### Card payment pass on NDAHI Wi-Fi (#733, 6 December 2026)

- [-] **PAY-733 — The card page opens in the Wi-Fi sign-in pop-up through a short payment pass** ([#733](https://github.com/ImaJin14/Ndahi-Connect/issues/733)). This is the owner's choice of 6 Dec. The code was first written in #732, which was replaced by a single-commit PR because of a secret-scan finding in its history.
  - The problem: on NDAHI Wi-Fi, a phone without a bundle reaches only the portal and the API, so neither Flutterwave's card page nor the bank's 3-D Secure page loaded.
  - Built:
    - Before opening the card page, Buy a bundle, Buy for someone else and the store checkout ask the API for a pass for this phone. The card page then opens in the same tab.
    - The router gives that phone its own HotSpot login (`ndahi-pass-…`) for `CARD_PAYMENT_PASS_MINUTES` (default 10), HTTPS only. It allows one pass per payment and 3 per device an hour.
    - The pass ends when the payment is paid, declined or cancelled, through the `revoke_card_pass` command; when a bundle connects the phone; or by the router's own scheduler.
    - A refusal stays on the card wait screen with one of three sentences, in English and French.
    - `CARD_PAYMENT_PASS=off` opens the card page as before.
  - Gated on the router: no pass is given until both rules from `docs/operations/card-payment-pass.rsc` are present. Until then, a customer who picks Card on the Wi-Fi is told the card page can't open there.
  - **Implemented and tested:** `test/card-payment-pass.test.mjs` and the card browser journey, with all 8 flows passing, including the pop-up pass and its refusal.
  - **Merged and deployed** (PR #734, merge `21906b8f`, served on production from 09:44 UTC on 6 Dec; smoke checks passed). On production the pass stays inactive until the router rules are run, so a phone on the Wi-Fi that picks Card is told the card page can't open there.
  - Design: captures of the three wait screens next to their boards are on the PR. The refusal sentences aren't on the canvas; the owner's go-ahead is [recorded here](https://github.com/ImaJin14/Ndahi-Connect/issues/733#issuecomment-7455012972).
  - **Not physically verified:**
    - the router rules haven't been run on the RB5009;
    - no phone has opened the card page through a pass.
  - **Open risk:** for up to 10 minutes, a pass lets the phone reach any HTTPS site, not only Flutterwave. At 3 passes an hour per device, that is up to 30 minutes an hour without a bundle, more for a phone that changes its MAC address.

### Buy for someone else, Unlimited and the 2% fee (#364, batch 14, 27 November 2026)

- [-] **BUY-364 — Buy for someone else, updated for Unlimited and the Mobile Money fee (batch 14)** ([#364](https://github.com/ImaJin14/Ndahi-Connect/issues/364)). Owner decisions: [every offer as a card](https://github.com/ImaJin14/Ndahi-Connect/issues/364#issuecomment-7210693173), [keep #255's wording](https://github.com/ImaJin14/Ndahi-Connect/issues/364#issuecomment-7211152463).
  - **Implemented, tested, merged and deployed** (PR #519):
    - step 2 lists every offer on sale as a card; an Unlimited card reads "Unlimited · 7 days · 2 devices" (Home WISP: "Unlimited · 30 days · household sharing", shown only while Home WISP is on); prices in XAF;
    - over the button: Bundle Price, Mobile Payment Fee (2%) and Total to Pay from the server's quote, the wallet notice with the total in bold, and Pay Now; a network without a verified fee shows the price and says the fee is in the operator prompt;
    - the waiting screen says "An MTN MoMo request for 4,080 XAF (incl. 80 XAF fee) …"; failure messages use XAF;
    - the gift's code shows without "NC-", as on the slip (#368);
    - the page follows the customer's language choice (it was always English); English and French;
    - fixed-data bundles keep their own card line ("5 GB · 7 days") while the legacy catalogue is on sale.
  - **Not yet:** a gift bought with real Mobile Money for each kind of number.

### Shop checkout on phones (#397, batch 8, 26 November 2026)

- [-] **CUS-397 — Shop checkout, redesigned (batch 8)** ([#397](https://github.com/ImaJin14/Ndahi-Connect/issues/397)). Owner decisions: [#397 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/397#issuecomment-7178824960).
  - **Implemented, tested, merged and deployed** (PR #481):
    - the drawn checkout: the account's details masked ("Amina N. · +237 6•• •• 12 45"), the collection box, MTN MoMo or Orange Money, and the number masked until it is used; then price · Mobile Payment Fee (2%) · Total to Pay, the wallet notice and Pay Now on a bar at the bottom, as the bundle checkout shows them (24 Nov brief). Without a fee quote, the fee is shown in the operator prompt;
    - after Pay Now, the drawn "Waiting for payment" screen (Check status, Change payment) and "Order placed" screen (View order, Back to shop), at `#checkout/<product>/<quantity>/<order>`, so a refresh keeps them;
    - Change payment (owner, 26 Nov): a new `POST /api/account/store/cancel` asks the provider first, then cancels the account's own unpaid order and puts its device back into stock, and the form opens for a fresh request. A payment approved anyway goes to review for a refund, as a late payment on an expired order does;
    - English and French.
  - **Not yet:** a real Mobile Money checkout, Change payment and collection tried on the live portal.

### Renewal moments for Unlimited (#359, batch 14, 27 November 2026)

- [-] **CUS-359 — Renew on Home, updated for Unlimited and the 2% fee (batch 14)** ([#359](https://github.com/ImaJin14/Ndahi-Connect/issues/359)). Owner decisions: [running low kept for fixed-data bundles; slot counts from the catalogue](https://github.com/ImaJin14/Ndahi-Connect/issues/359#issuecomment-7210693595), [the push stays the phone's notification](https://github.com/ImaJin14/Ndahi-Connect/issues/359#issuecomment-7210893153).
  - **Implemented, tested, merged and deployed** (PR #520):
    - an Unlimited bundle's card shows its terms ("Personal Unlimited · 7 days · 2 devices"), the time left ("19 h left · ends 18:03 tomorrow") with a bar of the time gone, and "Data is unlimited until then. Your next bundle can be bought the moment this one ends."; ended, "Ended today at 18:03" with the bar full in grey; never a data figure;
    - "Buy the same bundle again" with "4,080 XAF incl. 2% payment fee · MTN MoMo 6•• •• 12 45" from the server's quote, or the price and the fee in the operator prompt;
    - the ended tip lists the slot counts on sale ("Personal Unlimited comes with 1, 2, 3, 4, 5 or 6 device slots. For a home router, choose Home WISP Unlimited.");
    - the Home bundle status now carries the bundle's access type and device slots;
    - fixed-data bundles keep their moments, running low included (owner); the push texts already match the board; English and French.
  - **Not yet:** the Unlimited catalogue switched on, or a renewal checked on a real phone.

### Order tracking on phones (#406, batch 9, 26 November 2026)

- [-] **CUS-406 — Order tracking, redesigned (batch 9)** ([#406](https://github.com/ImaJin14/Ndahi-Connect/issues/406)). Owner decisions: [#406 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/406#issuecomment-7180264893).
  - **Implemented, tested, merged and deployed** (PR #487):
    - the drawn page: the item with how it was paid ("38,000 FCFA · Orange Money"), the centred collection code, the steps with when each happened ("Paid 8 Nov, 10:14", "Prepared and tested 9 Nov, 16:02"), and Receipt and Get help at the foot;
    - new orders get a 6-digit collection code, shown "739 204", unique among open orders; older orders keep their 10-character codes (owner, 26 Nov);
    - "Held for you until <date>" on a ready order, from "Days we hold a ready order" in the store settings (default 14, 1 to 90); nothing happens automatically when it passes (owner, 26 Nov). Saving the settings from the frozen v1 admin keeps the value;
    - the order's view gives the paid, ready and collected times; English and French.
  - **Not yet:** a real order collected with a 6-digit code at the shop.

### Receipt with payment and Wi-Fi apart (#369, batch 14, 27 November 2026)

- [-] **BILL-369 — The receipt, redesigned: payment vs Wi-Fi, the confirmed fee and debit, a copyable reference (batch 14)** ([#369](https://github.com/ImaJin14/Ndahi-Connect/issues/369)). Owner decisions: [short numbers, "Total paid" for a quoted fee, "Starts at first connection"](https://github.com/ImaJin14/Ndahi-Connect/issues/369#issuecomment-7210694009).
  - **Implemented, tested, merged and deployed** (PR #521):
    - two tiles: Payment ("Confirmed · 24 Nov, 14:32") and Wi-Fi ("Active since 14:33", "Activating…", or "Starts at first connection" for a bundle saved until it's first used); a receipt never says Wi-Fi is active before it is;
    - new receipts are numbered "NC-2411-0457" (per month, Douala time), with the NDAHI payment ID "NC-PAY-2411-0457"; the month's counter is a store setting, so two receipts at once never share a number; receipts already issued keep theirs (owner);
    - "Total debited (confirmed by MTN)" with Bundle Price, Mobile Payment Fee and Total debited when the provider reported its charge; otherwise "Total paid" with the quoted amounts (owner); amounts in XAF;
    - the bundle's own terms ("Personal Unlimited · 7 days · 2 devices", "7 days, from first connection"; a fixed-data bundle keeps "Weekly · 5 GB · 1 device"), Paid with "MTN MoMo · 6•• •• 12 45";
    - the provider reference, or the NDAHI payment ID when there is none, with Copy (the exact reference); English and French.
  - **Not yet:** a receipt read after a real MeSomb payment (with and without the provider's fee report).

### Insights data recording (#262, 20 November 2026)

- **Implemented** (PR #308, merged as `69f665a`):
  - **Hourly devices online:** each completed router usage sync records the devices online.
  - **Funnel:** the v2 portal counts anonymous Wi-Fi page → signed in → payment started → paid steps by design variant.
  - **Insights API:** `GET /api/admin/insights` now returns `devices` (the average and peak for each hour of the day) and `funnel` (counts per variant).
  - **Access-point load:** stays unavailable. The EAPs run standalone (`OMADA_MODE=standalone`), so no measured load reaches the API, and none is estimated.
- **Tested:**
  - `npm test` with PostgreSQL: 1,468 of 1,468, including 20 concurrent beacons on PostgreSQL with no count lost.
  - The redesign browser suite, including a new-buyer visit from the Wi-Fi page to paid.
  - Hotspot, billing, portal, admin app and admin authorization journeys on v2 and v1.
- **Deployed** on 20 November; the production smoke check passed on `b44a8f9` at 18:47 UTC. Data collects from then on.
- **Still to do:** the AdminInsights screen, the rest of #262, once a few busy evenings are recorded.

### Insights screen (#382, batch 7, 25 November 2026)

- [-] **ADM-382 — Insights, redesigned (batch 7)** ([#382](https://github.com/ImaJin14/Ndahi-Connect/issues/382)). Owner decisions: [#382 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/382#issuecomment-7171758505).
  - **Implemented, tested, merged and deployed** (PR #477):
    - a new owner-only screen at `#insights` and its side-menu item, from `GET /api/admin/insights`; nothing is sample data;
    - the API adds the screen's figures (`lib/insights-summary.mjs`): revenue, bundles sold and paying customers, each against the previous period of the same length, and "bought again within 2 days" (of customers whose bundle ended, those who bought another no later than 2 days after it ended), in points;
    - revenue per day (weekly bars for 90 days), devices online by hour with the busiest three hours, access-point load "Not measured yet" with "Starlink at peak" from the Connections checks (#380), and Wi-Fi page → paid by design with the computed note (no guessed reason);
    - every chart has a text alternative; styles are set through the DOM, as the page's CSP refuses style attributes;
    - English and French.
  - **Not yet:** read by the owner with a few weeks of recorded evenings; Starlink at peak appears once #380's uplink readings are recorded on the live router.

### Open PRs taken over and merged (19 November 2026)

The owner asked for every open PR to be made ready and merged. The four Codex drafts came from the other PC; their claims were reclaimed on the owner's instruction. Owner decisions are recorded in `docs/redesign/decisions.md`: outage time back, shared speed limits, early-redeemed reseller codes, and issue price and commission.

- **#284, logger privacy test (#243, closed).**
  - Implemented: the test no longer fails when a request ID happens to contain the PIN digits.
  - Merged as `e45fcf1` after an update from `main`; CI passes.
- **#288, Insights API (#262, first slice).**
  - Implemented: `GET /api/admin/insights`, owner only, registered in the admin router. It returns recorded daily collections. Device counts, AP load and the funnel are reported unavailable, never estimated.
  - Tested: an end-to-end role test.
  - Deployed: merged as `bd23962`; live and answers 401 without a session.
  - Not done: the AdminInsights screen and the three missing data series. #262 stays open.
- **#285, reseller cash sales (#261, server).**
  - Implemented: reseller home data, audited and idempotent "Cash received" and "Ask for more codes" actions, and the owner's view of stock requests. Early-redeemed codes count as sold at their issue price.
  - Tested: the decision tests; `npm test` with PostgreSQL passes, 1,434 of 1,434.
  - Merged as `f2ae6a5`.
  - Not done: the draft screen, which revealed the code only after cash was recorded, contrary to the design. It is saved on `feat/reseller-home-screen` and must be rebuilt to ResellerHome exactly. #261 stays open.
- **#287, outages (#259, server).**
  - Implemented: the outage server built on 14 November (post, update, close, public notice, notifications, time back with fresh proof), merged with the review's fix. Time back never revives an old bundle beside a newer one: ambiguous customers are held for staff review. Time back is the full outage length, rounded up to the hour.
  - Tested: `npm test` with PostgreSQL passes, 1,442 of 1,442.
  - Deployed: merged as `0185f3b`; live; `/api/outage` answers.
  - Not done: the PhoneOutage and AdminOutage screens, which exist on `feat/outages-screens` (14 Nov) but are unmerged and 121 commits behind. #259 stays open.
- **#286, bundle speed limits (#263, server).**
  - Implemented: vouchers record the plan's speed at issue. One RouterOS simple queue per bundle is shared by its devices and kept current by the usage sync. It is off unless `ROUTER_SPEED_LIMITS=on`.
  - Tested: `npm test` with PostgreSQL on the combined code passes, 1,462 of 1,462.
  - Merged as `bcb6488`.
  - Not physically verified: run the RB5009 check in `docs/operations/router-command-queue.md`, including FastTrack, before turning it on. The AdminBundleEdit fields are still to do. #263 stays open.

### Reseller home screen (#261, 20 November 2026)

- **Implemented** (PR #306, merged as `b44a8f9`; #261 closed):
  - On a phone, a reseller's Home in admin v2 is the ResellerHome screen: codes in hand, sales this week, what they owe NDAHI, and Your money.
  - "Sell a code" shows the code and its QR first; "Cash received" then records the sale once. A sale whose answer was lost comes back with the same code, and the retry cannot record it twice.
  - "Ask for more codes" now reaches the owner as a notification that opens Resellers.
  - All amounts come from the server.
  - Wider screens keep the admin shell, because the design is phone-only.
- **Tested:**
  - `npm test` with PostgreSQL: 1,463 of 1,463.
  - The redesign browser suite, including keyboard order, focus rings and contrast.
  - Admin app, cash and admin authorization journeys on v2 and v1.
  - Captures are in `docs/reviews/reseller-home-2026-11-19`.
- **Deployed** on 20 November; the production smoke check passed on `b44a8f9` at 18:47 UTC.
- **Not yet checked on a reseller's real phone.**

### On-site checks still to do after closing #116, #143 and #178 (19 November 2026)

On 19 November the owner closed these issues as implemented: their code is merged and deployed, and only on-site or owner checks remain. Those checks are tracked here and are not yet verified:

- [ ] **Thermal slips (#116):** print 58 mm and 80 mm slips on the real thermal printer, adjust its settings until the code and QR come out sharp, and confirm a phone scans the printed QR. Code: #182, #209, #210, #211, #241.
- [ ] **Release acceptance (#143):** on real devices, confirm a router-confirmed connection with genuine internet browsing, a real Mobile Money payment with its email receipt, a closed-app push notification, and captive-portal and installed-PWA behaviour. Then write the final completion matrix. Production deployment was recorded on 13 November (`docs/releases/production-redesign-deployment-2026-11-13.md`).
- [ ] **Home pilot (#178):** run the real pilot on the named WISP router + EAP650 + RB5009, using the pilot template and evaluator, including the 100 quota and activation trials, IPv6 bypass, API outage, expiry and quota cut, restart and signal loss, renewal from mobile data and replacement. Home stays disabled until an independently reviewed pilot passes.


### Bundle speed editor (#263, 20 November 2026)

- **Implemented** (PR #307, merged as `cfe514e`):
  - Edit bundle in admin v2 has "Speed limit per customer", with Download and Upload in Mbps. A blank field means no limit, and the preview reads "up to N Mbps".
  - While `ROUTER_SPEED_LIMITS` is off, the form says the router does not apply limits yet. The dashboard reports the setting as `integrations.speedLimits`.
  - The rest of the form uses the updated design's wording: "Unlimited data (fair use applies)", "Data (GB)" and the new-purchases note.
- **Tested:**
  - `npm test` with PostgreSQL: 1,462 of 1,462.
  - The redesign browser suite: saving, clearing a limit, keyboard, contrast, and 390 and 1280 px.
  - Admin app, network UI and payment network journeys on v2 and v1.
  - Captures are in `docs/reviews/bundle-speed-2026-11-20`.
- **Deployed** on 20 November; the production smoke check passed on `b44a8f9` at 18:47 UTC.
- **Not physically verified:** see the on-site check below. #263 stays open until it passes.
- [x] **Speed limits on the RB5009 (#263):** run the check in `docs/operations/router-command-queue.md`, including FastTrack, with a limited bundle on two devices. Then set `ROUTER_SPEED_LIMITS=on` and confirm the shared queue holds both devices to the limit.
  - 21 November, ready for deployment:
    - `render.yaml` and `render.staging.yaml` declare `ROUTER_SPEED_LIMITS` with `sync: false`, to be set in Render after the check;
    - the deploy's environment check refuses any value other than `on` or `off`;
    - the runbook now covers which path reaches the router (saved router or bridge), updating the bridge to a version with `/ndahi/syncSpeedQueue`, the FastTrack exclusion commands, the check, turning it on, and turning it off and removing the queues.
    - Tested (environment-drift, staging and speed enforcement tests). PR #323 merged as `89d8284` and deployed to all four services by 03:28 UTC; the API's pre-deploy environment check passed with the new rule. `ROUTER_SPEED_LIMITS` is not set in Render, and nothing has been verified on the RB5009.
  - **Physically verified** on 21 November: the owner tested on the RB5009, and download limits work. #263 is closed.
    - The owner reported that upload doesn't follow the bundle's upload limit and appears to follow the download speed. The code sends upload separately (`max-limit=<upload>/<download>`). Follow-up #326 lists the checks: the test voucher's speed as issued, the upload FastTrack exception, and the queue's upload counters.

### Payment problems in six states (#409, batch 9, 26 November 2026)

- [-] **CUS-409 — Payment problems, redesigned (batch 9)** ([#409](https://github.com/ImaJin14/Ndahi-Connect/issues/409)). Owner decisions: [#409 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/409#issuecomment-7180266640).
  - **Implemented, tested, merged and deployed** (PR #488):
    - the buy flow's failure screen shows the server's six states (#433) as drawn: not enough balance, request expired, cancelled or wrong PIN, number not recognised, waiting for confirmation, and unclear, each with the 24 Nov brief's words in English and French and amounts in XAF;
    - not enough balance with a verified fee offers "Switch to <cheaper bundle> (<total>)", which opens that bundle's checkout; without a verified fee the body speaks of the fee in the operator prompt;
    - Retry only once the server says the attempt is over; waiting and unclear say not to pay again and offer Check again; a wrong network lets the customer correct the number or pay with the other network;
    - every state shows the provider's reference, or NDAHI's payment id, with Copy;
    - "Payment request expired" now names *126# (MTN) and #150# (Orange), which the owner confirmed for Cameroon (`PAYMENT_SHORT_CODES=off` turns them off); a returning guest's saved checkout gets the codes and the cheaper bundle too.
  - **Not yet:** each state met with a real MTN or Orange payment.

### Merges and production fix (20 November 2026)

On 20 November the owner asked for ready PRs to be merged as work goes on, each PR linked to its issue, and production problems fixed.

- **#304, QR proof controls (#213, closed).**
  - Implemented:
    - the PIN and passkey buttons on the voucher QR page work before NDAHI Wi-Fi has identified the device: the proof signs in to the account, but no router grant is issued until the device is identified;
    - the buttons come back after a wrong PIN, a cancelled passkey or a network error, and after the wait a lock gives;
    - the Orange Money badge passes contrast.
  - Merged as `a21e546`. Deployed: the smoke check passed on `b44a8f9`.
  - Not yet tried with a real phone scanning a printed QR off the hotspot.
- **#305, outage screens (#259, closed).**
  - Implemented: the admin Outages page (post, update, mark fixed, give time back with PIN proof, and a note on customers held for review) and the outage notice on the customer Home.
  - Merged as `b1d2050`. Deployed: the smoke check passed on `b44a8f9`.
  - No real outage has been posted, and no real notification has been delivered.
- **#309, admin v2 polish (#232, open).**
  - Implemented:
    - Audit: newest first; "10 Nov 17:25"; Who as "Owner", "Operator · Brenda" or "System"; On by name, never a voucher code; wording for 27 actions;
    - the Home date line ("FRIDAY 20 NOVEMBER");
    - an empty list says so once, and a single page has no Previous or Next;
    - router checks in plain words;
    - Network setup in one 810px column.
  - Merged as `1654d64`. Deployed: Render deployed `1654d64` to all four services. Of its smoke checks, some passed and some timed out on slow signed-out requests (#313, fixed in #314).
  - #232 stays open: Home routers' readiness callout and the file picker need a capture with NDAHI Home on.
- **#312, production fix (#311, closed).**
  - Found on production: during the 20 November deploys, the portal and admin loaded without scripts and styles. Pages from the outgoing release asked for `/static/*.<old revision>.*` and got 404.
  - Fix: a well-formed name with another revision now gets this release's file for the same path, with `no-store`. The v2 kill switch, pages and malformed names still return 404.
  - The deployment smoke check now retries a service that is still restarting, and names the request that failed.
  - Merged as `1d34d91`. Deployed: Render deployed `1654d64` to all four services. Of its smoke checks, some passed and some timed out on slow signed-out requests (#313, fixed in #314).
- **#314, signed-out requests (#313).**
  - Found on production: signed-out requests took the store's global lock and read the whole state just to answer 401.
  - Effect: 2–10 s per request, and the smoke check timed out.
  - Fix: without a session cookie, these requests answer the same 401 straight away.
  - Merged as `f25b071`; #313 closed. Deployed. On 21 November, signed-out requests on production answered 401 in 0.74–1.44 s.

### Outages screen to the artboard (#385, batch 7, 25 November 2026)

- [-] **ADM-385 — Outages, redesigned (batch 7)** ([#385](https://github.com/ImaJin14/Ndahi-Connect/issues/385)). Owner decisions: [#385 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/385#issuecomment-7171757858).
  - **Implemented, tested, merged and deployed** (PR #474):
    - "Affected area" is the drawn list, "All sites · Bamenda" then "AP-Market only", from area names the owner keeps once (`GET`/`POST /api/admin/outages/areas`, owner only, audited; edited in Network setup, #384);
    - "Started" reads "Today 14:20" (or "Yesterday 23:10"), in Douala time, and asks again when it can't be read;
    - the detected-outage banner sits inside the panel; the panels are the drawn 766 / 768 px wide with no extra space under the two forms;
    - past outages say "All sites" for a whole-site outage, and the cause "Router not answering" when the notice was posted while the router had stopped answering;
    - English and French.
  - **Not yet:** the area names entered by the owner, or an outage posted on the live admin.

### Black Friday store offer (#302, 21 November 2026)

The owner's rules (20 November):
- any TP-Link AX1500 for 100,000 FCFA, 27–30 November, Cameroon time;
- 45 days of Unlimited Home (fair use, 6 devices), starting when the payment is confirmed;
- a running bundle is paused, then resumes with its remaining time;
- one per phone number (payer, contact or account);
- a guest's days are reserved for the paying number;
- a refund ends them.

On 21 November the owner also asked for the countdown in the customer portal.

- **Implemented:**
  - **#316, server** (merged as `4d3ae9d`):
    - the sale price is set on the server;
    - one per number;
    - the free bundle at payment, or reserved with a code for a guest;
    - pausing the running bundle and resuming it after the 45 days;
    - a refund ends the free days and resumes the paused bundle;
    - the receipt shows "Included free";
    - an offer with a setup error never sells at the regular price.
  - **#317, Admin → Promotions** (merged as `5338c66`):
    - setup with a preview;
    - Schedule;
    - while it runs: sales, free bundles, orders, and End early.
  - **#318, public store and customer portal** (merged as `13ad5ad`):
    - a countdown on the portal Home and the store hero, first to the start, then to the end, on the server's clock;
    - the sale price, the free bundle and what's left on cards and product pages;
    - quantity locked at 1;
    - a checkout line for the free bundle;
    - on the order, the free bundle's status and a guest's claim code.
  - **#303, designs and decisions** (merged as `6a5c05f`).
- **Tested:**
  - `npm test` with PostgreSQL 17: 1,494 of 1,495. The one failure is the known timing test `record queries stay fast`, which passes on its own.
  - `test/black-friday-store.test.mjs` runs through the real API:
    - one per number;
    - an account's paused Weekly bundle resuming after the 45 days;
    - a guest claiming 10 days later and still ending 45 days after payment;
    - refunds;
    - End early;
    - the catalogue's announcements.
  - Redesign browser tests: all 22 pass, including Admin Promotions and the store and portal at 390 and 1280 px.
  - Journeys: store on v2 and v1, portal on v2 and v1, admin app on v2 and v1.
  - Captures are in `docs/reviews/promotions-2026-11-21` and `docs/reviews/black-friday-shop-2026-11-21`.
- **Deployed** on 21 November:
  - #316 (`4d3ae9d`), #317 and #303 (`6a5c05f`): the production smoke checks passed.
  - #318 (`13ad5ad`) went live at 02:10 UTC:
    - the store and the portal serve the promotion and countdown scripts;
    - the catalogue returns `serverTime`;
    - the smoke checks passed at 02:10.
  - An earlier Render deploy of the same commit was reported successful at 02:03 while the old release was still serving, and the smoke checks passed against it (#319).
- **Not physically verified:**
  - no real purchase, refund or guest claim;
  - no bundle paused and resumed on the RB5009.
  - On 21 November the production store was closed, and its catalogue listed no products.
- Before the sale, the owner does these, following `docs/operations/black-friday-offer.md`:
  - [ ] **Store settings:** WhatsApp +237671493902, pickup at Bandja Street, opening hours, and the terms in English and French. Then open the store.
  - [ ] **Stock:** count the AX1500s and check their regular prices.
  - [ ] **The offer:** create it in Admin → Promotions, from 27 Nov 00:00 to 30 Nov 23:59.
  - [ ] **Staging, by 25 November:** a guest purchase, an account purchase with a running bundle (paused, then resumed on the router), and a refund.
    - On 21 November the staging hostnames (`staging-api`, `staging-portal`, `staging-admin`) did not resolve. Staging must be brought up first, or the owner must agree another way to test.

### Connections checked every minute (#380, batch 7, 25 November 2026)

- [-] **ADM-380 — Connections and security, redesigned (batch 7)** ([#380](https://github.com/ImaJin14/Ndahi-Connect/issues/380)). Owner decisions: [#380 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/380#issuecomment-7171673999).
  - **Implemented, tested, merged and deployed** (PR #475):
    - a new server check (`lib/service-health.mjs`), every minute in production (`SERVICE_HEALTH_ENABLED=false` turns it off) and on "Test connection" (`POST /api/admin/service-health/test`, owners and operators);
    - Starlink uplink: the router's ping and the traffic on its uplink port ("24 ms · 18 Mbps in use"), no speed test; MikroTik gateway: hotspot sessions; Mobile Money per network: how long recent payments took to confirm; Email: receipt-email results and every send since start; Omada while standalone: no test;
    - the router is read through the saved live connection with GETs and RouterOS's own ping and monitor-traffic, outside any store transaction; one uplink row an hour is kept for Insights;
    - Admin security shows the real sign-in policy ("PIN + passkey, required" after the cutover); router checks and Sync usage are closed below, opened by "N stuck";
    - English and French.
  - **Not yet:** the router readings checked on-site against the RB5009 (ping, uplink port and hotspot sessions).

### Device slots on the Devices page (#349, batch 15, 27 November 2026)

- [-] **CUS-349 — Device slots, redesigned (batch 15)** ([#349](https://github.com/ImaJin14/Ndahi-Connect/issues/349)). Owner decisions: [Remove asks for the PIN inline; Replace only on a device without a slot](https://github.com/ImaJin14/Ndahi-Connect/issues/349#issuecomment-7212011980), [main-device setup folded under the FAQ; "Being removed" until the router confirms](https://github.com/ImaJin14/Ndahi-Connect/issues/349#issuecomment-7213908126).
  - **Implemented, tested, merged and deployed** (PR #534; built on #533 and #525):
    - a running Personal Unlimited bundle's Devices page is "Device slots · 2 of 2 used": the plan, its length and device count, then one card per slot (the device, online now or last seen, its masked Wi-Fi address), an empty slot as a dashed card, "All slots are in use …" when full, and "Private Wi-Fi address on my phone?";
    - on a device without a slot, each slot has Replace and the foot is "Replace a device" (both open Replace a device, #350); on the phone holding a slot it is "This phone", Replace goes, and the foot is "Show a pairing code" (#407);
    - Remove opens the drawn inline confirm with the PIN; the slot shows "Being removed — the slot frees once the router confirms" and stays counted until the router confirms;
    - main-device setup and connection requests aren't drawn but approvals need them: they fold into "Main device and connection requests" under the FAQ, open by themselves while no main device is set;
    - server: the device list's `slots` adds the plan's name and length and marks the slot held by this browser's device (on the current router only); other bundles keep today's Devices page; English and French.
  - **Not yet:** checked on a real phone on NDAHI Wi-Fi (the "This phone" slot, Remove with the router confirming).

### Product photos up to 30 (#321, 21 November 2026)

On 21 November the owner asked for products to take up to 30 photos instead of 4. Codex had raised the limits; Claude took the work over.

Photos stored inside product rows would have added up to about 5 MB per product to every full-state read and every catalogue load. So photos now live outside the product rows.

- **Implemented:**
  - **Upload:** each photo is uploaded on its own when chosen (`POST /api/admin/store/photos`, under the usual 1 MB request limit).
  - **Storage:** photos are kept as `store_photo` rows beside the state, named by the SHA-256 of their bytes. Products keep only `{ id, mime, bytes, alt }`.
  - **Delivery:**
    - the catalogue lists photo addresses;
    - `GET /api/store/photos/<id>` serves each photo with a year's caching;
    - the static pages' CSP allows images from the API.
  - **Admin v1 and v2:** up to 30 photos. At 30, the picker says so and waits for one to be removed.
  - **Store and portal:** the product pages show the main photo and a row of thumbnails (canvas: ProductDesktop), lazily loaded.
  - **Retention:** photos no product uses are removed two days after their last upload.
  - **Older photos:** photos saved inside a product before this (at most four) keep working until removed.
- **Tested:**
  - `npm test` with PostgreSQL 17: 1,506 of 1,506. This includes the API test (30 photos, 31 refused, unknown and new inline photos refused, the catalogue and state free of image data, caching, roles and CSRF) and the PostgreSQL test (full reads skip photos, API on PostgreSQL, the retention sweep).
  - Redesign browser tests: all 23 pass, including `product-photos`:
    - the owner reaches 30 photos and saves;
    - the store and portal load the photos from the API under the CSP and switch between them;
    - contrast and overflow are checked at 390 and 1280 px.
  - Journeys: store and admin app on v2 and v1, portal on v2.
- **Deployed** on 21 November. PR #322 merged as `cba63b7`, and Render deployed it to all four services by 03:18 UTC. On production:
  - `/api/store/photos/<unknown id>` answers "Photo not found.";
  - the store page's CSP allows images from `https://api.ndahiconnect.net`.
- **Not physically verified:** no real product photo has been uploaded yet, and the production store was still closed.

### Product page on phones (#410, batch 8, 26 November 2026)

- [-] **CUS-410 — Product, redesigned (batch 8)** ([#410](https://github.com/ImaJin14/Ndahi-Connect/issues/410)). Owner decisions: [#410 comment](https://github.com/ImaJin14/Ndahi-Connect/issues/410#issuecomment-7178824515).
  - **Implemented, tested, merged and deployed** (PR #480):
    - the drawn phone page: a bar across the top, the photo edge to edge, the price beside a green stock pill, the details as a plain disclosure, and quantity with Buy now on a bar at the bottom;
    - each product has an optional "Needs" line (English and French, up to 60 characters) in Admin → Edit product → More product details. Its tile shows when it is filled in, beside "Internet: Sold separately" on every product. Desktop has no tiles, as its board has none. Saving a product from the frozen v1 admin keeps the line;
    - English and French.
  - **Not yet:** the Needs lines (such as the CPE210's "Installation + alignment") entered by the owner on the live admin.

### Replace a device (#350, batch 15, 27 November 2026)

- [-] **CUS-350 — Replace a device, new (batch 15)** ([#350](https://github.com/ImaJin14/Ndahi-Connect/issues/350)). Owner decision: [it runs on the new device](https://github.com/ImaJin14/Ndahi-Connect/issues/350#issuecomment-7212012491).
  - **Implemented, tested, merged and deployed** (PR #533):
    - the device refused because every Personal Unlimited slot is full opens Replace a device (from the "all slots in use" error, or `/replace-device.html`): "Both device slots are in use", this device and its Wi-Fi address, each device with its slot, masked address and "online now" / "offline 2 h", the PIN, and "Replace HP laptop" / Cancel;
    - the steps (disconnecting it, clearing its saved sign-in, the router confirms it's off, connecting this phone); the slot frees only when the router confirms, then this phone connects with the same PIN as proof;
    - if the router can't confirm: "Replacement paused … Nothing changed" and Try again, which asks the router again (a removal still waiting is left alone);
    - "This phone is connected … Your bundle still ends Wed 25 Nov at 18:03. Replacing a device never restarts or extends it.";
    - server: `POST /api/account/device-management/replace` (PIN or passkey, like removing a device) and the device list's slot rows (`slots`: total, each slot's masked address, online or last seen, removal pending, the bundle's end); English and French;
    - on-site plan: `docs/operations/device-replace-onsite-test.md`.
    - fixed, merged and deployed (PR #551, 27 Nov): "This phone is connected" keeps naming the replaced device when the router confirms just before it (it read "the device").
  - **Not yet:** the on-site checks on the test HotSpot (full slots with a device offline, the old device online, the router unreachable mid-replace).

### Finish Wi-Fi sign-in, tap to connect (#372, batch 16, 27 November 2026)

- [-] **CUS-372 — Finish Wi-Fi sign-in, redesigned (batch 16)** ([#372](https://github.com/ImaJin14/Ndahi-Connect/issues/372)). Owner decision: [as drawn, tap to connect](https://github.com/ImaJin14/Ndahi-Connect/issues/372#issuecomment-7214678269).
  - **Implemented, tested, merged and deployed** (PR #538):
    - after a PIN or passkey sign-in on NDAHI Wi-Fi with a running bundle, the device sees "Finish Wi-Fi sign-in." with this device ("Android phone"), the bundle and its time left (or data left for an earlier bundle) and a Personal Unlimited bundle's device slots, then Connect this device or Not now — just view my account. Nothing connects until the tap;
    - after connecting, "You're online" (with the private Wi-Fi address tip and Go to my home) shows on `/wifi-connected.html` only once the network confirms the device; a saved tab without that keeps the old instructions;
    - paying, a voucher code, a renewal and pairing still connect at once, as their paths are drawn; English and French.
  - **Not yet:** a sign-in finished on a real phone on NDAHI Wi-Fi.

### Account, with shop order updates (#357, batch 16, 27 November 2026)

- [-] **CUS-357 — Account, redesigned (batch 16)** ([#357](https://github.com/ImaJin14/Ndahi-Connect/issues/357)). Owner decisions: [shop order updates built as drawn, off by default; the Rewards row ships with Rewards (#528)](https://github.com/ImaJin14/Ndahi-Connect/issues/357#issuecomment-7214190225).
  - **Implemented, tested, merged and deployed** (PR #535):
    - phones follow PhoneAccount: Security, Notifications with three switches (Low data alerts, Bundle ending soon, Shop order updates), Language as the English | Français control, then Home WISP router with "Not registered" / "Registered", Help & support and Sign out;
    - shop order updates: a new "orders" notification setting, off until switched on, and one in-app/push notice per paid shop order that follows it from "Order placed" to "Order ready to collect" to "Order collected". The collection code stays on the order page. Not emailed: order emails are unchanged;
    - server: the dashboard's `homeRouter.registered` comes from the registered Home router; notification settings accept `orders`; English and French.
  - **Not yet:** a real order's notices seen on a phone.

### Desktop Account (#358, batch 16, 27 November 2026)

- [-] **CUS-358 — Desktop Account, redesigned (batch 16)** ([#358](https://github.com/ImaJin14/Ndahi-Connect/issues/358)). Owner decisions: [shop order updates built as drawn; the Rewards row ships with Rewards (#528)](https://github.com/ImaJin14/Ndahi-Connect/issues/358#issuecomment-7214191025).
  - **Implemented, tested, merged and deployed** (PR #537; built on #535):
    - from 768px Account follows DesktopAccount: the name with number and email and Edit profile, then Security, Notifications (three switches) and Home and help as panels in the board's grid, and Sign out;
    - Home and help reads Home WISP router (registration from the API), Payment and package rules, Help & support, then Language as "English · Français" with the other language as a link; focus stays on the language link after the switch;
    - sizes, spacing, 56px rows and outlined buttons measured against the board at 1280px; English and French.

### Scan to connect, as drawn (#371, batch 16, 27 November 2026)

- [-] **CUS-371 — Scan to connect, redesigned (batch 16)** ([#371](https://github.com/ImaJin14/Ndahi-Connect/issues/371)). Owner decisions: [names instead of pronouns](https://github.com/ImaJin14/Ndahi-Connect/issues/371#issuecomment-7214191703), [the first name, time left and slots before the PIN, as drawn](https://github.com/ImaJin14/Ndahi-Connect/issues/371#issuecomment-7215164293).
  - **Implemented, tested, merged and deployed** (PR #539):
    - a scanned QR shows "Checking your code…", then "Hi Amina — confirm it's you" with the bundle's card (Active · plan, the time left or an earlier bundle's data left, "Ends 25 Nov · 1 of 2 device slots used"), Your PIN, Connect, or Use passkey, and "Scanning alone never connects a device.";
    - after the PIN: "You're online — This device now uses Amina's Personal Unlimited bundle. It shows up in Amina's Devices list." and Done; full slots go to Replace a device (#350) with this device's details;
    - not identified on NDAHI Wi-Fi: "Join NDAHI Wi-Fi first" with the three steps, Open Wi-Fi sign-in and Check again (no PIN until Wi-Fi identifies the device);
    - "Someone else is signed in here" names both accounts ("Kofi T.", "Amina N.") with Sign out and continue as Amina or Stay as Kofi; no active bundle (#412) is unchanged;
    - server: the scan's answer adds the first name, the bundle's end, data left (earlier bundles) and slots (Personal Unlimited); a different signed-in account is answered with both short names; English and French.
  - **Not yet:** a slip scanned on a real phone on NDAHI Wi-Fi.

### Scanning a voucher QR from the Wi-Fi sign-in pop-up (#727, 6 December 2026)

- [-] **CUS-727 — "Scan the QR instead" stays on the code screen when there is no camera** ([#727](https://github.com/ImaJin14/Ndahi-Connect/issues/727)).
  - The problem: in the Wi-Fi sign-in pop-up, the link opened Help. A normal browser opened the camera. The phone's captive-portal window gives pages no camera, and `qr-scan.js` then followed the link to `/help#scan-qr`. No router files were involved; the router's three sign-in pages match `scripts/prepare-hotspot-pages.mjs`.
  - Owner decision ([comment](https://github.com/ImaJin14/Ndahi-Connect/issues/727#issuecomment-7450691114)): stay on the code screen and say why in one line.
  - Built: with no camera API, `qr-scan.js` fires a cancelable `qrscanunavailable` event. "Enter your voucher code", the dashboard's code box and Claim a gift answer it in their existing message line: "This window can't use your camera. Type the code above, or scan the QR with your phone's camera app." The text is in English and French. A page that doesn't answer still opens Help.
  - **Implemented and tested.** `get-connected` and `customer-voucher-entry` browser tests check all three screens with no camera API; both fail on the previous code.
  - **Merged and deployed** (PR #729, merge `63f0db04`, served on production from 07:03 UTC on 6 Dec). On production, in a headless browser with no camera API, "Scan the QR instead" stays on `/voucher-entry.html` and shows the line.
  - **Not physically verified:** the change has not been tried in the pop-up on a real iPhone or Android phone. Android's pop-up may expose a camera API and refuse permission instead; the scanner then opens and says the camera couldn't start, as before.

### Home WISP router, as drawn (#351, batch 16, 27 November 2026)

- [-] **CUS-351 — Home WISP router page, redesigned (batch 16)** ([#351](https://github.com/ImaJin14/Ndahi-Connect/issues/351)). Owner decisions: [extend the Home API](https://github.com/ImaJin14/Ndahi-Connect/issues/351#issuecomment-7214192390), [no end date until registered; find my router while replacing](https://github.com/ImaJin14/Ndahi-Connect/issues/351#issuecomment-7215726060).
  - **Implemented, tested, merged and deployed** (PR #540):
    - for a Home WISP Unlimited bundle, Account → Home WISP router follows PhoneHomeRouter: "Register your home router" with the three steps and I've done this — find my router; "Router found" with the router's masked upstream address, "Seen just now" and its access point; the PIN and Register this router or That's not my router; then the status card, Online or "Sharing paused" with "We keep retrying automatically — last try 2 min ago. You don't need to pay again.", Replace this router and Get help. No device or router count;
    - server: `POST /api/account/home/detect` reads the router this local sign-in came through (read only, nothing registered) with its access point when device places are on; the Home view adds the Home WISP bundle's state and the last automatic try; English and French;
    - earlier NDAHI Home bundles keep today's page.
  - **Not yet:** tests 14 and 15 of `docs/operations/home-wisp-test-plan.md` on the test HotSpot.

### Home with a running Unlimited bundle (#352, #353, batch 17, 27 November 2026)

- [-] **CUS-352 — Home, redesigned for Unlimited (batch 17)** ([#352](https://github.com/ImaJin14/Ndahi-Connect/issues/352), [#353](https://github.com/ImaJin14/Ndahi-Connect/issues/353)). Owner decisions: [Connected only while this device is online; "Welcome back." as drawn](https://github.com/ImaJin14/Ndahi-Connect/issues/352#issuecomment-7216862269).
  - **Implemented, tested, merged and deployed** (PR #542):
    - a running Personal Unlimited (or Home WISP) bundle's card reads "Personal Unlimited · 7 days", **Connected** while the network confirms this device is signed in on NDAHI Wi-Fi (otherwise Active), "2 days 14 h left · unlimited data", a bar of the time gone, then "Ends Wed 25 Nov · 18:03" and "2 of 2 device slots"; no data-left figure. French as PhoneHomeFR: "2 j 14 h restants · données illimitées", "Se termine mer. 25 nov.", "2 appareils sur 2";
    - Home's greeting is "Welcome back." without the name; fully online, the header's network line reads just "Network online" (the other states keep their explanation);
    - server: the bundle status adds a Personal Unlimited bundle's slots taken; fixed-data bundles keep their card.
  - **Not yet:** seen on a real phone on NDAHI Wi-Fi.

### Desktop Home with a running Unlimited bundle (#354, batch 17, 27 November 2026)

- [-] **CUS-354 — Desktop Home, redesigned for Unlimited (batch 17)** ([#354](https://github.com/ImaJin14/Ndahi-Connect/issues/354)). Owner decisions: [Connected only while online; record daily usage for "Used this week"; "Welcome back." as drawn](https://github.com/ImaJin14/Ndahi-Connect/issues/354#issuecomment-7216862730).
  - **Implemented, tested, merged and deployed** (PR #543; built on #352):
    - from 768px Home follows Main: "Tuesday, 10 November", "Welcome back." at 40px and Bundles & vouchers; the forest card with "Active bundle" over the plan's name, the pill, "2 days 14 h left · unlimited data" with "Ends Wed 25 Nov · 18:03" beside it, the time bar, and tiles "2 of 2 · Device slots used", "1.8 GB · Used this week", "25 Nov · Validity ends"; fully online the banner gives way to the top bar's "Network online";
    - server: each router reading's increase is recorded per day (Douala time, last 8 days kept) for direct and Home router bundles, and the bundle status gives the last 7 days; it fills in from the day this ships.
  - **Not yet:** a week of real readings seen on desktop.

### Internet with a running Unlimited bundle (#355, #356, batch 17, 27 November 2026)

- [-] **CUS-355 — Internet, redesigned for Unlimited (batch 17)** ([#355](https://github.com/ImaJin14/Ndahi-Connect/issues/355), [#356](https://github.com/ImaJin14/Ndahi-Connect/issues/356)). Owner decisions: [no Buy for someone else on Internet](https://github.com/ImaJin14/Ndahi-Connect/issues/355#issuecomment-7216863785) ([reconfirmed knowing it was the only entry](https://github.com/ImaJin14/Ndahi-Connect/issues/355#issuecomment-7219698478)); [Saved vouchers as drawn on desktop](https://github.com/ImaJin14/Ndahi-Connect/issues/356#issuecomment-7217622287).
  - **Implemented, tested, merged and deployed** (PR #544; built on #354):
    - phones (PhoneInternet): the card reads "Active · Personal Unlimited", "Ends Wed 25 Nov", "2 days 14 h left · unlimited data" and a bar of the time gone; "You can buy your next bundle once this one ends."; earlier bundles show amounts as "1.8 GB"; no Buy for someone else, so the portal no longer links to that flow (it still works at `/gift.html`);
    - desktop (DesktopInternet): the card ("Active bundle" over the plan, "2 days 14 h left · unlimited data · 2 of 2 device slots", the bar and the next-bundle line) beside Got a voucher?, then Bundle history beside Saved vouchers, each row level; below 1024px they stack as the board's rows wrap;
    - Saved vouchers on desktop is the drawn list: each code with "[plan] · not used" or "Redeemed [date]", then Open or Used. Open goes to the voucher page, which now opens any of the account's own saved codes by id (copy, Print slip with its PDF, QR). Phones keep the list with its filter and paging.
  - **Not yet:** seen on a real phone and desktop.

### Package rules for Unlimited (#360, batch 18, 27 November 2026)

- [-] **CUS-360 — Package rules, redesigned for Unlimited (batch 18)** ([#360](https://github.com/ImaJin14/Ndahi-Connect/issues/360)). Owner decision: [exactly as drawn, for everyone](https://github.com/ImaJin14/Ndahi-Connect/issues/360#issuecomment-7220082541).
  - **Implemented, tested, merged and deployed** (PR #546):
    - "While a bundle is active" reads "Use it until it expires. Data is unlimited. You can't buy or switch packages before then.", shown to everyone (the owner was told customers on data bundles read it too, and that "Validity starts when the payment is confirmed" differs from the Unlimited start at first connection);
    - the page follows PhoneBillingTerms: the bar edge to edge with its line, 26px title, rows without chevrons, and the PIN note at the foot of the screen;
    - the page follows the customer's language choice, with every line in English and French;
    - "Full rules" (the full v1 rules text) is removed as drawn ([owner](https://github.com/ImaJin14/Ndahi-Connect/issues/360#issuecomment-7220205695)).
  - **Not yet:** seen on a real phone.

### Help for Unlimited (#361, batch 18, 27 November 2026)

- [-] **CUS-361 — Help, redesigned for Unlimited (batch 18)** ([#361](https://github.com/ImaJin14/Ndahi-Connect/issues/361)). Owner decisions: [as drawn](https://github.com/ImaJin14/Ndahi-Connect/issues/361#issuecomment-7220081886); [linked answers stay, hidden until linked](https://github.com/ImaJin14/Ndahi-Connect/issues/361#issuecomment-7220205003).
  - **Implemented, tested, merged and deployed** (PR #547; built on #360):
    - the five drawn questions with the Unlimited answers (device slots, no buying before it ends, Personal bundles restrict hotspot sharing, the shop's pickup place), and "Still need help?" with Call and WhatsApp;
    - "Check my connection" answers in rows: "Joined NDAHI Wi-Fi" (or not), "Bundle active — 2 days 14 h left" (or data left, no bundle, sign in), and "Private Wi-Fi address is on — turn it off for NDAHI" when known;
    - server: the connectivity evidence adds whether this session's router-confirmed device uses a private Wi-Fi address (yes/no only; never the address; unknown until identified);
    - the answers other pages link to (`#connect`, `#scan-qr`, `#recovery`) stay hidden until linked; the other questions, the latency check and email support leave the page;
    - English and French.
  - **Not yet:** the private-address row seen with a real phone on NDAHI Wi-Fi.

### Kits: catalogue, admin API and kit checkout (#424, batch 18, 27 November 2026)

- [-] **STORE-424 — Kits on the server (batch 18)** ([#424](https://github.com/ImaJin14/Ndahi-Connect/issues/424)); rules in `docs/redesign/decisions.md` → "Kits, installations and payment plans (23 Nov)". The screens are #347 and #373 (batch 19).
  - **Implemented, tested, merged and deployed** (PR #550):
    - kit records (`storeKits`): name and description in English and French, store products with quantities, a first bundle from the Unlimited catalogue, a price in whole FCFA, draft / on sale / archived, and the options Set up for the buyer's account (Home WISP only), Offer installation and Allow Pay in 3;
    - Admin API (`/api/admin/store/kits/save`, `kits/status`), audited; a kit goes on sale only when its products are published with prices and its bundle is published; the admin list shows "Bought separately", the saving, stock and sold this month;
    - the shop's catalogue lists kits on sale with each network's fee and total; "Bought separately" and the saving come from current prices and show only when the saving is real;
    - kit checkout (signed-in accounts): priced by the server (a changed price is refused), one kit at a time, every product reserved and taken from stock when paid, idempotent on its checkout key, with an immutable copy of the products, bundle and price; installation and Pay in 3 are refused until #425 and #426;
    - a kit set up for the buyer's account adds a Set up step that staff complete before the order can be made ready;
    - the first bundle is given at collection, unstarted, in the buyer's account (Home WISP starts on its router's first connection); a refund before it starts takes it back; a bundle in a kit is archived, never removed;
    - stored in the existing events table (`store_kit`), no migration.
  - **Since:** the admin and shop screens (#347, #373), installation (#425) and Pay in 3 (#426) shipped in batch 19 (PRs #553–#555).

### Rewards: the points ledger (#526, batch 22, 28 November 2026)

- [-] **REW-526 — Points earned on bundles and redeemed for bundles, on the server (batch 22)** ([#526](https://github.com/ImaJin14/Ndahi-Connect/issues/526)). Rules: `docs/redesign/decisions.md` → "Rewards: points and referrals (27 Nov)". Owner decisions: [merge the designs (#532) and start batch 22; a migration may add new tables](https://github.com/ImaJin14/Ndahi-Connect/issues/526#issuecomment-7233839024).
  - **Implemented, tested, merged and deployed** (PR #564; merged at dc0257c7, live 28 Nov from 16:45 UTC at 94e85ede):
    - an append-only ledger (`points_ledger` rows in the existing normalized store, beside the store and kit records, so no migration was needed): earned, referral, welcome, redeemed, expired, refunded and adjusted rows; the balance is their sum and rows are never edited;
    - earning on a settled bundle payment that passed the provider checks (#432): 1 point per 100 XAF of the bundle price (never the fee), once per payment, only for payments made after the programme was switched on; nothing for gifts, custom bundles or payments held for review;
    - a completed refund takes the payment's points back; the balance stays at zero and the shortfall comes out of the next points earned;
    - points expire after 12 months, oldest first (an hourly sweep and on each Rewards read); the next expiry date and amount are shown;
    - redeeming (`POST /api/account/rewards/redeem`, idempotent, one transaction) saves the bundle on the account with its terms copied; Start now (`POST /api/account/rewards/start`) waits until the current bundle has ended; unstarted after 60 days it expires and the points stay spent; a redeemed bundle is never revenue;
    - `GET /api/account/rewards` gives the balance, its value, the next expiry, the redeemable bundles with what each still needs, the saved bundles and the history;
    - owners only: `GET /api/admin/rewards` (settings, figures, the redeemable bundles with their 30-day redemptions, recent activity), `GET /api/admin/rewards/ledger`, `POST /api/admin/rewards/settings` and `/offers` (audited), `POST /api/admin/rewards/adjust` (with a reason); Insights returns the outstanding points (as XAF) and redemptions per month;
    - the programme is off until an owner switches it on, and it can be switched on only once the Unlimited catalogue is on sale (redeemed bundles are Unlimited bundles, whose router rules wait for #450).
  - **Not yet:** switched on in production (off until an owner switches it on, once the Unlimited catalogue is on sale, #450); the screens and referrals shipped with it (#527–#531).

### Rewards: referrals (#527, batch 22, 28 November 2026)

- [-] **REW-527 — Referral codes, attribution, the welcome bonus and review, on the server (batch 22)** ([#527](https://github.com/ImaJin14/Ndahi-Connect/issues/527)). Builds on the points ledger (#526). Rules: `docs/redesign/decisions.md` → "Rewards: points and referrals (27 Nov)".
  - **Implemented, tested, merged and deployed** (PR #565; merged at 014f44da, live 28 Nov from 16:45 UTC at 94e85ede):
    - every account gets a code (the first name and three characters with no look-alikes, e.g. AMINA-7K2) and a link, `<portal>/r/<CODE>`; `GET /api/referrals/<code>` (public, 30 lookups per address in 10 minutes) gives the first name, the welcome points and the bundle they're enough for, never the referrer's number;
    - a new number that checks out with a code keeps it until its first bundle payment; an existing account or the referrer's own number can't use one;
    - the friend's first confirmed payment of at least 500 XAF pays the referrer 200 points and the friend 100, once; a smaller first bundle, the referrer's number or a Mobile Money number the referrer has paid from earn nothing; past the monthly cap (10) the friend is recorded but not paid;
    - held for the owner's review, with no points until approved: the friend on a Wi-Fi device the referrer uses, several friends paid from one Mobile Money number, or more than 5 friends in one day; `GET /api/admin/rewards/referrals?status=held`, `POST …/referrals/:id/approve` and `/reject` (owners only, audited);
    - a refund of the friend's first payment takes both payouts back;
    - `GET /api/account/rewards` adds the code, the link and the friends (masked numbers, joined or pending); the owner's figures add friends joined this month and referrals held.
  - **Not yet:** switched on in production (#450); the screens shipped with it (#528–#531).

### Rewards on phones, as drawn (#528, batch 22, 28 November 2026)

- [-] **REW-528 — PhoneRewards: points, Redeem, Invite friends and History, and the Account row (batch 22)** ([#528](https://github.com/ImaJin14/Ndahi-Connect/issues/528)). Builds on the points ledger (#526) and referrals (#527).
  - **Implemented, tested, merged and deployed** (PR #566; merged at 240a8e63, live 28 Nov from 16:45 UTC at 94e85ede):
    - `/rewards.html` (canvas PhoneRewards): the points card (balance, value, next expiry), Redeem (bundles with their points prices; out of reach says how many points are still needed), Invite friends (the code, Share through the phone's share sheet, Copy link, the three steps, friends joined or pending) and History; the confirm sheet and "Bundle saved" with Start now, disabled while a bundle runs;
    - a double tap redeems once (one key per redemption); every figure comes from `GET /api/account/rewards`;
    - Account's Rewards row with the balance (phones, as drawn on PhoneAccount), shown once a programme is on or the account has points;
    - English and French; measured against the board at 390 px in every drawn state.
  - **Not yet:** switched on in production; tried on a real phone's share sheet.

### Invited by a friend, as drawn (#529, batch 22, 28 November 2026)

- [-] **REW-529 — PhoneInvite: the referral link's page (batch 22)** ([#529](https://github.com/ImaJin14/Ndahi-Connect/issues/529)). Builds on referrals (#527).
  - **Implemented, tested, merged and deployed** (PR #567; merged at 6aee5965, live 28 Nov from 16:45 UTC at 94e85ede):
    - `/r/<code>` (canvas PhoneInvite): who invited you (first name only), the bonus and the bundle it's enough for, the code and the three steps; "This number already has an NDAHI account" when signed in; "We couldn't find this referral code" for an unknown one; Choose my first bundle (or Choose a bundle) and I already have an account;
    - a valid code is saved on the device and Buy a bundle sends it with a new number's first checkout; the friend's first payment then pays both (browser journey);
    - English and French; measured against the board at 390 px in all three states.
  - **Not yet:** switched on in production; a link opened from WhatsApp on a real phone.

### Rewards admin, as drawn (#530, batch 22, 28 November 2026)

- [-] **REW-530 — AdminRewards: settings, redeemable bundles, review and activity (batch 22)** ([#530](https://github.com/ImaJin14/Ndahi-Connect/issues/530)). Builds on the points ledger (#526) and referrals (#527).
  - **Implemented, tested, merged and deployed** (PR #568; merged at 45cfe241, live 28 Nov from 16:45 UTC at 94e85ede):
    - `/dashboard#rewards` (canvas AdminRewards), owners only: the four figures; Points and Referrals with their switches and settings; the bundles customers can redeem (points price, 30-day redemptions, Redeemable switch); Save rewards settings (one save, audited, "Saved"); referrals to review grouped by code and reason, with Approve (points paid) and Reject (nothing paid), each card keeping its result; recent activity (one System row per expiry sweep) and Full ledger;
    - operators are sent to Home and the API refuses them; English and French; measured against the board at 1280 px, the saved and decided states included.
  - **Not yet:** switched on in production (#450). The admin menu item shipped in batch 23 (#571).

### Rewards in the admin menu (#531, batch 23, 28 November 2026)

- [-] **REW-531 — AdminSide: Rewards under People (batch 23)** ([#531](https://github.com/ImaJin14/Ndahi-Connect/issues/531)).
  - **Implemented, tested, merged and deployed** (PR #571; live 28 Nov from 16:45 UTC at 94e85ede): Rewards between Customers and Resellers, for owners only (operators, auditors and resellers don't see it), highlighted on `#rewards`; on the standalone pages too (Home routers); English and French; measured against AdminSide at 1280 px (default and `current = rewards`).
  - **Not yet:** used in production: Rewards stays off until an owner switches it on, once the Unlimited catalogue is on sale (#450).

### Get connected, checked against the flow board (#393, batch 21, 27 November 2026)

- [-] **CUS-393 — ConnectFlow: every way onto NDAHI Wi-Fi (batch 21)** ([#393](https://github.com/ImaJin14/Ndahi-Connect/issues/393)).
  - **Checked, tested and merged** (PR #562; merged 28 Nov at c2f99da5; [audit](reviews/connect-flow-393.md); documentation only, nothing to deploy):
    - every step of the board (join NDAHI Wi-Fi; I have an account; I have a code; scan a QR; I'm new, buy; use someone's bundle; the five recoveries) is built and walked by a passing journey; nothing differs from the board, so no code changes;
    - the board's rules hold: a PIN or a passkey only; a scan or a pairing code never connects a device on its own; nobody can buy while a bundle is active;
    - v2: the flow's 15 redesign browser tests, and the hotspot, billing and pending-state suites with v2 forced; v1: the same three suites. All pass, on local servers with mock payments and a mock router.
  - **Not yet:** walked on staging or on site, with a real router and real MTN and Orange payments.

### Kit orders: installation, Pay in 3 and one order flow (#425, #426, #427, batch 19, 27 November 2026)

- [-] **STORE-425/426/427 — Kit orders on the server (batch 19)** ([#425](https://github.com/ImaJin14/Ndahi-Connect/issues/425), [#426](https://github.com/ImaJin14/Ndahi-Connect/issues/426), [#427](https://github.com/ImaJin14/Ndahi-Connect/issues/427)). Owner decisions: [installations](https://github.com/ImaJin14/Ndahi-Connect/issues/425#issuecomment-7224898255), [Pay in 3: the second payment halfway, rounded up; one extension by the grace length](https://github.com/ImaJin14/Ndahi-Connect/issues/426#issuecomment-7224898851), [the phone screens #374 and #375 in this batch](https://github.com/ImaJin14/Ndahi-Connect/issues/427#issuecomment-7224901284).
  - **Implemented, tested, merged and deployed** (PR #553; live 27 Nov at 4b406a0d):
    - installation settings (`/api/admin/store/installations/settings`): the installation price, areas with a town and travel fee, morning and afternoon capacity, and technicians; installations stay closed until staff set them up;
    - booking at checkout: Monday to Saturday from tomorrow, morning or afternoon, with area, directions and a phone for the technician; a slot is held while the payment is pending, so two buyers can't take the last one; a reference like "IN-1911-001"; customers move or cancel up to 24 h before the visit (`/api/account/store/installation`), and cancelling refunds the installation and travel;
    - staff assign a technician, mark "On the way", then "Installed" (signal and an optional photo) — which hands the kit over and gives the first bundle — or "Couldn't install", which refunds exactly the installation and travel; the rest can be refunded later, never more than was paid;
    - Pay in 3 rules (`/api/admin/store/plans/rules`, owner): deposit 30, 40 or 50 %, the rest within 30, 45 or 60 days, 7 or 14 days of grace, and a minimum price; the second payment is due halfway (rounded up), the last at the end, and rounding goes to the last payment;
    - the deposit (plus installation and travel) is paid at checkout and reserves the stock; later payments (`/api/account/store/plan/pay`, the next one or the rest) are separate payments linked to the kit order, idempotent, one at a time; the collection code appears only when everything is paid;
    - a customer with a late or cancelled plan in the last 6 months can't start a new one; reminders 3 days and 1 day before each payment (notice and email); a late payment is flagged after its date and the plan is cancelled after the grace (staff can extend it once, by its grace length); cancelling refunds everything paid except the Mobile Money fees and puts the stock back on sale;
    - one order flow (`/api/store/kits/quote`, checkout with setup, installation and pay choices): one total with its parts (kit or deposit, installation, travel) on the order, the receipt and its PDF; the admin's next step for each order (wait for the plan, Set up, install, hand over); plan metrics (running, still to pay, late, % completed);
    - stored on the existing store orders and settings, no migration.
  - **Not yet:** the admin and phone screens (#347, #373, #374, #375); a real Mobile Money payment plan and a real installation visit.

### Quick-start guide, ready to print (#434, batch 21, 27 November 2026)

- [-] **DOC-434 — Connect, Pay & Get Online, EN and FR (batch 21)** ([#434](https://github.com/ImaJin14/Ndahi-Connect/issues/434)). Owner decisions: [WhatsApp only; ready, not released](https://github.com/ImaJin14/Ndahi-Connect/issues/434#issuecomment-7228283474).
  - **Implemented and merged** (PR #560; merged 28 Nov at 24f179a1; the PDFs and the script live in the repository, nothing to deploy):
    - the EN and FR PDFs (4 A4 pages each) carry the support contact, "WhatsApp +237 671 493 902", with no phone line;
    - `scripts/brochure-pdf.mjs` prints them from the `BrochureEN` and `BrochureFR` boards with Chromium. It fills in the contact only in the printed copy, so the board keeps its placeholders. It stops if a placeholder is left or a typeface didn't load. The fonts embed as static TrueType, as in the first edition;
    - `docs/brochure/README.md` gives the commands and the release list.
  - **Not yet:** released, tracked in [#569](https://github.com/ImaJin14/Ndahi-Connect/issues/569) (#434 is closed with the guide built). The guide goes out once the Unlimited catalogue is on sale, the guide is checked against the live portal, and the QR is scanned from a printed page on Android and iPhone. It keeps "plus the Mobile Money fee" until the 2% is verified for MTN and Orange (#432).

### Promotions, as drawn (#345, batch 20, 27 November 2026)

- [-] **ADM-345 — Promotions with an Unlimited free bundle, as drawn (batch 20)** ([#345](https://github.com/ImaJin14/Ndahi-Connect/issues/345)). Owner decisions: [one product, one name, Give it, opening and starting promotions, the crossed-out price, units at this price, new customers](https://github.com/ImaJin14/Ndahi-Connect/issues/345#issuecomment-7226915423).
  - **Implemented, tested, merged and deployed** (PR #557; live 27 Nov at 09dfa9c7, merged before 1 Dec at the owner's request, [owner, 27 Nov](https://github.com/ImaJin14/Ndahi-Connect/issues/345#issuecomment-7228635824)):
    - the free bundle is an Unlimited catalogue bundle: its length is the bundle's, the order keeps a copy, and it's issued with the bundle's own terms (as kits do); promotions saved earlier with a plan keep working;
    - "Give it": when the router is collected (the default) or as soon as the payment is confirmed; a refund before it starts cancels it;
    - "Units at this price": a cap beside stock; the sale stops when either runs out; checkout never sells more than are left;
    - "Show the regular price crossed out": only when ticked AND the product sold at its regular price in the 30 days before the sale;
    - a live offer also shows on the Wi-Fi sign-in page (the portal Home's countdown banner under the lede), as the preview note says ([owner, 27 Nov](https://github.com/ImaJin14/Ndahi-Connect/issues/345#issuecomment-7227374558));
    - the admin screen as drawn: Set up and While it runs tabs; one name and one product; the bundle picker lists Unlimited bundles ("Personal Unlimited · Unlimited · 30 days · 1 device"); Schedule promotion, Save as draft, and New promotion; the preview; while it runs, the offer with End early, units sold of the cap, revenue, free months given and started, new customers (first paid purchase with NDAHI), and the orders (linking to Store orders) with each free month's state; All promotions, where a name opens the promotion;
    - English and French.
  - **Not yet:** a promotion set up in the admin with an Unlimited bundle and sold. The running Black Friday promotion was saved earlier with a plan and several products; it keeps both.

### The deal on phones, as drawn (#411, batch 20, 27 November 2026)

- [-] **CUS-411 — PhonePromoBuy for account holders and guests (batch 20)** ([#411](https://github.com/ImaJin14/Ndahi-Connect/issues/411)). Owner decisions: [checkout in the drawn order with Pay with and the number; the crossed-out price](https://github.com/ImaJin14/Ndahi-Connect/issues/411#issuecomment-7226915791).
  - **Implemented, tested, merged and deployed** (PR #558; live 27 Nov at 09dfa9c7):
    - the deal's product page, in the portal (Shop) and the store (guests): the badge and "Ends Mon 30 Nov · 2 d 14 h left" on the photo, the price with the regular price crossed out only after real sales at it, "N left at this price" (units or stock, whichever is fewer), the free bundle, the description and Offer terms; Get the deal and "Limit 1 per customer"; no quantity for one per number, and no "sold separately" tiles;
    - the deal's checkout: the order with its free bundle, the Mobile Payment Fee (2%) and Total to Pay; how the free bundle arrives (at collection or at payment; a guest's reserved for the number typed); "Collect at …" with who's buying; then Pay with and the number, the wallet note and Pay Now; guests go straight to it;
    - "Order placed" with the timeline of the router and its free bundle; Track my order, and "Create an account to keep it together" for guests;
    - English and French.
  - **Not yet:** a deal bought on a phone with real Mobile Money.

### The store during a deal, as drawn (#419, batch 20, 27 November 2026)

- [-] **STORE-419 — StorePromo (batch 20)** ([#419](https://github.com/ImaJin14/Ndahi-Connect/issues/419)). Owner decision: [the crossed-out price](https://github.com/ImaJin14/Ndahi-Connect/issues/419#issuecomment-7226916185).
  - **Implemented, tested, merged and deployed** (PR #559; live 27 Nov at 09dfa9c7):
    - the offer's hero as drawn: its badge, headline, words and Get the deal; "7 of 20 left at this price · 1 per customer" (units at the price, or the stock); the countdown with no label while it runs; the fine print with the units, when the free bundle is given (at collection or payment) and the terms;
    - the deal's card: the badge on the photo, "+ 1 month Unlimited free", the price with the regular price crossed out only after real sales at it, what's left at the price, and Get deal;
    - English and French.
  - **Not yet:** a deal bought in the store with real Mobile Money.

### Kits & installs in the admin (#347, batch 19, 27 November 2026)

- [-] **ADM-347 — Kits & installs, as drawn (batch 19)** ([#347](https://github.com/ImaJin14/Ndahi-Connect/issues/347)). Owner decisions: [Installation settings panel](https://github.com/ImaJin14/Ndahi-Connect/issues/347#issuecomment-7224897591); [status buttons, one kit name, Couldn't install and On the way](https://github.com/ImaJin14/Ndahi-Connect/issues/347#issuecomment-7225360387).
  - **Implemented, tested, merged and deployed** (PR #554; live 27 Nov at 4b406a0d):
    - a "Kits & installs" item in the side menu (Sales, between Promotions and Cash) for owners and operators, with today's installation jobs still to do as its count; the page head "Store · Kits, installations and payment plans." with the Kits, Installations and Payment plans tabs (#services, #services/installs, #services/plans);
    - **Kits:** the kits on sale and drafts (name, pill, "AX1500 + Home WISP Unlimited first month · price · N sold this month") beside "Edit <kit>": one name for both languages, the router with its stock, the first bundle from the Unlimited catalogue, the price with "Bought separately … · saving shown …" as it's typed, Set up, Offer installation and Allow Pay in 3; Save kit, then "Put on sale", or "Back to draft" and "Archive";
    - **Installations:** today and the next four working days with their job counts; each day's jobs (slot, customer linking to their account, masked phone, area and directions, kit and router, technician, status); on the visit day a booked job's button is "On the way", then "Done…" opens the signal and photo with "Mark installed" (hands the kit over and gives its first bundle) or "Couldn't install" (asks why; refunds the installation and travel); "View report" after; the Installation settings panel (price, morning and afternoon places, areas with travel fees, technicians);
    - **Payment plans:** plans running, still to be paid, late payments and % completed; each running plan, paid plan still to collect and cancellation of the last 30 days (paid %, next due, On track / N days late / Paid · to collect / Cancelled · refunded); Send reminder, "Give 7 (or 14) more days" once, and Cancel and refund (owner); the plan rules save as they change (owner);
    - English and French.
  - **Not yet:** used by staff on a real installation day.

### The Home kit in the portal's Shop (#373, #374, #375, batch 19, 27 November 2026)

- [-] **CUS-373/374/375 — Starter kit, installation booking and Pay in 3 on phones (batch 19)** ([#373](https://github.com/ImaJin14/Ndahi-Connect/issues/373), [#374](https://github.com/ImaJin14/Ndahi-Connect/issues/374), [#375](https://github.com/ImaJin14/Ndahi-Connect/issues/375)). Owner decisions: [kits first in Shop; no description line; paying on Checkout](https://github.com/ImaJin14/Ndahi-Connect/issues/373#issuecomment-7225360883); [Move or cancel reuses "When"](https://github.com/ImaJin14/Ndahi-Connect/issues/374#issuecomment-7225361279); [later payments on the deposit's number; Activity opens the plan](https://github.com/ImaJin14/Ndahi-Connect/issues/375#issuecomment-7225361718).
  - **Implemented, tested, merged and deployed** (PR #555; live 27 Nov at 4b406a0d):
    - kits on sale head the Shop list (photo, name, kit price, stock) and open the kit page: "Starter kit · plug in and go", the kit's name, what's in it (the router, linked to the account when it's set up; the first month of its bundle; the warranty), Setup (plug in myself, included, or Install it at my place, + the installation price) and How to pay (in full, or Pay in 3 with the plan's deposit and period); today's total and the saving vs buying separately; the next step;
    - booking: 8 days Monday to Saturday with Full and Busy, morning or afternoon with the places left, then the area with its travel fee, directions and the phone the technician calls (masked), and the summary; "Installation booked" with its reference after paying; Move or cancel (up to 24 h before) picks a new day and slot, or cancels and refunds the installation and travel;
    - Pay in 3: the schedule from the server (today's deposit, then two dates), the fee note, what happens if a payment is late; "Your payment plan" with what's paid, each payment and when it's due, "Pay next … now" or "Pay the last …", and "Pay everything left now", charged to the deposit's number; "Fully paid — it's yours" with the collection code;
    - paying goes through the existing Checkout with the kit's parts (kit or deposit, installation, travel), the fee and the total; Activity's row opens the plan while it runs; the reminders open it too;
    - English and French.
  - **Not yet:** a real kit bought, installed and paid in 3 with Mobile Money.
### Outage Home for Unlimited (#363, batch 18, 27 November 2026)

- [-] **CUS-363 — Outage Home, redesigned for Unlimited (batch 18)** ([#363](https://github.com/ImaJin14/Ndahi-Connect/issues/363)). Owner decisions: [plan name only; relative end lines](https://github.com/ImaJin14/Ndahi-Connect/issues/363#issuecomment-7220083246); [no "This device's Wi-Fi" panel on Home](https://github.com/ImaJin14/Ndahi-Connect/issues/352#issuecomment-7220206452).
  - **Implemented, tested, merged and deployed** (PR #549):
    - during an outage a running Unlimited bundle's card reads the plan's name alone, "No internet" in grey, "2 days 14 h left · unlimited data" and "Ends in 2 days + lost time"; after it's fixed, "Ends in 2 days 14 h" beside "We added 3 hours…"; the hero's "Network down · [area]" sits as drawn;
    - Home no longer shows "This device's Wi-Fi"; the panel stays mounted out of sight so its automatic identity check keeps Connected and Network online current. Its buttons (Disconnect this device, identify an installed app) are no longer reachable on Home;
    - fixed-data bundles keep their outage card.
  - **Not yet:** a real outage seen on a phone.
### Notifications for Unlimited (#362, batch 18, 27 November 2026)

- [-] **CUS-362 — Notifications, redesigned for Unlimited (batch 18)** ([#362](https://github.com/ImaJin14/Ndahi-Connect/issues/362)). Owner decision: [as drawn](https://github.com/ImaJin14/Ndahi-Connect/issues/362#issuecomment-7220081254).
  - **Implemented, tested, merged and deployed** (PR #548):
    - in the portal (v2), Notifications is the drawn list: back, "Notifications", "Mark all read", then the newest 25 items (tile, title, text, "12 min ago" / "Yesterday" / "5 Nov", unread dot); tapping an item marks it read and opens where it points; "Choose which notifications you get" opens Account;
    - the View and Category filters, dates, Archive and paging leave the portal's panel; the full settings form stays reachable from Account → Notification settings; v1 and the admin keep the full inbox;
    - server: "Bundle ends tomorrow" (or today) with "[plan] ends tomorrow at 18:03. You can buy your next bundle once it ends.", opening Internet;
    - the panel's labels in English and French (the items' own text is still English, as before).
  - **Not yet:** seen on a real phone.

### Bundle speed in plan descriptions (#263, 21 November 2026)

On 21 November the owner asked that a bundle with a speed limit say so in its description ("a bundle with rate limit of 2mbps should clearly state it").

- **Implemented:**
  - **Wording:** "Up to 2 Mbps download, 1 Mbps upload", or download or upload alone. A bundle for more than one device adds "shared by all devices", since one limit covers them all. French is "Jusqu'à … Mbit/s".
  - **Bundles without a limit say nothing about speed.**
  - **One helper,** `shared-app/bundle-speed.js`, used:
    - on the buy page's plan cards and checkout summary (v2 and v1);
    - in the plan comparison (a Speed row when either package has a limit);
    - on the portal's package cards;
    - in gift purchase and gift claim;
    - on the "voucher ready" screen;
    - on receipts (portal, PDF and email);
    - on voucher slips (printed, PDF and email);
    - in admin voucher details;
    - for the Black Friday free bundle, in the portal and the store.
  - **Which speed:** a voucher, slip, claim or receipt shows the speed it was issued or bought with (`speedSnapshot` or the payment's plan snapshot), so a later edit to the bundle never changes what a customer was promised.
- **Tested:**
  - `test/bundle-speed-description.test.mjs`: the wording, the comparison, receipts, slips, the claim view and the promotion bonus.
  - `test/redesign-browser/bundle-speed-description.test.mjs`: plan cards and the checkout summary at 390 and 1280 px, including contrast and overflow.
  - The full suite and journeys are listed in the PR.
- **Deployed:** PR #325 merged as `ce1875d`. By 07:37 UTC on 21 November the portal, store and admin served `shared-app/bundle-speed.js`.
- Limits are enforced on the router only once `ROUTER_SPEED_LIMITS=on` (see the #263 item above). Until then, a bundle's description states a limit the router doesn't yet apply, so set a bundle's speed only when the switch is going on.

### Device request review, as drawn (#370, batch 15, 27 November 2026)

- [-] **CUS-370 — Review Wi-Fi access, redesigned (batch 15)** ([#370](https://github.com/ImaJin14/Ndahi-Connect/issues/370)). Owner decision: [reference "PR-" and 3 characters](https://github.com/ImaJin14/Ndahi-Connect/issues/370#issuecomment-7212185682).
  - **Implemented, tested, merged and deployed** (PR #524):
    - "A device wants to use your bundle", the reference card ("PR-7Q4 · Only approve if the other screen shows the same reference."), Device ("Laptop · Windows", from what its browser reported), Asked ("2 minutes ago") and, for Personal Unlimited, After approving ("2 of 2 device slots used"); Deny and Approve;
    - then "Laptop approved — It can use your bundle now…" or "Request denied — … If you didn't expect this request, change your PIN.", with Back to devices;
    - the reference reads "PR-" and 3 characters on both v2 screens (the request, the review and the Devices list), derived from the request's 6-digit code, which the server still checks in full; v1 keeps the 6 digits;
    - the request records the asking device's kind; the owner's request view adds it, when it asked, and the slot count after approving (registered slots or devices online, whichever is more);
    - English and French; the page follows the customer's language.
  - **Not yet:** a request approved and denied between two real phones on NDAHI Wi-Fi.

### Network setup in four drawn steps (#384, batch 7, 25 November 2026)

- [-] **ADM-384 — Network setup, redesigned (batch 7)** ([#384](https://github.com/ImaJin14/Ndahi-Connect/issues/384)). Owner decisions: [first](https://github.com/ImaJin14/Ndahi-Connect/issues/384#issuecomment-7171756340), [second](https://github.com/ImaJin14/Ndahi-Connect/issues/384#issuecomment-7172610323).
  - **Implemented, tested, merged and deployed** (PR #476):
    - the drawn steps (Router, Access points, Wi-Fi, Review) and fields first; service username and password, AP port, gateway, DHCP range and DNS in a closed "More router settings" (secrets entered, never shown back);
    - "Discover router" saves a new or changed connection, then reads the router; "Next: access points" makes the router preview;
    - with standalone access points (production), the Access points and Wi-Fi steps carry a note only;
    - Review shows the latest preview as summary rows (one change set at a time); Apply is the confirmation; "Run simulation" only where simulation is allowed; after Apply, "Applied. A backup of the previous settings was saved." and Keep changes / Roll back;
    - voucher enforcement, assisted connections, the purchase-access check, the outage area names (#385) and the job history in a closed "More network tools";
    - every string through i18n, English and French (the screen was English only).
  - **Not yet:** a router change previewed, applied and kept on the RB5009 on-site.

### Use a bundle from another phone, with a pairing code (#407, batch 15, 27 November 2026)

- [-] **CUS-407 — Use a bundle from another phone, redesigned with a pairing code (batch 15)** ([#407](https://github.com/ImaJin14/Ndahi-Connect/issues/407)). Owner decisions: [build the pairing code](https://github.com/ImaJin14/Ndahi-Connect/issues/407#issuecomment-7212011525), [reference "PR-" and 3 characters](https://github.com/ImaJin14/Ndahi-Connect/issues/407#issuecomment-7212186185), [waiting with the QR, they/them, the code card, the signed-in shortcut](https://github.com/ImaJin14/Ndahi-Connect/issues/407#issuecomment-7212468449).
  - **Implemented, tested, merged and deployed** (PR #525; built on #370):
    - the owner's Devices → "Add another device" shows a pairing code on a forest card ("PAIRING CODE · 482 913 · Type it on the other device. It works once, for 10 minutes."), a countdown, New code and Close; a bundle that doesn't share keeps its old help;
    - the new device types the code and taps Send request; the code names the account, so it no longer asks for the account's number and a voucher; a device signed in to the account keeps its one-tap "Request Wi-Fi access";
    - "Waiting for approval" with the reference ("PR-7Q4") and its QR, Check again and Cancel request; then "Approved — you're online. This device shares Amina's Personal Unlimited bundle. They can remove it any time from Devices."; Done shows only if the Wi-Fi sign-in doesn't take over;
    - server: `POST /api/account/device-management/pairing/code` issues a 6-digit code (10 minutes, stored hashed, unique among codes in use, once only); a request with it always asks the owner to approve with a reference; wrong codes count against the address (5 in 15 minutes); an approved device learns the owner's first name and the plan;
    - the sign-in page's own "Request access" (number and voucher) is unchanged; English and French; the page follows the customer's language.
  - **Not yet:** a code shown on one real phone and typed on another on NDAHI Wi-Fi.

### Bundles arranged Daily, Weekly and Monthly (21 November 2026)

On 21 November the owner asked to "auto arrange bundles based on monthly, weekly and daily plans with filters on the bundle page", on both the customer buy page and Admin → Bundles.

- **Implemented:**
  - **The rule** (`shared-app/bundle-period.js`):
    - Daily is up to a day;
    - Weekly is up to 7 days;
    - Monthly is longer (30 or 45 days);
    - within each period, the cheapest comes first.
  - **The buy page (v2):**
    - headings for Daily, Weekly and Monthly;
    - All / Daily / Weekly / Monthly chips that show one period without reloading;
    - `?period=weekly` opens one period, and a link to one plan (`?plan=`) starts on All;
    - a renewal still shows its single plan.
  - **Admin → Bundles (v2):** the same headings, with chips that show counts. The filter is kept when the dashboard refreshes.
  - **Only when needed:** chips appear only for periods that have bundles, and a list within a single period stays as before.
  - **Styling:** the buy page's global button styles (lime hover, animated background) no longer apply to its chips.
  - **Not covered:** no design covers this; it uses the kit's chips. v1 is unchanged.
- **Tested:**
  - `test/bundle-period.test.mjs`: the periods, order and filter fallback.
  - `test/redesign-browser/bundle-periods.test.mjs` on both pages at 390 and 1280 px:
    - the chips, group order and filtering, by mouse and keyboard;
    - a `?period=` link;
    - buying from a filtered list;
    - admin counts;
    - contrast and overflow.
  - The full suite and journeys are in the PR.
- **Deployed** on 21 November: PR #328 merged as `169dc30`. By 09:10 UTC the portal and admin served `shared-app/bundle-period.js`, and the production smoke checks passed. Not yet seen by a customer.

## Unlimited catalogue and device locking (#331, 24–25 November 2026)

Spec: `docs/redesign/specs/unlimited-catalog-and-device-locking.md`, with the owner's 24 Nov updates. Bundles bought before the switch keep their own terms (decisions.md). Rollout and rollback: `docs/operations/unlimited-rollout.md`. Results: `docs/operations/unlimited-hardware-test-report.md`.

- [-] **UNL-332 — Unlimited catalogue in the database, behind the owner's switch** ([#332](https://github.com/ImaJin14/Ndahi-Connect/issues/332))
  - **Implemented and tested** in PR #439: seeded once, admin API, archive instead of delete, `catalogue.mode` switch. Merged 24 Nov.
  - **Deployed:** the production API served `d924d82`, which includes batch 2, on 25 Nov. `/api/plans` still lists the current plans because the switch is off.
  - **Switched on in production** by the owner on 28 Nov at 22:28 UTC (one way since #579). `/api/plans` lists the 20 Unlimited offers only.
- [-] **UNL-333 — Server-priced checkout with an immutable terms snapshot** ([#333](https://github.com/ImaJin14/Ndahi-Connect/issues/333))
  - **Implemented, tested, merged and deployed** (PR #440), together with UNL-332.
  - **Not yet:** a real Mobile Money purchase of an Unlimited bundle.
- [-] **UNL-421 — Custom Unlimited gifts, owner only** ([#421](https://github.com/ImaJin14/Ndahi-Connect/issues/421))
  - **Implemented, tested, merged and deployed** (PR #441).
- [-] **UNL-334 — Personal Unlimited device slots bound to the router-seen MAC** ([#334](https://github.com/ImaJin14/Ndahi-Connect/issues/334))
  - **Implemented, tested, merged and deployed** (PR #442).
  - **Physically verified: not yet.** Owner to run `unlimited-device-slots-test-plan.md`.
- [-] **UNL-335 — Sharing rules: TTL 1 toward Personal Unlimited sessions, IPv6 kept blocked** ([#335](https://github.com/ImaJin14/Ndahi-Connect/issues/335))
  - **Implemented, tested, merged and deployed** (PR #444). No rule is applied to any router until the owner previews and keeps it.
  - **Physically verified: not yet.** Owner to run `unlimited-sharing-rules-test-plan.md`.
  - **Follow-up:** IPv6 authorization and Hop Limit ([#443](https://github.com/ImaJin14/Ndahi-Connect/issues/443)).
- [-] **UNL-336 — Home WISP Unlimited on the NDAHI Home router path** ([#336](https://github.com/ImaJin14/Ndahi-Connect/issues/336))
  - **Implemented, tested, merged and deployed** (PR #449): waits for the router, never on the direct path, refused while NDAHI Home is off.
  - **Physically verified: not yet.** Owner to run `home-wisp-test-plan.md`.
- [-] **UNL-337 — Rollout, rollback and hardware test report** ([#337](https://github.com/ImaJin14/Ndahi-Connect/issues/337))
  - **Written and merged** (PR #451): the rollout guide and the report template.
  - **Pending:** the report results, which the owner records on site.
- [-] **UNL-338/339/342 — Admin screens: Bundles, Edit bundle, Customers** ([#338](https://github.com/ImaJin14/Ndahi-Connect/issues/338), [#339](https://github.com/ImaJin14/Ndahi-Connect/issues/339), [#342](https://github.com/ImaJin14/Ndahi-Connect/issues/342))
  - **Implemented, tested, merged and deployed** (PRs #446, #447 and #448), with design captures and owner-approved differences.
  - **Deployed:** production has served batch 3 (`dc39726`) since 25 Nov, 03:12 UTC. Render held back the last two merges until their cancelled "Merge batches status" checks were rerun ([#454](https://github.com/ImaJin14/Ndahi-Connect/issues/454)).
- [-] **UNL-431 — Desktop Buy a bundle** ([#431](https://github.com/ImaJin14/Ndahi-Connect/issues/431))
  - **Implemented, tested, merged and deployed** (PR #456): a signed-in customer on a wide screen sees every Personal Unlimited price in one table (1 to 6 devices; combinations not offered are disabled), the Home WISP card, and "Your choice" beside them with the server's fee and total. Pay Now opens the same payment flow as on phones.
  - **Deployed:** production has served batch 4 (`edf5dd6`) since 25 Nov, 05:46 UTC.
  - **Shows only after the switch:** the current catalogue, phones and signed-out visitors keep today's buy page.
- [-] **PAY-432 — One set of verification rules before activation; verified 2% fee** ([#432](https://github.com/ImaJin14/Ndahi-Connect/issues/432))
  - **Implemented, tested, merged and deployed** (PR #452): the synchronous check and webhooks apply the same rules (success, identity, currency, merchant credit equal to the price) before anything starts. Each payment keeps the fee MeSomb reports. A mismatch where money may have moved goes to support review, never to a second charge.
  - **Not yet:** seen on a real Mobile Money payment.
- [-] **PAY-433 — Payment states, safe retry, cheaper bundle, activation apart** ([#433](https://github.com/ImaJin14/Ndahi-Connect/issues/433))
  - **Implemented, tested, merged and deployed** (PR #453): provider answers are normalized (insufficient balance, expired, cancelled or wrong PIN, wrong network, pending, unclear), with the drawn messages and retry rules.
  - **Not yet:** seen on a real Mobile Money payment.

- [-] **ADM-381 — Live devices, one row per customer (batch 6)** ([#381](https://github.com/ImaJin14/Ndahi-Connect/issues/381))
  - **Implemented, tested, merged and deployed** (PR #471):
    - one row per customer ("4 of 4 slots", "2 devices", "1 router", or a code), today's data counted from midnight in Douala, and a devices pop-up with masked addresses;
    - Disconnect ends the session only (the slot stays); Disconnect all is one audited request;
    - access point and signal show "—" (standalone access points, owner 25 Nov);
    - a Home WISP router is one row from the Home reading;
    - English and French.
  - **Not yet:** used by the owner on the live admin; and the Home WISP router's Disconnect checked on the RB5009 with the first Home WISP customer (home-wisp-test-plan.md, test 13).

## Admin screens (batch 5, 25 November 2026)

Owner decisions are on each issue (25 Nov). The payments list, today's money and router uptime are added to the API first; the screens never compute money themselves.

- [-] **ADM-377 — Admin home** ([#377](https://github.com/ImaJin14/Ndahi-Connect/issues/377))
  - **Implemented, tested, merged and deployed** (PR #458):
    - five figures from the API: devices online, bundles sold today, revenue today (the cash report from Douala midnight), store orders to prepare, and router uptime over 7 days;
    - router uptime is the share of router usage syncs that reached the router, recorded per hour from now on, with no figure until checks exist;
    - Needs attention shows the drawn items plus the operational alerts;
    - Latest payments lists bundle payments, store orders and reseller cash handoffs from one records collection (`allPayments`, owners and operators only).
  - **Not yet:** used by the owner on the live admin.
- [-] **ADM-386 — Admin payments** ([#386](https://github.com/ImaJin14/Ndahi-Connect/issues/386))
  - **Implemented, tested, merged and deployed** (PR #459):
    - All payments lists bundle payments, store orders ("Guest · phone", "Order NS-…") and reseller cash handoffs, searched by phone, order or reference, with the drawn chips;
    - the four figures come from the dashboard: today's takings by source on the cash report's basis, and the list's waiting and failed counts;
    - "Check with provider" checks that payment only: a store order through the store's own check;
    - kept by the owner: refund actions, the provider reference, paging and Provider checks.
  - **Not yet:** used by the owner on the live admin.
- [-] **ADM-379 — Cash and settlements** ([#379](https://github.com/ImaJin14/Ndahi-Connect/issues/379))
  - **Implemented, tested, merged and deployed** (PR #463):
    - Today, 7 days and Month (Douala time, never before 1 Nov) replace the fixed total;
    - the figures and the per-network table come from `GET /api/admin/cash?period=`: confirmed collections, what customers paid, the saved fees, completed refunds and the net;
    - the accountant's CSV is the table as shown.
  - **Not a completed settlement:** the net is what MeSomb should pay from saved payments. Completed settlements read from MeSomb wait for #191.
  - **Not yet:** used by the owner on the live admin, or compared with a MeSomb statement.
- [-] **ADM-390 — Resellers** ([#390](https://github.com/ImaJin14/Ndahi-Connect/issues/390))
  - **Implemented, tested, merged and deployed** (PR #461):
    - one commission rate for every reseller ("Commission split: N% · Change"), stored in `resellerSettings`, for codes issued from then on; issued codes keep their rate;
    - the drawn ledger (assigned codes, redeemed sales, cash, commission, remitted, net owed) with each reseller's @sign-in name;
    - Record a cash handoff and its confirmation;
    - corrections and the histories kept below;
    - English and French.
  - **Not yet:** used by the owner and a reseller on the live admin.
- [-] **ADM-416 — Reseller home** ([#416](https://github.com/ImaJin14/Ndahi-Connect/issues/416))
  - **Implemented, tested, merged and deployed** (PR #462):
    - a reseller's Home on a phone, matched to the canvas at 390 px: the two bottom buttons at the bottom of the screen, the 38 px brand mark and the QR in its 142 px frame;
    - "keeps N% of each sale" is the one rate every reseller earns (ADM-390), written for the language ("12.5%", "12,5 %").
  - **Not yet:** used by a reseller on their phone.

## Admin screens (batch 7, 25 November 2026)

Owner decisions are on each issue (25 Nov).

- [-] **ADM-378 — Audit log, redesigned (batch 7)** ([#378](https://github.com/ImaJin14/Ndahi-Connect/issues/378))
  - **Implemented, tested, merged and deployed** (PR #473):
    - the six drawn chips (Everything, Money, Store, Vouchers, Customers, Sign-ins), each mapped to its areas on the server; network, Home WISP and setup actions show under Everything;
    - a staff sign-in is one row, "Signed in with PIN + passkey", on "Admin": the PIN step it used is folded into it. Stored entries and the CSV export are unchanged;
    - "On" names the order (NS-…), the voucher batch (B-…), the product and "Bundle · 6•• •• 12 45";
    - stock and order entries now record what changed ("Changed stock 3 → 2", "Handed over order after code check");
    - the chip, search and page live in the address (`#audit?type=signins&q=…&page=2`) and survive a reload;
    - search and Security events sit in a closed section below the log; one page shows no pager;
    - English and French.
  - **Not yet:** used by the owner on the live admin.

## Portal sign-in timeouts (#464, 25 November 2026)

- [-] **PERF-464 — Sign-in timed out while the notification worker blocked the API** ([#464](https://github.com/ImaJin14/Ndahi-Connect/issues/464))
  - **Cause:** the 15-second notification worker built every account's notification list from the whole database, once per customer and again per item, and reopened a store transaction for each already-sent delivery. The API stopped answering for about 5.5 s every 15 s, and portal sign-in gave up after 15 s ("Taking longer than expected").
  - **Implemented, tested, merged and deployed** (PR #465):
    - each customer's list is built from their own records;
    - accounts that can't receive the push or email are skipped;
    - finished deliveries open no transaction;
    - one run at a time.
  - **Measured in production** after the deploy, from outside: `/api/health` mean 0.55 s, max 0.74 s (was 1.66 s, max 5.69 s); `/api/plans` about 0.5 s (was 5.6–12 s); `/api/status` about 0.5 s (was about 4 s).
  - **Not yet:** a real portal sign-in on NDAHI Wi-Fi, including through the phone's captive Wi-Fi sheet (owner).

## New design only, and the Unlimited catalogue one way (owner, 28 November 2026)

- [-] **UI-578 — Customers and admins see only the new design** ([PR #578](https://github.com/ImaJin14/Ndahi-Connect/pull/578))
  - **Implemented, tested and merged** (`50f098bc`): `?ui=old` and saved v1 choices no longer switch the portal or Admin back. `?ui=new` still saves the choice, and the operator's kill switch `UI_V2_OFF` still serves v1.
  - **Deploy:** not live at first. Render's 19:05 UTC deploy was recorded on GitHub as `50f098bc` but runs `fd7c72b9` (the API's `release`), so the four deployment smoke checks on `50f098bc` timed out and failed, and `checksPass` held it back. The next main commit (this checklist update) carries it.
- [-] **UNL-579 — The catalogue switch is one way; earlier bundles archived for good** ([PR #579](https://github.com/ImaJin14/Ndahi-Connect/pull/579))
  - **Implemented, tested and merged** (`fd7c72b9`): once the catalogue is on Unlimited, switching back is refused (`409 CATALOGUE_ONE_WAY`), and no voucher can be made for an earlier plan, an old custom bundle or an old-style custom bundle (`409 PLAN_ARCHIVED`). Custom Unlimited gifts still work, and checkout already refused archived plans. The rollout guide now has the owner's switch-on snippet and no catalogue rollback.
  - **Deployed:** the production API has served `fd7c72b9` or later since 28 Nov.
  - **Deployed:** live since 20:04 UTC (`31aba883`); `npm run check:deployment` with that release passed, and the portal and Admin serve v2 even with saved v1 cookies.
  - **Switched on in production** by the owner on 28 Nov at 22:28 UTC (`200`, `mode: unlimited`). `/api/plans` then listed exactly the 20 Unlimited offers at the owner's prices and none of the 13 earlier plans.
  - **Open:** Home WISP Unlimited (50,000 XAF) is listed, but `NDAHI_HOME_ENABLED` is off, so checkout refuses it (`409 HOME_WISP_UNAVAILABLE`) before any payment. Owner to decide: unpublish it in Admin → Bundles until Home is on, or leave it.
  - **Not yet:** an Unlimited bundle bought and connected on a real phone; the sharing rules kept on the router (#335).
- [-] **NET-580 — Personal Unlimited vouchers flagged "Session policy outdated" and re-synced every 5 minutes** ([#580](https://github.com/ImaJin14/Ndahi-Connect/issues/580))
  - **Implemented, tested and merged** (PR #582, `8981c97d`): the network check reads the `-personal` router profiles. A Personal profile counts as ready only while it keeps its `ndahi-personal` address list. Reconciliation flags a voucher on the wrong kind of profile (Personal Unlimited on an ordinary one, or the reverse).
  - **Deploy:** Render's 22:52 UTC deploy ran `080f933e` (#585), recorded as `8981c97d`, the same race as #584. This entry's merge carries #582.
  - **Not yet:** Admin → Network checks on the RB5009 showing no "Session policy outdated" for Personal Unlimited vouchers (owner).

## API speed, router checks, backups and IPv6 (batch 24, 29 November 2026)

- [-] **PERF-283 — API server time under 30 ms p95, not growing with history** ([#283](https://github.com/ImaJin14/Ndahi-Connect/issues/283)). Owner decision (29 Nov): steps merged one by one without review stops.
  - **Cause found in production (29 Nov, 01:55 UTC):** `GET /api/plans`, a one-table read with no lock, took 3–5 ms of store time, but 0.3–1.8 s about every 30 s. Background workers loaded and diffed the whole state on the API's one process every 15–30 s, and every request waited through them.
  - **Implemented, tested, merged and deployed:**
    - step 2, reads load only what they use (PR #602, `4cbd2c86`): the in-memory store now applies targeted reads exactly as PostgreSQL does and throws on anything not loaded; named row filters let workers read only due rows; the rollback switch `STORE_TARGETED_READS=false` covers workers too;
    - step 3, writes load only what they use (PR #603, `45393d61`): reading anything not loaded reruns a transaction on the whole state; the dashboard, the 30-second housekeeping pass, router reconciliation, the router queue, webhook replay, billing, payment reconciliation and the store worker load only their rows;
    - step 4, page loads take only their own lock (PR #604, `a4766f20`): every admin GET and the customer pages on Home run scoped, no longer behind the global lock; the Bundles and Outages admin pages load only what they show.
  - **Step 5** (PR #608): PIN sign-in, voucher codes and the gift-recipient check load only their rows. **Implemented, tested, merged and deployed** (`5ea1902e`).
  - **Measured locally** (PostgreSQL 17, 1,000 customers × 40 bundles, 189 MB):
    - dashboard 1,419 → 12 ms;
    - gift-recipient check 1,401 → 10 ms;
    - housekeeping stall 417 → 0.3 ms, router reconciliation stall 909 → 5 ms, store worker stall 419 → 0.7 ms.
  - **Measured in production** (60 samples of `/api/plans` store time):
    - before: p95 676 ms, worst 1.77 s;
    - after step 3: p95 202 ms, worst 306 ms.
    - after step 5 (`5ea1902e`): median 3.4 ms, p95 53 ms, worst 168 ms, 3 of 60 samples over 50 ms.
  - **Owner decision (29 Nov, "follow your recommendations"):**
    - step 6: no in-memory session cache, and no catalogue cache (the session check is one indexed read; `GET /api/plans` takes 2.6 ms);
    - step 7: payment start and webhooks keep answering after the work, so the provider and the portal are told what they are told today;
    - no Home bootstrap endpoint (Home's four requests together take 31 ms);
    - compression and connection reuse confirmed in production (HTTP/2 through Cloudflare, Brotli, the second request reuses the connection).
  - **What production showed after step 5, and the follow-ups** (29 Nov). Sampling `GET /api/plans` on Sunday morning found a stall about every 15 seconds, some over a second. The six routes timed until then had hidden three things:
    - **The router's usage read** (PR #612, `dc9022ac`): queueing it, claiming it and writing its readings back were three whole-state transactions a minute. **Implemented, tested, merged and deployed.** One read at 333 bundles online: 6,540 ms with a 573 ms pause → 147 ms with 31 ms.
    - **The signed-in pages** (PR #613, `1de54174`): security, notifications, Wi-Fi devices and their operation poll, this device's connection, hotspot credentials, push settings and device controls were scoped to their customer in step 4 but still read the whole database: 1.4–1.7 s each at 40,000 payments, beside a 12 ms dashboard. **Implemented, tested, merged and deployed**: 2–14 ms each.
    - **Deliveries and the notification workers** (PR #614, `ef39ddc6`): every 15 seconds the notification workers read sixteen whole collections; every email and push ran three whole-state transactions; and the email worker reread every bundle whose customer has no confirmed address, for good. **Implemented, tested, merged and deployed**: the notification pass 731 ms → 1 ms, the email pass 527 ms → 6 ms.
    - **The sign-in rate limiter and the logs** (PR #616, `62a9ed3c`). **Implemented, tested, merged and deployed** (served from 09:32 UTC):
      - the limiter in front of every sign-in and voucher code ran its own whole-state transaction, so PIN sign-in and voucher codes took about 1.5 s at 40,000 payments whatever step 5 had done for them; it now reads one address's recent attempts;
      - a log entry is added without loading the log (the real step 5): sign-in, voucher codes and the gift check load only the entries their limits count;
      - an administrator with push notifications on no longer makes the activity worker read whole collections every 15 seconds.
    - **Outage notices** (PR #618, `ca4ff434`). **Implemented, tested, merged and deployed** (served from 10:16 UTC): for a day after any outage notice the email worker read sixteen whole collections every 15 seconds, because the notice goes to everyone it reached. It now reads the customers with a confirmed address and their rows. No worker on a timer reads whole collections for notifications any more.
    - **The usage-read scheduler** (PR #619, `b8f624d6`; **implemented, tested and merged** on 29 Nov; **deployed** on 30 Nov at 03:37 UTC in release `576397a3`, when Render accepted deploys again): to decide whether to queue a read it loaded every customer with a saved device and all of their bundles, twice a minute, although it only asks about saved devices where their approvals expire and no bundle is active. It now reads the active bundles and the read's own job. With a saved device per customer, one usage read went from 810 ms with a 99 ms pause to 181 ms with 31 ms. The benchmark had no saved devices until now, which is how this stayed hidden; it has one per customer from here on. **In production it changed nothing that a customer would notice:** with it live (30 Nov, 04:37–04:49 UTC, 600 requests to `GET /api/plans`) store time was median 4.2 ms, p95 34.5 ms, worst 734 ms, with 4.0% over 50 ms, the same as before it. Requests still wait 50–730 ms every half minute, longer on every second beat. So the scheduler was not the cause of that pause; what is left is in [#617](https://github.com/ImaJin14/Ndahi-Connect/issues/617).
    - **A defect from step 3, found on the way** ([#625](https://github.com/ImaJin14/Ndahi-Connect/issues/625); PR #626, `c34ec084`; **implemented, tested and merged**; **deployed** on 30 Nov at 03:37 UTC in release `576397a3`. Not checked on production: it needs a paused bundle to resume or a disconnected bundle to expire, and the API's logs are not readable from here): a transaction on its own rows that queued a router command under an id that already existed failed on PostgreSQL after ten retries. That is housekeeping for everyone, and that customer's bundle status, until a whole-state request did the work; it comes up when a paused bundle resumes or a bundle staff disconnected later expires. Both stores now rerun such a transaction on the whole state.
  - **Measured in production after the follow-ups** (store time of `GET /api/plans` from `Server-Timing`, Sunday 29 Nov; the 04:00 sample above was a quiet hour, these are mid-morning with customers on the portal):
    - #612 live (08:05 UTC, 260 samples): median 3.3 ms, p95 161 ms, worst 1,379 ms, 9% over 50 ms, on a 15-second beat;
    - #614 live (08:44 UTC, 240 samples): median 3.2 ms, p95 100 ms, worst 339 ms, 9% over 50 ms;
    - #616 live (09:38 UTC, 300 samples): median 2.5 ms, p95 46 ms, worst 659 ms, 5% over 50 ms. The 15-second beat is gone.
    - #618 live (10:22 UTC, 300 samples): median 3.7 ms, p95 27 ms, worst 579 ms, 4% over 50 ms.
    - **Still there with #618:** a pause of 70–580 ms once a minute, at the second the usage read is queued (the scheduler above), and a smaller one of 50–150 ms on the half minute, when the 30-second workers (billing, emails, security alerts, webhooks, housekeeping) fire in the same instant on the starter instance's half CPU. None of those alone pauses requests for more than 20 ms locally, even with 8,000 rate-limit records and 2,000 sessions. Now and then a longer pause matches a request that still reads the whole database, listed below. What is left after the scheduler change is in #617.
  - **A check for every targeted load** (PR #612): `npm run test:targeted`, in CI. The in-memory store runs each targeted transaction a second time on the whole state and fails on any difference in what it returned, threw or left behind. It found two things while this work was done: sign-in also reads the customer's earlier sign-ins to recognise their browser, and housekeeping no longer rides on a sign-in or voucher request (the 30-second worker does it; one test now runs that pass itself).
  - **Final measurement** (local PostgreSQL 17, 1,000 customers × 40 bundles, before → after, p95 server time): checkout poll 6,726 → 8.8 ms; voucher code 6,659 → 27.7 ms; Wi-Fi devices 6,350 → 10.0 ms; gift check 2,175 → 11.0 ms; notifications 1,531 → 12.0 ms; dashboard 1,440 → 13.8 ms; bundle status 1,471 → 7.4 ms; security 1,470 → 5.9 ms; **PIN sign-in 3,051 → 62.2 ms** (store 10 ms; the rest is the PIN's argon2id check, slow on purpose). Doubling the audit, event and security logs moves no targeted route by more than 2 ms. Full tables: `docs/operations/api-optimization-plan.md`.
  - **Not done, on purpose or for later** (each still a whole-state transaction when it runs; none on a timer; tracked in [#617](https://github.com/ImaJin14/Ndahi-Connect/issues/617)): payment start and settlement, account changes (profile, PIN, passkeys, email), device actions, admin actions, the Rewards page, the Home router page, and voucher and receipt downloads.
- [-] **NET-326 — Why a bundle's upload limit isn't applied** ([#326](https://github.com/ImaJin14/Ndahi-Connect/issues/326))
  - **Implemented, tested, merged and deployed** (PR #605, `0133b5f1`): with `ROUTER_SPEED_LIMITS=on`, router reconciliation reads every speed queue and the FastTrack rules.
    - Admin → Network checks names: speed queue missing, speed limit mismatch (both re-synced), queue shadowed, upload or download left to FastTrack, uploads not passing through the queue.
    - On-site steps for each are in `docs/operations/router-command-queue.md`.
  - **Not yet, on site** (owner, part 1 of [#628](https://github.com/ImaJin14/Ndahi-Connect/issues/628)): the finding Network checks shows on the RB5009 with a limited test bundle, and an upload speed test that follows the limit. The GitHub issue was closed as built on 30 Nov; it is reopened if uploads pass the limit with no finding shown.
- [-] **NET-120 — Daily router configuration backups** ([#120](https://github.com/ImaJin14/Ndahi-Connect/issues/120))
  - **What it does** (PR #609): a daily `/export terse` from the saved live router; NDAHI's own voucher entries and every secret are left out; sealed with `NETWORK_CONFIG_KEY`, newest 14 kept; owner download through `GET /api/admin/router-backups/<id>`. **Implemented, tested, merged and deployed** (`cf2e6ba0`).
  - **30 Nov export failure — fix prepared locally:** the router queue reported that the answer was not a configuration export. The adapter now omits the unsupported `show-sensitive=no` assignment and relies on RouterOS's default redaction; exports containing a RouterOS section timeout are rejected rather than saved as complete. The suspected syntax cause needs confirmation on the actual router. The full local suite passed (1,793 passed, 89 skipped), along with targeted-versus-full-state queue checks and syntax/API checks. Deployment, replay and inspection of a real saved backup are still pending.
  - **Not yet** (the GitHub issue was closed as built on 30 Nov; each of these is tracked on its own):
    - an Admin control to list and download backups: it needs a design board first ([#627](https://github.com/ImaJin14/Ndahi-Connect/issues/627), batch 28);
    - the first export checked on the RB5009 (the API user needs the `test` policy): owner, part 2 of [#628](https://github.com/ImaJin14/Ndahi-Connect/issues/628);
    - Omada site backups, which were in the issue's proposed scope: not built, because the access points run standalone with no controller to take a site backup from.
- [-] **NET-443 — IPv6 for Personal Unlimited, behind `ROUTER_IPV6_PERSONAL`** ([#443](https://github.com/ImaJin14/Ndahi-Connect/issues/443)). Owner decision (29 Nov): build it behind a switch.
  - **What it does:** per-device IPv6 authorization by MAC (no gap on privacy addresses), Hop Limit 1 toward Personal devices, Home WISP routers exempt, legacy bundles never matched, and expiry removal on the router. **Implemented, tested, merged and deployed** (PR #610, `1a7b0501`), off by default; nothing changes on the router until the switch is on and the owner applies the IPv6 preview.
  - **Not yet, on site** (owner, step 6 of [#450](https://github.com/ImaJin14/Ndahi-Connect/issues/450); the GitHub issue was closed as built on 30 Nov):
    - IPv6 upstream at the site (none today);
    - tests 6.1–6.7 in `docs/operations/unlimited-sharing-rules-test-plan.md`;
    - turning it on.

## Fix batches 25, 26 and 27 (1 December 2026)

Each PR was merged on its own and the next one waited until the production API's `release` was that merge. Times are UTC on 1 December. "Checked on production" means the signed-out pages were opened read-only after the batch; nothing was submitted, and the signed-in and Admin changes were not opened there (they need an account). Nothing in these batches was checked on the router or on a real phone.

- [-] **Batch 25 — the 29 November design check, signed out**
  - **UI-590 — Store specification lines** ([#590](https://github.com/ImaJin14/Ndahi-Connect/issues/590); PR #646, `f8b5e47f`): bullets removed, "Label: value" rows, loose lines in one row. **Implemented, tested, merged and deployed.**
  - **UI-589 — Payment problem screens, the Devices form and desktop Buy a bundle** ([#589](https://github.com/ImaJin14/Ndahi-Connect/issues/589); PR #647, `4fd17c69`). **Implemented, tested, merged and deployed.**
  - **UI-588 — Sign in for returning customers on Buy a bundle** ([#588](https://github.com/ImaJin14/Ndahi-Connect/issues/588); PR #648, `19cefe1a`). **Implemented, tested, merged and deployed** (served from 18:30). **Checked on production:** the Sign in strip shows on Buy a bundle, signed out.
  - **Split out for the owner:** the private Wi-Fi address advisory on Buy a bundle ([#649](https://github.com/ImaJin14/Ndahi-Connect/issues/649)).
- [-] **Batch 26 — device slots, the promotion's free bundle, the 29 November signed-in check**
  - **NET-595 — A Personal Unlimited slot is checked on every path that gives one** ([#595](https://github.com/ImaJin14/Ndahi-Connect/issues/595); PR #650, `8188fb1e`). **Implemented, tested, merged and deployed** (served from 18:53). **Not yet:** a third device refused on the HotSpot with two slots in use (owner, on site).
  - **STORE-596 — A promotion whose free bundle was archived** ([#596](https://github.com/ImaJin14/Ndahi-Connect/issues/596); PR #651, `d6f50dac`): warned about in Admin, refused on save, never promised on a receipt; an order paid meanwhile goes to review. **Implemented, tested, merged and deployed** (served from 19:21).
  - **UI-597 — Desktop's starting bundle, data amounts, Home's recent activity, bundle lengths, the receipt's reference** ([#597](https://github.com/ImaJin14/Ndahi-Connect/issues/597); PR #654, `082d44cd`). **Implemented, tested, merged and deployed** (served by 19:51). **Split out for the owner:** the Activity receipt's actions ([#652](https://github.com/ImaJin14/Ndahi-Connect/issues/652)) and the Payment rules board against the Unlimited start rule ([#653](https://github.com/ImaJin14/Ndahi-Connect/issues/653)).
  - **UI-598 — Phone-only pages in one centred column on a computer; Forgot PIN from the top; Pair's links** ([#598](https://github.com/ImaJin14/Ndahi-Connect/issues/598); PR #655, `9aa74afb`). **Implemented, tested, merged and deployed** (served by 20:18).
  - **UI-599 — Admin wording, the Products table, loading and error states, bundle lengths** ([#599](https://github.com/ImaJin14/Ndahi-Connect/issues/599); PR #656, `6a33e1b0`). **Implemented, tested, merged and deployed** (served by 20:40).
  - **Checked on production** at release `6a33e1b0`: Forgot PIN, the pairing page, Buy a bundle at phone and computer width and the Wi-Fi page load with no page errors, no sideways scroll and the design's fonts.
- [-] **Batch 27 — sign-in notices and Usage on Unlimited bundles**
  - **NOTIF-600 — Notices in plain words, newest first, with the right icon** ([#600](https://github.com/ImaJin14/Ndahi-Connect/issues/600); PR #657, `980d9412`). **Implemented, tested, merged and deployed** (served by 21:11).
  - **USAGE-621 — Each day, each device's share and the network's total are kept and served** ([#621](https://github.com/ImaJin14/Ndahi-Connect/issues/621); PR #658, `0cf00d4b`): 92 days kept; `GET /api/account/usage`, `GET /api/admin/customers/<id>/usage`, Insights' usage. **Implemented, tested, merged and deployed** (served by 21:41). **Not yet:** the figures compared with the RB5009's own counters for a real bundle (owner).
  - **USAGE-622 — Customers see what their bundle used** ([#622](https://github.com/ImaJin14/Ndahi-Connect/issues/622); PR #659, `cb27cda8`): Home's strip, Internet → Usage, the device slots' lines, the desktop row. **Implemented, tested, merged and deployed** (merged 22:13; served from about 23:30 in release `9e95ab5e`, after the two follow-ups below).
  - **USAGE-623 — Admin sees a customer's usage and the network's** ([#623](https://github.com/ImaJin14/Ndahi-Connect/issues/623); PR #660, `b21270d9`): the customer's Overview row and Usage tab, Insights' Data used and Top users. **Implemented, tested and merged** (23:43). **Deployed** (served from 23:57 in release `b21270d9`).
  - **Two follow-ups before #659 could deploy** (main's checks failed after its merge, which holds a deploy back):
    - **In French, Internet → Usage scrolled sideways by 4 px** ([#670](https://github.com/ImaJin14/Ndahi-Connect/issues/670); PR #671, `6e5f8371`): "Aujourd’hui" under the last bar ran past the screen edge when the design's fonts weren't drawn. The label now stays inside. **Implemented, tested, merged and deployed.**
    - **The Usage test depended on the hour it ran** ([#672](https://github.com/ImaJin14/Ndahi-Connect/issues/672); PR #673, `9e95ab5e`): in the first hour of the Douala day its seeded bundle covered one more day. Test only. **Merged.**

## Batches 28 and 29, and the plan behind them (2 December 2026)

Merged together on the owner's instruction ("merge all open prs now"), in dependency order between 00:01 and 00:07 UTC on 2 December, without waiting for a deploy between them. Production served each merge in turn up to `6f9df9a5` (#667) by 00:33. The last one, `d1f868ed` (#674, the two internet links), was held back: with ten merges in six minutes the deployment smoke checks for it started while earlier commits were still going out and timed out (the race recorded in #584), and a commit deploys only when all its checks pass. This checklist update is the next commit on main and carries it; its own entry below says when it was served.

- [-] **The boards and the plan** (PR #630, `9d0125bd`): the admin workflow and app maps, a customer's voucher and points, the referral step, router backups and the two internet links; the batch plan gained #633 (batch 27), #631, #632 and #635 (batch 28) and #642 and #643 (batch 29). **Merged.**
- [-] **REF-633 — A referral step for new customers before Buy a bundle** ([#633](https://github.com/ImaJin14/Ndahi-Connect/issues/633); PR #664, `ac750a96`): "I'm new" opens Did a friend invite you?; a valid code is saved and shown on Review and pay; the payment's status tells the payer what became of it, shown on "You're online". **Implemented, tested and merged.** **Not yet:** a real first payment with a friend's code on production.
- [-] **ADMIN-631 — Print a customer's active voucher** ([#631](https://github.com/ImaJin14/Ndahi-Connect/issues/631); PR #661, `03b5baac`): the code, Print voucher and Open voucher on the customer's Overview; the slip for a running bundle carries no name or number; each print is logged against the customer. **Implemented, tested and merged.** **Not yet:** a slip printed on the receipt printer.
- [-] **ADMIN-632 — A customer's points in Admin** ([#632](https://github.com/ImaJin14/Ndahi-Connect/issues/632); PR #662, `1ac680e2`): the Points strip and tab for owners and operators; owners correct points with a reason the customer sees. **Implemented, tested and merged.**
- [-] **NET-627 — Router backups in Admin** ([#627](https://github.com/ImaJin14/Ndahi-Connect/issues/627); PR #663, `d264314c`): the card on Connections and the page (list, Download .rsc, Back up now, the failed and empty states, restoring a reset router). **Implemented, tested and merged.** **Not yet:** a backup taken and downloaded from the RB5009 through the page (owner; part 2 of [#628](https://github.com/ImaJin14/Ndahi-Connect/issues/628)).
- [-] **NET-119 — The site's two internet links** ([#119](https://github.com/ImaJin14/Ndahi-Connect/issues/119); PR #674, `d1f868ed`): which link is in use, each switch in the audit log, the Internet panel on Connections, Home's line, and "Slower than usual" for customers. Read-only on the router. **Implemented, tested and merged.**
  - **Not checked on the router:** the site had one link when it was built. The seven on-site steps are in `docs/operations/internet-links.md`, for when the second link is installed.
  - **For the owner to confirm:** no time is given back to bundles while the backup carries traffic.
- [-] **Checks against the boards, on local servers** (no screen changed): the admin workflow ([#635](https://github.com/ImaJin14/Ndahi-Connect/issues/635); PR #666, `ec5a3f2d`), the admin app map ([#643](https://github.com/ImaJin14/Ndahi-Connect/issues/643); PR #667, `6f9df9a5`) and the phone app map ([#642](https://github.com/ImaJin14/Ndahi-Connect/issues/642); PR #669, `030db417`). **Merged.**
  - **Not yet:** the walk on staging each issue asks for (owner).
  - **Found, for the owner to decide:** what auditors, resellers and operators can open differs from the board's "Who can do what" ([#665](https://github.com/ImaJin14/Ndahi-Connect/issues/665)); nothing in the phone app links to Buy for someone else ([#668](https://github.com/ImaJin14/Ndahi-Connect/issues/668)).

## Batches 30 to 33 (2 December 2026)

Statuses as of 08:15 UTC on 2 December. "Deployed" means production's `/api/health` named that commit or a later one. Nothing below has been checked on the site router or with a real payment unless it says so.

### Batch 30: small fixes to the phone app

- [-] **A flaky admin test** ([#692](https://github.com/ImaJin14/Ndahi-Connect/issues/692); PR #693, `c6354f46`): the Router backups card test read its text before the styles loaded. Test only. **Merged.**
- [-] **PORTAL-653 — Billing terms say when buying starts** ([#653](https://github.com/ImaJin14/Ndahi-Connect/issues/653); PR #687, `30072023`). **Implemented, tested, merged and deployed.**
- [-] **PORTAL-668 — A link to Buy for someone else on the phone's Internet tab** ([#668](https://github.com/ImaJin14/Ndahi-Connect/issues/668); PR #688, `6929cf96`). **Implemented, tested, merged and deployed.**
- [-] **PORTAL-649 — Private Wi-Fi address help where devices are managed** ([#649](https://github.com/ImaJin14/Ndahi-Connect/issues/649); PR #690, `acd19e28`): the advisory left the buying flow; Device slots mark a private address and explain signing in again. **Implemented, tested, merged and deployed.** **Not yet:** seen on a phone with a private address on the site's Wi-Fi.
- [-] **PORTAL-652 — Open a receipt from Activity, and ask for a refund there** ([#652](https://github.com/ImaJin14/Ndahi-Connect/issues/652); PR #691, `9a551610`). **Implemented, tested, merged and deployed.** **Not yet:** a refund asked for on production.

### Batch 31: admin roles, and a voucher code that connects

- [-] **ADMIN-665 — Each role's screens follow "Who can do what"** ([#665](https://github.com/ImaJin14/Ndahi-Connect/issues/665); PR #695, `ae306bd0`): an auditor reads everything except customers' contacts and payments and changes nothing; a reseller has their own vouchers and ledger. Menu and API. **Implemented, tested, merged and deployed.**
  - **For the owner to confirm:** Rewards stays owner-only; an auditor does not open the bundle or product editors; installations and payment plans are left out of an auditor's store view.
- [-] **VOUCHER-684 — A voucher code alone connects the device, then Save to my account** ([#684](https://github.com/ImaJin14/Ndahi-Connect/issues/684); PR #696, `5c9d450b`): the server path, the PhoneVoucher screen in both states, and saving after sign-in. **Implemented, tested (with a scripted router), merged and deployed, switched off.**
  - **Off until** `VOUCHER_CODE_CONNECT=on` is set on the API. **Not yet:** the ten on-site steps in `docs/operations/voucher-code-connect.md` (owner, test HotSpot).
  - **For the owner to confirm:** the voucher is held by a record with no number, PIN or sign-in until it is saved, where the issue says "no customer"; saving works only in the browser where the code was entered.

### Batch 32: deploys and API speed, part 1

- [-] **DEPLOY-584 — A commit Render did not deploy is reported, not failed** ([#584](https://github.com/ImaJin14/Ndahi-Connect/issues/584); PR #697, `72b243ef`). **Implemented, tested and merged.** **Seen once for real:** at 07:55 Render reported #704's commit deployed while production stayed on the commit before it.
- [-] **DEPLOY-676 — Each Render service builds only when its own files change** ([#676](https://github.com/ImaJin14/Ndahi-Connect/issues/676); PR #698, `88cffcf9`): ignored paths per service in `render.yaml`, held to `lib/deploy-filters.mjs` by test. **Implemented, tested and merged.** **Not yet confirmed on Render:** a documents-only merge building nothing, and a one-site merge building one service.
- [-] **PERF-675 — The periodic workers start apart, and each reports its pass and pause** ([#675](https://github.com/ImaJin14/Ndahi-Connect/issues/675); PR #699, `5745abf4`). **Implemented, tested, merged and deployed.**
  - **Production, before and after** (300 requests to `GET /api/plans`, store time): 95th percentile 55 ms → 24.5 ms; worst 871 ms → 244 ms. Before, every stall over 100 ms fell at second :23 or :53 of the minute. After, there are still stalls of 120–245 ms, now at several seconds of the minute (:16, :33, :46).
  - **Not yet:** the per-worker figures read from `/api/metrics`, which say which worker causes what is left and whether the starter plan is enough.
- [-] **PERF-677 — Payment start reads only its own rows** ([#677](https://github.com/ImaJin14/Ndahi-Connect/issues/677); PR #701, `7c965f61`). Local PostgreSQL at 1,000 customers × 40 bundles: 5,954 ms → 27 ms (a new number), 2,295 ms → 10 ms (signed in). **Implemented, tested, merged and deployed.**
- [-] **PERF-678 — Rewards, the Home router page, voucher and receipt downloads read only their own rows** ([#678](https://github.com/ImaJin14/Ndahi-Connect/issues/678); PR #703, `37f92c07`). Locally 1.4–2.2 s → 5–16 ms; the voucher PDF 46 ms. **Implemented, tested, merged and deployed.**
  - **For the owner to confirm:** no unique index was added for referral codes; the first time a customer opens Rewards their code is still made on the whole state.

### Batch 33: API speed, part 2

- [-] **PERF-682 — Housekeeping finds the bundles that are due by query** ([#682](https://github.com/ImaJin14/Ndahi-Connect/issues/682); PR #702, `9b5fe6b6`). **Implemented, tested, merged and deployed.**
- [-] **PERF-680 — Account changes read only their own rows** ([#680](https://github.com/ImaJin14/Ndahi-Connect/issues/680); PR #704, `4da6d960`): name, PIN, passkeys, backup codes, profile, email, account number, sign-in sessions. Locally 2,216 ms → 7 ms. **Implemented, tested and merged.**
- [-] **PERF-681 — Device actions and their router commands read only their account's rows** ([#681](https://github.com/ImaJin14/Ndahi-Connect/issues/681); PR #705, `8b7c8e9c`). Locally the status poll 1,524 ms → 10 ms. **Implemented, tested (with a scripted router) and merged.** **Not yet:** a phone connected, approved and disconnected on site after the deploy.
- [-] **PERF-679 — Confirming a payment reads only its own rows** ([#679](https://github.com/ImaJin14/Ndahi-Connect/issues/679); PR #706, `b5b1a1cb`): webhooks and the status check. Locally a webhook end to end 2,996 ms → 37 ms. A repeat, two at once, out of order, a duplicate reference, a late confirmation, a gift and a referral are tested on PostgreSQL. **Implemented, tested and merged.** **Not yet:** a real payment confirmed on production after the deploy.
  - **These three change locking:** each transaction now holds its own account's lock (and the payment's) instead of running one at a time across the service. `STORE_TARGETED_READS=false` restores the earlier path.
- [ ] **PERF-683 — The admin overview pages filter and page in the database** ([#683](https://github.com/ImaJin14/Ndahi-Connect/issues/683)): **step 1 only** (PR #707, `e1008bb4`): `docs/operations/admin-overview-reads.md` lists what each page shows and filters on. No page's look needs to change. **Not built.**
  - **For the owner to decide:** how a customer's "stale" state is found (a query over their bundles, or a stored "last bundle ended").

## Portal and store outage (#714, 3 December 2026)

- [x] **DEPLOY-714 — The portal and the store answered 503 on every page after #713** ([#714](https://github.com/ImaJin14/Ndahi-Connect/issues/714); PR #715, `cb140e03`). Down from about 20:52 to 22:29 UTC.
  - **Cause:** #713 serves the QR reader from `node_modules/jsqr`, but `jsqr` was a dev dependency, and Render's install (`NODE_ENV=production`) leaves those out. The portal and the store went live anyway, because their health check (`/healthz`) never touched the page files. Admin's health check (`/login`) failed, so Render kept the previous admin release.
  - **Fix:** `jsqr` is a production dependency. `/healthz` now builds the site's files and answers 503 if it can't, so a release like this fails its deploy and the previous one keeps serving. A test holds every file served from `node_modules` to a production dependency.
  - **Implemented, tested, merged and deployed.** Production serves `cb140e03` on all four services, and the four deployment smoke checks passed. On production, signed out and submitting nothing, I checked:
    - the start page with its four choices;
    - the voucher code page with "Scan the QR instead";
    - a signed-out Dashboard going to the start page;
    - the 390 px column at 1280 px;
    - `/vendor/jsqr.js` being served.
  - **Not yet seen on Render:** a deploy refused by the new `/healthz`.

## Voucher printing on iPhone (#718, 4 December 2026)

- [-] **PRINT-718 — Print on the voucher print page works on iPhone** ([#718](https://github.com/ImaJin14/Ndahi-Connect/issues/718); PR #717, `9f3b39be`).
  - **The problem:** on iPhone and iPad, Print did nothing in a Home Screen app or an in-app browser (WhatsApp, Facebook); Download PDF worked.
  - **The fix:** on iOS, Print now hands the server's PDF to the share sheet, and the customer and admin pages both use it. The share sheet has a Print option. Android and desktop keep the browser's printer picker.
  - **Implemented, tested, merged and deployed** at 05:22 UTC on 4 Dec. The deployment smoke check passed, and portal and admin serve the new print script.
  - **Not yet:** a print from a real iPhone, from a Home Screen app and from an in-app browser. The test used a simulated share sheet.
  - **Noted in review:**
    - On iOS the page fetches the PDF as it opens, so an admin print adds a second "voucher.printed" audit entry.
    - On an iPhone that can't share files, the PDF opens in place, and a Home Screen app has no Back button there.

## Phone app map and bundle availability (4–5 December 2026)

Codex started this on 4 Dec and stopped at its usage limit. On 5 Dec Claude finished it, at the owner's request. The owner decided three things on 5 Dec:
- a plain voucher code and a device joining someone else's bundle give Wi-Fi only, with no account;
- archiving a bundle that a live promotion gives away sends new orders for that promotion to staff review;
- Claude takes over Codex's files.

### Active gift connection recovery (5 December 2026)

- **Reported:** a recipient claimed a gifted bundle, saw it as Active, and could not find a button to connect their phone.
- **Implemented locally:** Home and Internet offer Connect this device for a running HotSpot bundle until fresh network evidence confirms this phone. The button uses the existing router-verified, account-bound connection flow; it does not start another purchase or disclose the giver's account. Home WISP keeps its own router flow.
- **Tested locally:** a browser regression first reproduced the absent button, then exercised off-network guidance, pending router preparation, a real local API connection request through a simulated router, and confirmed connection. Related gift and Wi-Fi browser journeys passed.
- **Merged and deployed** (PR #725, merge `1f9bc432`, served on production from 06:49 UTC on 6 Dec; closes #730).
- **Not physically verified.** The customer's router and the result of their individual connection have not been inspected.
- **Incident update:** the user reports that the gift has expired. The original voucher and router status have not been inspected; the API fix will not restore expired time. Review the original terms and any active bundle before issuing a complimentary replacement through the admin gift flow.
- **Separate issue:** a local API reproduction showed that starting a waiting gift sets its activation and expiry before the router confirms a connection. A router failure can therefore consume bundle time; this frontend recovery does not change that billing behavior. Review the affected gift and its router command separately.

- [-] **MOBILE-721 — Retired bundles are kept off every sale path** (PR [#721](https://github.com/ImaJin14/Ndahi-Connect/pull/721), `79ff6355`).
  - Discontinued, deprecated and archived bundles are left out of:
    - customer offers;
    - new vouchers;
    - bulk gifts;
    - kits;
    - promotion bonuses;
    - renewal on Home and Internet.
  - These stay available:
    - the terms of bundles already sold;
    - existing vouchers and receipts;
    - recovery of a payment that was in flight when its bundle was archived.
  - Staff can still give a non-retired Unlimited bundle, and issue unpublished bundles directly.
  - Personal Unlimited gifts and collected kits wait for their first connection.
    - An older gift or kit whose terms can't be verified sends the customer to support. It doesn't guess the terms or take another payment.
    - Start deadlines and a bundle that is already running are respected.
    - A Home WISP code starts the saved bundle it names.
  - The Home shop suggestion, the promotion and Shop share one catalogue request, and retry after a failure.
  - The desktop Sign out button now signs out, like the phone's.
  - A bundle named only by a promotion's free Unlimited bonus (`bonus.bundleId`) is archived instead of deleted. Before this, deleting it removed the bundle the promotion gives away.
  - **Two design differences** are listed in [#720](https://github.com/ImaJin14/Ndahi-Connect/issues/720), and the owner went ahead with them:
    - the support-review state for a gift or kit whose terms can't be verified;
    - the fallback when a customer's last bundle ended and is now retired.
  - **Implemented, tested, merged and deployed.** Production served `79ff6355` from 05:24 UTC on 5 Dec. Checked on production, signed out:
    - the public plan list has 20 bundles, none of them retired;
    - the portal serves the new scripts;
    - the start page, the voucher code page, and a signed-out Dashboard work.
- [-] **MOBILE-722 — Fewer and lighter requests from the phone** (PR [#722](https://github.com/ImaJin14/Ndahi-Connect/pull/722), `2a36e1ce`).
  - Home reads the account once per load instead of twice.
  - Help and Forgot PIN read the pickup place from `GET /api/store/pickup` instead of loading the whole store catalogue.
  - The notification bell checks every 30 seconds while closed. It used to check every 10 seconds.
  - Measured on a local preview, uncompressed:
    - Home page load: 60 KB → 41 KB.
    - Help and Forgot PIN: 10 KB → under 0.1 KB.
    - Home left open for two minutes: 32 requests → 23.
  - Not done:
    - The Wi-Fi page (`hotspot.*`) still loads the catalogue, because the other PC has a pending fix in those files.
    - The plan list was not trimmed, because production compresses it to under 1 KB.
  - **Implemented, tested, merged and deployed.** Production served `2a36e1ce` from 05:37 UTC on 5 Dec. On production, `/api/store/pickup` returns the pickup place with `no-store`. Help and Forgot PIN make only that request and show "Bandja Street - Frank Hotel route".
- [-] **MOBILE-723 — Back on Help and Package rules goes where the boards draw it** (PR [#723](https://github.com/ImaJin14/Ndahi-Connect/pull/723), `2b5280de`).
  - Help's Back goes to Account.
  - Package rules' Back goes to Help, and is labelled "Back to help".
  - The map's rule 1 now names the two ways online that give Wi-Fi only.
  - `docs/redesign/decisions.md` records both changes.
  - **Implemented, tested, merged and deployed.** Production served `2b5280de` from 05:49 UTC on 5 Dec. On production, signed out, Help's Back points to Account, and Package rules' Back opens Help. Its label reads "Back to help" in English and "Retour à l’aide" in French.
  - **For the owner to decide:** Package rules also opens from Internet, Buy a bundle and Home's renewal. Should its Back return to whichever screen opened it? That would differ from the board.
- **Tested:**
  - Each PR passed locally before merging:
    - `npm run check`;
    - the unit suite (about 1,980 tests, 95 optional ones skipped);
    - all redesign browser tests;
    - all 14 v2 journey scripts.
  - Codex's 71 browser scenarios cover the map's entry paths and five tabs, along with:
    - buying, the guest shop and checkout;
    - devices, gifts and account security;
    - receipts, vouchers, French, outages and notifications.
  - Claude's own crawl of the local preview pressed 241 controls on 38 phone screens. It found no broken button. The controls that did nothing visible were either by design or a limit of the crawler:
    - a modal sheet covering the screen behind it;
    - Home pressed while already on Home;
    - sign-in checks while signed out;
    - features the preview leaves off, such as referrals and pairing, which production has on.
- **Not physically verified:** nothing in this work was tried on a real phone, router or Mobile Money payment.
  - No router files changed. The captive pages come from `scripts/prepare-hotspot-pages.mjs`, which has not changed since 29 Nov.
  - Voucher-only connection is controlled by `VOUCHER_CODE_CONNECT`, and production reports it on. The on-site checks in `docs/operations/voucher-code-connect.md` have not been confirmed.

## Paid gift connection authorization (5 December 2026)

- **Reported:** a customer claimed a gift, saw it Active and received "Check the account number and active voucher" when connecting.
- **Implemented locally:** the device-connection check accepts a confirmed payment belonging to the giver only when its recorded gift, buyer and plan match this exact voucher and the voucher belongs to the recipient. Refunded, unconfirmed or mismatched payments remain blocked, including when the router worker rechecks a queued connection.
- **Tested locally:** reproduced the reported 401 after router synchronization; API tests cover existing and newly created recipient accounts, tampered links, refunds and worker rechecks. A browser test in the related frontend work connects the gift via a simulated router. A PostgreSQL regression is included for CI; no local PostgreSQL service was available.
- **Merged and deployed** with PR #725, which contains PR #726's commits (served on production from 06:49 UTC on 6 Dec).
- **Not physically verified.** The actual customer's voucher and router have not been inspected.
- **Separate issue:** a waiting gift's validity starts on a connection request before the router confirms the phone, so a failure can consume bundle time. This change does not alter that billing behavior.

## A device the router disconnected frees its slot (owner, 10 December 2026)

- [-] **DEVICE-RELEASE — Personal Unlimited slots free once the router has disconnected the device**
  - **Asked by the owner, 10 Dec:** "automatically release devices after router disconnects them so that next login, they easily reconnect even if mac address changes". Recorded in `docs/redesign/decisions.md` ("A device the router disconnected frees its slot"). It replaces the 23 Nov rule that full slots refuse a new device while a registered one is offline.
  - **Implemented and tested:**
    - A device stops holding its slot once a router reading, at most 2 minutes old, no longer lists it and it was last seen 2 minutes or more before that reading. A stale reading never frees a slot.
    - While the device that left is inside its 2 minutes, a connection gets `DEVICE_REFRESH_REQUIRED`, which the portal already retries, and a fresh router reading is queued.
    - Approvals and HotSpot cookies are kept, so nothing is sent to the router, and the router's `shared-users` still caps devices online at once.
    - Unit and API tests are in `test/device-slots-release.test.mjs`. The related existing suites pass with the switch off.
    - **The main device is released too** (owner, later on 10 Dec). While it is disconnected, it holds no slot and has no main-device role (no approvals; Devices offers main-device set-up). Back online with the same address, it is the main device again. Its registration is kept, so approval expiry still exempts it.
    - **A pairing code connects a device by itself** on a Personal Unlimited bundle with a free slot, without the main device's approval. With full slots it is refused and stays valid. The router worker rechecks the issuing session, the PIN and the switch. Other bundles, codes issued before this change, and the switch off keep main-device approval.
    - Tests for both are in `test/departed-main-pairing-code.test.mjs`.
  - **Switched off:** `WIFI_RELEASE_DEPARTED_DEVICES=true` on the API turns it on. It is not set in Render.
  - **Before switching on:**
    - the owner runs the on-site test in `docs/operations/departed-device-release.md` (tests 1–12, including the main device and pairing codes);
    - the owner approves new wording on the PhoneDevices, AdminDevices and AdminBundleEdit boards, which say offline devices keep their slot.
    - Owner task: #743.
  - **Merged (#739) and deployed 10 Dec 2026:** production served `8c32738e` from 00:25 UTC (`/api/health` release). The switch is unset, so production behaviour is unchanged. **Not physically verified yet.**

## NDAHI Home link removed from the v2 portal (#740, 10 December 2026)

- [x] **The boxed "NDAHI Home · Home router / Routeur du foyer" link is gone from v2 sign-in, every dashboard tab and Buy a bundle**
  - **Asked by the owner, 10 Dec:** "eliminate the hyperlink (NDAHI Home · Home router / Routeur du foyer) which cuts across almost all pages". `customer-app-v2/home-entry.js` added it whenever NDAHI Home is on, and no board has it.
  - **Implemented and tested (#741):** the script is deleted, and `login.html`, `index.html` and `onboarding.html` no longer load it. Home customers still reach `/home-router.html` from the Home bundle card, Account → Home WISP router, Internet, the buy flow and the dashboard's router controls. v1 is frozen and unchanged.
  - **Deployed 10 Dec 2026:** production served `491d1686` from 00:13 UTC. Checked on production at 390 px and 1280 px, signed out, with `/api/home/config` enabled: `/login` and `/onboarding.html` show no NDAHI Home link and have no page errors, and none of `/login`, `/onboarding.html` or `/dashboard` references `home-entry.js`.
  - **Found on the way:** the main commit's first run failed `test/redesign-browser/device-slots.test.mjs` ("2 of 2 in use" instead of "2 of 2 used"), which held the deploy until a re-run passed. It's a race between two writers of the Devices count: #742.
## The Vouchers tab in v2 (#761, Batch B4, 10 December 2026)

- [-] **Internet → Vouchers on phones is drawn and built in v2, in English and French**
  - **Asked by the owner, 10 Dec:** "Vouchers tab still on the old screen: locale dates, v2 wording, EN and FR." The board came first: `PhoneInternet` gains `tab=vouchers` with `history` (some, none, saved, many) and `open` (none, qr, row), in English and French. The decision is in `docs/redesign/decisions.md` ("The Vouchers tab in v2").
  - **Implemented and tested (branch `batch-37/761-vouchers-tab-v2`):**
    - Enter a voucher code stays first.
    - The voucher in use is a card with Show QR (inside the card, with Replace this QR behind the PIN), Print slip, Copy code and Download PDF.
    - Saved vouchers not used yet show as one link, or as a list when there are two or more.
    - Used vouchers are listed newest first, 6 a page. Each row opens to its terms, its end date, Copy code and Download PDF. All · Expired · Used up and Newer/Older show only when there's more than one page.
    - With no vouchers, the tab says "No vouchers yet".
    - Dates are "29 Oct" or "29 oct.", in Douala time, with the year when it isn't this one.
    - Every word is in both languages (`shared-app/i18n/voucher-entry.js`). The v1 select, View voucher history, the dialog QR and the long paragraph are gone.
    - Desktop's Got a voucher? and Saved vouchers are unchanged. v1 is frozen and unchanged.
    - Tests:
      - Unit tests in `test/voucher-history.test.mjs`.
      - Browser tests in `test/redesign-browser/vouchers-tab.test.mjs`: English and French, empty, two saved, a long history, the failure paths (QR, PDF, signed out, wrong PIN, PIN wait), and 320 px.
      - The v2 branches of the portal-account and retired-sharing journeys.
  - **Not deployed and not physically verified yet.** No switch.
  - **Found on the way:** the saved voucher page's Print slip opens an empty print page (#770).

## PIN or passkey only: Create your PIN in Sign in (#762, 10 December 2026)

- [-] **AUTH-PIN-ONLY — no new account backup codes, and Create your PIN is part of the v2 Sign in page**
  - **Asked by the owner, 10 Dec (Batch B, item B5):** "PIN or passkey only: remove backup-code generation, keep accepting existing codes, remove verify.html and verify.js, and redirect to the v2 sign-in." Recorded in `docs/redesign/decisions.md` ("PIN or passkey only: Create your PIN moves into Sign in"). The PhoneLogin board has the new states (`setup`: checkout, voucher, expired; `lang`: en, fr).
  - **Implemented and tested:**
    - A paid guest creates the PIN on `/login?setup=checkout`: the masked number (read-only), two PIN fields, and **Create PIN and continue**. They land where `verify.html` sent them: the paid bundle's connection step, or the scan they came from. The API calls and the one-use, 10-minute grant are unchanged.
    - When the grant has run out or was used, Sign in says "Your PIN setup has ended." with what to do and Contact support. It doesn't offer "Buy your first bundle".
    - A voucher sign-in on an account without a PIN shows the drawn "Create your PIN" state.
    - `customer-app-v2/verify.html` and `verify.js` are deleted. On v2, `/verify.html` (any query) redirects to `/login` with the same query. v1 keeps its own page.
    - The API refuses to make account backup codes (`410 BACKUP_CODES_RETIRED`). Codes customers saved earlier still reset a PIN at `/api/account/pin-reset/backup`, which the frozen v1 Forgot PIN uses. Account → PIN & passkeys → Recovery offers email or support only, in English and French.
    - Sign in now follows the French choice made in Account. Until now it was always in English.
    - The support recovery code (Admin → customer → Recover PIN) is unchanged.
    - Tests: `test/verify-redirect.test.mjs`, `test/redesign-browser/phone-sign-in-setup.test.mjs`, and the account-recovery and unified-security API suites. The guest-checkout journeys run on both UI lanes.
  - **Not deployed. Not physically verified.**

## Batch 36, Batch A: money and connection correctness (10 December 2026)

Statuses as of 10 December. All five PRs are **implemented, tested and merged** (10 December, with the plan PR #750); **deployed** (production serves `12a7a8e4` since 10:44 UTC; signed-out pages checked). **Not physically verified.** None needs a switch or a Render setting. The plan is batch 36 in `docs/redesign/merge-batches.json` (tracker #429).

- [ ] **PAY-745 — A card return never says "not charged" while the result is unknown** ([#745](https://github.com/ImaJin14/Ndahi-Connect/issues/745); PR #754).
  - A card checkout is called not charged only when Flutterwave confirms a failure or cancellation, has no transaction for our reference, or the checkout never reached Flutterwave.
  - An outage or a pending answer keeps the payment **checking**, with "We're still checking your card payment. Don't pay again." It is checked every minute for the first hour, then every 10 minutes, for up to 24 hours.
  - A second card checkout for that customer is refused (`PAYMENT_STILL_CHECKING`). Signed in, it opens the payment. Mobile Money stays allowed.
  - Boards: PhoneBuyBundle and PhoneBuyForOther, `cardResult=checking`.
  - Tests: `test/card-return-checking.test.mjs` (10), plus the card journey, 10 of 10 segments.
  - **Not yet:** a real charge, decline and refund, plus closing the card page without paying. These are owner tasks, before `CARD_PAYMENTS` goes on, after `card-payment-pass.rsc` on the RB5009.
- [ ] **HOME-746 — Home WISP recovers by itself after a main-router reboot** ([#746](https://github.com/ImaJin14/Ndahi-Connect/issues/746); PR #751).
  - When only the accounting epoch changed, the ledger is rebased and audited (`accounting.epoch_rebased`), and the household is authorized again.
  - A counter going backwards in the same epoch, or another generation, still goes to review.
  - Home test plan test 7 is updated, and commented on #450.
  - **Not yet:** the on-site reboot test (#450).
- [ ] **UNL-747 — A waiting bundle's clock starts when the router confirms it** ([#747](https://github.com/ImaJin14/Ndahi-Connect/issues/747); PR #752).
  - If the router fails, the bundle stays "Not started" with its full validity, and the device can ask again 10 minutes after the router gives up.
  - New tests 2 and 2b in `docs/operations/unlimited-device-slots-test-plan.md`.
  - **Not yet:** those two on-site tests.
  - Other start paths (Home WISP, rewards, voucher-code connect, plain codes) still start when asked.
- [ ] **ACCT-748 — An email typed when buying is linked to the account** ([#748](https://github.com/ImaJin14/Ndahi-Connect/issues/748); PR #753).
  - The address is linked when the payment is confirmed.
  - That purchase's receipt goes to it, and the confirmation link is sent at once.
  - Account shows the address, "Not confirmed" and **Confirm** until it is confirmed.
  - An unconfirmed address is never used for sign-in or recovery.
  - Board: PhoneAccount, `email=unconfirmed` and `email=sent`.
  - **Not yet:** a real purchase with an email on production.
- [ ] **BUY-749 — Buy a bundle tells a signed-in customer what is running, not to sign in** ([#749](https://github.com/ImaJin14/Ndahi-Connect/issues/749); PR #757).
  - The card names the bundle, when it ends (or that it starts on first connection), and that bundles don't stack. Buying for someone else works now.
  - **See my bundle** and **Buy for someone else** sit under it. The button reads "Available when your bundle ends".
  - A bundle that starts while the page is open refuses Pay Now with no payment.
  - Signed out is unchanged.
  - Board: PhoneBuyBundle, `current=running` and `current=waiting`.
  - Tests: `test/redesign-browser/phone-buy-running.test.mjs`, plus the active-subscription journey, 20 of 20.

## Batch 37, Batch B: Wi-Fi and account screens (10 December 2026)

Statuses as of 10 December. All five PRs are **implemented, tested and merged** (10 December); **deployed** (production serves `12a7a8e4` since 10:44 UTC; signed-out pages checked). **Not physically verified.** None needs a switch or a Render setting. The plan is batch 37.

- [ ] **WIFI-759 — The Wi-Fi start page waits on a neutral check instead of flashing one screen into another** ([#759](https://github.com/ImaJin14/Ndahi-Connect/issues/759); PR #763).
  - `/hotspot` opens on "Checking your connection…" (EN/FR) under the brand head. Once `/api/account/connectivity` answers, it shows exactly one screen: the choices, the connect card, or nothing during a redirect.
  - A failed or hung check (its own 6 s limit) shows the choices, as before. `markReady()` runs once the answer has decided, and the 12 s startup help sits inside the check.
  - The NC mark is 34 px inside its ring, as drawn, on the choices too.
  - Board: PhoneHotspot, `state=checking` and `lang`.
  - Tests: `test/redesign-browser/hotspot-start-ready.test.mjs` records every painted frame (slow, failed and hung checks, a destination, a signed-in redirect, a router error, French, a computer width, a broken module). It fails on main.
  - **Not yet:** on a phone on NDAHI Wi-Fi, no "Connect to Wi-Fi" card flashes before the choices.
- [ ] **WIFI-760 — French for the Wi-Fi connection and pairing messages** ([#760](https://github.com/ImaJin14/Ndahi-Connect/issues/760); PR #771).
  - Every customer-visible string in `customer-app-v2/hotspot.js` and `pair.js` comes from `shared-app/i18n/wifi-connect.js` (77 keys, EN and FR). English is unchanged word for word.
  - Tests: `test/wifi-connect-i18n.test.mjs` (no readable English left in the two files; keys in both languages) and `test/redesign-browser/wifi-connect-french.test.mjs`.
  - **Open for the owner:** `/hotspot` follows `<html lang>`, which is "en", so its French shows only once the page's language follows the customer's choice. That's a one-line follow-up, either way the owner decides.
- [ ] **DEV-742 — The Devices count on a Personal Unlimited bundle always says "used"** ([#742](https://github.com/ImaJin14/Ndahi-Connect/issues/742); PR #764).
  - One function writes the count. The page knows at draw time that it is a slots page, so "Device slots · N of M used" shows from the first draw and after every redraw; the device poll no longer writes it.
  - While the slots load, or if they fail, only the slots head shows (the older device list is gone there). The PR asks the owner to confirm that.
  - Tests: `test/redesign-browser/device-slots.test.mjs` holds back each answer in turn; it failed on main.
- [ ] **VCH-761 — The Vouchers tab in v2** ([#761](https://github.com/ImaJin14/Ndahi-Connect/issues/761); PR #773). Its own entry, "The Vouchers tab in v2", comes with the PR.
- [ ] **AUTH-762 — PIN or passkey only** ([#762](https://github.com/ImaJin14/Ndahi-Connect/issues/762); PR #772). Its own entry, "PIN or passkey only: Create your PIN in Sign in", comes with the PR.

- [x] **Router speed limits: not planned for now (owner, 10 December).** "no dont put any speed limits, i regulated speeds directly on the AP already" and "close router speed limits as not planned but leave the code there".
  - The Home WISP 25/6 item (Batch C3, #766) is dropped. #628's speed-limit check is closed as not planned; its daily-backup half moved to #776.
  - The speed-queue code (#263, #326, #605) stays as it is. `ROUTER_SPEED_LIMITS` stays unset or `off`, so nothing changes on the router. To bring limits back, reopen #628.

Found on the way, not in the batch: #770 (the saved voucher page's Print slip opens an empty print page) and #774 (the `get-connected` browser test sometimes never sees the QR scanner dialog).

## Batch 38, Batch C: admin speed, staff PIN reset, departed devices, voucher save (10 December 2026)

Statuses as of 10 December. All four PRs are **implemented, tested and merged** (10 December); **deployed** (production serves `12a7a8e4` since 10:44 UTC; signed-out pages checked). **Not physically verified.** C3 (#766, Home WISP 25/6 speed limit) was dropped: the owner sets speeds on the access points. The plan is batch 38.

- [ ] **ADMIN-683 — Admin pages read their own rows from the database, step 2 part 1** ([#683](https://github.com/ImaJin14/Ndahi-Connect/issues/683); PR #780, `Refs #683`).
  - Payments, Security events, Events, the Audit log and Cash & settlements no longer read the whole state. Payments is searched, counted and paged in PostgreSQL (`$page`). Search keeps a superset in SQL (A–Z lowered under the "C" collation) and JavaScript makes the final check, as before.
  - Each page gives the same rows, counts, order and wording as before; `STORE_TARGETED_READS=false` brings back the whole state. A NUL in a search now gives an empty page on PostgreSQL instead of a 500.
  - Timings (p95, 40,000 payments, local PostgreSQL 17): Payments as it opens 1,420 → 26.5 ms; Security events 7.8 ms; Events 8.6 ms; Audit log 14 ms. Chips, searches and Cash & settlements are 45–214 ms, over the 30 ms target, because each reads every payment's stored JSON.
  - Tests: `test/admin-overview-db-683.test.mjs` (switch on and off, four roles, searches, chips, page edges, the audit cap, cash edge cases), also on PostgreSQL 17.
  - **Still to do for #683:** the dashboard's sums, Vouchers and Live devices, Customers, All payments and the two exports, Sessions.
  - **Open for the owner:** how Customers finds "stale" accounts; whether to add stored, indexed status, time and search columns on `payments` (a migration) to bring chips, search and cash under 30 ms at that size.
- [ ] **ADMIN-765 — Staff Reset PIN with a support code** ([#765](https://github.com/ImaJin14/Ndahi-Connect/issues/765); PR #779).
  - Owners get "Reset PIN" under Support actions on a customer's page: case reference, how identity was checked, reason, a tick box, then the owner's own PIN or passkey. The single-use code (15 minutes) shows once; the customer redeems it under Forgot PIN?, as before.
  - Operators, auditors and resellers don't see the button and the server answers 403 `OWNER_ONLY`. A suspended customer has no button. Each refusal has a code, worded in EN and FR (`shared-app/i18n/admin-reset-pin.js`).
  - Boards: AdminCustomerDetail (`reset`, `lang`), AdminSide (`lang`).
  - Tests: `test/admin-reset-pin-765.test.mjs` and `test/redesign-browser/admin-reset-pin-765.test.mjs` (issue, show once, a second code within a minute refused, redeem once, cancel, wrong PIN, failed request, French, operator, suspended).
  - **Open for the owner:** the support code is 43 characters, slow to read out; a shorter code needs a server change and its own review. The shared "Verify this action" PIN dialog is still English in French.
  - **Not yet:** after deploy, an owner issues a code and a phone redeems it; an operator account sees no button.
- [ ] **DEV-769 — Departed-device wording follows the switch, and the 12 on-site tests** ([#769](https://github.com/ImaJin14/Ndahi-Connect/issues/769); PR #777, `Refs #743`).
  - With `WIFI_RELEASE_DEPARTED_DEVICES=true`, the full-slots lines on Devices, Live devices and Edit bundle say that a slot frees a few minutes after the router disconnects a device (EN and FR). With the switch off or the flag missing, today's wording stays. The screens read a `releaseDeparted` flag from the answers they already load.
  - `docs/operations/departed-device-release.md` lists the 12 tests (Do / Expect) and a results table for #743. Test 3 now says to wait about 2 minutes: until then the router still lists the phone's old session, and a sign-in gets "in use by a connected device".
  - Boards: PhoneDevices, AdminDevices, AdminBundleEdit (`release`, `lang`).
  - Tests: `test/departed-device-wording-769.test.mjs` (only `true` turns it on) and `test/redesign-browser/departed-device-wording-769.test.mjs`.
  - **Owner:** approve the wording; on site, set `WIFI_RELEASE_DEPARTED_DEVICES=true` for the test only, run tests 1–12, post the table on #743, and keep it on only if they pass.
- [ ] **VCH-767 — The same device typing the same code again can save the voucher** ([#767](https://github.com/ImaJin14/Ndahi-Connect/issues/767); PR #778).
  - Saving to an account accepts a second proof while `VOUCHER_CODE_CONNECT` is on: the router confirms the MAC at that address, the MAC is on the voucher's device grant, and the code is that voucher's. The code page also accepts that device typing its code again in another browser (a change to #684's rule).
  - Failures answer exactly like a wrong code and count in the code page's limits. An account with a bundle running is still refused. The audit records which proof saved the voucher.
  - **Owner decision, 10 December:** the trade-off is accepted ("yes accept it"). Someone with the code who fakes the device's MAC and Wi-Fi address on NDAHI Wi-Fi could save the voucher to their own account.
  - Voucher-code connect is on in production, so this goes live with the deploy after the merge.
  - Tests: `test/voucher-code-connect.test.mjs`, `test/targeted-device-actions-681.test.mjs`, `test/redesign-browser/voucher-save-proof-767.test.mjs`.
  - **Not yet:** on-site tests 11–13 in `docs/operations/voucher-code-connect.md` after deploy; tests 1–10 from #684 are still unconfirmed.

## Release follow-ups after Batches A, B and C (10 December 2026)

Statuses as of 10 December. Both are **test-only, merged**; no customer or admin behaviour changed.

- [x] **The card journey after #762** ([#781](https://github.com/ImaJin14/Ndahi-Connect/issues/781); PR #782). #754 added a step waiting for `verify.html?setup=checkout`, which #772 retired in v2; a paid card checkout that was still checking now opens Sign in. "Browser journeys on UI v2" had failed on every main commit from #772 on, so production stayed on #771 (`be3742b5`). The whole v2 journeys job passed locally before the merge.
- [x] **The voucher scanner test no longer races its dialog** ([#774](https://github.com/ImaJin14/Ndahi-Connect/issues/774); PR #783). `test/redesign-browser/get-connected.test.mjs` failed about 1 run in 3 on a loaded machine because the dialog closes about a second after the code is read. The page now reports the dialog as it opens; six parallel runs passed, and a dialog that does not open still fails the test.
- [x] **Production:** Batches A–C, #782, #783 and #784 are live: `/api/health` names `12a7a8e4` from 10:44 UTC, and portal, admin and store serve new `/version.json` revisions. Render started no deploy for the green `e37567db` (08:41–10:40 UTC); the next commit deployed at 10:41–10:44.
  - Checked on production, signed out, on a 390px phone: `/hotspot` shows "Checking your connection…" and then only the four choices (B1); "I have a code" opens the voucher code page; Sign in, Buy a bundle, Help, admin sign-in and the store load; the new admin routes answer 401 without a session, not 500; Wi-Fi pairing reports `voucherConnect: true`. Signed-in and on-site checks are still the owner's (see each item above).
