// IPv6 for Personal Unlimited (#443, follow-up to #335). HotSpot sign-in
// covers IPv4 only, so IPv6 is authorized per registered device instead:
//
// - The owner applies the static rules once through Network setup (the sharing
//   plan with `ipv6: true`, lib/sharing-rules.mjs): HotSpot IPv6 is accepted
//   only from and to addresses on the ndahi-v6-personal or ndahi-v6-home lists,
//   forwarded replies toward ndahi-v6-personal get Hop Limit 1 (the IPv6 twin
//   of #335's TTL rule), and everything else on the HotSpot stays dropped.
// - The server keeps one rule per authorized device in the mangle chain
//   ndahi-v6-devices: `src-mac-address=<MAC> add-src-to-address-list`. Every
//   packet from that device puts its current address on the list before the
//   filter sees it, so SLAAC privacy addresses and reconnects never leave a
//   gap, and nothing but the device's own MAC can get an address listed.
// - A device is authorized while its customer has an active Personal Unlimited
//   bundle and the device's slot (an approved grant, #334) is on the current
//   router. A Home WISP router (#336) is listed on ndahi-v6-home, without Hop
//   Limit, while its subscription is active. Legacy bundles are never listed.
// - Removing a device's rule also empties the lists: every authorized device
//   re-lists itself with its next packet, the removed one can't. At expiry the
//   voucher's own router scheduler removes its rules too (router-hotspot.mjs),
//   so the backend being unreachable leaves no window.
//
// Off unless ROUTER_IPV6_PERSONAL=on; the owner turns it on after the on-site
// tests in docs/operations/unlimited-sharing-rules-test-plan.md.
import { routerRevision } from "./device-identities.mjs";

export const V6_CHAIN = "ndahi-v6-devices";
export const V6_PERSONAL_LIST = "ndahi-v6-personal";
export const V6_HOME_LIST = "ndahi-v6-home";
// How long an address stays listed after the device's last packet.
export const V6_LIST_TIMEOUT = "00:10:00";
const MAC = /^(?:[0-9A-F]{2}:){5}[0-9A-F]{2}$/;

export const ipv6Enabled = (env = {}) => env.ROUTER_IPV6_PERSONAL === "on";
const active = (v, now) => v?.status === "active" && Date.parse(v.expiresAt) > +now;

// The devices that may use IPv6 now, one row each, sorted for a stable key.
export function desiredIpv6Devices(s, now) {
  const rows = new Map(), revision = routerRevision(s);
  const personal = new Map((s.vouchers || []).filter((v) => v.accessType === "personal_unlimited" && v.accessMode !== "home" && active(v, now))
    .map((v) => [v.customerId, v]));
  for (const g of s.wifiDeviceGrants || []) {
    const v = personal.get(g.customerId), mac = String(g.mac || "").toUpperCase();
    if (!v || g.status !== "approved" || g.routerRevision !== revision || !MAC.test(mac)) continue;
    rows.set(mac, { mac, list: V6_PERSONAL_LIST, voucherId: v.id });
  }
  const home = new Map((s.vouchers || []).filter((v) => v.accessType === "home_wisp_unlimited" && active(v, now)).map((v) => [v.customerId, v]));
  for (const link of s.homeConnections || []) {
    const v = home.get(link.customerId), mac = String(link.mac || "").toUpperCase();
    // A registered upstream MAC on Personal too would be one device on two
    // lists; Personal (with Hop Limit) wins.
    if (!v || link.status !== "linked" || !MAC.test(mac) || rows.has(mac)) continue;
    rows.set(mac, { mac, list: V6_HOME_LIST, voucherId: v.id });
  }
  return [...rows.values()].sort((a, b) => (a.mac < b.mac ? -1 : 1));
}

export const deviceComment = ({ voucherId, mac }) => `ndahi:v6:${voucherId}:${mac}`;
// The device rule NDAHI wants for one row.
export const deviceRule = (row) => ({ chain: V6_CHAIN, action: "add-src-to-address-list", "src-mac-address": row.mac,
  "address-list": row.list, "address-list-timeout": V6_LIST_TIMEOUT, comment: deviceComment(row) });
