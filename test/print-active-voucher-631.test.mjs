import assert from "node:assert/strict";
import test from "node:test";
import { createServer, createStore } from "../server.mjs";
import { hashSecret } from "../lib/security.mjs";
import { sanitizePrintableVoucher, renderVoucherSlip } from "../admin-app/voucher-slip.js";
import { voucherCardModel } from "../shared-app/voucher-card.js";
import { en } from "../shared-app/i18n/admin.js";

// The slip for a running bundle (#631; canvas VoucherSlip kind="active"):
// "Active bundle" where a sale slip has its price, when it ends, and "Keep this
// slip safe" with the time printed. It never carries a name or a number, and
// only owners and operators may print it for a customer.

const secret = "print-active-voucher-631";
const voucher = { id: "va", code: "NC-HX7D-2KQM", status: "active", customerId: "c1", customerName: "Amina N.", name: "Amina N.", phone: "670001245", email: "amina@example.com", accessType: "personal_unlimited",
  deviceSlots: 2, deviceLimit: 2, validityHours: 168, quotaBytes: null, expiresAt: "2026-11-25T17:03:00.000Z", faceValue: 3500 };
const plan = { name: "Personal Unlimited", price: 3500, quotaGb: null, validityHours: 168, deviceLimit: 2 };

test("the active slip says Active bundle, when it ends and when it was printed, and nothing about the customer", () => {
  const now = Date.parse("2026-11-23T09:14:00.000Z");
  const item = sanitizePrintableVoucher(voucher, plan, { active: true, now });
  assert.equal(item.priceLabel, "Active bundle");
  assert.equal(item.activeUntil, "Active until Wed 25 Nov 2026 · 18:03");
  assert.equal(item.activeNote, "Connects up to 2 devices. Anyone with this code can use a free device slot on this bundle, so keep it safe.");
  assert.equal(item.printedNote, "Keep this slip safe · Printed 23 Nov 2026 · 10:14");
  const html = renderVoucherSlip(item, { widthMm: 58 });
  assert.match(html, /Active bundle/);
  assert.doesNotMatch(html, /Amina|670001245|amina@|3,500 FCFA/);
  // A sale slip is unchanged.
  const sale = sanitizePrintableVoucher({ ...voucher, status: "available" }, plan, { now });
  assert.equal(sale.priceLabel, "3,500 FCFA");
  assert.equal(sale.activeNote, undefined);
  assert.doesNotMatch(renderVoucherSlip(sale), /Active bundle|Keep this slip safe/);
  // The card on screen says the same.
  const t = (key, values = {}) => String(en[key]).replace(/\{(\w+)\}/g, (_, name) => values[name] ?? "");
  const card = voucherCardModel(voucher, plan, t, { active: true, now });
  assert.deepEqual([card.price, card.active.until, card.use, card.batch], ["Active bundle", "Active until Wed 25 Nov 2026 · 18:03", "Keep this slip safe", "Printed 23 Nov 2026 · 10:14"]);
  assert.doesNotMatch(JSON.stringify(card), /Amina|670001245|amina@/);
  assert.equal(voucherCardModel(voucher, plan, t, { now }).price, "3,500 FCFA");
});

test("the print page's request for a customer names them in the audit log; other roles are refused", async (t) => {
  const store = createStore({ persistent: false });
  await store.transaction((s) => {
    for (const role of ["owner", "operator", "auditor", "reseller"]) { s.adminUsers.push({ id: role, username: role, displayName: role, role, active: true, passkeys: [] });
      s.adminSessions.push({ userId: role, role, tokenHash: hashSecret(role + "-token", secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" }); }
    s.customers.push({ id: "c1", name: "Amina N.", phone: "670001245", status: "active", createdAt: "2026-09-12T08:00:00.000Z", pinHash: "x", passkeys: [] }, { id: "c2", name: "Brice", phone: "670001246", status: "active", pinHash: "x", passkeys: [] });
    s.vouchers.push({ ...voucher, customerName: undefined, name: undefined, phone: undefined, email: undefined, expiresAt: "2099-01-01T00:00:00.000Z", activatedAt: "2026-11-18T17:03:00.000Z" });
  });
  const server = createServer({ store, validateConfig: false, env: { NODE_ENV: "test", ADMIN_SESSION_SECRET: secret, CUSTOMER_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false", ADMIN_APP_URL: "http://admin.test", ALLOWED_ADMIN_ORIGINS: "http://admin.test",
    PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock", BOOTSTRAP_MODE: "false", BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent" } });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const api = `http://127.0.0.1:${server.address().port}`;
  const post = (role, path, input) => fetch(api + path, { method: "POST", headers: { cookie: `admin_session=${role}-token`, "x-csrf-token": "csrf", "content-type": "application/json", origin: "http://admin.test" }, body: JSON.stringify(input) });
  const get = (role, path) => fetch(api + path, { headers: { cookie: `admin_session=${role}-token` } });

  // The customer's summary carries the code for owners and operators only.
  const summary = async (role) => { const r = await get(role, "/api/admin/records?collection=customers&q=c1&pageSize=20"); return r.status === 200 ? (await r.json()).items.find((c) => c.id === "c1")?.summary?.bundle?.code : r.status; };
  assert.equal(await summary("owner"), "NC-HX7D-2KQM");
  assert.equal(await summary("operator"), "NC-HX7D-2KQM");
  assert.notEqual(await summary("auditor"), "NC-HX7D-2KQM");

  for (const role of ["owner", "operator"]) {
    const response = await post(role, "/api/admin/vouchers/print-preview", { voucherIds: ["va"], widthMm: 58, customerId: "c1" });
    assert.equal(response.status, 200, role);
    const { html } = await response.json();
    assert.match(html, /Active bundle/);
    assert.match(html, /Active until /);
    assert.match(html, /Keep this slip safe · Printed /);
    assert.doesNotMatch(html, /Amina|670001245|3,500 FCFA/, "no name, number or price");
  }
  const pdf = await post("owner", "/api/admin/vouchers/print-pdf", { voucherIds: ["va"], widthMm: 80, customerId: "c1" });
  assert.equal(pdf.status, 200);
  assert.equal((await pdf.arrayBuffer()).byteLength > 1000, true);
  // Without a customer, the slip is the one every voucher prints.
  assert.doesNotMatch((await (await post("owner", "/api/admin/vouchers/print-preview", { voucherIds: ["va"], widthMm: 58 })).json()).html, /Active bundle/);
  // Another customer's id, or a role without customers' contacts.
  assert.equal((await post("owner", "/api/admin/vouchers/print-preview", { voucherIds: ["va"], widthMm: 58, customerId: "c2" })).status, 409);
  // An auditor may not print codes; a reseller cannot reach a voucher that isn't theirs.
  assert.equal((await post("auditor", "/api/admin/vouchers/print-preview", { voucherIds: ["va"], widthMm: 58, customerId: "c1" })).status, 403);
  assert.equal((await post("reseller", "/api/admin/vouchers/print-preview", { voucherIds: ["va"], widthMm: 58, customerId: "c1" })).status, 404);
  for (const role of ["auditor", "reseller"]) assert.equal((await post(role, "/api/admin/vouchers/print", { customerId: "c1" })).status, 403, role);
  let logged; await store.transaction((s) => { logged = s.auditLogs.filter((a) => a.action === "voucher.printed").map((a) => structuredClone(a.meta)); });
  assert.equal(logged.filter((meta) => meta.customerId === "c1").length, 3);
  // Ended meanwhile.
  await store.transaction((s) => { s.vouchers[0].status = "expired"; });
  assert.equal((await post("owner", "/api/admin/vouchers/print", { customerId: "c1" })).status, 404);
  assert.equal((await post("owner", "/api/admin/vouchers/print-preview", { voucherIds: ["va"], widthMm: 58, customerId: "c1" })).status, 409);
});
