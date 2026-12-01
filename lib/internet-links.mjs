// The site's internet links (#119): which one carries the hotspot's traffic,
// and each link's state. A site with a main link and a backup (for example
// Starlink and a 4G router) has one default route per link; the router itself
// moves traffic to the backup when the main link stops answering, and back.
// NDAHI only reads: the default routes (which is active, their distances), a
// ping to the internet through the link in use, a ping to a standing-by link's
// gateway, and the traffic on the port in use. Nothing is changed on the
// router. Names and ports are the router's own (a route's or a port's comment).
// Checked by the owner on-site: docs/operations/internet-links.md.
import { routerDuration } from "./service-health.mjs";

const SLOW_PING_MS = 150;
const ip4 = (text) => { const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(text || "")); return m && m.slice(1).every((n) => n <= 255) ? m.slice(1).reduce((sum, n) => sum * 256 + Number(n), 0) : null; };
const inNetwork = (address, cidr) => { const [net, bits] = String(cidr || "").split("/"); const a = ip4(address), n = ip4(net), size = Number(bits); if (a === null || n === null || !(size >= 0 && size <= 32)) return false; const span = 2 ** (32 - size); return Math.floor(a / span) === Math.floor(n / span); };
const PORT = /^[A-Za-z0-9_.-]{1,40}$/, list = (value) => (Array.isArray(value) ? value : []);
const text = (value) => String(value || "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 40);

// RouterOS marks a route in use with active=true (and inactive=false); a reading without either flag is in use when it has a next hop.
const activeRoute = (r) => (r.active !== undefined ? r.active === "true" : r.inactive !== undefined ? r.inactive === "false" : Boolean(r["immediate-gw"]));
// The default routes, as links: lowest distance first (the main link).
export function linksFromRoutes(routes, addresses = [], interfaces = []) {
  const comments = new Map(list(interfaces).map((i) => [i.name, text(i.comment)]));
  const links = [];
  for (const r of list(routes)) {
    if ((r["dst-address"] !== undefined && r["dst-address"] !== "0.0.0.0/0") || r.disabled === "true" || (r["routing-table"] && r["routing-table"] !== "main")) continue;
    const gw = String(r["immediate-gw"] || r.gateway || ""), [address, viaPort] = gw.includes("%") ? gw.split("%") : [gw, ""];
    const gateway = ip4(address) !== null ? address : ip4(r.gateway) !== null ? r.gateway : null;
    // An inactive route has no immediate gateway: its port is the one whose network holds the gateway.
    const port = viaPort || (ip4(address) === null && PORT.test(address) ? address : "") || list(addresses).find((a) => gateway && inNetwork(gateway, a.address))?.interface || "";
    if (!PORT.test(port) || links.some((l) => l.port === port)) continue;
    links.push({ port, gateway, distance: Number(r.distance) || 1, active: activeRoute(r), name: text(r.comment) || comments.get(port) || port });
  }
  return links.sort((a, b) => a.distance - b.distance).map((l, index) => ({ ...l, role: index === 0 ? "main" : "backup" }));
}

async function ping(rest, address, count) {
  const replies = await rest.request("ping", "POST", { address, count: String(count) }, { timeoutMs: 8000 });
  const last = list(replies).at(-1) || {}, loss = Number.parseInt(last["packet-loss"], 10), avg = routerDuration(last["avg-rtt"]);
  return { lossPercent: Number.isFinite(loss) ? loss : null, pingMs: avg === null ? null : Math.round(avg) };
}

// One reading: the links, the internet ping through the one in use and its traffic.
export async function readLinks(rest) {
  const [routes, addresses, interfaces] = await Promise.all([
    rest.request("ip/route?dst-address=0.0.0.0/0", "GET", undefined, { timeoutMs: 5000 }),
    rest.request("ip/address", "GET", undefined, { timeoutMs: 5000 }).catch(() => []),
    rest.request("interface", "GET", undefined, { timeoutMs: 5000 }).catch(() => []),
  ]);
  const links = linksFromRoutes(routes, addresses, interfaces), inUse = links.find((l) => l.active) || null;
  for (const link of links) {
    try {
      // The link in use: the internet through it. A link standing by: its own gateway.
      Object.assign(link, link === inUse ? await ping(rest, "1.1.1.1", 3) : link.gateway ? await ping(rest, link.gateway, 2) : { lossPercent: null, pingMs: null });
    } catch { Object.assign(link, { lossPercent: null, pingMs: null }); }
  }
  if (inUse) {
    try {
      const traffic = await rest.request("interface/monitor-traffic", "POST", { interface: inUse.port, once: "" }, { timeoutMs: 5000 });
      const rx = Number((Array.isArray(traffic) ? traffic[0] : traffic)?.["rx-bits-per-second"]);
      inUse.mbps = Number.isFinite(rx) ? Math.round(rx / 1e5) / 10 : null;
    } catch { inUse.mbps = null; }
  }
  return { links };
}

// What a reading means: each link in use, ready or down, and the site on its
// main link, on the backup, or without internet.
export function linksState(reading) {
  const answered = (l) => l.pingMs !== null && l.lossPercent !== 100;
  const inUse = reading.links.find((l) => l.active && answered(l)) || null;
  const links = reading.links.map((l) => ({ port: l.port, name: l.name, role: l.role, pingMs: l.pingMs, mbps: l === inUse ? l.mbps ?? null : null,
    // A link the router passed over for one behind it, or one that doesn't answer, is down.
    state: l === inUse ? "in_use" : !l.active && inUse && l.distance < inUse.distance ? "down" : l.active || !answered(l) ? "down" : "ready",
    slow: l === inUse && (l.pingMs >= SLOW_PING_MS || (l.lossPercent || 0) > 0) }));
  return { mode: !inUse ? "down" : inUse.role === "main" ? "main" : "backup", inUse: inUse ? inUse.port : null, links };
}

// Keeps what a single reading can't know: since when the site is in this mode,
// since when each link is down and how many checks it missed, and when the
// backup was last used. `previous` is the last value this returned (or the
// saved one after a restart). `switched` says the mode changed with this reading.
export function trackLinks(previous, state, at) {
  const time = new Date(at).toISOString(), before = previous && Array.isArray(previous.links) ? previous : null;
  const switched = Boolean(before && before.mode !== state.mode);
  const links = state.links.map((l) => {
    const old = before?.links.find((x) => x.port === l.port) || {};
    const downSince = l.state === "down" ? old.downSince || time : null;
    // "Last used Fri 20 Nov, 02:10–02:44": the last stretch a link that is now standing by carried traffic.
    const usedFrom = l.state === "in_use" ? old.usedFrom || time : null;
    const lastUsed = l.state !== "in_use" && old.usedFrom ? { from: old.usedFrom, to: time } : old.lastUsed || null;
    return { ...l, checkedAt: time, downSince, missed: l.state === "down" ? (old.state === "down" ? (old.missed || 0) + 1 : 1) : 0, usedFrom, lastUsed };
  });
  return { mode: state.mode, since: !before || switched ? time : before.since || time, inUse: state.inUse, links, checkedAt: time, switched, from: switched ? before.mode : null };
}

// The part kept between restarts (one small settings document, written on a switch).
export const savedLinks = (tracked) => ({ mode: tracked.mode, since: tracked.since, inUse: tracked.inUse,
  links: tracked.links.map(({ port, name, role, state, downSince, missed, usedFrom, lastUsed }) => ({ port, name, role, state, downSince, missed, usedFrom, lastUsed })) });
