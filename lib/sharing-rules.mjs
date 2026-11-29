// Sharing rules for Personal Unlimited bundles (#335; spec §4; decisions.md →
// "Unlimited catalogue and device locking" and "Current customers keep their
// terms until their bundle ends").
//
// - IPv4: forwarded replies leaving the router toward a Personal Unlimited
//   session get TTL 1, so a phone hotspot or a router behind it can't forward
//   them on. The rule keys on the ndahi-personal address list, which only the
//   Personal Unlimited HotSpot user profiles fill (router-hotspot.mjs), so it
//   follows the access type, never a list of bundle ids, and never matches a
//   legacy session or a Home WISP router.
// - FastTracked packets skip mangle, so established Personal traffic is
//   accepted just before the first FastTrack rule, which keeps it on the slow
//   path where the TTL rule runs. Every other connection keeps FastTrack.
// - IPv6: HotSpot sign-in covers IPv4 only, so IPv6 forwarding stays blocked on
//   the HotSpot interface, and the preview refuses if that interface has an
//   IPv6 address, so the block can't take IPv6 away from anyone using it today.
//   With `ipv6: true` (#443, ROUTER_IPV6_PERSONAL=on) the plan adds per-device
//   IPv6 authorization and Hop Limit 1 above those drops (lib/ipv6-personal.mjs).
//
// The plan is applied by Network setup (network-setup.mjs): preview, then an
// encrypted backup, an on-router rollback watchdog, the changes, a read-back
// check, and the owner's confirmation. It is idempotent: a second preview of
// an applied router has no operations.
//
// TTL and Hop Limit restrict ordinary forwarding; they do not guarantee that
// all proxying or packet rewriting is blocked. Customer copy says "restricts
// sharing", never "prevents".
import { createHash } from "node:crypto";
import { V6_CHAIN, V6_PERSONAL_LIST, V6_HOME_LIST } from "./ipv6-personal.mjs";

export const PERSONAL_LIST = "ndahi-personal";
// Read by discovery when the router allows it; a missing table refuses the plan.
export const sharingTables = ["ip/firewall/mangle", "ipv6/address", "ipv6/firewall/filter", "ipv6/firewall/mangle"];

const yes = (value) => [true, "true", "yes"].includes(value);
const digest = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const flag = (value) => ({ true: "yes", false: "no" })[value] ?? value;
const same = (current, desired) => Object.entries(desired).every(([k, v]) => flag(String(current[k] ?? "")) === flag(v));

// `ipv6: true` (#443) adds IPv6 for Personal Unlimited: HotSpot IPv6 is
// accepted only from and to addresses its registered devices list themselves
// on (lib/ipv6-personal.mjs), forwarded replies toward Personal devices get
// Hop Limit 1, and the drops below stay last for everything else.
export function sharingRulesPlan(discovery, { ignoreGuard, ipv6 = false } = {}) {
  const t = discovery.tables || {}, operations = [], conflicts = [];
  const warnings = [
    "TTL restricts ordinary forwarding by Personal Unlimited devices. It does not guarantee that all proxying or packet rewriting is blocked.",
    "Only sessions on Personal Unlimited bundles are matched. Legacy bundles and Home WISP routers keep sharing as before.",
    "Established Personal Unlimited traffic skips FastTrack so the TTL rule applies. If FastTrack rules change later, preview these rules again.",
    ipv6 ? "IPv6 is accepted only for registered Personal Unlimited devices (with Hop Limit 1) and Home WISP routers (without). Legacy bundles stay IPv4 only."
      : "IPv6 forwarding stays blocked on the HotSpot until IPv6 authorization and its Hop Limit rule are built and tested.",
    "Changes roll back after roughly 10 minutes unless confirmed after the on-site tests.",
  ];
  const result = (config = {}) => ({ kind: "sharing", config, operations, conflicts: [...new Set(conflicts)], warnings,
    fingerprint: digest({ kind: "sharing", operations, identity: discovery.identity, model: discovery.model, version: discovery.version, config }) });
  for (const guard of discovery.guards || []) if (![`ndahi-rollback-${ignoreGuard}`, `ndahi-rollback-${ignoreGuard}-boot`].includes(guard)) conflicts.push(`Unresolved rollback watchdog ${guard}; recover the previous job first.`);
  const servers = (t["ip/hotspot"] || []).filter((row) => row.name === "ndahi-hotspot" && !yes(row.disabled));
  if (servers.length !== 1 || !servers[0].interface) { conflicts.push("An enabled ndahi-hotspot server is required."); return result(); }
  const hotspot = servers[0].interface, config = { hotspotInterface: hotspot, ...(ipv6 ? { ipv6: true } : {}) };
  // The IPv6 mangle table is needed only for IPv6 (#443).
  for (const path of ["ip/firewall/filter", ...sharingTables.filter((p) => ipv6 || p !== "ipv6/firewall/mangle")]) if (!Array.isArray(t[path])) conflicts.push(`Couldn't read ${path} on the router. Give the API user read access and preview again.`);
  if (conflicts.length) return result(config);

  const v6 = t["ipv6/address"].filter((row) => row.interface === hotspot && !yes(row.disabled) && !/^fe80:/i.test(row.address || ""));
  if (!ipv6) for (const row of v6) conflicts.push(`The HotSpot interface ${hotspot} has IPv6 address ${row.address}. HotSpot sign-in covers IPv4 only, so IPv6 there would bypass bundles, device slots and these rules. Review it locally before applying: IPv6 stays off on the HotSpot until IPv6 authorization is built and tested.`);
  else if (!v6.length) warnings.push(`The HotSpot interface ${hotspot} has no IPv6 address, so no device gets IPv6 yet. Give it a prefix (and the site IPv6 upstream) before testing.`);

  // One managed rule, found by its comment. `before` lists the rules it must
  // precede (only static rules can be placed before); a rule that already
  // exists in the wrong place is a conflict, because moving rules isn't automated.
  // `managed` names NDAHI rules it must also precede (the IPv6 drops, #443).
  function add(path, key, values, before = [], managed = []) {
    const comment = `ndahi:${key}`, rows = t[path], existing = rows.filter((row) => row.comment === comment);
    if (existing.length > 1) { conflicts.push(`Duplicate managed rule ${comment}.`); return; }
    const desired = { ...values, comment }, current = existing[0];
    const anchors = before.filter((row) => (!String(row.comment || "").startsWith("ndahi:sharing-") || managed.includes(row.comment)) && !yes(row.dynamic));
    if (current) {
      const at = rows.indexOf(current);
      if (anchors.some((row) => rows.indexOf(row) < at)) { conflicts.push(`Managed rule ${comment} is below a rule it must precede. Remove it locally and preview again.`); return; }
      if (same(current, desired)) return;
      operations.push({ path, action: "update", id: current[".id"], before: Object.fromEntries(Object.keys(desired).map((k) => [k, String(current[k] ?? "")])), values: desired });
      return;
    }
    const first = anchors.map((row) => rows.indexOf(row)).sort((a, b) => a - b)[0];
    operations.push({ path, action: "create", values: desired, ...(first === undefined ? {} : { placeBefore: rows[first][".id"] }) });
  }
  const fasttrack = t["ip/firewall/filter"].filter((row) => row.chain === "forward" && row.action === "fasttrack-connection");
  add("ip/firewall/filter", "sharing-established-in", { chain: "forward", action: "accept", "connection-state": "established,related", "out-interface": hotspot, "dst-address-list": PERSONAL_LIST }, fasttrack);
  add("ip/firewall/filter", "sharing-established-out", { chain: "forward", action: "accept", "connection-state": "established,related", "in-interface": hotspot, "src-address-list": PERSONAL_LIST }, fasttrack);
  // First in the forward chain, so a later mark rule with passthrough off
  // (queues, #326) can't skip it. passthrough stays on (the default).
  add("ip/firewall/mangle", "sharing-ttl", { chain: "forward", action: "change-ttl", "new-ttl": "set:1", "in-interface": `!${hotspot}`, "out-interface": hotspot, "dst-address-list": PERSONAL_LIST },
    t["ip/firewall/mangle"].filter((row) => row.chain === "forward"));
  const v6forward = t["ipv6/firewall/filter"].filter((row) => row.chain === "forward");
  if (ipv6) {
    // Above the drops: traffic from a listed address, and replies to one.
    const drops = ["ndahi:sharing-ipv6-in", "ndahi:sharing-ipv6-out"];
    for (const [name, list] of [["personal", V6_PERSONAL_LIST], ["home", V6_HOME_LIST]]) {
      add("ipv6/firewall/filter", `sharing-ipv6-${name}-out`, { chain: "forward", action: "accept", "in-interface": hotspot, "src-address-list": list }, v6forward, drops);
      add("ipv6/firewall/filter", `sharing-ipv6-${name}-in`, { chain: "forward", action: "accept", "connection-state": "established,related", "out-interface": hotspot, "dst-address-list": list }, v6forward, drops);
    }
    // Every packet from the HotSpot first meets the per-device rules that list it.
    add("ipv6/firewall/mangle", "sharing-ipv6-devices", { chain: "prerouting", action: "jump", "jump-target": V6_CHAIN, "in-interface": hotspot },
      t["ipv6/firewall/mangle"].filter((row) => row.chain === "prerouting"));
    // Hop Limit 1 on forwarded replies toward a Personal device, first in forward (like the TTL rule).
    add("ipv6/firewall/mangle", "sharing-hop-limit", { chain: "forward", action: "change-hop-limit", "new-hop-limit": "set:1", "in-interface": `!${hotspot}`,
      "out-interface": hotspot, "dst-address-list": V6_PERSONAL_LIST }, t["ipv6/firewall/mangle"].filter((row) => row.chain === "forward"));
  }
  add("ipv6/firewall/filter", "sharing-ipv6-in", { chain: "forward", action: "drop", "in-interface": hotspot }, v6forward);
  add("ipv6/firewall/filter", "sharing-ipv6-out", { chain: "forward", action: "drop", "out-interface": hotspot }, v6forward);
  return result(config);
}
