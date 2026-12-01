// Notices in plain words (#600): a sign-in names the browser and system
// ("Chrome, Linux"), never the raw browser string or the IP address; device,
// Wi-Fi and payment notices are one short sentence, with French beside the
// English; a customer's notices are listed newest first; and rewording a
// notice doesn't change its version, so nothing old turns unread or is sent again.
import test from "node:test";
import assert from "node:assert/strict";
import { blank } from "../lib/api/state.mjs";
import { browserName } from "../lib/browser-name.mjs";
import { notificationItems, notificationInbox, signInWords } from "../lib/notifications.mjs";
import { loginMethods } from "../lib/sign-in-history.mjs";

const UA = {
  "Chrome, Windows": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  "Chrome, Linux": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  "Chrome, Android": "Mozilla/5.0 (Linux; Android 14; SM-A145F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36",
  "Chrome, Mac": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  "Chrome, iPhone": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0.0.0 Mobile/15E148 Safari/604.1",
  "Safari, iPhone": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
  "Safari, iPad": "Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
  "Safari, Mac": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
  "Firefox, Windows": "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:131.0) Gecko/20100101 Firefox/131.0",
  "Firefox, Android": "Mozilla/5.0 (Android 14; Mobile; rv:131.0) Gecko/131.0 Firefox/131.0",
  "Edge, Windows": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0",
  "Samsung Internet, Android": "Mozilla/5.0 (Linux; Android 14; SAMSUNG SM-A546B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36",
  "Opera, Android": "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36 OPR/83.0.0.0",
  "Chrome, ChromeOS": "Mozilla/5.0 (X11; CrOS x86_64 15917.71.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36",
};

test("the common browsers read as a browser and a system; anything else as nothing", () => {
  for (const [expected, ua] of Object.entries(UA)) assert.equal(browserName(ua).text, expected);
  for (const ua of ["", undefined, null, 42, "curl/8.5.0", "x".repeat(5000)]) assert.equal(browserName(ua).text, null);
});

test("a sign-in notice names the browser in plain words, in English and French", () => {
  const notice = signInWords("pin", UA["Chrome, Linux"]);
  assert.equal(notice.body, "New sign-in with your PIN on Chrome, Linux. Not you? Change your PIN and sign out other devices.");
  assert.deepEqual([notice.title, notice.fr.title, signInWords("passkey", "").title], ["PIN sign-in", "Connexion par code PIN", "Passkey sign-in"]);
  assert.equal(notice.fr.body, "Nouvelle connexion avec votre code PIN sur Chrome, Linux. Ce n’était pas vous ? Changez votre code PIN et déconnectez les autres appareils.");
  assert.equal(signInWords("passkey", UA["Safari, iPhone"]).body, "New sign-in with your passkey on Safari, iPhone. Not you? Change your PIN and sign out other devices.");
  assert.equal(signInWords("pin", "").body, "New sign-in with your PIN on a browser. Not you? Change your PIN and sign out other devices.");
  assert.equal(signInWords("pin", "").fr.body, "Nouvelle connexion avec votre code PIN sur un navigateur. Ce n’était pas vous ? Changez votre code PIN et déconnectez les autres appareils.");
});

const now = new Date("2026-11-29T12:00:00Z"), ago = (minutes) => new Date(+now - minutes * 60000).toISOString(), mac = "A4:BB:CC:DD:EE:57";
function state() {
  const s = blank();
  s.customers.push({ id: "c1", phone: "670000001", name: "Amina" });
  s.vouchers.push({ id: "v1", customerId: "c1", status: "active", activatedAt: ago(600), expiresAt: new Date(+now + 5 * 864e5).toISOString(), quotaBytes: null, deviceLimit: 2 });
  s.securityEvents.push({ id: "e1", type: loginMethods.pin, at: ago(5), ip: "203.0.113.10", meta: { customerId: "c1", recognized: false, userAgent: UA["Chrome, Linux"] } });
  s.wifiPairingRequests.push({ id: "p1", customerId: "c1", voucherId: "v1", mac, name: "HP laptop", status: "pending", at: ago(3), updatedAt: ago(3), expiresAt: new Date(+now + 600000).toISOString(), protocol: 3 },
    { id: "p2", customerId: "c1", voucherId: "v1", mac, name: "HP laptop", status: "connected", at: ago(90), updatedAt: ago(90), expiresAt: ago(80) });
  s.routerCommands.push({ id: "c-on", action: "connect_wifi_device", status: "processed", result: "connected", targetId: "p2", device: { voucherId: "v1", mac }, processedAt: ago(90), at: ago(91) },
    { id: "c-off", action: "disconnect_wifi_device", status: "processed", result: "disconnected", customerId: "c1", device: { voucherId: "v1", mac }, processedAt: ago(30), at: ago(31) });
  // An old payment that still needs attention, and a recent one that went through.
  s.payments.push({ id: "pay-old", customerId: "c1", status: "paid", fulfillmentStatus: "needs_review", amount: 500, createdAt: "2026-09-27T10:00:00.000Z", confirmedAt: "2026-09-27T10:01:00.000Z" },
    { id: "pay-new", customerId: "c1", status: "paid", amount: 4000, createdAt: ago(200), confirmedAt: ago(199) });
  return s;
}
const actor = { type: "customer", id: "c1" };

test("device, Wi-Fi, payment and sign-in notices are one plain sentence, with French, and hold no address", () => {
  const items = notificationItems(state(), actor, now), by = (id) => items.find((n) => n.id === id);
  assert.deepEqual([by("device:p1").title, by("device:p1").body, by("device:p1").fr.body], ["Device requesting access", "HP laptop asked to use your bundle.", "HP laptop demande à utiliser votre forfait."]);
  assert.deepEqual([by("wifi-connected:c-on").title, by("wifi-connected:c-on").body], ["Device connected", "HP laptop is connected to your bundle."]);
  assert.deepEqual([by("wifi-disconnect:c-off").body, by("wifi-disconnect:c-off").fr.body], ["A device was disconnected from your bundle.", "Un appareil a été déconnecté de votre forfait."]);
  assert.deepEqual([by("payment:pay-new").title, by("payment:pay-new").body, by("payment:pay-new").fr.title], ["Payment received", "See Activity for this payment and its receipt.", "Paiement reçu"]);
  assert.deepEqual([by("payment:pay-old").title, by("payment:pay-old").actionRequired], ["Payment needs attention", true]);
  assert.equal(by("sign-in:e1").body, "New sign-in with your PIN on Chrome, Linux. Not you? Change your PIN and sign out other devices.");
  assert.equal(by("sign-in:e1").url, "/dashboard#sessions");
  // No IP address, Wi-Fi address or raw browser string anywhere a customer reads.
  for (const n of items) assert.doesNotMatch(JSON.stringify([n.title, n.body, n.fr]), /203\.0\.113|Mozilla|AppleWebKit|EE:57|ending [0-9A-F]{2}:/, n.id);
  for (const n of items.filter((x) => /^(device|wifi-|payment|sign-in)/.test(x.id))) {
    assert.ok(n.fr?.title && n.fr?.body, `${n.id} has French`);
    assert.ok(n.body.length <= 110, `${n.id} is short: ${n.body}`);
  }
});

test("a customer's notices are newest first, even one that needs action; staff keep what needs action on top", () => {
  const s = state(), items = notificationItems(s, actor, now);
  assert.deepEqual(items.map((n) => n.updatedAt), items.map((n) => n.updatedAt).sort().reverse());
  assert.equal(items.at(-1).id, "payment:pay-old", "the September notice is last, though it needs attention");
  // Paging follows the same order.
  const first = notificationInbox(s, actor, now, { view: "all", category: "all", from: "", to: "", limit: 2, cursor: "", includeArchived: true });
  const second = notificationInbox(s, actor, now, { view: "all", category: "all", from: "", to: "", limit: 2, cursor: first.page.nextCursor, includeArchived: true });
  assert.deepEqual([...first.items, ...second.items].map((n) => n.id), items.slice(0, 4).map((n) => n.id));
  s.adminUsers.push({ id: "owner", role: "owner", username: "owner", active: true });
  const staff = notificationItems(s, { type: "admin", id: "owner", role: "owner" }, now);
  assert.ok(staff.some((n) => n.actionRequired), "the payment needing review reaches staff");
  assert.deepEqual(staff.map((n) => n.actionRequired), staff.map((n) => n.actionRequired).sort((a, b) => Number(b) - Number(a)));
  assert.equal(staff[0].actionRequired, true);
});

test("the new wording keeps each notice's version, so nothing old turns unread or is sent again", () => {
  const items = notificationItems(state(), actor, now), by = (id) => items.find((n) => n.id === id);
  assert.equal(by("sign-in:e1").version, JSON.stringify([by("sign-in:e1").updatedAt, "PIN sign-in · Unrecognized browser",
    `Browser reported: ${UA["Chrome, Linux"]}. IP address: 203.0.113.10. An IP address does not verify a device or physical location. Review active sessions if this was not you.`, false]));
  assert.equal(by("payment:pay-new").version, JSON.stringify([by("payment:pay-new").updatedAt, "Payment paid", "Open payment history to check this payment and any available receipt.", false]));
  assert.equal(by("wifi-connected:c-on").version, JSON.stringify([by("wifi-connected:c-on").updatedAt, "Wi-Fi connection confirmed", "The router confirmed this device connection at the recorded time. Open device controls for its current status.", false]));
  assert.equal(by("wifi-disconnect:c-off").version, JSON.stringify([by("wifi-disconnect:c-off").updatedAt, "Device disconnection completed", "Device ending EE:57. Open device controls for current connection and saved-approval status.", false]));
  assert.equal(by("device:p1").version, JSON.stringify([by("device:p1").updatedAt, "Device requesting access", "HP laptop · ending EE:57. Review this request on your main device.", true]));
});
