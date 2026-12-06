// The card payment pass (owner, 6 Dec 2026): before a bundle is paid, NDAHI
// Wi-Fi lets a device reach only the portal and the API, so Flutterwave's card
// page and the bank's 3-D Secure page cannot load. While a card checkout is
// open, the router lets that one device out for a few minutes:
//
//   - its own HotSpot login (`ndahi-pass-…`), bound to the device's MAC, on the
//     `ndahi-card-pass-v1` profile: one session, a slow rate limit, no MAC
//     cookie, and its address in the `ndahi-card-pass` list;
//   - two firewall rules the operator adds once (docs/operations/card-payment-pass.rsc)
//     drop everything but HTTPS from that list. Without both, no pass is given;
//   - `limit-uptime` and a router scheduler end it on time even when the API is
//     unreachable; the scheduler deletes the login an hour later. Until then the
//     login counts towards the device's limit of passes.
//
// The pass ends when the payment is paid, declined or cancelled
// (`revoke_card_pass` router command), when the bundle connects the device
// (connectWifiDevice ends it first), or when its time runs out.
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { quoteRouter } from "./network-router.mjs";

export const CARD_PASS_PROFILE = "ndahi-card-pass-v1";
export const CARD_PASS_LIST = "ndahi-card-pass";
export const CARD_PASS_RULES = Object.freeze(["ndahi:card-pass:non-tcp", "ndahi:card-pass:non-https"]);
export const CARD_PASS_RATE = "1M/2M";
// A device may hold this many passes in an hour (each lasts minutes).
export const CARD_PASS_PER_HOUR = 3;
const PURGE_MS = 3600000;
const MAC = /^(?:[0-9A-F]{2}:){5}[0-9A-F]{2}$/;
const ID = /^[a-zA-Z0-9_-]{1,80}$/;

export const isCardPassUser = (name) => /^ndahi-pass-[a-f0-9]{12}$/.test(String(name || ""));
const passComment = (paymentId, mac) => `ndahi:pass:${paymentId}:${mac.replace(/:/g, "")}`;
const passError = (message, code, permanent = true) => Object.assign(Error(message), { code, permanent });

// On while card payments are on, unless CARD_PAYMENT_PASS=off; 2 to 20 minutes (default 10).
export function cardPassSettings(env = {}) {
  const switched = String(env.CARD_PAYMENT_PASS ?? "").trim().toLowerCase();
  const minutes = Number(env.CARD_PAYMENT_PASS_MINUTES || 10);
  return { enabled: switched !== "off", minutes: Number.isInteger(minutes) && minutes >= 2 && minutes <= 20 ? minutes : 10 };
}
export function cardPassErrors(env = {}) {
  const errors = [], switched = env.CARD_PAYMENT_PASS, minutes = env.CARD_PAYMENT_PASS_MINUTES;
  if (switched !== undefined && switched !== "" && !["on", "off"].includes(switched)) errors.push('CARD_PAYMENT_PASS must be exactly "on" or "off" (unset is on)');
  if (minutes !== undefined && minutes !== "" && !(/^\d+$/.test(minutes) && Number(minutes) >= 2 && Number(minutes) <= 20)) errors.push("CARD_PAYMENT_PASS_MINUTES must be a whole number from 2 to 20");
  return errors;
}

const profileReady = (p) => p && String(p["shared-users"]) === "1" && p["rate-limit"] === CARD_PASS_RATE &&
  p["address-list"] === CARD_PASS_LIST && ["false", "no"].includes(String(p["add-mac-cookie"]));

// Both HTTPS-only rules, present and enabled, as the operator's script adds them.
async function rulesReady(router) {
  const rules = await router.request("ip/firewall/filter");
  return CARD_PASS_RULES.every((comment) => {
    const found = rules.filter((r) => r.comment === comment);
    return found.length === 1 && found[0].disabled !== "true" && found[0]["src-address-list"] === CARD_PASS_LIST && found[0].action === "drop";
  });
}

async function ensureProfile(router) {
  const existing = (await router.request("ip/hotspot/user/profile")).filter((r) => r.name === CARD_PASS_PROFILE);
  if (existing.length > 1 || existing.some((r) => !profileReady(r))) throw passError("Conflicting unmanaged Hotspot resource.", "CARD_PASS_UNAVAILABLE");
  if (!existing.length) await router.request("ip/hotspot/user/profile", "PUT", { name: CARD_PASS_PROFILE, "shared-users": "1",
    "rate-limit": CARD_PASS_RATE, "address-list": CARD_PASS_LIST, "add-mac-cookie": "false", "keepalive-timeout": "2m", "idle-timeout": "none" });
}

// Lets one verified device out over HTTPS for `minutes`, for one card payment.
export async function grantCardPass(router, input) {
  const mac = String(input?.mac || "").toUpperCase(), address = String(input?.address || ""), paymentId = String(input?.paymentId || "");
  const minutes = input?.minutes;
  if (!MAC.test(mac) || isIP(address) !== 4 || !ID.test(paymentId) || !Number.isInteger(minutes) || minutes < 2 || minutes > 20)
    throw passError("A device on NDAHI Wi-Fi and an open card payment are required.", "INVALID_CARD_PASS");
  if (!(await rulesReady(router))) throw passError("Card payments aren't set up on this Wi-Fi yet.", "CARD_PASS_UNAVAILABLE");
  // The same checks as assisted connection: the router's own row for this MAC and address.
  const target = await router.readGuestDevice({ mac, address });
  const sessions = (await router.request("ip/hotspot/active")).filter((s) => s["mac-address"]?.toUpperCase() === mac);
  const users = await router.request("ip/hotspot/user"), comment = passComment(paymentId, mac);
  const mine = users.find((u) => u.comment === comment && isCardPassUser(u.name));
  const confirmed = (rows) => {
    const session = rows.find((s) => mine && s.user === mine.name && s["mac-address"]?.toUpperCase() === mac);
    return session ? { confirmed: true, outcome: "granted" } : null;
  };
  // A lost response: the pass is already on.
  if (confirmed(sessions)) return confirmed(sessions);
  // Already online with a bundle: nothing to let through.
  if (sessions.some((s) => !isCardPassUser(s.user))) return { confirmed: true, outcome: "online" };
  if (mine?.disabled === "true") throw passError("This card payment's time on Wi-Fi has ended.", "CARD_PASS_ENDED");
  const recent = users.filter((u) => isCardPassUser(u.name) && String(u.comment || "").endsWith(":" + mac.replace(/:/g, "")) && u.comment !== comment);
  if (!mine && recent.length >= CARD_PASS_PER_HOUR) throw passError("Too many card attempts on this device. Try again later or pay with Mobile Money.", "CARD_PASS_LIMIT");
  await ensureProfile(router);
  const end = new Date(+router.now() + minutes * 60000), purge = new Date(+end + PURGE_MS);
  // A pass whose login failed before is given a new password and tried again.
  const name = mine?.name || `ndahi-pass-${randomBytes(6).toString("hex")}`, password = randomBytes(18).toString("base64url");
  if (mine) await router.request(`ip/hotspot/user/${encodeURIComponent(mine[".id"])}`, "PATCH", { password });
  else {
    const user = quoteRouter(name);
    // Ends the pass on time and removes it later, even with the API down.
    const guard = `:if ([:timestamp] >= [:totime ${quoteRouter(Math.floor(+end / 1000) + "s")}]) do={/ip hotspot user disable [find where name=${user}]; /ip hotspot active remove [find where user=${user}]; /ip hotspot cookie remove [find where user=${user}]}; ` +
      `:if ([:timestamp] >= [:totime ${quoteRouter(Math.floor(+purge / 1000) + "s")}]) do={/ip hotspot user remove [find where name=${user}]; /system scheduler remove [find where name=${user}]}`;
    await router.request("system/scheduler", "PUT", { name, comment, interval: "00:00:30", "on-event": guard, policy: "read,write,policy,test" });
    await router.request("ip/hotspot/user", "PUT", { name, password, comment, profile: CARD_PASS_PROFILE, server: "ndahi-hotspot",
      "mac-address": mac, "limit-uptime": `${minutes}m`, disabled: "false" });
  }
  let failure;
  try { await router.request("ip/hotspot/active/login", "POST", { user: name, password, ip: target.loginAddress, "mac-address": mac }, { timeoutMs: 5000 }); }
  catch (error) { failure = error; }
  const session = (await router.request("ip/hotspot/active")).find((s) => s.user === name && s["mac-address"]?.toUpperCase() === mac);
  if (!session) throw failure || passError("The router has not opened the card page yet. Try again.", "CARD_PASS_RETRY", false);
  return { confirmed: true, outcome: "granted", expiresAt: end.toISOString() };
}

// Ends a payment's pass now: the login is disabled and its session and cookie
// removed. The login itself stays until its scheduler purges it, so it still
// counts towards the device's passes for the hour.
export async function revokeCardPass(router, paymentId) {
  if (!ID.test(String(paymentId || ""))) throw passError("A card payment is required.", "INVALID_CARD_PASS");
  const prefix = `ndahi:pass:${paymentId}:`;
  const users = (await router.request("ip/hotspot/user")).filter((u) => isCardPassUser(u.name) && String(u.comment || "").startsWith(prefix));
  for (const user of users) {
    if (user.disabled !== "true") await router.request(`ip/hotspot/user/${encodeURIComponent(user[".id"])}`, "PATCH", { disabled: "true" });
    for (const path of ["ip/hotspot/active", "ip/hotspot/cookie"]) for (const row of await router.request(path)) {
      if (row.user === user.name) await router.request(`${path}/${encodeURIComponent(row[".id"])}`, "DELETE");
    }
  }
  if ((await router.request("ip/hotspot/active")).some((s) => users.some((u) => u.name === s.user))) throw Error("The router still reports the card pass as active.");
  return { confirmed: true, outcome: users.length ? "revoked" : "absent" };
}

// Before a bundle logs a device in: its pass session goes first.
export async function endPassSessions(router, mac, sessions) {
  const passes = sessions.filter((s) => isCardPassUser(s.user) && s["mac-address"]?.toUpperCase() === mac);
  for (const session of passes) await router.request(`ip/hotspot/active/${encodeURIComponent(session[".id"])}`, "DELETE");
  return passes.length > 0;
}
