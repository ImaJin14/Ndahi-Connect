# Personal Unlimited sharing rules: on-site test plan (#335)

Run on the **test HotSpot first**, then on the RB5009, before the Unlimited catalogue is switched on (#337). Post the filled results table on #335. #337's rollout uses these results.

**What this restricts, and what it doesn't.** TTL and Hop Limit restrict ordinary forwarding; they do not guarantee that all proxying or packet rewriting is blocked. A phone or router that rewrites TTL, or a proxy app, can still share. Customer copy says "restricts sharing", never "prevents" or "blocks all sharing".

## What the rules do

Network setup adds five firewall rules, each with a comment starting `ndahi:sharing-`. Every IPv4 rule matches only the `ndahi-personal` address list.

| Rule | Where | What it does |
|---|---|---|
| `ndahi:sharing-ttl` | `/ip firewall mangle`, first in the `forward` chain | Sets **TTL to 1** on forwarded internet replies leaving the router toward a Personal Unlimited session. The phone can use them, but anything it forwards them to gets TTL 0 and is dropped. |
| `ndahi:sharing-established-in` and `-out` | `/ip firewall filter`, just above the FastTrack rule | Accept established Personal Unlimited traffic before FastTrack. FastTracked packets skip mangle, so without these the TTL rule would only see the first packets of a connection. All other traffic keeps FastTrack. |
| `ndahi:sharing-ipv6-in` and `-out` | `/ipv6 firewall filter`, first in the `forward` chain | Drop IPv6 forwarding to and from the HotSpot interface. |

**Who is matched.** A HotSpot session joins `ndahi-personal` only when its bundle's own terms say Personal Unlimited: its HotSpot user gets a `ndahi-users-<n>-<approval|presence>-personal-v1` profile with `address-list=ndahi-personal`. RouterOS adds the session's address when it logs in and removes it when it logs out, expires or is removed, so reconnects, address changes, expiry and device replacement follow the session. Bundles added later in Admin, and the owner's custom Personal Unlimited gifts, are matched the same way, because the profile follows the access type, not a bundle id.

**Who is never matched.** Legacy bundles (data plans, Gig Standard, vouchers issued before the switch, NDAHI Home) keep their `ndahi-users-<n>-…-v1` profiles, which are never changed, so their sessions never join the list. Home WISP routers (#336) get their own profile without the list, so they keep sharing. No exception rule is needed for them.

**IPv6.** HotSpot sign-in covers IPv4 only, and per-device IPv6 authorization isn't built yet. Until it is, and its Hop Limit rule passes this plan's IPv6 tests, IPv6 forwarding stays blocked on the HotSpot interface (the rollout safeguard in #335). The preview refuses to apply if the HotSpot interface has an IPv6 address, so the block can't take IPv6 away from anyone who uses it today. IPv6 neighbour discovery and the router's own services are not forwarded traffic and keep working.

**Queues (#326).** The `ndahi: no fasttrack for hotspot` rules from `router-command-queue.md` already keep all HotSpot traffic off FastTrack. If they are present, the two `sharing-established` rules change nothing; they make the TTL rule independent of them. The TTL rule runs first in the mangle `forward` chain, so a queue's mark rule with `passthrough=no` can't skip it. Traffic that skips FastTrack uses more router CPU: watch `/system resource print` during test 2.

## Before you start

- Router: the test HotSpot (later the RB5009, in a quiet window). Write down the RouterOS version and board.
- Admin → Network setup: the saved router connection works, and **device approval is on** (#334). No provisioning job is waiting for confirmation.
- `NETWORK_PROVISIONING_ENABLED=true` on the API of the test environment.
- Catalogue switch on **in the test environment only** (owner: `POST /api/admin/catalogue/mode {"mode":"unlimited"}`).
- **Phone A**: a Personal Unlimited bundle (for example 24 hours · 1 device), registered on NDAHI Wi-Fi.
- **Phone B**: any phone that can join Phone A's hotspot. **Mobile data off on every phone** throughout.
- A **test WISP router** enrolled on a Personal Unlimited bundle, with a laptop behind it. For the IPv6 tests, use a router that actually routes IPv6 to its downstream clients.
- A **legacy bundle** (for example Weekly or Connect Family) on another account, with a phone online that shares its connection by hotspot.
- A laptop with WinBox or SSH to read the rules.

## Apply the rules

1. Signed in to Admin as the owner, open the browser console on the Admin page and preview:

   ```js
   const api = window.NDAHI_CONFIG.apiUrl;
   const csrf = (await (await fetch(`${api}/api/admin/dashboard`, { credentials: "include" })).json()).csrfToken;
   const post = (action, body) => fetch(`${api}/api/admin/network/setup/${action}`, { method: "POST", credentials: "include",
     headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify(body) }).then((r) => r.json());
   const { job } = await post("preview", { kind: "router", plan: "sharing" });
   job.plan.conflicts; job.plan.operations;
   ```
2. Check the preview: **no conflicts**, and five `create` operations on the interface you expect (`vlan20-hotspot` on the RB5009). A conflict about IPv6 on the HotSpot interface means stop and raise it on #335.
3. Apply within 15 minutes: `await post("apply", { jobId: job.id, reviewed: true });`
4. Admin → Network setup → **Provisioning history** shows the job *awaiting confirmation*. The router keeps an encrypted backup and rolls everything back after about 10 minutes unless you keep the changes.
5. Within the deadline, quickly check: Phone A browses, and the legacy phone browses. Then tick the box and **Keep changes**. Run the full tests below after keeping.
   - If anything is wrong before keeping: **Roll back**.

On the router, `/ip firewall filter print where comment~"ndahi:sharing-"` lists both accept rules **above** the `fasttrack-connection` rule, and `/ip firewall mangle print where comment~"ndahi:sharing-"` lists the TTL rule first in `forward`.

## Tests

Test IPv4 and IPv6 separately, with mobile data off.

| # | Test | Steps | Expected |
|---|---|---|---|
| 1 | **Registered phone browses** | On Phone A, open several sites and run a speed test. | Works as before. `/ip firewall mangle print stats where comment="ndahi:sharing-ttl"` counts packets. |
| 2 | **Hotspot sharing restricted (IPv4)** | Turn on Phone A's hotspot. Join Phone B to it and try to browse. | Phone B can't load pages through ordinary forwarding. Phone A still browses. |
| 3 | **WISP router on Personal Unlimited (IPv4)** | Connect the test WISP router as the Personal Unlimited device, and the laptop behind it. | The router itself can reach the internet; the laptop can't browse through it. |
| 4 | **IPv6 blocked** | On the laptop behind the test WISP router, open `https://ipv6.google.com` or run `ping -6 2001:4860:4860::8888`. Repeat on Phone A. | No IPv6 internet for any HotSpot client. `/ipv6 firewall filter print stats where comment~"ndahi:sharing-ipv6"` counts any attempts. |
| 5 | **Unauthenticated or expired client** | Connect a phone with no bundle, and one whose test bundle has expired. | Neither reaches the internet over IPv4 or IPv6. |
| 6 | **Replacement device inherits the rule** | Replace Phone A with Phone C (#334 test 6). Repeat test 2 with Phone C sharing. | Phone C browses; a phone behind Phone C's hotspot can't. `/ip firewall address-list print where list=ndahi-personal` shows Phone C's address, not Phone A's. |
| 7 | **Legacy session still shares** | On the legacy bundle, turn on its phone's hotspot and join another phone to it. | The phone behind it browses, exactly as before the rules. Its address is **not** in `ndahi-personal`. |
| 8 | **Home WISP still shares** | After #336: an authorized Home WISP router with a laptop behind it. | The laptop browses on the protocols enabled for its plan. |
| 9 | **Idempotent** | Preview again: `await post("preview", { kind: "router", plan: "sharing" })`. | No operations: "Configuration already matches" if applied. |
| 10 | **Rollback** | On the test HotSpot only: apply on a router without the rules, wait past the deadline without keeping. | After about 10 minutes the five rules are gone and the job shows *recovery required* or *rolled back*; legacy and Personal phones browse as before. |

## IPv6 for Personal Unlimited (#443)

Off until `ROUTER_IPV6_PERSONAL=on` on the API and the IPv6 preview below is applied and kept. Run these tests **after** the IPv4 tests above pass, on the test HotSpot first, then on the RB5009.

**What it adds.** HotSpot sign-in covers IPv4 only, so IPv6 is authorized per registered device instead:
- **Who:** a Personal Unlimited device whose slot is approved on the current router (#334), while its bundle is active.
- **How a device gets listed:** the API keeps one rule per device in the `/ipv6 firewall mangle` chain `ndahi-v6-devices` (`src-mac-address=<MAC> action=add-src-to-address-list address-list=ndahi-v6-personal`, comment `ndahi:v6:<voucher>:<MAC>`). Every packet from the device lists its current address before the filter sees it, so privacy addresses and reconnects leave no gap. Nothing but that MAC can list an address.
- **Filter:** `sharing-ipv6-personal-out` and `-in` accept traffic from listed addresses and replies to them, above the `sharing-ipv6-in/out` drops. Those drops stay last for everyone else, legacy bundles included.
- **Hop Limit:** `sharing-hop-limit` (first in the IPv6 mangle `forward` chain) sets Hop Limit 1 on forwarded replies toward `ndahi-v6-personal`, the IPv6 twin of the TTL rule.
- **Home WISP routers** (#336): listed on `ndahi-v6-home`, accepted the same way and never Hop Limited.
- **Removal:** when a device or bundle loses IPv6, the API removes its rule and empties both lists; every other device re-lists itself with its next packet. At expiry the voucher's own router scheduler removes its rules too, after the IPv4 cut-off, so it happens even if the API can't reach the router.
- **Timing:** the API syncs the device rules after each usage read (every minute), so a newly approved device gets IPv6 within about a minute.

**Before you start.**
- **The site needs IPv6 upstream.** Today it has none: Starlink isn't bypassed (double NAT), and guest traffic leaves through the WireGuard VM. Without IPv6 egress there, these rules change nothing visible. The preview warns when the HotSpot interface has no IPv6 address.
- **On the router:** give the HotSpot interface a prefix (for example from a delegated pool) with router advertisements on. Check with `/ipv6 address print where interface=vlan20-hotspot` and `/ipv6 nd print`.
- **On the API:** set `ROUTER_IPV6_PERSONAL=on` (Render → `ndahi-api` → Environment; the deploy check accepts only `on` or `off`). The API user's group needs write access to `/ipv6/firewall`.

**Apply.** In the Admin console, as in "Apply the rules" above:

```js
const { job } = await post("preview", { kind: "router", plan: "sharing", ipv6: true });
job.plan.conflicts; job.plan.operations;
```

Expect no conflicts and these operations (fewer if some already exist):
- four IPv6 `accept` rules, placed above `sharing-ipv6-in/out`;
- the `prerouting` jump to `ndahi-v6-devices`;
- the Hop Limit rule.

Apply, check quickly, then keep, as before.

| # | Test | Steps | Expected |
|---|---|---|---|
| 6.1 | **Registered phone uses IPv6** | On Phone A, open `https://ipv6.google.com` and `https://test-ipv6.com`. | IPv6 works. `/ipv6 firewall address-list print where list=ndahi-v6-personal` shows Phone A's addresses; `/ipv6 firewall mangle print stats where comment="ndahi:sharing-hop-limit"` counts packets. |
| 6.2 | **Hotspot sharing restricted (IPv6)** | Turn on Phone A's hotspot; join Phone B; try IPv6 sites on Phone B. | Phone B gets no IPv6 internet through ordinary forwarding. Phone A still does. |
| 6.3 | **WISP router on Personal Unlimited (IPv6)** | The test WISP router (routing IPv6 downstream) as the Personal device, laptop behind it. | The router reaches IPv6; the laptop doesn't through it. |
| 6.4 | **Privacy address and reconnect** | On Phone A, toggle Wi-Fi off and on, then keep using IPv6 sites for 10 minutes. | No break: each new address appears on `ndahi-v6-personal` with its first packet. |
| 6.5 | **Expiry and replacement** | Let a 1-hour test bundle expire; separately replace Phone A with Phone C. | The expired phone loses IPv6 at expiry (`/ipv6 firewall mangle print where chain=ndahi-v6-devices` no longer lists it). After replacement Phone C has IPv6 and Phone A doesn't. |
| 6.6 | **Legacy and unregistered** | The legacy phone, a phone with no bundle, and an unapproved second device on Phone A's account. | None gets IPv6 internet. |
| 6.7 | **Home WISP keeps IPv6** | After #336: the Home WISP router with a laptop behind it. | The laptop uses IPv6; the router's addresses are on `ndahi-v6-home`. |

To turn IPv6 off again: set `ROUTER_IPV6_PERSONAL=off`, deploy, and on the router:

```
/ipv6 firewall filter remove [find where comment~"^ndahi:sharing-ipv6-(personal|home)-"]
/ipv6 firewall mangle remove [find where comment~"^ndahi:(sharing-ipv6-devices|sharing-hop-limit|v6:)"]
/ipv6 firewall address-list remove [find where list~"^ndahi-v6-"]
```

The `sharing-ipv6-in/out` drops stay, so the HotSpot is IPv4-only again.

## Turn the rules off after keeping them

Keeping removes the automatic rollback. To remove the rules later, on the router:

```
/ip firewall mangle remove [find where comment="ndahi:sharing-ttl"]
/ip firewall filter remove [find where comment~"^ndahi:sharing-"]
/ipv6 firewall filter remove [find where comment~"^ndahi:sharing-"]
```

Personal Unlimited phones then share like any other session. The `-personal-` HotSpot profiles stay; their address list is harmless without the rules.

## Record the results

| # | Date | Router (test HotSpot / RB5009) | RouterOS version | IPv4 pass / fail | IPv6 pass / fail | Notes |
|---|---|---|---|---|---|---|
| 1 | | | | | n/a | |
| 2 | | | | | n/a | |
| 3 | | | | | n/a | |
| 4 | | | | n/a | | |
| 5 | | | | | | |
| 6 | | | | | | |
| 7 | | | | | | |
| 8 | | | | | | |
| 9 | | | | | | |
| 10 | | | | | | |
| 6.1–6.7 | | | | n/a | | |

Also note the router's CPU load during test 2, and anything that differed from this plan.
