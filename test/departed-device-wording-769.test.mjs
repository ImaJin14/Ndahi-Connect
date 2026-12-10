import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { createServer, createStore } from "../server.mjs";
import { hashSecret } from "../lib/security.mjs";
import { seedCatalogue } from "../lib/catalogue.mjs";
import { routerRevision } from "../lib/device-identities.mjs";
import { pairingFixture } from "./helpers/wifi-pairing-fixture.mjs";

// The slot wording follows WIFI_RELEASE_DEPARTED_DEVICES (#769; decisions.md,
// "The slot wording follows the departed-device switch"). Each screen's own
// response says whether the switch is on, read-only: Devices'
// slots.releaseDeparted, and releaseDeparted on live devices and on the bundle
// catalogue. Only the exact value "true" turns it on, as for the behaviour
// itself (lib/api/services.mjs). The switch is per process, so each API here
// starts, is read and closes before the next one starts.

const listen = (server) => new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve(server)); });
const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
const switchValues = [[undefined, false], ["true", true], ["false", false], ["1", false], ["TRUE", false], ["on", false]];
const envFor = (value) => (value === undefined ? {} : { WIFI_RELEASE_DEPARTED_DEVICES: value });

test("Devices says whether a device the router disconnected frees its slot, only when the switch is exactly true", async () => {
  for (const [value, expected] of switchValues) {
    const f = await pairingFixture({ env: { NETWORK_QUEUE_ENABLED: "false", ...envFor(value) } });
    try {
      await f.store.transaction((s) => {
        Object.assign(s.vouchers.find((v) => v.id === "v1"), { accessType: "personal_unlimited", deviceSlots: 2, deviceLimit: 2, quotaBytes: null });
        s.wifiDeviceGrants ??= [];
        s.wifiDeviceGrants.push({ id: "g1", customerId: "c1", voucherId: "v1", mac: "AA:BB:CC:DD:EE:01", status: "approved", routerRevision: routerRevision(s), approvedAt: f.now().toISOString() });
      });
      const { status, body } = await f.call("/api/account/device-management");
      assert.equal(status, 200);
      assert.equal(body.slots.releaseDeparted, expected, `WIFI_RELEASE_DEPARTED_DEVICES=${value}`);
    } finally { await f.close(); }
  }
});

test("a bundle without slots carries no slots view, so no flag either", async () => {
  const f = await pairingFixture({ env: { NETWORK_QUEUE_ENABLED: "false", WIFI_RELEASE_DEPARTED_DEVICES: "true" } });
  try {
    const { status, body } = await f.call("/api/account/device-management");
    assert.equal(status, 200);
    assert.equal(body.slots, undefined);
  } finally { await f.close(); }
});

test("live devices and the bundle catalogue say whether a device the router disconnected frees its slot", async () => {
  const secret = "departed-wording-769";
  for (const [value, expected] of switchValues) {
    const store = createStore({ persistent: false });
    await store.transaction((s) => {
      for (const [id, role] of [["w-owner", "owner"], ["w-auditor", "auditor"]]) {
        s.adminUsers.push({ id, username: id, displayName: id, role, active: true, passkeys: [] });
        s.adminSessions.push({ userId: id, role, tokenHash: hashSecret(id, secret), csrfToken: "csrf", expiresAt: "2099-01-01T00:00:00.000Z" });
      }
      seedCatalogue(s, new Date("2026-12-10T00:00:00Z"));
    });
    const admin = "http://admin.wording.test";
    const server = await listen(createServer({ store, validateConfig: false, env: { NODE_ENV: "test", ADMIN_SESSION_SECRET: secret, SECRET_PEPPER: secret, SESSION_COOKIE_SECURE: "false",
      ADMIN_APP_URL: admin, ALLOWED_ADMIN_ORIGINS: admin, PAYMENT_MODE: "mock", EMAIL_MODE: "mock", MIKROTIK_MODE: "mock", OMADA_MODE: "mock",
      BILLING_WORKER_ENABLED: "false", NETWORK_QUEUE_ENABLED: "false", SECURITY_ALERTS_ENABLED: "false", LOG_LEVEL: "silent", ...envFor(value) } }));
    const api = `http://127.0.0.1:${server.address().port}`;
    const call = async (path, { token = "w-owner", body } = {}) => {
      const response = await fetch(api + path, { method: body ? "POST" : "GET", headers: { origin: admin, cookie: `admin_session=${token}`, "x-csrf-token": "csrf", "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: response.status, body: await response.json() };
    };
    try {
      const label = `WIFI_RELEASE_DEPARTED_DEVICES=${value}`;
      // Live devices: the rows Live devices reads every 5 seconds, and Home's counts; owners and auditors alike.
      for (const token of ["w-owner", "w-auditor"]) for (const path of ["/api/admin/wifi-devices?customers=1", "/api/admin/wifi-devices"]) {
        const live = await call(path, { token });
        assert.equal(live.status, 200, `${path} as ${token}`);
        assert.equal(live.body.releaseDeparted, expected, `${path} as ${token}, ${label}`);
      }
      // The catalogue Edit bundle reads, and what a save returns (the screen keeps it).
      const catalogue = await call("/api/admin/catalogue");
      assert.equal(catalogue.status, 200);
      assert.equal(catalogue.body.releaseDeparted, expected, label);
      assert.equal((await call("/api/admin/catalogue", { token: "w-auditor" })).body.releaseDeparted, expected, `auditor, ${label}`);
      const bundle = catalogue.body.bundles.find((b) => b.accessType === "personal_unlimited");
      const saved = await call("/api/admin/catalogue/update", { body: { id: bundle.id, version: bundle.version, name: bundle.name } });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      assert.equal(saved.body.releaseDeparted, expected, `after a save, ${label}`);
    } finally { await close(server); }
  }
});
