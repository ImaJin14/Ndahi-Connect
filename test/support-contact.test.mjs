// The customer support number (owner, 2 Dec): Render's SUPPORT_PHONE on the
// customer site reaches Help, error screens and the offline screen, where a
// call needs no data and WhatsApp keeps the message until the phone is online.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { createStaticServer } from "../static-server.mjs";

// A made-up number: the real one lives in Render, never in the code.
const PHONE = "+237 6 00 00 00 01";

async function site(t, kind, options = {}) {
  const server = createStaticServer(kind, { apiUrl: "https://api.test", env: { NODE_ENV: "test", CUSTOMER_UI_DEFAULT: "v2" }, ...options });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

// Run the served worker and ask it for a page while the network is down.
async function offlineScreen(source) {
  const listeners = {};
  const self = { addEventListener: (type, listener) => { listeners[type] = listener; }, registration: {}, clients: {}, location: { origin: "https://portal.test" } };
  vm.runInNewContext(source, { self, Response, URL, Promise, fetch: async () => { throw new TypeError("Failed to fetch"); } });
  let response;
  listeners.fetch({ request: { mode: "navigate", url: "https://portal.test/dashboard" }, respondWith: (value) => { response = value; } });
  response = await response;
  assert.equal(response.status, 503);
  return response.text();
}

test("the offline screen offers Call and WhatsApp with the customer site's support number", async (t) => {
  const base = await site(t, "customer", { supportPhone: PHONE });
  const worker = await fetch(base + "/sw.js");
  assert.equal(worker.status, 200);
  const page = await offlineScreen(await worker.text());
  assert.match(page, /You're offline/);
  assert.match(page, /Talk to NDAHI support/);
  assert.ok(page.includes('href="tel:+237600000001">Call +237 6 00 00 00 01</a>'), "a call link with the number as written in Render");
  const whatsapp = page.match(/href="(https:\/\/wa\.me\/[^"]+)">WhatsApp support<\/a>/);
  assert.ok(whatsapp, "a WhatsApp link");
  const link = new URL(whatsapp[1]);
  assert.equal(link.pathname, "/237600000001");
  assert.match(link.searchParams.get("text"), /^Hello NDAHI Support/);
  // config.js gives Help and the error screens the same number.
  assert.match(await (await fetch(base + "/config.js")).text(), /"supportPhone":"\+237 6 00 00 00 01"/);
});

test("without a valid number the offline screen shows no support links", async (t) => {
  for (const supportPhone of ["", "+237 <b>6</b>", "call us"]) {
    const base = await site(t, "customer", { supportPhone });
    const page = await offlineScreen(await (await fetch(base + "/sw.js")).text());
    assert.match(page, /You're offline/);
    assert.doesNotMatch(page, /tel:|wa\.me|Talk to NDAHI support/, `support links for ${JSON.stringify(supportPhone)}`);
    assert.match(await (await fetch(base + "/config.js")).text(), /"supportPhone":""/);
  }
});

test("the number is the site's setting, not the release: the revision stays, the worker's etag changes", async (t) => {
  const [withNumber, without] = await Promise.all([site(t, "customer", { supportPhone: PHONE }), site(t, "customer")]);
  const [a, b] = await Promise.all([withNumber, without].map(async (base) => (await (await fetch(base + "/version.json")).json()).revision));
  assert.equal(a, b, "deployment checks still recognise the release");
  const [one, two] = await Promise.all([withNumber, without].map((base) => fetch(base + "/sw.js")));
  assert.notEqual(one.headers.get("etag"), two.headers.get("etag"), "browsers pick up the new worker when the number changes");
  // Only the customer site's worker carries the number.
  const admin = await site(t, "admin", { supportPhone: PHONE });
  assert.ok(!(await (await fetch(admin + "/sw.js")).text()).includes("237"));
});
