# Redesign decisions

Settled with the owner during design. Don't reopen these in a PR; if one looks wrong, raise an issue.

## Structure

Owner update, 13 November 2026: admin v2 is now the default. The customer portal
keeps its existing v1 default and rollout percentage. Explicit old/new interface
choices and the kill switch remain available. This supersedes the earlier admin
opt-in-only policy, without authorizing a customer rollout or authentication retirement.

Owner update, later on 13 November 2026: the customer portal now defaults to v2 as
well ("switch to customer V2"). The old automatically saved v1 cookie no longer
keeps customers on v1; deliberate `?ui=old` choices and the kill switch remain.
This does not enable Home, open the store or run the authentication retirement.

- **Store merges into the customer portal.** Signed-in customers shop from a Shop tab. The portal has five tabs: Home · Internet · Shop · Activity · Account.
- **The public store stays for guests.** `store-app` keeps serving store.ndahiconnect.net. Guests check out with a Mobile Money number plus an optional email and get a private tracking link to copy or bookmark. No SMS. A guest who later signs in with the same number sees the order in Activity.
- **Admin stays a separate app** with its own domain and session, restyled to match.
- **v1 stays live until v2 has proven itself.** Rollout is by cookie / query / percentage switch (see Phase 0 in the plan).

## Sign-in and verification

- **PIN or passkey only.** No SMS codes, no authenticator apps (TOTP), no recovery codes. `verify.html` and authenticator management are removed in Phase 6.
- **Customers:** phone + PIN, or passkey. Forgotten PIN → email link (15 minutes, single use).
- **Admins:** email + PIN, then passkey (required). A lost passkey is removed by the owner, then re-registered.

## Billing

- **No buying while a bundle is active.** There is no top-up and no queued "next bundle". The UI states this rule (see `customer-app/billing-terms.html`) instead of offering the purchase.

## Giving a voucher to a customer

- Admin → Vouchers has two modes: **For one customer** and **Batch to print or sell**. Customer detail links to the first.
- Find the customer by name or phone number. For an existing account it works like v1's `POST /api/admin/vouchers/generate` with a `customerId`.
- **A number with no account:** the admin can reserve the voucher for that number. To claim it, the person enters their number **and** the code (on the slip, or read to them) at "Someone gave you a bundle?" on sign-in, creates a PIN, then starts it now or later. There is no SMS: the code is the proof of ownership. Paying with Mobile Money from that number also claims it automatically. Unclaimed reservations expire after 90 days. Before they're claimed, the admin can change the number (the old number can't claim it any more) or revoke it. Claim attempts are rate-limited (5 wrong tries, then a 15-minute wait).
- "Buy for someone else" uses the same mechanism.
- Mark it **Sold** (revenue) or **Gift** (no revenue). Only owners and operators can do this.
- It starts immediately. If the customer already has an active bundle, the admin must tick a confirmation; the old bundle ends and its devices are disconnected (existing replace behaviour, audited).

## Customer list filters

- Admin → Customers has filter chips: **All · Active · Stale · Suspended**, each with a count, plus a "Stale after" setting (7, 14, 30, 60 or 90 days; default 30).
- **Active:** has a bundle now, or one ended within the threshold. **Stale:** no bundle for the threshold or longer, or signed up and never bought. **Suspended** is shown separately.
- A "Last active" column shows when the last bundle ended (or "Online now"). Stale rows offer **Give voucher**; the stale view offers a CSV export.
- Derive "last bundle ended" from voucher history. If the admin API doesn't return it per customer, add a read-only field rather than a new endpoint.

## Voucher detail

- Each code in Recent vouchers opens a detail page: a ticket-style card (plan, QR, code, print/copy), usage (data, time, devices), a history timeline (created → sold/gift → redeemed → ends), and details (customer, type, batch, router sync, receipt email).
- Actions match v1: mark sold/gift, resend receipt email, print, and **Revoke** with an inline confirmation.

## Added screens (13 Nov)

| Screen | What it covers | Phase |
| --- | --- | --- |
| PhonePaymentFailed | Declined, low balance, timed out (don't pay again), wrong network. Always shows a reference. | 3 |
| PhoneRenew | Push and in-app states at 80% used, ends tomorrow, and ended → one-tap "Buy [PLAN] again". | 2 |
| PhoneBuyForOther | Pay for someone else's number: no account (share code), has account (goes straight in), active bundle (saved until it ends). | 3 |
| PhoneOutage | Home during an outage and after it's fixed, with time added back. | 2 |
| PhoneHomeFR | French layout check; `TabBar` now takes `lang="fr"`. | 1–2 |
| ResellerHome | Reseller's own phone view: sell a code, codes in hand, what they owe. | 5 |
| AdminInsights | Revenue per day, busiest hours, access-point load, and v1-vs-v2 funnel. | 5 (funnel data from Phase 0) |
| AdminOutage | Post a notice (EN + FR) → updates → mark fixed → give time back to affected bundles. | 5 |
| AdminCustomers (updated) | Row selection and bulk gift voucher or message. | 5 |
| AdminBundleEdit (updated) | Speed limit per customer (download / upload). | 5 |

## Server work these designs need

Front-end phases stay front-end. These are separate, small server tasks, each its own PR, owned by Claude Code:

1. **Last-active per customer** for the Customers filter (derive from voucher history).
2. **Payment failure reasons**: map provider responses to `declined`, `low_balance`, `timeout`, `wrong_network`. Timeouts must keep polling and never allow a second charge for the same attempt.
3. **Vouchers reserved for a phone number**: covers buying for someone else and giving a voucher to an unregistered number.
   - Claiming needs the number and the code, rate-limited per number. A Mobile Money payment from that number claims it automatically.
   - Unclaimed reservations expire after 90 days. The admin can change the number or revoke it, and both are audited.
   - Starting the bundle is a separate step from claiming it.
4. **Outages**: an outage record (area, start, end, messages in EN and FR) shown on the hotspot page and portal, plus "add time to bundles active during [start, end]" as one audited action.
5. **Speed limit per bundle**: store download and upload Mbps on the plan and apply it as a MikroTik queue when the voucher syncs.
6. **Bulk actions**: give a gift voucher and send a notification to many customers in one audited request.
7. **Insights**: daily revenue, hourly device counts, per-AP peak load, and funnel counts tagged by `ui` variant. The variant tag comes from Phase 0.
8. **Reseller view**: the reseller role exists. It needs a read-only "my stock / my sales / what I owe" endpoint and a "mark sold" action.

## Process

- Run `usability-test.md` before ramping past 10%.

## Payment fees are shown before paying (19 Nov)

- Every payment screen shows the price, the Mobile Money fee for the chosen network, and the **total to approve**. The Pay button and the waiting screen use the total, and the waiting screen tells the customer to check that the prompt shows the same total.
- Before paying, a note says the balance must cover the total, otherwise the payment fails and no money is taken.
- The low-balance failure states the total and how it breaks down: price plus fee.
- Applies to: buy a bundle, buy for someone else, renew, signed-in checkout, guest checkout, and the payment-failed screen.
- `[FEE]` and `[TOTAL]` come from the server for the chosen network, never computed or hard-coded in the front end.
- Open: whether the fee is shown to the customer (current setup, `fees: false` in `lib/payments.mjs`), or absorbed by NDAHI so the customer pays exactly the price.

## Store promotions (19 Nov, rules updated 20 Nov)

Screens: `StorePromo` (desktop store), `PhonePromoBuy` (product → checkout → order, as an account holder or a guest), `AdminPromotions` (set up, and the view while it runs). `AdminSide` gains Promotions under Sales.

**Black Friday, 27–30 Nov (owner, 20 Nov; free bundle length changed 23 Nov):** any AX1500 router for **100,000 FCFA**, with **one month of Unlimited** free. The owner kept "a month of Unlimited" on 23 Nov, replacing the 45 days set on 20 Nov; the promotion's free-bundle length is set to one month (30 days) in Admin → Promotions. These rules replace the 19 Nov draft, which offered one month starting when the customer pressed Start.

- **A promotion holds:**
  - its products, chosen one by one, so every AX1500 model can be included; products are never matched by name;
  - a sale price;
  - a start and an end;
  - a limit per phone number;
  - terms in English and French;
  - optionally, a free bundle and how long it lasts.
- **The server decides the price.**
  - The sale price applies only between the start and the end, and while stock lasts.
  - It applies on the public store and in the portal Shop tab.
  - The fee and total quote (#297) uses it.
  - A misconfigured offer blocks its products rather than selling them at the regular price.
- **One per phone number:** the paying number, the contact number and a signed-in account count as the same buyer. Stock is the overall cap.
- **Crossed-out price:** the regular price is never shown crossed out until the store has really sold at it.
- **The free month starts when the customer chooses** (owner, 23 Nov; replaces the 20 Nov rule that started it at payment). It is given when the router is collected, and the customer starts it any time within **60 days of collecting**; unstarted after 60 days, it expires. Once started it runs for one month (30 days).
  - **An account** (the signed-in buyer, else the account of the paying number) sees "Start your free month" in the portal. Starting it while another bundle runs **pauses** that bundle, which resumes with the time it had left when the free month ends.
  - **A guest** gets it reserved for the paying number (#254). The code is on the order page and the collection slip; claiming it adds it to the account, and the customer then starts it within the same 60 days.
  - It is a gift linked to the order, never revenue.
- **Refunds:** a refund before collection or before the free month starts cancels it; after it starts, the refund ends it and resumes any bundle paused for it.
- **Ending:** the sale ends at the end time, when stock runs out, or with "End early". Orders already placed keep their price and free bundle.
- **Countdown:** the public store and the portal (Home banner and Shop) count down to the start, then to the end, on the server's clock (owner, 21 Nov).
- **Audited:** creating, editing and ending a promotion, and every free bundle given, paused, resumed, claimed or ended.

Built in #316 (server), #317 (Admin → Promotions) and #318 (store and portal). Operations: `docs/operations/black-friday-offer.md`.

## Scan to connect

Scanning a voucher QR never connects a device on its own. The flow:

1. Check the code → find the account.
2. **Active bundle?** If not → "No active bundle" → Buy a bundle (or enter a voucher). After purchase the device connects without a second scan.
3. **On NDAHI Wi-Fi?** If not → join instructions, then check again.
4. **Someone else signed in on this device?** → offer to sign them out (their bundle and devices stay safe) or stay.
5. **PIN or passkey** → connected; the device appears in the account's Devices list.

The API needs to say whether the scanned account has an active bundle before PIN entry. Add a read-only field to the existing voucher-check response in `lib/api/vouchers.mjs` if it's not there — no new endpoint.

## Open questions for the owner

Needed before the phase that uses them. Until then, keep the placeholder and pull from the API where one exists.

| Question | Needed by | Placeholder |
| --- | --- | --- |
| Real plan names and prices | Phase 2 (entered in admin) | `[PLAN 1–4]`, `[PRICE]`, `[XAF]` |
| Support phone and WhatsApp number | Phase 3 (Help) | `[SUPPORT NUMBER]` |
| Pickup location and opening hours | Phase 4 | `[PICKUP LOCATION]` |
| Product photos and warranty wording | Phase 4 | image slots, `[WARRANTY]` |
| Reseller commission rate shown on the ledger | Phase 5 | `[RATE]` |

## Owner decisions for the Phase 5 drafts (19 Nov)

- **Outages (#259):** when an outage is marked fixed, every bundle active during it gets the outage's full length back, rounded up to the next hour.
- **Speed limit per bundle (#263):** one limit shared by all of a customer's devices on that bundle; two devices on a 10 Mbps bundle share 10 Mbps. Verified on the RB5009 before it counts as done.
- **Reseller codes redeemed before "Cash received" (#261):** they count as sold, and the reseller owes their price. The screen therefore shows the code and QR first, then "Cash received", as designed.
- **Reseller price and commission (#261):** the price and commission rate recorded when the code was issued apply, even if the bundle's price or the reseller's rate changes later.

## Unlimited catalogue and device locking (23 Nov)

Spec: `specs/unlimited-catalog-and-device-locking.md` (owner, verbatim). Designs: the screens below, rendered in `screens/png/`. This replaces data-capped bundles and the "speed limit per customer" note in the 13 Nov table.

- **The catalogue lives in the database.** Admins create, edit, publish, unpublish, reorder and delete bundles. Each has a name, a whole-FCFA price, a validity in hours or days, a display order, a publication status and an access type.
- **Two access types.** *Personal Unlimited*: a number of device slots (1, 2, 4, 6 or a custom value). *Home WISP Unlimited*: one registered WISP router, sharing on. Data is always unlimited.
- **Starting catalogue** (FCFA): 5 hours 250 (1 device); 24 hours 500 / 900 / 1,700 / 2,500; 7 days 2,000 / 3,500 / 7,000 / 10,000; 30 days 6,000 / 10,000 / 20,000 / 30,000 (1 / 2 / 4 / 6 devices); Home WISP 30 days 40,000. Gig Standard is retired: archived, existing purchases honoured. Seed scripts never recreate a deleted bundle.
- **Time starts at first activation** and is never restarted or extended by replacing a device or router.
- **The server prices every checkout** and stores an immutable snapshot of the terms. Retries are idempotent. Unpublishing or deleting blocks new checkout at once. A bundle with orders is archived, never cascade-deleted. Ending one customer's access is an explicit "Revoke subscription".
- **Device slots bind to the MAC RouterOS sees at authenticated HotSpot sign-in.** A stable per-network private MAC is fine. Never trust a MAC the client sends. Full slots refuse a new device even if a registered one is offline. Replacing a device revokes the old one, kills its session, clears its saved login, confirms revocation, then authorises the new one — serialised per slot and retryable.
- **Personal bundles "restrict sharing"** (TTL=1 on forwarded replies). Never promise sharing is impossible.
- **Home WISP sharing** applies only to an authenticated session matching an active subscription and its registered upstream MAC — never to a MAC or vendor prefix alone — and is withheld if entitlement can't be verified. Customer wording: "up to 60 household devices on supported routers".
- **Speed limits stay optional** on the bundle editor, collapsed, using the existing `lib/bundle-speed-policy.mjs` rules.

## Custom bundles given by an admin (23 Nov)

Design: `AdminVouchers` → For one customer → Bundle → **Custom bundle** (renders `AdminVouchers--custom-*.png`).

- In "For one customer", the admin chooses **From the catalogue** or **Custom bundle**. Custom works for an existing account and for a number with no account (reserved for the number, claimed with number + code, as above).
- A custom bundle sets: access type (Personal Unlimited or Home WISP Unlimited), validity (1 hour to 365 days), device slots (1, 2, 4, 6 or 1–10; Home WISP is one router with sharing on). Data is always unlimited.
- **A reason is required** and kept in the audit log.
- **Always a gift:** no revenue, no price, not added to the catalogue, never shown for sale and can't be bought again. The customer sees "Gift from NDAHI · [terms]".
- The terms are snapshotted when it's given, exactly like a catalogue voucher: time starts at first connection, slots bind to RouterOS-observed MACs, Home WISP needs router registration. Replacing an active bundle needs the same confirmation as any voucher.
- **Owners only** (owner, 23 Nov). Operators can still give catalogue vouchers but don't see the Custom bundle tab, and the server rejects a custom bundle from anyone but an owner. The server validates every field.

## Public store restyle (23 Nov)

The owner decided to restyle the public store (`store-app/`) now, alongside everything else, instead of waiting. The store screens (StoreGuest, StorePromo, PhoneGuestShop, PhoneGuestProduct, PhoneGuestCheckout, PhoneGuestOrder, ProductDesktop) are built now under the Phase 4 rules: `store-app/` keeps serving store.ndahiconnect.net, guests still check out with a Mobile Money number and an optional email, and no SMS. Black Friday code paths (27–30 Nov) are not changed until 1 Dec.

## Kits, installations and payment plans (23 Nov)

Screens: `AdminStoreServices` (Kits · Installations · Payment plans), `PhoneStarterKit`, `PhoneInstallBooking`, `PhoneInstalments`. Prices and fees come from the server (`[KIT PRICE]`, `[INSTALL PRICE]`, `[TRAVEL FEE]`, `[DEPOSIT]`).

- **Kits** bundle store products (e.g. an AX1500 router) with a first bundle chosen from the catalogue (the Home kit uses Home WISP Unlimited, 30 days) at one kit price. Optional: "Set up for the buyer's account before collection" (the router is linked as their Home WISP router; the first bundle starts when it first connects), installation as an add-on, and Pay in 3.
- **Installations:** the customer picks a day and a morning (8:00–12:00) or afternoon (13:00–17:00) slot within the capacity set per slot, an area (with its travel fee) and directions from a landmark. Free to move or cancel up to 24 h before. The technician calls 30 minutes before arriving; someone over 18 must be home. If the signal is too weak, the technician chooses "Couldn't install": the installation fee is refunded and the kit can be returned unopened. "Mark installed" records the signal and a photo.
- **Pay in 3:** deposit today (the admin sets 30, 40 or 50%; the Home kit design uses 40%), the rest in two payments within 30, 45 or 60 days. No interest; each payment carries its own Mobile Money fee. Paying early or paying everything at once is allowed. The kit is held and collected only once fully paid. Reminders 3 days and 1 day before each date. After the grace period (7 or 14 days) a late plan is cancelled: the item goes back on sale and everything paid is refunded except the Mobile Money fees. A customer with a late or cancelled plan in the last 6 months can't start a new one. Plans are offered only on items above a price the admin sets.

## Current customers keep their terms until their bundle ends (owner, 23 Nov)

Nothing in the Unlimited catalogue, device locking or Home WISP work changes a bundle bought before it goes live. Each bundle follows the terms snapshotted when it was bought or issued, until it expires.

- **Legacy bundles** (data-capped plans, Gig Standard, vouchers and reservations issued before the switch, NDAHI Home subscriptions) keep their data allowance, device rules, sharing behaviour, speed and end date. Retiring or archiving their plan never shortens or changes them.
- **Device slots (#334)** are enforced only on bundles whose snapshot is Personal Unlimited. Devices already connected on a legacy bundle are never disconnected or refused by the new rules.
- **The anti-sharing rule (#335)** applies only to sessions of Personal Unlimited bundles. Legacy sessions are never matched by it. A router-config change must be checked against a live legacy session on the test HotSpot before rollout.
- **Home WISP (#336)** doesn't touch existing NDAHI Home subscriptions; they keep working as today until they end.
- **Screens** show each bundle by its own snapshot: a legacy bundle still shows its data left and its own device rule; "unlimited data · device slots" appears only for Unlimited bundles. "Buy again" on an archived plan opens the bundle picker.
- **Turning the catalogue on (#337)** only changes what can be bought from then on. Rollback never touches bundles bought under either catalogue. (Since 28 Nov there is no rollback: see "The Unlimited catalogue is one way" below.)
- Black Friday orders placed before #423 is deployed keep the rule they were bought under.

## Catalogue, Mobile Money fee and payment states (24 Nov)

Brief: `specs/catalogue-and-payment-update-2026-11-24.md` (owner, verbatim), with two owner changes the same day: **Home WISP Unlimited is 50,000 XAF** for 30 days (not 40,000), and **Home WISP and fixed-data plans show no device or router count**. These supersede the matching lines of the 23 Nov "Unlimited catalogue" section.

- **Fixed-data plans stay on sale** with their current prices and rules (this includes Gig Standard, which the 23 Nov section had retired; the newer brief keeps every current fixed-data bundle).
- **Personal Unlimited, 1–6 devices (XAF):** 5 hours 250 (1 device only; 2–6 "Not offered"); 24 hours 500 / 900 / 1,300 / 1,700 / 2,100 / 2,500; 7 days 2,500 / 4,000 / 5,500 / 7,000 / 8,500 / 10,000; 30 days 6,000 / 10,000 / 15,000 / 20,000 / 25,000 / 30,000. With Home WISP that is **20 purchasable unlimited offers**. Unavailable combinations are shown disabled and refused by the server.
- **Home WISP Unlimited:** 50,000 XAF, 30 days, bound to one supported WISP router (the binding rule is unchanged; only the count is no longer shown). "Up to 60 household devices" appears in public copy only after it's validated on supported routers.
- **Mobile Money confirmation:** Bundle Price · Mobile Payment Fee (2%) · Total to Pay, fee = `Math.round(base × 0.02)` (250 → 255, 500 → 510, 2,500 → 2,550, 6,000 → 6,120), with the wallet notice above **Pay Now** in EN and FR. The numeric 2% is shown only for a network whose fee is verified; otherwise the screen shows the price and says the fee appears in the operator prompt.
- **Payment states:** insufficient balance (with "Switch to [cheaper bundle]" when the quote is verified), expired, cancelled or incorrect PIN, wrong network, pending after 30 s, and an unclear result. Payment confirmation and Wi-Fi activation are shown as separate steps; receipts and errors carry a copyable provider reference, or the NDAHI payment ID.
- **Cheaper bundle:** the highest-priced eligible published bundle strictly below the attempted price, of the same kind (fixed-data, Personal Unlimited, Home WISP). Ties go to the device count closest to the one asked for, then the longer validity, then display order.
- **Currency label:** the bundle payment screens say XAF, as the brief does.
- **Brochure:** `docs/brochure/` (EN and FR PDFs, QR code), source on the design canvas (`Brochure`, `BrochureEN`, `BrochureFR`). Only confirmed fees, short codes and router claims go into a public release.

## No fixed-data plans, no 60-device claim (owner, 24 Nov, later the same day)

This replaces the matching lines of the section above.

- **Fixed-data plans are removed from sale.** The catalogue is unlimited only: the 19 Personal Unlimited offers and Home WISP Unlimited (50,000 XAF). Fixed-data bundles, Gig Standard included, are archived: customers who already have one keep it on its original terms until it ends ("Current customers keep their terms until their bundle ends"), and their receipts and history stay.
- **No "up to 60 household devices" claim anywhere**, in customer or admin copy. Home WISP is described only as household sharing through a supported WISP router, with no device or router count.
- The brochure covers the two unlimited plans only.

## The Unlimited catalogue is one way (owner, 28 Nov)

Owner, 28 Nov: "archive all bundles that aren't in the new design so they can't be reactivated after now."

- Once the owner switches the catalogue to Unlimited, it **can't be switched back**. The API refuses the switch to the earlier catalogue (`409 CATALOGUE_ONE_WAY`).
- Every bundle that isn't in the Unlimited catalogue stays **archived for good**. That covers the fixed-data plans, Gig Standard and the old custom bundles. They can't be bought, published again or used for new vouchers (`409 PLAN_ARCHIVED`), and an old-style custom voucher can't be made either. A custom gift is still allowed when it uses the Unlimited terms (Personal Unlimited or Home WISP).
- Customers who already hold one of these bundles keep it on its original terms until it ends (the 23 Nov rule). Their receipts and history stay.
- The same day, the owner also made the new design the only interface for customers and admins. `?ui=old` and saved v1 choices no longer switch back. `UI_V2_OFF` remains the operator's emergency kill switch.

## Rewards: points and referrals (27 Nov)

Owner, 27 Nov: a points system customers redeem for bundles, and a referral system. Starting values below are the owner-approved defaults; every number is an admin setting (Rewards, owners only). Designs: `PhoneRewards`, `PhoneInvite`, `AdminRewards`, plus a Rewards row on `PhoneAccount` and in `AdminSide`.

**Points**
- Earned on **confirmed, reconciled** bundle payments only (#432): **1 point per 100 XAF of bundle price**, rounded down. Never on the Mobile Money fee.
- No points on redeemed bundles, gifts, custom bundles, vouchers given by admins, or promotion bonuses. A refund takes back the points that payment earned (the balance can't go below zero; a shortfall is recorded and offset against future points).
- **Value:** about 5 XAF per point. The admin sets a points price per redeemable bundle; the suggested price is bundle price ÷ 5 (24 hours · 1 device = 100 points; 7 days · 1 device = 500; Home WISP off by default).
- **Redeeming** turns points into a bundle saved on the account, with the terms of that bundle snapshotted at redemption. It starts when the customer chooses, within 60 days; it can't start while another bundle is active ("No buying while a bundle is active" still holds). Unstarted after 60 days, it expires and its points are not returned.
- **Expiry:** points expire 12 months after they were earned, oldest first. The customer sees the next expiry date and amount.
- Points can't be transferred, combined with cash, or exchanged for money.

**Referrals**
- Every account has a referral code and link (`portal.ndahiconnect.net/r/<CODE>`). A new number that arrives with the code keeps it until its first purchase.
- When that **first payment is confirmed** (at least 500 XAF of bundle price), the referrer gets **200 points** and the new customer **100 points**.
- Only for **numbers new to NDAHI**. Paid once per new number. The friend's number, paying Mobile Money number and Wi-Fi devices must not belong to the referrer. At most **10 friends per referrer per month**.
- Suspicious referrals (same device as the referrer, many friends paid from one Mobile Money number, a burst in one day) are **held for owner review**: no points until approved.

**Records and safety**
- Points live in an append-only ledger (earned, referral, welcome bonus, redeemed, expired, refunded, adjusted); the balance is the sum. Every entry links to its payment, referral or redemption and is audited.
- Redemption is idempotent and checks the balance in the same transaction, so a double tap can't spend points twice.
- Points and referrals are separate on/off switches. Turning a programme off stops new earning; existing points stay redeemable unless the owner says otherwise.
- Insights shows the outstanding points (as an estimated XAF liability) and redemptions per month.
- Current customers: the programme starts on the day it's switched on; no points are back-dated.

## Consumption on Unlimited bundles (owner, 29 Nov)

Owner, 29 Nov: "I'd like each user to be able to see their consumption even though all bundles are unlimited. Let them see their consumption and so should I the admin." Usage is shown so people know what they use. It never limits a bundle, never becomes a cap and never brings a warning. Designs: `PhoneHome`, `PhoneHomeFR`, `PhoneInternet` (Usage tab), `PhoneDevices`, `DesktopInternet`, `AdminCustomerDetail` (Usage tab) and `AdminInsights`.

**What customers see**
- **Home** (`PhoneHome`, `PhoneHomeFR`): under the bundle card, "2.9 GB used so far · 420 MB today" with **Usage ›**, which opens Internet → Usage. French: "2,9 Go utilisés · 420 Mo aujourd’hui", **Utilisation ›**. Desktop Home (`Main`) keeps its "Used this week" tile (27 Nov).
- **Internet → Usage** (`PhoneInternet`, a tab between Bundles and Vouchers): this bundle's total since it started, today and yesterday; a bar for each day of this bundle, today in lime; what each device used on this bundle; then "Unlimited means no cap: this is so you can see what you use. It comes from NDAHI Wi-Fi and updates every few minutes." The active bundle on Bundles adds "2.9 GB used so far" and **See usage ›**.
- **Device slots** (`PhoneDevices`): each slot says what its device used on this bundle ("2.1 GB on this bundle").
- **Desktop Internet** (`DesktopInternet`): "Your usage, this bundle", with the same figures and days, beside "By device". In Bundle history the active bundle says "2.9 GB so far"; earlier bundles keep their totals, as before.

**What the admin sees**
- **Customer → Usage** (`AdminCustomerDetail`, a tab after Overview): this bundle, today, the last 30 days and all time; a bar for each of the last 30 days, coloured by bundle, with the days without a bundle left empty; what each device used on this bundle, replaced or removed devices included; and each bundle with what it used. Overview adds "Used this bundle: 2.9 GB · 420 MB today".
- **Insights** (`AdminInsights`, owners): a **Data used** figure beside the others; data used by all customers per day (per week over 90 days) with the average, the busiest day and the share used by Home WISP homes; and **Top users** for the period, each with their share of all data, opening the customer's Usage tab. It is for planning capacity and spotting a bundle shared past its devices, not for limiting anyone.
- Live devices (data today per device) and a voucher's page (data used) stay as they are.

**Rules**
- The figures come from the router readings the bundle's status already uses, every few minutes. "Updated 3 min ago" says how old the last reading is. Days run midnight to midnight, Douala time.
- A bundle's figures start when it's activated and include every device that used it, replaced or removed ones too. The device rows add up to the bundle's total: anything the router counted that can't be tied to one device (a session that ended between two readings) is one more row, "Other devices" ("Autres appareils").
- Home WISP: the home router is the only device NDAHI sees, so "By device" is one row, the router.
- A bundle longer than 14 days (Home WISP, 30 days) shows its last 14 days on a phone; desktop and admin show them all, up to 30.
- Before the first reading, or when readings are unavailable: customers see "Unavailable" and no bars, and Home leaves the strip out; the admin panels say "No usage recorded yet". A late reading keeps its figures and says how old it is.
- Amounts: MB below 1 GB, then GB with one decimal ("420 MB", "2.9 GB"); French "420 Mo", "2,9 Go". Insights writes totals of 1,000 GB or more in TB.
- A customer sees only their own usage. In admin, a customer's usage follows the same access as the customer's page; Insights and Top users are for owners, like the rest of Insights.
- The boards share one example: today is Mon 23 Nov, the active bundle started Wed 18 Nov at 18:03, and the earlier bundles ran on 28 Oct, 29 Oct – 5 Nov and 5 – 12 Nov. `Main`'s date and "Used this week" now match it.

## Buy a bundle: Sign in for returning customers (29 Nov)

Owner, 29 Nov: the bundle page had no way for a returning customer to sign in. A guest who arrives from the Wi-Fi page or the store could only buy as a new number. Design: `PhoneBuyBundle` with `who = signedOut` (signed in stays as drawn before).

- **Step 1, signed out:** under "Choose your bundle", a strip "Already a customer? Sign in to use your saved number." with a **Sign in** button. French: "Déjà client ? Connectez-vous avec votre numéro enregistré.", **Se connecter**.
- **Step 2, signed out:** the Mobile Money number is empty for the guest to type (`6XX XX XX XX`), with "Have an account? Sign in" ("Déjà client ? Se connecter") beside its label.
- **Back** on step 1 goes to the Wi-Fi start page when signed out, and to Internet when signed in.
- Sign in opens the customer sign-in and comes back to Buy a bundle afterwards, with the bundle the customer picked still chosen and the Wi-Fi sign-in hint kept. Signed in, none of this shows.
- Signed out, every width uses this phone layout (the desktop table is for signed-in customers), so desktop guests get the same strip.

## Get connected: the client workflow, Hotspot first (29 Nov)

Owner, 29 Nov: the first page every client sees is the Hotspot page, **Connect to the internet** (`PhoneHotspot`). The flow board `ConnectFlow` is redrawn around it, and is the map the build follows:

- **One start.** The Wi-Fi pop-up, `portal.ndahiconnect.net` and a sign-in that ended all open the Hotspot page. A signed-out visitor who opens Dashboard goes there too. The QR on a voucher slip opens path B.
- **Four choices, four paths**, lettered on the page and on the board:
  - **A**, I have an account: Sign in → Finish Wi-Fi sign-in → Home. With no active bundle, Buy a bundle while signed in (path D).
  - **B**, I have a code: enter it or scan the QR. A code reserved for a number → Claim a gift → Home; a plain voucher → Home from the code screen.
  - **C**, Use a bundle from another phone: ask with the pairing code → the owner approves on their phone → Home.
  - **D**, I'm new — buy a bundle: choose (Sign in shown for returning customers) → pay with Mobile Money → approved → Home.
- **Every path ends on Home.**
  - Problems show one recovery screen and send the client back to their path: not on NDAHI Wi-Fi, someone else signed in, forgot PIN, payment didn't go through, network down.
  - A client still signed in with an active bundle skips the choices: the page connects the device and opens Home.
- **Each screen has one main action, and Back to the Hotspot page.** On a computer, these screens sit in one centred 390 px column (#598).
- **Canvas:** the phone row is in this order (1 · Hotspot, then A, B, C and D), with the owner's approval screen (`PhonePairReview`) moved into it.
- **`PhonePairReview` fix:** its buttons are `.prApprove` and `.prDeny`. Its old `.btn` and `.btn2` rules (`flex: 1`, a red outline) leaked into every other screen shown on the same board, which stretched their buttons and turned them red. It looks the same on its own.

## Admin workflow, a customer's voucher and points, and the referral step for new customers (owner, 30 Nov)

Owner, 30 Nov: "also do the admin flow, admins should be able to print users active voucher and also see users points", then "also build the referral screen for those onboarding as new users". Designs: `AdminFlow` (new), `AdminCustomerDetail` (Overview, a **Points** tab, the print dialog), `VoucherSlip` (`kind="active"`), `PhoneReferral` (new), `PhoneHotspot`, `PhoneBuyBundle` (`referral`) and `ConnectFlow` (path D).

**Admin workflow** (`AdminFlow`, beside the admin rows)
- Staff sign in (email and PIN, then a passkey) and start on **Home**, which lists what needs them; each line opens its screen.
- Six daily jobs, each two screens or less from Home in the side menu: **A** Help a customer (Customers → their page → print their voucher, or their points), **B** Sell vouchers, **C** Store orders and installs, **D** Money, **E** Keep the network up, **F** Run the business (owners).
- Who can do what: owners everything; operators the daily work, and they see a customer's points and print a customer's voucher; auditors read without customers' contacts or payments; resellers only their own vouchers.

**Printing a customer's active voucher** (`AdminCustomerDetail`, `VoucherSlip kind="active"`)
- On Overview, the bundle panel shows the active bundle's voucher code, **Print voucher** and **Open voucher**: for a customer who lost the code or wants to connect another device. No active bundle: no button (the API already answers "This customer does not have an active voucher to print.").
- **Print voucher** opens a dialog: the slip; the receipt printer, 58 or 80 mm (printing stays thermal, owner 26 Nov); a line when every device slot is in use (to connect a new device, one is freed on Devices first); and "Hand it only to <name>. Anyone with this code can connect a device to their bundle while a slot is free. Like every slip, it has no name or number on it. Every print is logged in the audit trail."
- The slip for a running bundle says **Active bundle** where a sale slip has its price, "Active until <day, date, time>", "Connects up to <n> devices… keep it safe", and "Keep this slip safe · Printed <date, time>" where a sale slip names its batch and reseller. Like every slip, it carries no name or number.
- Owners and operators print it; each print is in the audit log with the customer.

**Points on the customer page** (`AdminCustomerDetail`)
- Overview: a **Points** strip with the balance, what it's worth in bundles, the next points to expire, the referral code and friends joined, and **See points**.
- **Points** tab (after Usage): balance, expiring next, friends, redeemed; the history the customer sees in Rewards; the friends they invited; and, for owners, **Correct points** (points to add or take off, and a reason the customer sees; logged).
- Owners and operators see a customer's points here. Rewards (settings, review, the full ledger) stays owners only, and only owners correct points. With the points programme off, the strip and the tab say so.

**Referral step for new customers** (`PhoneReferral`, `PhoneBuyBundle`, `ConnectFlow` path D)
- "I'm new — buy a bundle" on the Hotspot page opens **Did a friend invite you?** first: the friend's code with **Check**, or **Choose a bundle** without one; **I already have an account** for returning customers.
- **Check** asks the same question as a friend's link (`GET /api/referrals/<code>`): a code that exists shows "<first name> invited you" and is kept for checkout; one that doesn't says so and offers **Continue without a code**. A friend's link (`PhoneInvite`) has the code already and goes straight to Buy a bundle.
- Buy a bundle shows "Friend's code AMINA-7K2 · +100 points after you pay" before paying. Once online: "Your 100 bonus points are in Rewards, thanks to Amina's invite. Amina gets 200." (the friend by name, never a pronoun), or, when the number already had an account, "AMINA-7K2 wasn't used: this number already had an NDAHI account. You still earn points on this bundle." A referral held for the owner's review says its points arrive once it's checked.
- English and French.

**Example data:** Amina's latest bundle payment in Rewards is 18 Nov, the day her current bundle started (`PhoneRewards`, `AdminRewards`).

## Phone app map (owner, 1 Dec)

Owner, 1 Dec: "Design a complete flow diagram for mobile screens". Design: `MobileFlow` (new, on the Mobile page, left of `ConnectFlow`). It draws every phone board, live, and how they connect; no screen changes.

- **Getting online:** the Wi-Fi page offers **A** I have an account (then You're online, Forgot PIN, or Claim a gift), **B** I have a code, **C** Join a bundle (the bundle's owner approves on their own phone), **D** I'm new (then the first bundle; a friend's link opens the invite page and the same step) and **E** Shop as a guest (Product, Checkout, Order tracking, with no account). Scanning a slip's QR opens Scan to connect; the Black Friday page opens its offer screen.
- Every way online ends signed in, on **Home**. The tab bar then opens five sections:
  - **Home:** Device slots (then Replace a device) and Notifications; the same Home when a bundle is ending, during an outage, and in French.
  - **Internet:** Buy a bundle (then Receipt or Payment failed), Buy for someone else, Saved voucher (then the printed slip), Payment rules.
  - **Shop:** Product, Checkout, Order tracking; Home starter kit (then Book the install, or Pay in 3).
  - **Activity:** each payment opens its receipt, each order its tracking.
  - **Account:** Edit profile, Change PIN, Passkey, Signed-in devices, Rewards, Home router, Help.
- The resellers' Market kiosk sits beside the map: it is not a customer screen.
- A screen drawn in one place shows elsewhere as a grey pill saying where it is drawn. Back links aren't drawn.
- **Styles on the board:** the canvas puts every imported screen's `<helmet>` styles in the board's page, unscoped, and 17 class names (`.btn`, `.btn2`, `.row`, `.st` and others) are defined differently by different screens. On its own board each screen is right; on a board that imports many, the last definition wins (the `PhonePairReview` fix above was one case). `MobileFlow` restates each screen's own rules under its thumbnail (`.mf-<Board> .btn{…}`), so every thumbnail looks as it does alone.

## Admin app map (owner, 1 Dec)

Owner, 1 Dec: "Do the same for admin screens" (after the phone app map). Design: `AdminMap` (new, on the Admin page, left of `AdminFlow`). It draws every admin board, live, and how they connect; no screen changes. `AdminFlow` stays the step-by-step board for the daily jobs.

- **Top:** sign in (email and PIN, then a passkey), **Home** (what needs you; each line opens its screen) and the side menu, which is on every screen.
- **One column per side-menu group, in menu order**, each page with the screens it opens to its right:
  - **Insights** (with Home, owners): a top user opens their customer page.
  - **Network:** Live devices (one device opened, then its customer page), Connections (the audit log), Outages (detected, notice live, fixed), Home WISP routers (a router's customer page), Network setup (owners).
  - **Sales:** Bundles (edit a bundle; Home WISP), Vouchers (a batch, then Print the slips; one voucher, and one waiting for its claim), Payments, Store orders, Products (edit a product), Promotions (set up, while it runs), Kits & installs (kits, installations, payment plans), Cash & settlements.
  - **People:** Customers, then a customer's page (Print their voucher; the Usage, Points, Payments & orders and Devices tabs), Rewards (owners; the audit log), Resellers.
  - **System:** Audit log, Profile & security.
- Who can do what and the rules are the same as `AdminFlow`'s. Resellers sign in on the same site and see only their own vouchers; on a phone they get the Market kiosk.
- A screen drawn in one column shows elsewhere as a grey pill saying where it is drawn. Back links aren't drawn.
- Like `MobileFlow`, the board restates each screen's own class rules under its thumbnail (`.am-<Board> .go{…}`): 14 class names (`.go`, `.panel`, `.row`, `.pill` and others) are defined differently by different admin screens.

## Router backups and the two internet links (owner, 1 Dec)

Owner, 1 Dec: draw #627 (router backups in Admin) and #119 (dual-WAN status), which had no boards. Designs: `AdminRouterBackups` (new), `AdminConnections` (an **Internet** panel; a **Router backups** card), `Admin` (`uplink`), `PhoneOutage` (`state="backup"`); `AdminMap` and `MobileFlow` show them.

**Router backups** (`AdminRouterBackups`, #627)
- They live on their own page, opened from Connections: the **Router backups** card ("Newest copy … · 14 kept", **See backups**) and **← Connections** back. Not in the side menu.
- The page lists the copies, newest first: when it was taken, size, how many values were removed, a short checksum, and **Download .rsc** for the owner. It shows the newest 7, with **Show all 14**. Each download is in the audit log.
- **Back up now** (owner) asks for a copy; the page says it appears within a minute and the button reads **Backing up…** until then.
- Operators see the list without **Download** or **Back up now**, with "Only the owner can download a copy or take one now."
- No copy yet: "No copies yet. The first one is taken within the hour." No saved router: "Backups start once the router is saved", with **Open Network setup** for the owner.
- A failed copy: an amber notice with the router's reason (for example, the API user lacks the read, write and test rights), "The copies below are still good", and that NDAHI tries again within the hour. The list API doesn't report a failed export yet; #627 adds it.
- **Restoring a reset router** is a closed section with the four steps from `docs/operations/router-backups.md`: a restore is always done by hand, never from Admin.

**The two internet links** (`AdminConnections`, `Admin`, `PhoneOutage`, #119)
- Connections opens with an **Internet** panel. A line says which link is in use ("On Starlink, the main link."), then one box per link: Starlink (main, ether1) and MTN 4G (backup, ether2), each with its state (**In use**, **Ready**, **Down**), ping and traffic in use (no speed test, as built in #380), and when it was checked or last used. **Test both links** checks them now.
- On the backup: "On the MTN 4G backup since 14:20. Starlink isn't answering." Both down: "No internet since 14:31…", with a link to **Outages** to post a notice and give lost time back.
- The router switches to the backup and back by itself. Each switch is in the audit log, and Home shows it: a line under "Your operations" ("Internet on Starlink", or "on the MTN 4G backup since 14:20"), and a **Needs attention** line while Starlink is down.
- The Starlink service card moves into the panel; its place in the grid goes to **Router backups**.
- Customers on the backup see **Slower than usual** on Home ("Our satellite link dropped at 14:20, so you're on our 4G backup. Everything works, but pages and videos may load more slowly until it's back."), shown automatically, with nothing for them to do. The bundle's time runs as usual; whether time is given back while the backup carries traffic is for the owner to confirm.
- Names and ports (Starlink on ether1, MTN 4G on ether2) are examples: the build reads them from the router.

## The checks' open questions, decided (owner, 2 Dec)

Owner, 2 Dec, on Claude Code's recommendations for the issues without a batch: "Okay, let's implement your recommendations so we can continue implementation of the batches". Each decision is also on its issue.

- **Payment rules (#653):** "Unlimited bundles start when you first connect; other bundles start when your payment is confirmed." (`PhoneBillingTerms`). Only Unlimited bundles start at first connection; the bundles on sale until the Unlimited catalogue is switched on (#450) start at payment. It shortens to its first half once only Unlimited is sold.
- **Buy for someone else (#668):** linked from the Internet tab, under **See bundles and prices** (`PhoneInternet`).
- **Private Wi-Fi address (#649):** not on Buy a bundle. On **Device slots**, a line under a device whose address is private ("Private address · keep it the same"), and the how-to (iPhone: Private Wi-Fi Address → Fixed or Off; Android: Use device MAC) in the "Private Wi-Fi address on my phone?" section; on **You're online**, "Asked to sign in again tomorrow?" with the same how-to behind a tap (`PhoneDevices`, `PhoneWifiConnected`). The old advice to turn the private address off is replaced: a fixed private address is fine.
- **Receipt (#652):** Receipt in Activity opens the receipt. **Request a refund** stays in the app, as a link at the foot of the receipt with its form ("What went wrong?") and a "Refund requested" note afterwards (`PhoneReceipt`, `refund` = none, form, requested). **Email receipt** goes: Share and Download PDF cover it.
- **Get connected (#637):**
  - A voucher code alone connects the device, then **You're connected** offers **Save to my account**, as `PhoneVoucher` draws it. It needs a server path with its own review, in its own issue.
  - Claim a gift, step 3: **Start now and connect** hands over to the Wi-Fi sign-in step (`PhoneWifiConnected`), which says when the phone is online. The gift's own "You're online" step goes. Step 3 shows "Join NDAHI Wi-Fi first" (with **Open Wi-Fi sign-in**) or "Your current bundle is still active" when they apply (`PhoneClaimGift`, `step`, `start`).
  - Home WISP, paid: **Payment received**, "… is saved in your account. Open Home router to finish or check its connection.", **Saved bundle**, **Manage my home router** (`PhoneBuyBundle`, `step="done"`, `kind="wisp"`): the bundle starts when the router first connects.
- **Admin roles (#665):** auditors read everything except customers' contacts and payments, the audit log and cash included; resellers see their own vouchers and ledger only (no Live devices or Connections); operators manage the bundle catalogue (#338) and open Resellers, Cash & settlements and the audit log. "Who can do what" on `AdminFlow` and `AdminMap` says so.
- **Deploys and API speed (#584, #617):** the smoke check reports a commit Render didn't deploy instead of failing it; each Render service builds only when its own files change (`buildFilter`); #617 is split into one issue per group (#675–#683), production sampled first.

## Only Home WISP Unlimited uses a home router (owner, 2 Dec)

Owner, 2 Dec: "restricting all bundles not Home wisp would be great so only the home wisp unlimited bundle can connect. Also all other bundles even those already archived can't link a router. Also maintain the router but block access if bundle expired."

- **Registering a router** (find my router, confirm, replace) needs a Home WISP Unlimited bundle on the account, running or bought and waiting for its router. No other bundle counts, older and archived ones included (`HOME_WISP_REQUIRED`).
- **Router access** is Home WISP only. Any other bundle is refused on a router (`HOME_BUNDLE_UNAVAILABLE`), and the Home worker revokes one that is somehow there. A purchase that asks for router mode is issued for the customer's own devices.
- **When Home WISP ends**, the router stays registered and its access stops (the expiry cut-off). The customer renews from home, away from NDAHI Wi-Fi if needed; away from it, the registered router lets them buy Home WISP only. Replacing the router after the end needs a renewal first.
- **Screens:** PhoneHomeRouter gains "none" (what Home WISP is, its price from the catalogue, and Buy) and "ended" (registered router, Sharing stopped, Renew). The older NDAHI Home linking page is no longer offered.
- **Buy a bundle** hides the Home WISP tab while Home router linking is off (`NDAHI_HOME_ENABLED`), since the server refuses it then.

## Phone screens only, for now (owner, 2 Dec)

Owner, 2 Dec: "switch off desktop mode, leaving only the mobile screens for now".

- The customer app shows its phone screens at every width. On a computer it is one phone-width column (480 px), centred, with its tab bar and sheets inside it. The admin app is unchanged.
- It is a switch on the customer site (`CUSTOMER_LAYOUT` on ndahi-customer): unset or `phone` in production; `responsive` brings the computer layouts back. Outside production (tests, previews) it stays responsive, so the computer screens keep their tests for when they return.
- How: width conditions above a phone's width are rewritten in the served stylesheets and in `matchMedia` (`lib/phone-layout.mjs`, `shared-app/phone-only.js`), and `shared-app/phone-frame.css` draws the column. The computer boards (Desktop…) stay on the canvas for later.

## Customer support number, reachable offline and on WhatsApp (owner, 2 Dec)

Owner, 2 Dec, with the NDAHI Connect WhatsApp Business profile: "Use this as the customer support number accessible offline and on WhatsApp".

- The number lives in Render, not in the code (AGENTS.md: no hard-coded phone numbers): `SUPPORT_PHONE` on ndahi-customer, written as customers should read it. `SUPPORT_EMAIL` sits beside it. Both are declared in `render.yaml` (`sync: false`), and a malformed value stops the deploy (`lib/environment-drift.mjs`) instead of quietly hiding the links.
- Help's "Still need help?" (Call and WhatsApp) and the error screens' WhatsApp link already read it from `config.js`.
- **Offline:** the service worker's offline screen adds "Talk to NDAHI support" with Call (a call needs no data or Wi-Fi) and WhatsApp (the app keeps the message until the phone is back online). The customer site writes the number into `/sw.js` when it serves it, so the screen needs no cache; a changed number changes the worker's etag and browsers pick it up. Without a valid number the screen shows no support links.

## A bundle that hasn't started, and one that ended (owner, 3 Dec)

Owner, 3 Dec: bundles weren't shown as "activated, used up and expired" as expected. In production the checks run (expiry every 30 seconds, router usage every minute, each bundle's router expiry timer, Home refreshing every 15 seconds); the screens were wrong:

- A bundle bought or given and waiting for its first connection read "Status unavailable · Expiry unavailable · router readings are out of date" on Home and "Your current bundle is still active" on Internet. It now reads **Not started**, with its own length, "Starts on first connection" and its device slots, and **Connect this device** (canvas: PhoneHome and PhoneInternet, state `waiting`). The purchase block says "You have a bundle waiting to start" (code `ACTIVE_BUNDLE_EXISTS` unchanged).
- A running bundle always comes before a waiting one (`activeSubscription`), wherever the rows sit: a gift waiting beside it no longer hides it from Home.
- Admin's customer page says **Active bundle** only while one runs: **Waiting bundle** (with the last that ended) for one still to start, **Last bundle · Ended** for one that ended (canvas: AdminCustomerDetail, `bundle` waiting and ended).
- Starting stays a deliberate step (owner's choice, 3 Dec): a waiting bundle starts when the customer connects a device in the app or enters its code, never because a saved device was seen on the Wi-Fi.
- An ended Personal Unlimited voucher still shows the devices that used it ("1 of 1", #344).

## Two ways online give Wi-Fi only (owner, 5 Dec)

Owner, 5 Dec, asked how someone joining another person's bundle should reach Home without the owner's account: "Keep Wi-Fi-only access".

- The phone app map's rule 1 (`MobileFlow`) said every way online ends signed in, on Home. It now names the two exceptions the detailed board (`ConnectFlow`) already draws:
  - a plain voucher code (B1, "online from this screen");
  - a device joining someone else's bundle (C).
- Both get Wi-Fi only, with no account session, so the device never sees the owner's payments, PIN or devices.
- A gift for the customer's own number (B2) is still saved to their account, and every other path ends signed in on Home.

## Back on Help and Package rules (5 Dec)

- Back now goes where the canvas draws it. Help's Back goes to Account (`PhoneHelp`), and Package rules' Back goes to Help, labelled "Back to help" (`PhoneBillingTerms`). Both went to the dashboard before.
- Package rules is also opened from Internet, Buy a bundle and Home's renewal. From those screens the phone's own back gesture returns to the screen that opened it.
- Making the on-page Back do the same would differ from the canvas, so it waits for the owner.

## Card payments through Flutterwave (owner, 6 Dec)

Owner, 6 Dec: "let's include card payments using flutterwave". The owner then chose the design first, cards in every place that takes a payment, MeSomb kept for Mobile Money with Flutterwave for cards only, and the card fee paid by the customer and shown before paying.

This adds to "Billing", "Payment fees are shown before paying (19 Nov)", "Public store restyle (23 Nov)" and the 24 Nov fee section. Mobile Money stays the default everywhere, and none of its rules change.

- **Where:** Buy a bundle, Buy for someone else, renewing, the signed-in store checkout, the guest store checkout and Pay in 3 instalments. "Pay with" has three choices: **MTN MoMo · Orange Money · Card** (FR **Carte**). Canvas: `PhoneBuyBundle`, `PhoneBuyForOther`, `PhoneCheckout` and `PhoneGuestCheckout` (prop `method=card`), `PhoneRenew` (`method=card`), `PhonePaymentFailed` (`reason` cardDeclined, cardCancelled), `PhoneReceipt` (`method=card`). `PhoneHotspot`, `Shop` and `ProductDesktop` now say "MTN MoMo, Orange Money or card". `PhonePromoBuy` (Black Friday, ended) is unchanged. The desktop boards wait until desktop mode returns (2 Dec).
- **How:** card details are never entered on an NDAHI page. **Pay Now** sends the customer to Flutterwave's own secure card page (Flutterwave Standard, card only), and Flutterwave sends them back to the same screen. Visa and Mastercard, in XAF. NDAHI never handles card numbers, which keeps it on the lightest card-security (PCI DSS) level for a redirect to the provider's page.
- **Confirmation:** as for Mobile Money, only a verified result confirms a payment. That means Flutterwave's signed webhook, or a server-side verify of the transaction, checking the amount, currency and our reference. The return to our page never proves payment, whatever its address says. The waiting screen ("Pay with your card") updates itself, has **Open the card page again**, and links to the failure screen.
- **Fee:** the customer pays it. It shows before paying as **Card Payment Fee ([CARD %])** with the total, like the Mobile Money fee. `[CARD %]`, `[CARD FEE]` and `[TOTAL]` come from the server (a `PAYMENT_FEE_CARD` rule from the Flutterwave contract, beside `PAYMENT_FEE_MTN` and `PAYMENT_FEE_ORANGE`). Card has no operator prompt to show a fee in, so **Card is offered only while its fee is verified**. With no verified rule, the choice isn't shown.
- **Email:** Flutterwave needs one for a card payment, so Card asks for it, prefilled from the account. In guest checkout it's required for Card and stays optional for Mobile Money. The phone number is still asked, because it's the account and the order's identity.
- **Failures:** Card declined (the bank refused) and Card payment not finished (the card page was closed). Both say "Your card wasn't charged", with **Retry** and **Pay with Mobile Money instead**. Pending and unclear results keep their current screens.
- **Receipts and refunds:** the receipt says "Total charged (confirmed by Flutterwave)", **Card Payment Fee**, "Paid with Visa •••• 4242" (brand and last four from Flutterwave) and Flutterwave's transaction ID as the provider reference. A refund goes back to the card that paid, through Flutterwave's refund API, and the copy says a bank can take up to 15 days to show it.
- **Renewing** names the last method ("· Card"). A card is never saved, so buying again opens the card page again.
- **Rules that named Mobile Money:**
  - A gift reserved for a number is still claimed with the number and its code. Paying by card from an account with that number doesn't claim it automatically. Only Mobile Money proves the number.
  - Points are earned on card bundle payments too, on the price only, never the fee.
  - The referral checks use the account's number for a card payment. Many friends paid with one card (same brand, last four and expiry) is held for owner review, like one Mobile Money number.
  - Pay in 3: each instalment carries its own fee for the method used.
- **Admin:** Payments, Cash and the customer page show the method (Card · Visa •••• 4242) and the provider (Flutterwave). Card settlements are Flutterwave's, kept apart from MeSomb's.
- **Server (not a redesign screen task):**
  - card payments are a switch on the API, `CARD_PAYMENTS` (off unless set), beside `PAYMENT_MODE=mesomb`;
  - the production check requires `FLW_SECRET_KEY` and `FLW_SECRET_HASH` while it's on;
  - the existing `/api/webhooks/flutterwave` route takes card events;
  - the adapter (`lib/payments.mjs`) gains a hosted-checkout create with `payment_options: card` and a return URL;
  - the purchase routes accept `network: card` only while the switch is on and the fee is verified.

- **On NDAHI Wi-Fi (owner, 6 Dec, second request):** "we need the pop up to open only within the portal… also we need to allow it to pass cuz currently it doesn't open because there's no internet untill subscription passes". The owner chose a **short payment pass** and to **stay in the Wi-Fi pop-up**. While a card checkout is open, the router lets that one device out over HTTPS for about 10 minutes, at a slow speed, a few times an hour at most. The pass ends when the payment is paid, declined or cancelled. The card page opens in the same pop-up (never Safari, Chrome or a new tab) and comes back to it. A refused pass is said on the card wait screen ("The card page can't open on this Wi-Fi right now. Pay with Mobile Money instead, or try again later."), with no new screen. Runbook: `docs/operations/billing-experience.md`, "The card payment pass".

**Still open for the owner:** the card fee rate from the Flutterwave contract, and confirmation that the Flutterwave account may take card payments in XAF (an owner task). Whether the brochure and the invite page mention cards. They still say Mobile Money only.

## A device the router disconnected frees its slot (owner, 10 Dec)

Owner, 10 Dec: "i need us to automatically release devices after router disconnects them so that next login, they easily reconnect even if mac address changes".

This replaces "Full slots refuse a new device even if a registered one is offline" in "Unlimited catalogue and device locking (23 Nov)", and the matching line of spec §3 and its network check. It applies once `WIFI_RELEASE_DEPARTED_DEVICES=true` is set on the API, after the on-site test in `docs/operations/departed-device-release.md`.

- **When a slot frees:** a Personal Unlimited device that the router has disconnected stops holding its slot. That means a complete router reading, at most 2 minutes old, doesn't list it, and it was last seen online at least 2 minutes before that reading. A stale reading never frees a slot.
- **The next sign-in connects,** whatever Wi-Fi address the phone comes back with, with the PIN as for any device without an approval. While the device that left is still inside its 2 minutes, the portal waits ("Refreshing your Wi-Fi connection…") instead of sending the customer to Replace a device.
- **The device isn't removed.** Its approval and saved HotSpot login stay, so the same phone with the same address reconnects without a new approval when a slot is free.
- **The main device is released too** (owner, later on 10 Dec: "release all devices, even main cus it's mac address could also change"). While the router has disconnected it, the main device holds no slot and has no main-device role. Its browser can't approve requests, and Devices offers to set up a main device. Back online with the same address, it is the main device again. Its registration is kept, so approval expiry still exempts it.
- **A pairing code connects a device by itself** (same message: "let user use pairing code to add more than one devide when the bundle still has open slots"). On a Personal Unlimited bundle with a free slot, a device that types a code from Devices → Add a device connects without the main device's approval. When the slots are full, the code is refused but stays valid for its 10 minutes. Elsewhere, or with the switch off, the main device approves as before.
  - Only a signed-in session can show a code. It works once, lasts 10 minutes, wrong codes are limited, and the device must be on NDAHI Wi-Fi.
  - Before connecting, the router worker checks again that the session is still signed in, the PIN is unchanged, and the switch is on.
  - Each connection is in the security log (`wifi_pairing.code_connected`).
  - The pair page's existing words ("Approved — connecting…") and the code panel's ("It works once, for 10 minutes") stay as drawn.
- **Still at most as many online as slots:** the router's `shared-users` limit is unchanged. Replacing a device that is still online works as before.
- **Trade-off:** a 1-device bundle can be used by different phones one at a time by anyone with the account PIN (or the voucher code, where voucher-code connect is on). Only phones online at the same time are refused.
- **Copy:** PhoneDevices ("even while one of yours is off"), AdminDevices and AdminBundleEdit say offline devices keep their slot. Their boards change first, and the build follows, before the switch goes on.

## The customer guide on the Wi-Fi, and zone networks (owner, 10 Dec)

Owner, 10 Dec, asked how to share the brochure: "just join ndahi connect (zones too apply) wifi". Asked which he meant, he chose both: the guide opens from the Wi-Fi, and the brochure counts the zone networks as official.

- **The guide on the Wi-Fi start page.** PhoneHotspot gains a row above the store link, "How it works: read the guide", to a new screen, PhoneGuide (`/guide.html`). Like the rest of the portal it opens before paying, on every zone's network. It shows the four pages as pictures in the customer's language (tap a page to open it full size), with **Download PDF** and the other language's PDF. A line says Buy a bundle always shows today's prices, since the guide carries the prices of the day it was printed.
- **The pictures and PDFs are the printed guide.** `scripts/brochure-pdf.mjs` writes the PDFs to `docs/brochure/` and the same files, plus a picture of each page, to `customer-app-v2/guide/`; a test keeps the two copies the same. Printing the guide again updates the portal with the next deploy.
- **Zone networks are official** (the Brochure board, EN and FR): step 1 says to choose "Ndahi Connect", or the zone's network whose name starts with "Ndahi Connect"; the warning says to join only networks whose names start with "Ndahi Connect"; the power note and the Home WISP line speak of the Ndahi Connect networks. The zone networks' exact names weren't given; if one doesn't start with "Ndahi Connect", the wording changes first.
## A card payment is never called "not charged" while its result is unknown (10 Dec, #745)

Batch A, A1. This adds to "Card payments through Flutterwave (owner, 6 Dec)", under **Failures**.

- **Back from the card page:** the server asks Flutterwave first. "Card payment not finished" ("Your card wasn't charged") shows only when Flutterwave confirms one of these:
  - the payment failed or was cancelled;
  - it has no transaction for this payment, so no card was entered;
  - the checkout never reached Flutterwave.
- **Unknown result:** Flutterwave can't be reached, still reports the payment pending, or a check is already running. The payment then stays open as **still checking**, a new state of the card waiting screen (`PhoneBuyBundle` `step=wait method=card cardResult=checking`, and the same on `PhoneBuyForOther`).
  - Its title is "Checking your card payment", and its notice says "We're still checking your card payment. Don't pay again." It shows the payment's reference, with **Check status** and **Payment help**.
  - It doesn't offer "Open the card page again" or "Payment didn't go through?", because either could lead to a second charge.
  - The server checks Flutterwave again by itself, every minute for the first hour, then every 10 minutes, until the end of the late-check window (24 hours).
  - A late success activates the bundle once. A confirmed failure shows the usual failure screen.
- **No second card payment meanwhile:** a new card checkout for the same customer is refused (`PAYMENT_STILL_CHECKING`).
  - Signed in, the screen opens the payment being checked.
  - Signed out, it shows the same sentence with Payment help. The reply names no payment, because anyone can type a phone number.
  - Mobile Money stays allowed, as the brief asks only for card. The owner can ask for Mobile Money to be refused too.

## A waiting bundle's time starts when the router confirms it (#747, 10 Dec)

Batch A, item A3. This adds to "Time starts at first activation" in "Unlimited catalogue and device locking (23 Nov)". The rule is unchanged: a Personal Unlimited bundle bought or given waits for its first connection, and that connection starts it, once. What changes is the moment its time starts.

- **From the router's confirmation, not the request.** The first connection (a device's access request, or the code at the HotSpot) asks the router to prepare the bundle. Its validity runs from when the router confirms it. Before, it ran from the request, so a router that was down or slow used up the customer's time while they couldn't browse.
- **Until then it hasn't started.** Home and Internet keep its existing **Not started** state with its full validity, and the device gets the answer it already gets while a bundle is prepared on the router (`HOTSPOT_PENDING`, "Your bundle is still being prepared"). A request made in time still counts if its start window closes while the router prepares it.
- **If the router gives up,** the bundle stays waiting, with its full validity. For 10 minutes the device is told the existing "This saved bundle needs support review before it can start. Do not pay again.", then the next connection asks the router again. Staff see `voucher.start_failed` in the audit log, and `voucher.started_on_first_connection` records both when the start was asked for and when it began.
- **No screen changes:** the bundle shows the existing `waiting` state on PhoneHome and PhoneInternet, and the device gets existing server answers. No board changes.

## An email typed when buying is linked (owner, 10 Dec)

Owner, 10 Dec (Batch A, #748): "if the buyer typed an email, it is linked."

This changes "New signup addresses need confirmation" for addresses typed when buying while signed out. Before, such an address was saved but treated as no email: no receipt went out, and Account didn't show it.

- **Linked once the purchase is paid.** The address typed for a signed-out purchase becomes the account's email when that payment is confirmed, unless the account already has a confirmed email, which is kept. A checkout that is never paid sends nothing.
- **That purchase's receipt goes to it,** confirmed or not. Other receipts, bundle-code emails, notifications and security alerts still need a confirmed address.
- **The confirmation link is sent at once,** when the payment is confirmed. It is the same link Edit profile sends, working once, within 30 minutes. Opening it confirms the address, and the customer signs in again, as for any email change.
- **Account shows it** (`PhoneAccount`, `email=unconfirmed`). Security's first row is the address with "Not confirmed" and **Confirm**. Confirm asks for the PIN, as Edit profile does, then sends a new link. While a link is out, the row reads "Link sent. Open it to confirm." (`email=sent`). Once confirmed, the row goes away.
- **Never for sign-in or recovery until confirmed.** Forgot PIN, staff's "Send PIN reset email" and account recovery use only a confirmed address.

## Buy a bundle with a bundle already running says what is running, signed in (10 Dec, #749)

Signed in, with a bundle running, Buy a bundle showed the signed-out answer: "…Bundles cannot be stacked, renewed or switched until expiry or data exhaustion. Sign in to connect and continue using your existing bundle." The customer was already signed in.

- **The plan step (canvas: `PhoneBuyBundle`, `current`, `running` and `waiting`):** under "Choose your bundle", a card says what is running and what buying now does. Running: "Your bundle is still running", its terms ("Personal Unlimited · 7 days · 2 devices"), "Ends Fri 11 Dec · 1 day 13 h left", then "Bundles don't stack, so you can buy your next one for yourself once this one ends. You can buy one for someone else now. Why?". Waiting to start: "Your bundle is waiting to start", its terms, "Starts when you first connect a device to NDAHI Wi-Fi", and the same line with "once this one has started and ended". **See my bundle** (Internet) and **Buy for someone else** sit under it.
- The bundle choices stay, so prices can still be compared. The usual "You can buy once your current bundle has ended. Rules" line gives way to the card. The button reads **Available when your bundle ends** and stays disabled.
- **If a bundle starts while the page is open,** Pay Now gets "Your bundle is already running, so this payment wasn't started. Bundles don't stack.", with **See my bundle** and **Back to bundles**. No payment is created; the server already refuses it (`ACTIVE_BUNDLE_EXISTS`).
- **Signed out,** nothing changes: the server's answer, with **Sign in to connect**, is right for a phone number whose account has a bundle running. Desktop Buy a bundle keeps its one line under Pay Now (#589).
- English and French.

## The Wi-Fi start page waits on a neutral check before showing anything (10 Dec, #759)

On NDAHI Wi-Fi the start page used to draw the "Connect to Wi-Fi" card, then swap it for the choices (or a redirect) once the connection check came back. On a slow check the customer saw one screen flash into another.

- **First paint is neutral:** the page opens on "Checking your connection…" (FR "Vérification de votre connexion…") with a small spinner, under the brand head (NC mark, NDAHI, Help). Neither the choices nor the connect card shows until the check has answered.
- **Then exactly one screen:** the choices (PhoneHotspot, state `choices`, unchanged), the connect card, or a redirect. During a redirect the neutral state stays.
- **When the check fails** or doesn't answer within its 6 seconds: the choices show, as before. A router error still shows its message on the connect card.
- **Startup help:** if the page's script never runs, the existing "Connection could not finish loading…" help appears inside the neutral state after 12 seconds, as before.
- **Motion:** the spinner stops turning under reduced motion; the words stay.
- **The NC mark** is 34px inside its 2px ring, as drawn (the build had drawn it 34px including the ring). This applies to the choices too.
- Board: PhoneHotspot gains `state` (`choices`, `checking`) and `lang`; in French the head's Help reads "Aide", as the app already says.

## Wi-Fi connection and pairing messages in French (10 Dec, #760)

The Wi-Fi page (`/hotspot`) and Use a bundle from another phone (`/pair`) set their status lines, errors and button labels from code, in English only. They now come from `shared-app/i18n/wifi-connect.js`, in English and French.

- **English is unchanged, word for word.** PhoneHotspot, PhoneWifiConnected and PhonePairRequest look as drawn, and no board changes.
- **French** uses the words of the other customer screens: "Wi-Fi NDAHI", "forfait", "appareil principal", "clé d’accès" (passkey), "titulaire du compte" (account owner), "Connexion…" while a step runs, "Redemandez l’accès". A finished request says its state in French ("Demande annulée. Redemandez l’accès.").
- **The page words go with them:** on `/hotspot`, the connection card's words (Your connection, Connect to Wi-Fi., its lede, Connect to Wi-Fi, Back to your account; FR "Votre connexion", "Connectez-vous au Wi-Fi.", "Se connecter au Wi-Fi", "Retour à votre compte"), so the full-slots line can name the button in French. On `/pair`, Done and its note, the QR's description and the reference's label.
- **Still English after this:** messages the server writes and the page shows as they come (for example "Connection request expired. Request access again."), the error card's title ("Unable to continue", from the shared error card), and the device list and controls under the connect card.
- **Which language:** `/pair` follows the saved choice or the phone's language, as before. `/hotspot` follows the page's language, which is English unless something sets it to French, as with its landing's French today.

**Still open for the owner:** whether `/hotspot` should follow the phone's language like `/pair` and the voucher page, or only the language saved in Account like Home.

## The Vouchers tab in v2 (owner, 10 Dec)

Owner, 10 Dec (Batch B, item B4, #761): "Vouchers tab still on the old screen: locale dates, v2 wording, EN and FR."

- **Board:** `PhoneInternet` gains `tab` (Vouchers renders on its own; `tab=usage` is the existing Usage render), `history` (`some`, `none`, `saved`, `many`), `open` (`qr`, `row`) and `lang`. `lang` covers the header, the tabs, Vouchers and the tab bar. Bundles and Usage stay drawn in English, and the app's French for them doesn't change.
- **Order:** Enter a voucher code, the voucher in use, the saved ones not used yet, then the used ones.
- **The voucher in use** (Active voucher · In use): the code as on the slip (without NC-) and "Unlimited · 7 days · 1 device", then Show QR, Print slip, Copy code and Download PDF. Show QR draws the QR in the card with "Scan on another device to connect it." and Replace this QR (with the PIN, as before). This replaces v1's QR window.
- **Saved, not used yet:** one saved voucher reads "1 saved voucher not used yet ›" and opens its voucher page. Two or more are listed under "2 saved vouchers not used yet", and each opens its page.
- **Used vouchers:** newest first, 6 a page. Each shows "Redeemed 29 Oct" and its status (Expired, Used up, Replaced, Cancelled, Refunded…). A row opens to show its terms and end date, Copy code, Download PDF and "Copying or downloading this code doesn't restart its bundle." With more than one page, All · Expired · Used up filters the list, and Newer and Older page through it ("Page 1 of 3").
- **No vouchers yet:** "The codes you buy, get as a gift or enter show here."
- **Dates** are in the customer's language, in Douala time: "29 Oct" or "29 oct.", with the year added when it isn't this year. Every string is in English and French.
- **Removed from v1:** the "Show vouchers" select and View voucher history (the list is always there), the Activated and Expires date-times, Renew or choose a package (Bundles has See bundles and prices), and the "Keep your codes private…" paragraph.

## PIN or passkey only: Create your PIN moves into Sign in (owner, 10 Dec)

Owner, 10 Dec (Batch B, item B5, #762): "PIN or passkey only: remove backup-code generation, keep accepting existing codes, remove verify.html and verify.js, and redirect to the v2 sign-in."

This carries out "PIN or passkey only" under "Sign-in and verification": no recovery codes, and `verify.html` removed.

- **Create your PIN is a state of Sign in.** Canvas: `PhoneLogin`, prop `setup`, in English and French (prop `lang`).
  - `checkout`: a guest's checkout is paid. "Create your PIN" and "Your payment is confirmed. Create a PIN to open your account; you'll use it to sign in." Then the account's number (read-only, masked), Create a PIN (4 to 6 digits), Confirm your PIN and **Create PIN and continue**. It lands where it does today: the paid bundle's connection step, or the scan it came from.
  - `voucher`: a voucher for an account with no PIN yet ("Use a voucher code", then Continue). The number and code stay as typed, read-only, above the two PIN fields, with "Change phone or voucher" under the button. This replaces the undrawn "Get Started" step.
  - `expired`: a checkout's PIN setup works once, for 10 minutes. After that, Sign in says "Your PIN setup has ended." with what to do and a Contact support link. It has no "Buy your first bundle", because this customer has already paid.
  - While a PIN is being created, the page has no "or", passkey, voucher switch, Claim link or "New to NDAHI?". None of them apply to an account without a PIN.
  - Read-only fields are filled with sage. The undrawn step for a voucher on an account that has a PIN (number and code, then the PIN) gets the same fields and the same place for "Change phone or voucher".
- **`/verify.html` is gone from v2.** An old link (`/verify.html?setup=checkout`, with `&from=scan` or the Wi-Fi details) is redirected to `/login` with the same query, so a guest who has just paid still creates their PIN. The frozen v1 keeps its own page while the kill switch can bring v1 back.
- **No new account backup codes.**
  - Account → PIN & passkeys → Recovery no longer offers "Account backup codes", and the API refuses to generate them.
  - Codes customers already saved still reset a PIN where they did: the `/api/account/pin-reset/backup` API, used by the frozen v1 Forgot PIN page. v2's Forgot PIN has offered only the email link and the support code since 26 Nov (#399).
  - No board drew backup codes, so no board element was removed. Help's "I forgot my PIN" answer no longer mentions them.
- **Not changed:** the support recovery code an owner issues after an identity check (Admin → customer → Recover PIN). It is how a customer with no email and no passkey gets back in.

## Reset PIN with a support code from the customer page (owner, 10 Dec)

Owner, 10 Dec (Batch C, #765): "Staff "Reset PIN" with a support code: a button in AdminCustomerDetail."

The support-code PIN recovery already existed, but only the old admin opened it. This puts it on the new customer page. Canvas: `AdminCustomerDetail`, prop `reset` (form, issued, refused), with `lang=fr`.

- **Where:** Support actions gains **Reset PIN** (FR **Réinitialiser le PIN**), under Send PIN reset email. It's for a customer who can't reset their PIN by email, because the account has no confirmed email or they can't open it.
- **Who:** owners only. That is the role the server already allows to approve account recovery (`/api/admin/customers/recovery`). Operators, auditors and resellers don't see the button, and the server refuses them anyway. It isn't offered for a suspended customer, whom the server also refuses.
- **The form** opens under the support actions, across the page. It asks for:
  - the support case reference;
  - the identity check: in person, or an existing verified channel;
  - the reason and verification notes;
  - a tick for "I verified this customer's identity."
  **Verify and issue support code** then asks for the owner's own PIN or passkey, in the admin's usual verification dialog (not redrawn here).
- **The code** is shown once, with the time it stops working. It works once, for 15 minutes. **Close support code** removes it, and it can't be shown again. The customer opens Forgot PIN?, chooses Use a support recovery code, enters it and sets a new PIN; staff never see the PIN.
- **Refusals** show under the form's buttons, and no code is issued. The board draws "Your PIN or passkey wasn't verified". The page also words these, in English and French: a code was issued less than a minute ago; too many tries; the account isn't active; only an owner can issue one; verification cancelled. The server's refusals now carry a code, so the page can say them in French. Nothing else on the server changes.
- **Unchanged:**
  - the route, the audit entry (`customer.support_recovery.approved`) and the security alert to the customer;
  - a minute between two codes, and 5 failed verifications per 15 minutes;
  - the customer page's limit of 5 wrong codes per 15 minutes;
  - issuing a code signs the customer out of the portal and stops their backup codes, as before.
- **French on the board:** `lang=fr` draws the Overview tab and the side menu (`AdminSide` gains `lang`) in French. The other tabs and bundle states stay English on the board; their French is the build's existing one.
- The same form's words for Remove lost passkeys and Change number move into the translations too. Their English doesn't change; their French is new. The shared verification dialog ("Verify this action") stays English, as on every owner action.

**Open for the owner:** the support code is 43 characters long (the existing format). It's slow to read out or type. A shorter code would be a server change with its own security review.

## The slot wording follows the departed-device switch (owner, 10 Dec)

Owner, 10 Dec (Batch C, item C4, #769): "Departed-device release wording (#743), plus a list of the 12 on-site tests." This is the copy change that "A device the router disconnected frees its slot" asks for before `WIFI_RELEASE_DEPARTED_DEVICES` goes on. The new wording waits for the owner's approval in the PR (#743, step 1).

- **Boards:** PhoneDevices gains `release` (`off`, `on`) and `lang`. AdminDevices (with `open=amina`) and AdminBundleEdit gain `release` and `lang` too; on those two, `lang` covers the changed line only, and the rest keeps its English drawing (the admin's French for it doesn't change). The default renders are unchanged.
- **The wording follows the switch.** With the switch off (today), the three lines keep today's wording, which is true then. With it on, they say when a slot frees:
  - PhoneDevices, `slotsFullBody` after "All slots are in use.": "A new device can connect a few minutes after one of yours leaves NDAHI Wi-Fi. To connect it now, replace a device. Your bundle's end date never changes." French: "Un nouvel appareil peut se connecter quelques minutes après qu’un des vôtres a quitté le Wi-Fi NDAHI. Pour le connecter tout de suite, remplacez un appareil. La date de fin de votre forfait ne change jamais."
  - AdminDevices pop-up, `adminDevicesFull`: "All slots are in use. A new device is refused until one is replaced or a device leaves the Wi-Fi. A device's slot frees a few minutes after the router disconnects it." French: "Toutes les places sont prises. Un nouvel appareil est refusé jusqu'au remplacement d'un autre ou au départ d'un appareil du Wi-Fi. La place d'un appareil se libère quelques minutes après que le routeur l'a déconnecté."
  - AdminBundleEdit, `adminEditSlotsHint`: "Each slot is bound to one device's Wi-Fi address when it signs in. When all slots are used, new devices are refused. A slot frees a few minutes after the router disconnects its device." French: "Chaque emplacement est lié à l'adresse Wi-Fi d'un appareil lors de sa connexion. Quand tous les emplacements sont pris, les nouveaux appareils sont refusés. Un emplacement se libère quelques minutes après que le routeur a déconnecté son appareil."
- **PhoneDevices with the switch on:** a device that has been away for hours no longer holds a slot, so the full state shows both devices online.
- **How each screen knows:** the response that already carries the screen's data says whether the switch is on (read-only; no new switch): Devices' `slots.releaseDeparted`, and `releaseDeparted` on live devices and on the bundle catalogue. A missing flag, or anything but `true`, shows today's wording.
- **Unchanged:** the refusal at sign-in already follows the switch ("in use by a connected device"). AdminCustomerDetail's sample still shows an offline device in slot 2, which stays true with the switch off.

## Voucher-code connect: the same device typing the same code is proof to save (owner, 10 Dec)

Owner, 10 Dec (Batch C, #767): "Voucher-code connect: the same MAC with the same code counts as proof to save; update the doc."

This adds to #684 (a voucher code alone connects the device; runbook `docs/operations/voucher-code-connect.md`). It works while `VOUCHER_CODE_CONNECT=on`, which production already reports, so it goes live with its deploy.

- **Two proofs for Save to my account.** Signed in, the voucher saves with the key kept by the browser that typed the code (as before), or with the code typed again on the same device: the MAC on the voucher's device approval, which the router confirms at the device's Wi-Fi address. The save's audit entry records which (`proof`: `browser_key` or `device_code`).
- **The code page knows the device again.** On that device, the code typed in another browser (a new sign-in window, or the browser app) is that device's own voucher. It connects the device again if it had dropped off, then shows **You're connected** and **Save to my account** as `PhoneVoucher` draws them. Before, that browser was told "That code didn't work".
- **Anyone else gets a wrong code.** Another device with the code, or the device with another code, gets the same answer as a wrong code, and it counts towards the wrong-code limits.
- **Unchanged:** an account with another bundle running is refused and the voucher stays on the device. With the switch off, only the browser's key saves.
- **Trade-off:** the MAC and Wi-Fi address aren't secret (the HotSpot hands them to the page). The code is. Someone holding the code who gives the device's MAC and address, from NDAHI Wi-Fi, could save the voucher to their own account. Before, a started code was no use without the first browser's key.
- **No screen changes:** the second browser sees the screens #684 built, and the save's error lines reuse the code page's wrong-code and too-many-codes words (EN and FR).
