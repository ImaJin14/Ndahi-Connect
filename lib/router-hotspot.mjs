import { IPV4 } from "./bundle-speed-policy.mjs";
import { V6_CHAIN, V6_PERSONAL_LIST, V6_HOME_LIST, deviceComment, deviceRule } from "./ipv6-personal.mjs";
import { HomeRouter } from "./home-router.mjs";
import { RouterRest, quoteRouter } from "./network-router.mjs";
import { routerVoucherPayload } from "./routeros.mjs";
import { deviceName } from "./device-identities.mjs";
import { isIP } from "node:net";
import { privateWifiPassword } from "./wifi-approval.mjs";
import { PERSONAL_LIST } from "./sharing-rules.mjs";
import { grantCardPass, revokeCardPass, endPassSessions } from "./card-payment-pass.mjs";

const MAC = /^(?:[0-9A-F]{2}:){5}[0-9A-F]{2}$/i;
const connectionError = (message, code) => Object.assign(Error(message), { code, permanent: true });
// Personal Unlimited bundles get their own profiles, which add each session's
// address to the ndahi-personal list that the sharing rules key on (#335).
export const profileName = (limit, approvalRequired = false, personal = false) => `ndahi-users-${limit}-${approvalRequired ? "approval" : "presence"}${personal ? "-personal" : ""}-v1`;
export function routerSeconds(value) {
  if (value === "none" || value === "0" || value === "0s") return 0;
  const text = String(value || "");
  if (/^(?:\d+w)?(?:\d+d)?(?:\d+h)?(?:\d+m)?(?:\d+s)?$/.test(text) && text) {
    return [...text.matchAll(/(\d+)([wdhms])/g)].reduce((sum, [, n, unit]) => sum + Number(n) * ({ w: 604800, d: 86400, h: 3600, m: 60, s: 1 })[unit], 0);
  }
  const clock = text.match(/^(?:(\d+)d)?(\d+):(\d{2}):(\d{2})$/);
  return clock ? Number(clock[1] || 0) * 86400 + Number(clock[2]) * 3600 + Number(clock[3]) * 60 + Number(clock[4]) : null;
}
const hasPresencePolicy = (p, limit, personal = false) => p && String(p["shared-users"]) === String(limit) &&
  routerSeconds(p["keepalive-timeout"]) === 120 && routerSeconds(p["idle-timeout"]) === 0 && (!personal || p["address-list"] === PERSONAL_LIST);

// Restricted bridge implementation: only NDAHI-owned Hotspot resources can
// be mutated. Device disconnection requires a trusted MAC address, not a
// browser-generated local-storage identifier.
// Whether a queue target (an address, a network or an interface name) takes
// traffic for `address`. An interface target takes all of its traffic.
function covers(target, address) {
  const [net, bits = "32"] = String(target).split("/");
  if (!IPV4.test(net)) return true;
  const toInt = (ip) => ip.split(".").reduce((n, part) => n * 256 + Number(part), 0), size = Number(bits);
  if (!IPV4.test(address) || !Number.isInteger(size) || size < 0 || size > 32) return false;
  const mask = size === 0 ? 0 : 2 ** 32 - 2 ** (32 - size);
  return (toInt(net) & mask) >>> 0 === (toInt(address) & mask) >>> 0;
}
// The forward-chain accept rules for established traffic that sit above the
// first FastTrack rule: one with a source address keeps uploads out of it, one
// with a destination address keeps downloads out.
function fasttrackExceptions(forward) {
  const first = forward.findIndex((r) => r.action === "fasttrack-connection");
  if (first < 0) return { fasttrack: false, upload: true, download: true };
  const above = forward.slice(0, first).filter((r) => r.action === "accept" && /established/.test(String(r["connection-state"] || "")));
  return { fasttrack: true, upload: above.some((r) => r["src-address"]), download: above.some((r) => r["dst-address"]) };
}

export class RouterHotspot extends RouterRest {
  constructor(options = {}) { super(options); this.now = options.now || (() => new Date()); this.approvalKey = options.approvalKey; }
  startedAt(session) {
    const seconds = routerSeconds(session.uptime);
    return seconds === null ? null : new Date(+this.now() - seconds * 1000).toISOString();
  }
  async upsert(path, name, values) {
    const rows = await this.request(path), existing = rows.filter((r) => r.name === name);
    if (existing.length > 1 || existing.some((r) => r.comment !== values.comment)) throw Error("Conflicting unmanaged Hotspot resource.");
    return this.request(path + (existing[0] ? `/${encodeURIComponent(existing[0][".id"])}` : ""), existing[0] ? "PATCH" : "PUT", { name, ...values });
  }
  // RouterOS rejects comments on HotSpot user profiles, so the reserved name is
  // the ownership marker. Create a missing profile; reuse an existing one only
  // when it already has the expected limit, and never modify it.
  async ensureUserProfile(name, sharedUsers, personal = false) {
    const existing = (await this.request("ip/hotspot/user/profile")).filter((r) => r.name === name);
    if (existing.length > 1 || existing.some((r) => !hasPresencePolicy(r, sharedUsers, personal))) throw Error("Conflicting unmanaged Hotspot resource.");
    if (!existing.length) await this.request("ip/hotspot/user/profile", "PUT", { name, "shared-users": sharedUsers, "keepalive-timeout": "2m", "idle-timeout": "none",
      ...(personal ? { "address-list": PERSONAL_LIST } : {}) });
  }
  async syncVoucher(voucher) { if (voucher.accessMode === "home" || voucher.accessTransitionId) throw Error("Home allocations require the Home revocation and accounting worker."); const profile=Object.hasOwn(voucher,"directUsageOffset") ? await this.homeAdapter().prepareDirect(voucher) : null; return this.syncPayload(routerVoucherPayload(voucher),profile); }
  homeAdapter() { return new HomeRouter({ ...this.connection, approvalKey: this.approvalKey, now: this.now }, this.fetcher); }
  async beginHomeEnrollment(...args) { return this.homeAdapter().beginHomeEnrollment(...args); }
  async inspectHomeReadiness(...args) { return this.homeAdapter().inspectHomeReadiness(...args); }
  async verifyHomeEnrollment(...args) { return this.homeAdapter().verifyHomeEnrollment(...args); }
  async endHomeEnrollment(...args) { return this.homeAdapter().endHomeEnrollment(...args); }
  async authorizeHome(...args) { return this.homeAdapter().authorizeHome(...args); }
  async revokeHome(...args) { return this.homeAdapter().revokeHome(...args); }
  async readHome(...args) { return this.homeAdapter().readHome(...args); }
  async listHomeUsers(...args) { return this.homeAdapter().listHomeUsers(...args); }
  async endHomeSession(...args) { return this.homeAdapter().endHomeSession(...args); }

  async syncPayload(payload, overrideProfile = null) {
    const p = payload;
    if (p.schemaVersion !== 1 || !/^[a-zA-Z0-9_-]{1,80}$/.test(p.voucherId || "") || !/^NC-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(p.username || "") || p.password !== p.username || !Number.isInteger(p.simultaneousUsers) || p.simultaneousUsers < 1 || p.simultaneousUsers > 100 || !Number.isFinite(Date.parse(p.expiresAt)) || (p.limitBytesTotal !== null && (!Number.isSafeInteger(p.limitBytesTotal) || p.limitBytesTotal < 0)) || typeof p.enabled !== "boolean") throw Error("Invalid voucher enforcement payload.");
    const comment = `ndahi:voucher:${p.voucherId}`, profile = overrideProfile || profileName(p.simultaneousUsers, p.approvalRequired, p.personalUnlimited === true);
    if (!overrideProfile) await this.ensureUserProfile(profile, String(p.simultaneousUsers), p.personalUnlimited === true);
    const enabled = p.enabled && Date.parse(p.expiresAt) > Date.now() && p.limitBytesTotal !== 0;
    // Install the expiry guard BEFORE enabling credentials. It operates even
    // when the backend is unreachable; router clock/NTP must be correct.
    const seconds = Math.floor(Date.parse(p.expiresAt) / 1000), user = quoteRouter(p.username);
    // With IPv6 on (#443), the voucher's IPv6 device rules go too, last, so an
    // IPv6 error can never stop the IPv4 cut-off; emptying the lists makes
    // every other device re-list itself with its next packet.
    const v6 = p.ipv6 === true ? `; /ipv6 firewall mangle remove [find where chain=${V6_CHAIN} and comment~${quoteRouter(`^ndahi:v6:${p.voucherId}:`)}]; /ipv6 firewall address-list remove [find where list~"^ndahi-v6-"]` : "";
    const guard = `:if ([:timestamp] >= [:totime ${quoteRouter(seconds + "s")}]) do={/ip hotspot user disable [find where comment=${quoteRouter(comment)}]; /ip hotspot active remove [find where user=${user}]; /ip hotspot cookie remove [find where user=${user}]${v6}}`;
    await this.upsert("system/scheduler", `ndahi-expiry-${p.voucherId}`, { comment, interval: "00:00:30", "on-event": guard, policy: "read,write,policy,test" });
    const password = p.approvalRequired ? privateWifiPassword(p.voucherId, this.approvalKey) : p.password;
    if (p.approvalRequired) {
      const old = (await this.request("ip/hotspot/user")).find((u) => u.name === p.username);
      // Invalidate remembered public credentials when changing policy.
      if (old?.profile !== profile) for (const row of await this.request("ip/hotspot/cookie")) {
        if (row.user === p.username) await this.request(`ip/hotspot/cookie/${encodeURIComponent(row[".id"])}`, "DELETE");
      }
    }
    await this.upsert("ip/hotspot/user", p.username, { comment, password, profile, server: "ndahi-hotspot", "limit-bytes-total": String(p.limitBytesTotal ?? 0), disabled: enabled ? "false" : "true" });
    if (!enabled) await this.disconnectVoucher(p.voucherId);
    return { synchronized: true, mode: "live", voucherId: p.voucherId };
  }
  // One simple queue per bundle, shared by its devices (#263). Removed when the
  // bundle has no device online, no limit or has ended. Refuses to touch a queue
  // of the same name that NDAHI did not create.
  async syncSpeedQueue(input) {
    const { voucherId, uploadBps, downloadBps, addresses } = input || {};
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(voucherId || "") || ![uploadBps, downloadBps].every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 1e10) ||
        !Array.isArray(addresses) || addresses.length > 100 || !addresses.every((a) => IPV4.test(a))) throw Object.assign(Error("Invalid bundle speed queue."), { permanent: true });
    const name = `ndahi-speed-${voucherId}`, comment = `ndahi:speed:${voucherId}`;
    const rows = (await this.request("queue/simple")).filter((r) => r.name === name);
    if (rows.length > 1 || rows.some((r) => r.comment !== comment)) throw Object.assign(Error("Conflicting unmanaged queue."), { permanent: true });
    if (!addresses.length || (!uploadBps && !downloadBps)) {
      for (const row of rows) await this.request(`queue/simple/${encodeURIComponent(row[".id"])}`, "DELETE");
      return { synchronized: true, voucherId, removed: rows.length > 0 };
    }
    // RouterOS reads max-limit as the targets' upload/download.
    const values = { name, comment, target: addresses.map((a) => `${a}/32`).join(","), "max-limit": `${uploadBps}/${downloadBps}` };
    await this.request(rows[0] ? `queue/simple/${encodeURIComponent(rows[0][".id"])}` : "queue/simple", rows[0] ? "PATCH" : "PUT", values);
    return { synchronized: true, voucherId, devices: addresses.length };
  }
  async disconnectVoucher(voucherId) {
    const users = (await this.request("ip/hotspot/user")).filter((u) => u.comment === `ndahi:voucher:${voucherId}`);
    for (const user of users) {
      await this.request(`ip/hotspot/user/${encodeURIComponent(user[".id"])}`, "PATCH", { disabled: "true" });
      for (const path of ["ip/hotspot/active", "ip/hotspot/cookie"]) for (const item of await this.request(path)) {
        if (item.user === user.name) await this.request(`${path}/${encodeURIComponent(item[".id"])}`, "DELETE");
      }
    }
    return { disconnected: true, voucherId };
  }
  async disconnectDevice(deviceId) {
    if (!MAC.test(deviceId || "")) throw Error("Device disconnection requires a trusted hotspot MAC mapping. Browser-generated device IDs cannot identify router sessions.");
    throw Object.assign(Error("This legacy disconnect is not scoped to a router session. Refresh the device list and try again."), { code: "UNSCOPED_DISCONNECT" });
  }
  async disconnectWifiDevice(device) {
    if (!device || !MAC.test(device.mac || "") || !device.sessionId || !Number.isFinite(Date.parse(device.startedAt)) ||
        !/^[a-zA-Z0-9_-]{1,80}$/.test(device.voucherId || "") || !/^NC-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(device.username || "")) throw Error("A trusted voucher and router session mapping is required.");
    const users = await this.request("ip/hotspot/user");
    if (!users.some((u) => u.name === device.username && u.comment === `ndahi:voucher:${device.voucherId}`)) {
      return { confirmed: true, outcome: "superseded" };
    }
    const sameDevice = (s) => s.user === device.username && s["mac-address"]?.toUpperCase() === device.mac.toUpperCase();
    const sameSession = (s) => sameDevice(s) && s[".id"] === device.sessionId &&
      Math.abs(Date.parse(this.startedAt(s)) - Date.parse(device.startedAt)) <= 5000;
    let sessions = (await this.request("ip/hotspot/active")).filter(sameDevice);
    if (sessions.some((s) => !sameSession(s))) return { confirmed: true, outcome: "superseded" };
    // Clear remembered login before removing the session. If a new session is
    // seen on a retry, leave its cookie and active row untouched.
    for (const item of await this.request("ip/hotspot/cookie")) if (sameDevice(item)) {
      await this.request(`ip/hotspot/cookie/${encodeURIComponent(item[".id"])}`, "DELETE");
    }
    // Read again after cookie work to avoid acting on a session replaced meanwhile.
    sessions = (await this.request("ip/hotspot/active")).filter(sameDevice);
    if (sessions.some((s) => !sameSession(s))) return { confirmed: true, outcome: "superseded" };
    const existed = sessions.length > 0;
    for (const session of sessions) await this.request(`ip/hotspot/active/${encodeURIComponent(session[".id"])}`, "DELETE");
    const remaining = (await this.request("ip/hotspot/active")).filter(sameDevice);
    if (remaining.some(sameSession)) throw Error("The router still reports this session as active.");
    return { confirmed: true, outcome: remaining.length ? "superseded" : existed ? "disconnected" : "absent" };
  }
  async readGuestDevice(input) {
    const mac = String(input?.mac || "").toUpperCase(), address = String(input?.address || "");
    if (!MAC.test(mac) || isIP(address) !== 4) throw connectionError("Open the portal from the device on NDAHI Wi-Fi, or enter its Wi-Fi address details.", "INVALID_WIFI_TARGET");
    const hosts = await this.request("ip/hotspot/host");
    const matches = hosts.filter((host) => host.server === "ndahi-hotspot" && host["mac-address"]?.toUpperCase() === mac && host.address === address && host.bypassed !== "true");
    if (matches.length !== 1 || !matches[0][".id"]) throw connectionError("That device is no longer visible on NDAHI Wi-Fi. Open the portal on it and try again.", "WIFI_TARGET_CHANGED");
    const host = matches[0], loginAddress = host["to-address"] || host.address;
    if (isIP(loginAddress) !== 4) throw connectionError("Refresh the device's Wi-Fi connection and request a new code.", "WIFI_TARGET_CHANGED");
    let leases = [];
    try { leases = await this.request("ip/dhcp-server/lease", "GET", undefined, { timeoutMs: 2500 }); } catch { /* Naming is optional. */ }
    const lease = Array.isArray(leases) && leases.find((l) => l.status === "bound" &&
      (l["active-mac-address"] || l["mac-address"])?.toUpperCase() === mac && (l["active-address"] || l.address) === address);
    return { mac, address, loginAddress, hostId: host[".id"], server: "ndahi-hotspot", name: deviceName(lease?.["host-name"]) };
  }
  async revokeWifiDevice(device) {
    if (!MAC.test(device?.mac || "") || !Array.isArray(device.targets) || device.targets.length > 100 ||
      device.targets.some((t) => !/^[a-zA-Z0-9_-]{1,80}$/.test(t.voucherId || "") || !/^NC-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(t.username || "")) ||
      !Number.isFinite(Date.parse(device.deadline))) throw Error("A trusted saved-device removal target is required.");
    const request = (path, method = "GET") => {
      const remaining = Date.parse(device.deadline) - +this.now();
      if (remaining <= 500) throw Error("Device removal confirmation timed out. Retry the queued removal.");
      return this.request(path, method, undefined, { timeoutMs: Math.min(2500, remaining - 250) });
    };
    const users = await request("ip/hotspot/user"), names = new Set(device.targets.filter((t) => users.some((u) =>
      u.name === t.username && u.comment === "ndahi:voucher:" + t.voucherId && u.server === "ndahi-hotspot")).map((t) => t.username));
    const matches = (row) => names.has(row.user) && row["mac-address"]?.toUpperCase() === device.mac;
    // This is an explicit withdrawal of the saved grant. The API blocks new
    // approvals until this bounded job confirms both sessions and cookies gone.
    for (const row of await request("ip/hotspot/cookie")) if (matches(row)) await request("ip/hotspot/cookie/" + encodeURIComponent(row[".id"]), "DELETE");
    for (const row of await request("ip/hotspot/active")) if (matches(row) && row.server === "ndahi-hotspot") await request("ip/hotspot/active/" + encodeURIComponent(row[".id"]), "DELETE");
    for (const row of await request("ip/hotspot/cookie")) if (matches(row)) await request("ip/hotspot/cookie/" + encodeURIComponent(row[".id"]), "DELETE");
    if ((await request("ip/hotspot/active")).some((r) => matches(r) && r.server === "ndahi-hotspot") || (await request("ip/hotspot/cookie")).some(matches)) {
      throw Error("The router still reports saved access for this device.");
    }
    return { confirmed: true, outcome: "revoked" };
  }
  async connectWifiDevice(device) {
    if (!device || !MAC.test(device.mac || "") || isIP(device.address) !== 4 || !device.hostId ||
        !/^[a-zA-Z0-9_-]{1,80}$/.test(device.voucherId || "") || !/^NC-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(device.username || "") ||
        !Number.isFinite(Date.parse(device.expiresAt)) || !Number.isFinite(Date.parse(device.deadline)) ||
        !Number.isInteger(device.deviceLimit) || device.deviceLimit < 1 || device.deviceLimit > 100 ||
        (device.quotaBytes !== null && (!Number.isSafeInteger(device.quotaBytes) || device.quotaBytes <= 0))) {
      throw connectionError("A verified Wi-Fi target and active bundle are required.", "INVALID_WIFI_TARGET");
    }
    // Re-read the exact guest row. Never authorize an arbitrary browser MAC/IP,
    // a reused DHCP address, another HotSpot, or another voucher's live session.
    const target = await this.readGuestDevice(device);
    if (target.hostId !== device.hostId || target.loginAddress !== device.loginAddress) throw connectionError("This device's connection changed. Request a new pairing code.", "WIFI_TARGET_CHANGED");
    const users = await this.request("ip/hotspot/user"), user = users.find((u) => u.name === device.username && u.comment === `ndahi:voucher:${device.voucherId}`);
    if (!user || user.disabled === "true" || user.server !== "ndahi-hotspot") throw connectionError("The bundle is not enabled on this router.", "BUNDLE_UNAVAILABLE");
    let sessions = await this.request("ip/hotspot/active");
    // A card payment pass on this device ends here: the bundle takes over.
    if (await endPassSessions(this, device.mac, sessions)) sessions = await this.request("ip/hotspot/active");
    const onTarget = sessions.filter((s) => s["mac-address"]?.toUpperCase() === device.mac);
    const owned = (s) => s.user === device.username && s.server === "ndahi-hotspot" && s["mac-address"]?.toUpperCase() === device.mac && s.address === target.loginAddress;
    if (onTarget.some((s) => !owned(s))) throw connectionError("This device already has another Wi-Fi session. Disconnect it before pairing.", "WIFI_ALREADY_CONNECTED");
    const confirmed = (rows) => {
      const session = rows.find(owned);
      if (!session?.[".id"] || !Number.isFinite(Date.parse(this.startedAt(session)))) return null;
      return { confirmed: true, device: { mac: device.mac, name: target.name, address: session.address, sessionId: session[".id"],
        startedAt: this.startedAt(session), uptime: session.uptime || null, usedBytes: Number(session["bytes-in"] || 0) + Number(session["bytes-out"] || 0) } };
    };
    // A lost response can be confirmed without starting a second session.
    const existing = confirmed(onTarget);
    if (existing) return existing;
    if (sessions.filter((s) => s.user === device.username).length >= device.deviceLimit) throw connectionError("All device slots are in use. Disconnect another device and request a new code.", "DEVICE_LIMIT");
    const bytes = (s) => Number(s["bytes-in"] || 0) + Number(s["bytes-out"] || 0), used = sessions.filter((s) => s.user === device.username).reduce((n, s) => n + bytes(s), bytes(user));
    if (!Number.isFinite(used) || (device.quotaBytes !== null && used >= device.quotaBytes)) throw connectionError("Your bundle's data is used up. Renew before connecting another device.", "QUOTA_EXHAUSTED");
    const profiles = await this.request("ip/hotspot/user/profile");
    if (user.profile !== profileName(device.deviceLimit, device.approvalRequired, device.personalUnlimited === true) ||
        !hasPresencePolicy(profiles.find((p) => p.name === user.profile), device.deviceLimit, device.personalUnlimited === true)) {
      throw connectionError("The router's device-limit profile needs an update before assisted connection.", "SESSION_POLICY_OUTDATED");
    }
    const remaining = Math.min(Date.parse(device.deadline), Date.parse(device.expiresAt)) - +this.now();
    if (remaining <= 2000) throw connectionError("The connection request expired. Request a new pairing code.", "PAIRING_EXPIRED");
    const password = device.approvalRequired ? privateWifiPassword(device.voucherId, this.approvalKey) : device.username;
    let failure;
    try {
      await this.request("ip/hotspot/active/login", "POST", { user: device.username, password,
        ip: target.loginAddress, "mac-address": device.mac }, { timeoutMs: Math.min(5000, remaining - 1000) });
    } catch (error) { failure = error; }
    const result = confirmed(await this.request("ip/hotspot/active"));
    if (result) return result;
    if (failure) throw failure;
    throw Error("The router has not confirmed the connection yet.");
  }
  // A few minutes of HTTPS for one device while it pays by card (lib/card-payment-pass.mjs).
  async grantCardPass(input) { return grantCardPass(this, input); }
  async revokeCardPass(paymentId) { return revokeCardPass(this, paymentId); }
  // RouterOS adds a session's traffic to its user's counters only at logout,
  // and limits each concurrent session separately, so total usage must include
  // live sessions. Users are read first: a session ending between the two reads
  // is briefly missed rather than counted twice.
  async readUsage({ secondaryApprovalExpiry = false } = {}) {
    const startedAt = this.now();
    const boot = async () => {
      try {
        const result = await this.request("system/resource", "GET", undefined, { timeoutMs: 2500 });
        const seconds = routerSeconds((Array.isArray(result) ? result[0] : result)?.uptime);
        return seconds === null ? null : +this.now() - seconds * 1000;
      } catch { return null; } // Usage/quota accounting still works without observation permission.
    };
    const before = secondaryApprovalExpiry ? await boot() : null;
    const leaseRead = this.request("ip/dhcp-server/lease", "GET", undefined, { timeoutMs: 2500 }).catch(() => []);
    const users = (await this.request("ip/hotspot/user")).filter((u) => u.comment?.startsWith("ndahi:voucher:")),
      sessions = await this.request("ip/hotspot/active"),
      bytes = (row) => Number(row["bytes-in"] || 0) + Number(row["bytes-out"] || 0);
    // Naming is optional: a lease-read permission failure must not stop quota
    // enforcement. Require the live MAC AND address, never hostname alone.
    const leaseRows = await leaseRead, leases = Array.isArray(leaseRows) ? leaseRows : [];
    const after = secondaryApprovalExpiry ? await boot() : null, completedAt = this.now();
    const observation = before !== null && after !== null && Math.abs(after - before) <= 5000 ?
      { startedAt: startedAt.toISOString(), completedAt: completedAt.toISOString(), bootAt: new Date(after).toISOString() } : undefined;
    return users.map((u) => {
      const live = sessions.filter((x) => x.user === u.name);
      return {
        voucherId: u.comment.slice("ndahi:voucher:".length),
        ...(observation ? { observation } : {}),
        usedBytes: live.reduce((total, x) => total + bytes(x), bytes(u)),
        // The user's own counters only grow (sessions are added at logout) until
        // RouterOS restarts them; the app uses them to notice that restart.
        counterBytes: bytes(u),
        devices: live.filter((x) => MAC.test(x["mac-address"] || "")).map((x) => ({
          ...(() => {
            const lease = leases.find((l) => l.status === "bound" &&
              (l["active-mac-address"] || l["mac-address"])?.toUpperCase() === x["mac-address"].toUpperCase() &&
              (l["active-address"] || l.address) === x.address);
            const name = deviceName(lease?.["host-name"]);
            return name ? { name } : {};
          })(),
          mac: x["mac-address"].toUpperCase(), address: x.address || null, uptime: x.uptime || null, usedBytes: bytes(x),
          sessionId: x[".id"] || null, startedAt: this.startedAt(x),
        })),
      };
    });
  }
  // IPv6 for Personal Unlimited (#443): one rule per authorized device in the
  // ndahi-v6-devices mangle chain (lib/ipv6-personal.mjs). Rules no longer
  // wanted are removed first and the lists emptied; then missing ones are added.
  async syncIpv6Devices(rows) {
    if (!Array.isArray(rows) || rows.length > 2000 || !rows.every((r) => /^(?:[0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(r?.mac || "") &&
        [V6_PERSONAL_LIST, V6_HOME_LIST].includes(r.list) && /^[a-zA-Z0-9_-]{1,80}$/.test(r.voucherId || ""))) throw Object.assign(Error("Invalid IPv6 device list."), { permanent: true });
    const wanted = new Map(rows.map((row) => [deviceComment(row), deviceRule(row)]));
    const current = (await this.request("ipv6/firewall/mangle")).filter((r) => r.chain === V6_CHAIN && String(r.comment || "").startsWith("ndahi:v6:"));
    let removed = 0, added = 0;
    for (const rule of current) {
      const want = wanted.get(rule.comment);
      if (want && Object.entries(want).every(([k, v]) => String(rule[k] ?? "") === v) && ![true, "true", "yes"].includes(rule.disabled)) { wanted.delete(rule.comment); continue; }
      await this.request(`ipv6/firewall/mangle/${encodeURIComponent(rule[".id"])}`, "DELETE");
      removed++;
    }
    if (removed) for (const entry of (await this.request("ipv6/firewall/address-list")).filter((e) => [V6_PERSONAL_LIST, V6_HOME_LIST].includes(e.list))) {
      await this.request(`ipv6/firewall/address-list/${encodeURIComponent(entry[".id"])}`, "DELETE");
    }
    for (const rule of wanted.values()) { await this.request("ipv6/firewall/mangle", "PUT", rule); added++; }
    return { synchronized: true, devices: rows.length, added, removed };
  }
  // The router's configuration as `/export terse` text (#120). RouterOS 7's
  // REST API runs it through /execute, which returns the script's output as a
  // string; sensitive values are hidden unless show-sensitive is asked for.
  // The API user's group needs the read, write and test policies.
  async exportConfig() {
    // RouterOS hides sensitive values by default; `show-sensitive` is an
    // export flag, not a boolean assignment. Omitting it keeps the backup
    // redacted and avoids a script syntax error on affected RouterOS versions.
    const answer = await this.request("execute", "POST", { script: "/export terse", "as-string": "" }, { timeoutMs: 30000 });
    const text = typeof answer?.ret === "string" ? answer.ret : typeof answer === "string" ? answer : null;
    if (!text?.trim()) throw Object.assign(Error("The router returned no configuration. Check that the API user's group may run scripts (read, write, test)."), { permanent: true });
    return { text };
  }
  // `speed: true` also reads how bundle speed limits stand on the router (#326).
  async readState(options = {}) {
    const users = (await this.request("ip/hotspot/user")).filter((u) => u.comment?.startsWith("ndahi:voucher:")),
      profiles = await this.request("ip/hotspot/user/profile"),
      speed = options?.speed ? await this.readSpeedSetup() : null;
    // The application currently uses browser IDs. Do not claim MAC sessions
    // are equivalent or mark unrelated customer sessions inactive.
    return { vouchers: users.map((u) => {
      // Every name profileName() gives, Personal Unlimited ones included: a
      // Personal profile must also put its sessions on ndahi-personal (#335).
      const managed = u.profile?.match(/^ndahi-users-(\d+)-(presence|approval)(-personal)?-v1$/),
        home = Boolean(u.profile?.startsWith("nhd_")), limit = managed?.[1], personal = Boolean(managed?.[3]);
      return { voucherId: u.comment.slice("ndahi:voucher:".length), enabled: u.disabled !== "true",
        sessionPolicyReady: home || Boolean(limit && hasPresencePolicy(profiles.find((p) => p.name === u.profile), limit, personal)),
        approvalPolicyReady: home || managed?.[2] === "approval",
        // Which kind of NDAHI profile the user is on, so reconciliation can
        // match it to the voucher's bundle. Unknown for any other profile.
        ...(managed ? { personalPolicy: personal } : {}) };
    }), sessions: null, ...(speed ? { speed } : {}) };
  }
  // Bundle speed queues as the router has them (#326): each NDAHI queue's
  // limit, targets and byte counters, whether a queue above it already takes
  // the same traffic (simple queues match in order, the first match wins), and
  // whether hotspot traffic is kept out of FastTrack both ways (fast-tracked
  // packets skip every queue).
  async readSpeedSetup() {
    const [queues, filters] = await Promise.all([this.request("queue/simple"), this.request("ip/firewall/filter")]);
    const off = (row) => [true, "true", "yes"].includes(row.disabled);
    const targetsOf = (row) => String(row.target || "").split(",").map((t) => t.trim()).filter(Boolean);
    const managed = queues.map((row, index) => ({ row, index })).filter(({ row }) => /^ndahi:speed:[a-zA-Z0-9_-]{1,80}$/.test(row.comment || ""));
    return {
      queues: managed.map(({ row, index }) => {
        const targets = targetsOf(row).map((t) => t.replace(/\/32$/, "")), [upload, download] = String(row.bytes || "0/0").split("/").map(Number);
        return { voucherId: row.comment.slice("ndahi:speed:".length), maxLimit: String(row["max-limit"] || ""), targets,
          uploadBytes: Number.isFinite(upload) ? upload : 0, downloadBytes: Number.isFinite(download) ? download : 0, disabled: off(row),
          shadowed: queues.slice(0, index).some((other) => !off(other) && other.comment !== row.comment && targetsOf(other).some((t) => targets.some((a) => covers(t, a)))) };
      }),
      fasttrack: fasttrackExceptions(filters.filter((r) => r.chain === "forward" && !off(r))),
    };
  }
  async markInactive() {
    const users = (await this.request("ip/hotspot/user")).filter((u) => u.comment?.startsWith("ndahi:voucher:") && u.disabled === "true");
    for (const u of users) await this.disconnectVoucher(u.comment.slice("ndahi:voucher:".length));
    return { synchronized: true };
  }
}
