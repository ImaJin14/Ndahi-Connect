# The site's internet links (#119)

A site can have two internet links: a main one (for example Starlink) and a backup (for example a 4G router). The RouterOS router moves the hotspot's traffic to the backup when the main link stops answering, and back when it returns. NDAHI doesn't do the switching. It reads which link is in use once a minute and tells staff and customers.

## What NDAHI reads

All read-only, from the saved live router (Admin → Network setup), with the same check that fills Connections:

- `GET /rest/ip/route?dst-address=0.0.0.0/0`: the default routes. One link per route in the main table. The lowest `distance` is the **main link**; the next is the **backup**. The route with `active=true` is the link **in use**.
- `GET /rest/ip/address` and `GET /rest/interface`: the port a standing-by route leaves by (the port whose network holds its gateway), and each port's comment.
- `POST /rest/ping`: three pings to `1.1.1.1` through the link in use; two pings to the gateway of a link standing by.
- `POST /rest/interface/monitor-traffic` (`once`): the traffic now on the port in use. No speed test.

Nothing is written to the router.

## What a link is called

The route's comment if it has one, else the port's comment, else the port's name. To see "Starlink" and "MTN 4G" in Admin, put those words in the comments on the router.

## What each state means

| State | When |
| --- | --- |
| **In use** | its default route is active and `1.1.1.1` answers through it |
| **Ready** | not in use, and its gateway answers |
| **Down** | the router passed it over for a link behind it, or it doesn't answer |

The site is **on the main link**, **on the backup** (a link other than the main one is in use), or has **no internet** (no link in use reaches `1.1.1.1`).

## What changes when the link changes

- **Audit log:** one entry per change, `network.uplink_switched`, by "system": "Internet moved to the MTN 4G backup", "Internet back on Starlink", "No internet: every link is down".
- **Admin → Home:** "Internet on Starlink", or "Internet on the MTN 4G backup since 14:20" with a red **Needs attention** line while the main link is down.
- **Admin → Connections:** the Internet panel, one box per link.
- **Customers' Home:** "Slower than usual" while the backup is in use and no outage notice is live. It goes by itself when the main link is back. No time is added to bundles for it.
- **Both links down:** nothing is posted for customers by itself. Connections links to **Outages**, where staff post the notice and give lost time back.

The state is kept between restarts (`networkUplink`), so "since 14:20" survives a deploy. The first reading after NDAHI starts is never counted as a switch.

## What the router must do itself

NDAHI only reports. The failover is the router's own configuration, for example:

- two default routes, the main with `distance=1` and the backup with `distance=2`;
- a check on the main route so RouterOS marks it inactive when the internet behind it stops answering. `check-gateway=ping` on a route whose gateway is the Starlink router only notices the Starlink router going away, not the dish losing its link. A recursive route through a public address, or a Netwatch entry that disables the route, notices both.

If the main route stays active while the internet behind it is gone, NDAHI shows **No internet** (the link in use doesn't answer), not "on the backup": the router hasn't switched.

## On-site checks (owner)

Not checked on the RB5009: the site had one link when this was built. With both links installed:

1. **Names.** Connections shows two boxes with the names and ports expected, the main link first.
2. **Normal.** The main link reads **In use** with a ping and traffic; the backup reads **Ready** with a ping. Home says "Internet on <main>".
3. **Main link fails.** Unplug the main link's cable from the router (or power off the dish). Within two minutes:
   - Connections says "On the <backup> backup since HH:MM", the main link is **Down**, the backup **In use**;
   - Home shows the line and the red Needs attention row;
   - the audit log has "Internet moved to the <backup> backup";
   - a customer's Home shows **Slower than usual**, and they can still browse.
4. **The dish loses its link but the Starlink router stays on.** Leave the cable in and cover or stow the dish. The same four things happen as in step 3. If Connections says **No internet** instead, the router's check only watches the gateway: change it as described above.
5. **Main link returns.** Within two minutes everything goes back, the audit log has "Internet back on <main>", the backup's box says "Last used <day>, HH:MM–HH:MM", and the customer's notice is gone.
6. **Both fail.** With the main link off, switch off the backup too. Connections says "No internet since HH:MM" and links to Outages.
7. **Test both links** on Connections reads the links again within about ten seconds.

Record what each step showed on #628 (the router checks issue) or on #119.

## If it shows nothing

No Internet panel means no reading yet: there is no saved live router, the router doesn't answer (the MikroTik card says so), or the API has just started (the first check runs within a minute).
