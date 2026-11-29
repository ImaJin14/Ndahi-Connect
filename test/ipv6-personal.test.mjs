// IPv6 for Personal Unlimited (#443). Pure logic only: the plan the owner
// applies, which devices may use IPv6, the device rules the router queue keeps
// in step, and the expiry guard. The router behaviour (dual-stack access, Hop
// Limit 1, no gap on SLAAC privacy addresses) is proved on site with
// docs/operations/unlimited-sharing-rules-test-plan.md, not simulated here.
import test from "node:test";
import assert from "node:assert/strict";
import { sharingRulesPlan } from "../lib/sharing-rules.mjs";
import { desiredIpv6Devices, V6_CHAIN, V6_PERSONAL_LIST, V6_HOME_LIST } from "../lib/ipv6-personal.mjs";
import { RouterHotspot } from "../lib/router-hotspot.mjs";
import { routerVoucherPayload } from "../lib/routeros.mjs";
import { createRouterCommandProcessor, enqueueRouterCommand } from "../lib/router-queue.mjs";
import { createNetworkSetup } from "../lib/network-setup.mjs";
import { environmentDrift, blueprintServices } from "../lib/environment-drift.mjs";
import { readFile } from "node:fs/promises";
import { createStore } from "../server.mjs";

const now = new Date("2030-03-01T12:00:00Z"), later = new Date(+now + 864e5).toISOString(), revision = "r1";
function discovery({ v6Address = true, drops = false } = {}) {
  return {
    model: "RB5009UPr+S+", version: "7.24.5 (stable)", identity: "ndahi-site", interfaces: [], guards: [],
    tables: {
      "ip/hotspot": [{ ".id": "*1", name: "ndahi-hotspot", interface: "vlan20-hotspot", disabled: "false" }],
      "ip/firewall/filter": [{ ".id": "*C", chain: "forward", action: "fasttrack-connection", "connection-state": "established,related" }],
      "ip/firewall/mangle": [],
      "ipv6/address": v6Address ? [{ ".id": "*6", address: "2001:db8:20::1/64", interface: "vlan20-hotspot", disabled: "false" }] : [],
      "ipv6/firewall/filter": [
        ...(drops ? [{ ".id": "*D1", chain: "forward", action: "drop", "in-interface": "vlan20-hotspot", comment: "ndahi:sharing-ipv6-in" },
          { ".id": "*D2", chain: "forward", action: "drop", "out-interface": "vlan20-hotspot", comment: "ndahi:sharing-ipv6-out" }] : []),
        { ".id": "*62", chain: "forward", action: "accept", "connection-state": "established,related,untracked" },
      ],
      "ipv6/firewall/mangle": [{ ".id": "*M1", chain: "prerouting", action: "mark-packet", "new-packet-mark": "other" }],
    },
  };
}
const comments = (plan, path) => plan.operations.filter((op) => op.path === path).map((op) => op.values.comment);

test("with IPv6 on, listed devices are accepted above the drops, Personal replies get Hop Limit 1", () => {
  const plan = sharingRulesPlan(discovery(), { ipv6: true });
  assert.deepEqual(plan.conflicts, []);
  assert.equal(plan.config.ipv6, true);
  assert.deepEqual(comments(plan, "ipv6/firewall/filter"), ["ndahi:sharing-ipv6-personal-out", "ndahi:sharing-ipv6-personal-in",
    "ndahi:sharing-ipv6-home-out", "ndahi:sharing-ipv6-home-in", "ndahi:sharing-ipv6-in", "ndahi:sharing-ipv6-out"]);
  const op = (comment) => plan.operations.find((o) => o.values.comment === comment);
  assert.deepEqual(op("ndahi:sharing-ipv6-personal-in").values, { chain: "forward", action: "accept", "connection-state": "established,related",
    "out-interface": "vlan20-hotspot", "dst-address-list": V6_PERSONAL_LIST, comment: "ndahi:sharing-ipv6-personal-in" });
  assert.deepEqual(op("ndahi:sharing-hop-limit").values, { chain: "forward", action: "change-hop-limit", "new-hop-limit": "set:1",
    "in-interface": "!vlan20-hotspot", "out-interface": "vlan20-hotspot", "dst-address-list": V6_PERSONAL_LIST, comment: "ndahi:sharing-hop-limit" });
  // Home WISP routers: accepted, never Hop Limited.
  assert.ok(!plan.operations.some((o) => o.values["dst-address-list"] === V6_HOME_LIST && o.values.action === "change-hop-limit"));
  assert.deepEqual(op("ndahi:sharing-ipv6-devices").values, { chain: "prerouting", action: "jump", "jump-target": V6_CHAIN,
    "in-interface": "vlan20-hotspot", comment: "ndahi:sharing-ipv6-devices" });
  assert.equal(op("ndahi:sharing-ipv6-devices").placeBefore, "*M1", "first in prerouting");
  // A HotSpot IPv6 address is expected now, not refused; without one, a warning.
  assert.ok(sharingRulesPlan(discovery({ v6Address: false }), { ipv6: true }).warnings.some((w) => /no IPv6 address/.test(w)));
  // Without IPv6 the #335 plan is unchanged: refused while the HotSpot has IPv6.
  assert.ok(sharingRulesPlan(discovery()).conflicts.some((c) => /has IPv6 address/.test(c)));
  assert.ok(!sharingRulesPlan(discovery({ v6Address: false })).operations.some((o) => /personal|home|hop-limit|devices/.test(o.values.comment)));
});

test("on a router that already has the #335 drops, the accepts go above them", () => {
  const plan = sharingRulesPlan(discovery({ drops: true }), { ipv6: true });
  assert.deepEqual(plan.conflicts, []);
  for (const comment of ["ndahi:sharing-ipv6-personal-out", "ndahi:sharing-ipv6-home-in"]) {
    assert.equal(plan.operations.find((o) => o.values.comment === comment).placeBefore, "*D1", comment);
  }
  assert.ok(!plan.operations.some((o) => ["ndahi:sharing-ipv6-in", "ndahi:sharing-ipv6-out"].includes(o.values.comment)), "drops already in place");
  // An accept left below a drop is a conflict (moving rules isn't automated).
  const d = discovery({ drops: true });
  d.tables["ipv6/firewall/filter"].push({ ".id": "*X", chain: "forward", action: "accept", "in-interface": "vlan20-hotspot", "src-address-list": V6_PERSONAL_LIST, comment: "ndahi:sharing-ipv6-personal-out" });
  assert.ok(sharingRulesPlan(d, { ipv6: true }).conflicts.some((c) => /sharing-ipv6-personal-out is below/.test(c)));
});

function state() {
  return {
    networkSetup: { connections: { router: { revision } } },
    vouchers: [
      { id: "p1", customerId: "c1", accessType: "personal_unlimited", status: "active", expiresAt: later },
      { id: "old", customerId: "c2", planId: "weekly", status: "active", expiresAt: later },
      { id: "ended", customerId: "c3", accessType: "personal_unlimited", status: "expired", expiresAt: now.toISOString() },
      { id: "h1", customerId: "c4", accessType: "home_wisp_unlimited", status: "active", expiresAt: later },
    ],
    wifiDeviceGrants: [
      { id: "g1", customerId: "c1", mac: "AA:00:00:00:00:01", status: "approved", routerRevision: revision },
      { id: "g2", customerId: "c1", mac: "aa:00:00:00:00:02", status: "approved", routerRevision: revision },
      { id: "g3", customerId: "c1", mac: "AA:00:00:00:00:03", status: "revoked", routerRevision: revision },
      { id: "g4", customerId: "c1", mac: "AA:00:00:00:00:04", status: "approved", routerRevision: "old-router" },
      { id: "g5", customerId: "c2", mac: "AA:00:00:00:00:05", status: "approved", routerRevision: revision },
      { id: "g6", customerId: "c3", mac: "AA:00:00:00:00:06", status: "approved", routerRevision: revision },
    ],
    homeConnections: [{ id: "hc", customerId: "c4", mac: "BB:00:00:00:00:01", status: "linked" }, { id: "hc2", customerId: "c4", mac: "BB:00:00:00:00:02", status: "revoked" }],
  };
}

test("IPv6 goes to approved devices of active Personal bundles and active Home routers, never to legacy bundles", () => {
  assert.deepEqual(desiredIpv6Devices(state(), now), [
    { mac: "AA:00:00:00:00:01", list: V6_PERSONAL_LIST, voucherId: "p1" },
    { mac: "AA:00:00:00:00:02", list: V6_PERSONAL_LIST, voucherId: "p1" },
    { mac: "BB:00:00:00:00:01", list: V6_HOME_LIST, voucherId: "h1" },
  ]);
  // Expiry takes a bundle's devices off.
  const s = state();
  s.vouchers[0].expiresAt = now.toISOString();
  assert.deepEqual(desiredIpv6Devices(s, now).map((r) => r.mac), ["BB:00:00:00:00:01"]);
});

test("the router keeps one rule per device, removing stale ones and emptying the lists when it does", async () => {
  const router = new RouterHotspot({}), calls = [];
  const rows = {
    "ipv6/firewall/mangle": [
      { ".id": "*K", chain: V6_CHAIN, action: "add-src-to-address-list", "src-mac-address": "AA:00:00:00:00:01", "address-list": V6_PERSONAL_LIST, "address-list-timeout": "00:10:00", comment: "ndahi:v6:p1:AA:00:00:00:00:01" },
      { ".id": "*S", chain: V6_CHAIN, action: "add-src-to-address-list", "src-mac-address": "AA:00:00:00:00:09", "address-list": V6_PERSONAL_LIST, "address-list-timeout": "00:10:00", comment: "ndahi:v6:p9:AA:00:00:00:00:09" },
      { ".id": "*O", chain: "prerouting", action: "mark-packet", comment: "someone else's" },
    ],
    "ipv6/firewall/address-list": [{ ".id": "*L1", list: V6_PERSONAL_LIST, address: "2001:db8:20::9" }, { ".id": "*L2", list: "other", address: "2001:db8::1" }],
  };
  router.request = async (path, method = "GET", body) => { calls.push([method, path, body?.comment]); return method === "GET" ? structuredClone(rows[path] || []) : {}; };
  const result = await router.syncIpv6Devices(desiredIpv6Devices(state(), now));
  assert.deepEqual(result, { synchronized: true, devices: 3, added: 2, removed: 1 });
  assert.deepEqual(calls.filter(([m]) => m !== "GET"), [
    ["DELETE", "ipv6/firewall/mangle/*S", undefined],
    ["DELETE", "ipv6/firewall/address-list/*L1", undefined],
    ["PUT", "ipv6/firewall/mangle", "ndahi:v6:p1:AA:00:00:00:00:02"],
    ["PUT", "ipv6/firewall/mangle", "ndahi:v6:h1:BB:00:00:00:00:01"],
  ]);
  await assert.rejects(router.syncIpv6Devices([{ mac: "not-a-mac", list: V6_PERSONAL_LIST, voucherId: "p1" }]), /Invalid IPv6 device list/);
});

test("a Personal voucher's expiry on the router also removes its IPv6 rules, after the IPv4 cut-off", async () => {
  const voucher = { id: "p1", code: "NC-ABCD-2345", planId: "unl-1", expiresAt: later, deviceLimit: 1, quotaBytes: null, usedBytes: 0, status: "active", accessType: "personal_unlimited" };
  assert.equal(routerVoucherPayload(voucher).ipv6, undefined, "off unless the queue marks it");
  const payload = routerVoucherPayload({ ...voucher, ipv6Personal: true });
  assert.equal(payload.ipv6, true);
  const router = new RouterHotspot({}), writes = [];
  router.request = async (path, method = "GET", body) => { if (method !== "GET") writes.push([path, body]); return path === "ip/hotspot/user/profile" ? [] : []; };
  await router.syncPayload(payload).catch(() => {});
  const guard = writes.find(([path]) => path === "system/scheduler")?.[1]["on-event"] || "";
  assert.ok(guard.indexOf("/ip hotspot cookie remove") < guard.indexOf("/ipv6 firewall mangle remove"), guard);
  assert.match(guard, /comment~"\^ndahi:v6:p1:"/);
});

test("the router queue syncs IPv6 when the authorized devices change, only with IPv6 on", async () => {
  const store = createStore({ persistent: false }), clock = () => now;
  await store.transaction((s) => { Object.assign(s, state()); enqueueRouterCommand(s, { action: "sync_usage" }, clock); });
  const synced = [];
  const router = { readUsage: async () => [], syncIpv6Devices: async (rows) => { synced.push(rows); return { synchronized: true }; } };
  await createRouterCommandProcessor({ store, router, now: clock }).run();
  assert.ok(!(await store.snapshot()).routerCommands.some((c) => c.action === "sync_ipv6"), "off: never queued");

  await store.transaction((s) => { enqueueRouterCommand(s, { action: "sync_usage" }, clock); });
  const processor = createRouterCommandProcessor({ store, router, now: clock, ipv6Personal: true });
  await processor.run();
  assert.equal(synced.length, 1);
  assert.deepEqual(synced[0].map((r) => r.mac), ["AA:00:00:00:00:01", "AA:00:00:00:00:02", "BB:00:00:00:00:01"]);
  // The same devices next time: nothing to do.
  await store.transaction((s) => { enqueueRouterCommand(s, { action: "sync_usage" }, clock); });
  await processor.run();
  assert.equal(synced.length, 1);
  // A device revoked: synced again without it.
  await store.transaction((s) => { s.wifiDeviceGrants.find((g) => g.id === "g2").status = "revoked"; enqueueRouterCommand(s, { action: "sync_usage" }, clock); });
  await processor.run();
  assert.deepEqual(synced.at(-1).map((r) => r.mac), ["AA:00:00:00:00:01", "BB:00:00:00:00:01"]);
});

test("Network setup previews IPv6 only with ROUTER_IPV6_PERSONAL=on; the deploy check knows the switch", async () => {
  const store = createStore({ persistent: false });
  const setup = createNetworkSetup({ store, env: { NETWORK_CONFIG_KEY: "ab".repeat(32) }, now: () => now });
  await assert.rejects(setup.handle("preview", { kind: "router", plan: "sharing", ipv6: true }, "owner"), /ROUTER_IPV6_PERSONAL=on/);
  const blueprint = blueprintServices(await readFile(new URL("../render.yaml", import.meta.url), "utf8"));
  assert.deepEqual(blueprint.get("ndahi-api").env.get("ROUTER_IPV6_PERSONAL"), { source: "operator", value: undefined }, "set in Render, never committed on");
  const base = Object.fromEntries([...blueprint.get("ndahi-api").env].map(([k, { source, value }]) => [k, source === "value" ? value : "x"]));
  const errors = (value) => environmentDrift("ndahi-api", blueprint, { ...base, ROUTER_IPV6_PERSONAL: value }).errors.filter((e) => e.startsWith("ROUTER_IPV6_PERSONAL"));
  assert.deepEqual(errors("on"), []);
  assert.deepEqual(errors("yes"), ['ROUTER_IPV6_PERSONAL must be exactly "on" or "off" (unset is off)']);
});
