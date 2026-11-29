import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, createStore } from "../server.mjs";
import { createStaticServer } from "../static-server.mjs";
import { hashSecret } from "../lib/security.mjs";
async function listen(server) {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${server.address().port}`;
}
async function setup() {
  const store = createStore({ persistent: false }),
    server = createServer({
      store,
      env: {
        PAYMENT_MODE: "mock",
        OTP_DELIVERY: "mock",
        SESSION_COOKIE_SECURE: "false",
        CUSTOMER_SESSION_SECRET: "customer-secret",
        ADMIN_SESSION_SECRET: "admin-secret",
        ADMIN_PIN: "9999",
        CUSTOMER_APP_URL: "http://customer.test",
        ADMIN_APP_URL: "http://admin.test",
        ALLOWED_ADMIN_ORIGINS: "http://admin.test",
      },
    }),
    base = await listen(server);
  async function req(path, { method = "GET", body, cookie, origin, headers } = {}) {
    const response = await fetch(base + path, {
        method,
        headers: {
          "content-type": "application/json",
          ...(cookie ? { cookie } : {}),
          ...(origin ? { origin } : {}),
          ...(headers || {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      }),
      json = await response.json();
    return {
      response,
      json,
      cookie: response.headers.get("set-cookie")?.split(";")[0],
    };
  }
  return { store, req, close: () => new Promise((r) => server.close(r)) };
}
async function customerSession(f) {
  const buy = await f.req("/api/purchase", {
      method: "POST",
      body: { phone: "670111111", name: "Customer", planId: "weekly" },
    }),
    paid = await f.req(`/api/payments/${buy.json.payment.id}/confirm`, {
      method: "POST",
    }),
    login = await f.req("/api/account/setup/pin", {
      method: "POST",
      body: { phone: "670111111", code: paid.json.access.code, pin: "2468", confirmPin: "2468" },
    });
  return login.cookie;
}
test("customer application has no admin dashboard route or admin assets", async (t) => {
  const server = createStaticServer("customer"), base = await listen(server);
  t.after(() => new Promise((r) => server.close(r)));
  assert.equal((await fetch(base + "/admin")).status, 404);
  const home = await fetch(base + "/", { redirect: "manual" });
  assert.equal(home.status, 302);
  assert.equal(home.headers.get("location"), "/hotspot", "customers start on the Wi-Fi start page (PhoneHotspot)");
  const fromRouter = await fetch(base + "/?mac=AA%3ABB%3ACC%3ADD%3AEE%3A01&address=10.20.0.30", { redirect: "manual" });
  assert.equal(fromRouter.headers.get("location"), "/hotspot?mac=AA%3ABB%3ACC%3ADD%3AEE%3A01&address=10.20.0.30", "the Wi-Fi details go along");
  assert.equal((await fetch(base + "/dashboard")).status, 200);
});
test("the frozen v1 customer pages keep Buy a bundle as their entry", async (t) => {
  const server = createStaticServer("customer", { env: { CUSTOMER_UI_DEFAULT: "v1" } }), base = await listen(server);
  t.after(() => new Promise((r) => server.close(r)));
  const home = await fetch(base + "/?mac=AA%3ABB%3ACC%3ADD%3AEE%3A01&address=10.20.0.30", { redirect: "manual" });
  assert.equal(home.status, 302);
  assert.equal(home.headers.get("location"), "/onboarding.html", "v1 has no start page");
});
test("admin domain root redirects to login and dashboard has a dedicated route", async (t) => {
  const server = createStaticServer("admin"), base = await listen(server);
  t.after(() => new Promise((r) => server.close(r)));
  const home = await fetch(base + "/", { redirect: "manual" });
  assert.equal(home.status, 302);
  assert.equal(home.headers.get("location"), "/login");
  assert.equal((await fetch(base + "/dashboard")).status, 200);
});
test("production customer and admin pages send hardened browser headers", async (t) => {
  for (const kind of ["customer", "admin"]) {
    const server = createStaticServer(kind, {
        apiUrl: "https://api.ndahiconnect.net", production: true,
      }),
      base = await listen(server);
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const response = await fetch(base + "/login"),
      csp = response.headers.get("content-security-policy");
    assert.match(response.headers.get("strict-transport-security"), /includeSubDomains/);
    assert.equal(response.headers.get("x-frame-options"), "DENY");
    assert.equal(response.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
    assert.match(response.headers.get("permissions-policy"), /publickey-credentials-get=\(self\)/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /upgrade-insecure-requests/);
    assert.match(csp, /report-uri https:\/\/api\.ndahiconnect\.net\/api\/csp-report/);
    assert.match(response.headers.get("reporting-endpoints"), /csp-endpoint=/);
  }
});

test("API responses are non-embeddable and accept originless CSP reports", async (t) => {
  const store = createStore({ persistent: false }),
    server = createServer({
      store, validateConfig: false,
      env: { NODE_ENV: "production", BOOTSTRAP_MODE: "true" },
    }),
    base = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const health = await fetch(base + "/api/health");
  assert.match(health.headers.get("strict-transport-security"), /max-age=31536000/);
  assert.equal(health.headers.get("content-security-policy"), "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  assert.equal(health.headers.get("referrer-policy"), "no-referrer");
  assert.equal(health.headers.get("x-frame-options"), "DENY");
  const report = await fetch(base + "/api/csp-report", {
    method: "POST",
    headers: { "content-type": "application/csp-report" },
    body: JSON.stringify({ "csp-report": { "violated-directive": "script-src" } }),
  });
  assert.equal(report.status, 204);
  assert.equal((await store.snapshot()).events[0].type, "security.csp_violation");
});
test("role cookies are isolated, origins enforced, and logout targets the correct session", async (t) => {
  const f = await setup();
  t.after(f.close);
  const customerCookie = await customerSession(f);
  assert.match(customerCookie, /^customer_session=/);
  assert.equal(
    (await f.req("/api/admin/dashboard", {
      cookie: customerCookie,
      origin: "http://admin.test",
    })).response.status,
    401,
  );
  assert.equal(
    (await f.req("/api/admin/dashboard", {
      cookie: customerCookie,
      origin: "http://customer.test",
    })).response.status,
    403,
  );
  const adminLogin = await f.req("/api/admin/login", {
      method: "POST",
      body: { pin: "9999" },
      origin: "http://admin.test",
    }),
    adminCookie = adminLogin.cookie;
  assert.match(adminCookie, /^admin_session=/);
  assert.equal(
    (await f.req("/api/account/dashboard", {
      cookie: adminCookie,
      origin: "http://customer.test",
    })).response.status,
    401,
  );
  assert.equal(
    (await f.req("/api/admin/dashboard", {
      cookie: adminCookie,
      origin: "http://admin.test",
    })).response.status,
    200,
  );
  await f.req("/api/account/logout", {
    method: "POST",
    body: {},
    cookie: customerCookie,
    origin: "http://customer.test",
  });
  assert.equal(
    (await f.req("/api/account/dashboard", {
      cookie: customerCookie,
      origin: "http://customer.test",
    })).response.status,
    401,
  );
  assert.equal(
    (await f.req("/api/admin/dashboard", {
      cookie: adminCookie,
      origin: "http://admin.test",
    })).response.status,
    200,
  );
  await f.req("/api/admin/logout", {
    method: "POST",
    body: {},
    cookie: adminCookie,
    origin: "http://admin.test",
  });
  assert.equal(
    (await f.req("/api/admin/dashboard", {
      cookie: adminCookie,
      origin: "http://admin.test",
    })).response.status,
    401,
  );
});
test("admin login is rate limited and security actions are audited", async (t) => {
  const f = await setup();
  t.after(f.close);
  for (let i = 0; i < 5; i++) {
    assert.equal(
      (await f.req("/api/admin/login", {
        method: "POST",
        body: { pin: "wrong" },
        origin: "http://admin.test",
      })).response.status,
      401,
    );
  }
  assert.equal(
    (await f.req("/api/admin/login", {
      method: "POST",
      body: { pin: "wrong" },
      origin: "http://admin.test",
    })).response.status,
    429,
  );
  const state = await f.store.snapshot();
  assert.equal(
    state.auditLogs.filter((x) => x.action === "admin.login.failed").length,
    5,
  );
  assert.equal(state.auditLogs.at(0).action, "admin.login.rate_limited");
});
test("spoofed forwarding headers cannot bypass admin login rate limits", async (t) => {
  const f = await setup();
  t.after(f.close);
  for (let attempt = 0; attempt < 5; attempt++) {
    assert.equal((await f.req("/api/admin/login", {
      method: "POST",
      body: { pin: "wrong" },
      origin: "http://admin.test",
      headers: { "x-forwarded-for": `198.51.100.${attempt + 1}` },
    })).response.status, 401);
  }
  assert.equal((await f.req("/api/admin/login", {
    method: "POST",
    body: { pin: "wrong" },
    origin: "http://admin.test",
    headers: { "x-forwarded-for": "203.0.113.200" },
  })).response.status, 429);
});
test("edge authentication limits are shared across API instances", async (t) => {
  const store = createStore({ persistent: false }),
    env = {
      PAYMENT_MODE: "mock",
      SESSION_COOKIE_SECURE: "false",
      CUSTOMER_SESSION_SECRET: "customer-secret",
      ADMIN_SESSION_SECRET: "admin-secret",
      CUSTOMER_APP_URL: "http://customer.test",
      ADMIN_APP_URL: "http://admin.test",
      ALLOWED_ADMIN_ORIGINS: "http://admin.test",
      AUTH_EDGE_ADMIN_MAX: "2",
    },
    first = createServer({ store, env }),
    second = createServer({ store, env }),
    firstBase = await listen(first),
    secondBase = await listen(second),
    request = (base) => fetch(base + "/api/admin/passkey/options", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://admin.test" },
      body: JSON.stringify({ username: "owner" }),
    });
  t.after(() => Promise.all([
    new Promise((resolve) => first.close(resolve)),
    new Promise((resolve) => second.close(resolve)),
  ]));
  assert.equal((await request(firstBase)).status, 404);
  assert.equal((await request(secondBase)).status, 404);
  const limited = await request(secondBase);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "900");
});
test("edge authentication limits survive an application restart", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "ndahi-rate-limit-")),
    file = join(directory, "db.json"),
    env = {
      PAYMENT_MODE: "mock",
      SESSION_COOKIE_SECURE: "false",
      CUSTOMER_SESSION_SECRET: "customer-secret",
      ADMIN_SESSION_SECRET: "admin-secret",
      CUSTOMER_APP_URL: "http://customer.test",
      ADMIN_APP_URL: "http://admin.test",
      ALLOWED_ADMIN_ORIGINS: "http://admin.test",
      AUTH_EDGE_ADMIN_MAX: "1",
      // Closing HTTP does not stop an already-running worker transaction. This
      // restart fixture must not leave two stores writing the same JSON file.
      NETWORK_QUEUE_ENABLED: "false",
      PAYMENT_WEBHOOK_REPLAY_ENABLED: "false",
    },
    request = (base) => fetch(base + "/api/admin/passkey/options", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://admin.test" },
      body: JSON.stringify({ username: "owner" }),
    });
  t.after(() => rm(directory, { recursive: true, force: true }));
  const first = createServer({ store: createStore({ file }), env }),
    firstBase = await listen(first);
  assert.equal((await request(firstBase)).status, 404);
  await new Promise((resolve) => first.close(resolve));

  const restarted = createServer({ store: createStore({ file }), env }),
    restartedBase = await listen(restarted);
  t.after(() => new Promise((resolve) => restarted.close(resolve)));
  assert.equal((await request(restartedBase)).status, 429);
});
test("session cookies carry the required security attributes", async (t) => {
  const f = await setup();
  t.after(f.close);
  const login = await f.req("/api/admin/login", {
      method: "POST",
      body: { pin: "9999" },
      origin: "http://admin.test",
    }),
    header = login.response.headers.get("set-cookie");
  assert.match(header, /admin_session=/);
  assert.match(header, /HttpOnly/);
  assert.match(header, /SameSite=Strict/);
  const productionStore = createStore({ persistent: false }),
    server = createServer({
      store: productionStore,
      validateConfig: false,
      env: {
        NODE_ENV: "production",
        ADMIN_PIN: "9999",
        ADMIN_SESSION_SECRET: "admin-secret",
        CUSTOMER_SESSION_SECRET: "customer-secret",
        ALLOWED_ADMIN_ORIGINS: "https:\/\/admin.ndahiconnect.net",
      },
    }),
    base = await listen(server);
  t.after(() => new Promise((r) => server.close(r)));
  const r = await fetch(base + "/api/admin/login", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "origin": "https://admin.ndahiconnect.net",
    },
    body: JSON.stringify({ pin: "9999" }),
  });
  assert.match(r.headers.get("set-cookie"), /Secure/);
});
test("production customer mutations require trusted origin and session CSRF token", async (t) => {
  const store = createStore({ persistent: false }), token = "customer-token",
    csrfToken = "customer-csrf", secret = "customer-secret";
  await store.transaction((state) => {
    state.customers.push({
      id: "customer-csrf-test", phone: "670123456", name: "CSRF Test",
      status: "active", createdAt: new Date().toISOString(),
    });
    state.dashboardSessions.push({
      tokenHash: hashSecret(token, secret), customerId: "customer-csrf-test",
      role: "customer", csrfToken,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
  });
  const server = createServer({
      store, validateConfig: false,
      env: {
        NODE_ENV: "production", SESSION_COOKIE_SECURE: "false",
        CUSTOMER_SESSION_SECRET: secret, ADMIN_SESSION_SECRET: "admin-secret",
        CUSTOMER_APP_URL: "https://portal.ndahiconnect.net",
        ADMIN_APP_URL: "https://admin.ndahiconnect.net",
        ALLOWED_ADMIN_ORIGINS: "https://admin.ndahiconnect.net",
      },
    }),
    base = await listen(server),
    request = (headers = {}) => fetch(base + "/api/account/logout", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `customer_session=${token}`,
        ...headers,
      },
      body: "{}",
    });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  assert.equal((await request()).status, 403);
  assert.equal((await request({ origin: "https://evil.example" })).status, 403);
  assert.equal((await request({ origin: "https://portal.ndahiconnect.net" })).status, 403);
  assert.equal((await request({
    origin: "https://portal.ndahiconnect.net", "x-csrf-token": csrfToken,
  })).status, 200);
});
test("secret rotation preserves existing sessions and active access challenges", async (t) => {
  const oldCustomer = "old-customer-secret-that-is-at-least-32-chars",
    newCustomer = "new-customer-secret-that-is-at-least-32-chars",
    oldAdmin = "old-admin-secret-that-is-at-least-32-characters",
    newAdmin = "new-admin-secret-that-is-at-least-32-characters",
    oldPepper = "old-pepper-secret-that-is-at-least-32-characters",
    newPepper = "new-pepper-secret-that-is-at-least-32-characters",
    customerToken = "existing-customer-token",
    adminToken = "existing-admin-token",
    accessToken = "existing-access-token",
    store = createStore({ persistent: false });
  await store.transaction((state) => {
    state.customers.push({
      id: "existing-customer", phone: "670111222", name: "Existing",
      createdAt: new Date().toISOString(),
    });
    state.dashboardSessions.push({
      tokenHash: hashSecret(customerToken, oldCustomer),
      customerId: "existing-customer", role: "customer", csrfToken: "customer-csrf",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    state.adminUsers.push({
      id: "existing-admin", username: "owner", displayName: "Owner",
      role: "owner", active: true, passkeys: [], createdAt: new Date().toISOString(),
    });
    state.adminSessions.push({
      tokenHash: hashSecret(adminToken, oldAdmin), userId: "existing-admin",
      role: "owner", csrfToken: "admin-csrf",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    state.vouchers.push({
      id: "rotation-voucher", customerId: null, planId: "weekly",
      code: "NC-ROTA-TION", status: "available", quotaBytes: 5e9,
      usedBytes: 0, deviceLimit: 1, createdAt: new Date().toISOString(),
    });
    state.customerAccessChallenges.push({
      tokenHash: hashSecret(accessToken, oldPepper), phone: "670333444",
      voucherId: "rotation-voucher", mode: "setup", used: false,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
  });
  const server = createServer({
      store,
      env: {
        PAYMENT_MODE: "mock", SESSION_COOKIE_SECURE: "false",
        CUSTOMER_SESSION_SECRET: newCustomer,
        CUSTOMER_SESSION_SECRET_PREVIOUS: oldCustomer,
        ADMIN_SESSION_SECRET: newAdmin,
        ADMIN_SESSION_SECRET_PREVIOUS: oldAdmin,
        SECRET_PEPPER: newPepper,
        SECRET_PEPPER_PREVIOUS: oldPepper,
        CUSTOMER_APP_URL: "http://customer.test",
        ADMIN_APP_URL: "http://admin.test",
        ALLOWED_ADMIN_ORIGINS: "http://admin.test",
      },
    }),
    base = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  assert.equal((await fetch(base + "/api/account/dashboard", {
    headers: { cookie: `customer_session=${customerToken}` },
  })).status, 200);
  assert.equal((await fetch(base + "/api/admin/dashboard", {
    headers: { cookie: `admin_session=${adminToken}` },
  })).status, 200);
  const migrated = await store.snapshot();
  assert.ok(migrated.dashboardSessions.some((session) =>
    session.tokenHash === hashSecret(customerToken, newCustomer)
  ));
  assert.ok(migrated.adminSessions.some((session) =>
    session.tokenHash === hashSecret(adminToken, newAdmin)
  ));
  const completed = await fetch(base + "/api/account/access/complete", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: accessToken, pin: "2468", confirmPin: "2468" }),
  });
  assert.equal(completed.status, 200);
  const issuedToken = completed.headers.get("set-cookie").match(/customer_session=([^;]+)/)[1],
    state = await store.snapshot();
  assert.ok(state.dashboardSessions.some((session) =>
    session.tokenHash === hashSecret(decodeURIComponent(issuedToken), newCustomer)
  ));
});
test("administrators can create, read, update and delete custom bundles", async (t) => {
  const f = await setup();
  t.after(f.close);
  const login = await f.req("/api/admin/login", {
      method: "POST",
      body: { pin: "9999" },
      origin: "http://admin.test",
    }),
    cookie = login.cookie,
    admin = { cookie, origin: "http://admin.test" };
  const created = await f.req("/api/admin/bundles", {
    ...admin,
    method: "POST",
    body: {
      name: "Exam Week",
      price: 750,
      quotaGb: 8,
      validityHours: 168,
      deviceLimit: 2,
    },
  });
  assert.equal(created.response.status, 201);
  assert.equal(created.json.bundle.custom, true);
  const listed = await f.req("/api/admin/dashboard", admin);
  assert.ok(
    listed.json.bundles.some((bundle) => bundle.id === created.json.bundle.id),
  );
  const updated = await f.req("/api/admin/bundles/update", {
    ...admin,
    method: "POST",
    body: {
      bundleId: created.json.bundle.id,
      name: "Exam Week Plus",
      price: 900,
      quotaGb: 10,
      validityHours: 240,
      deviceLimit: 3,
    },
  });
  assert.equal(updated.response.status, 200);
  assert.equal(updated.json.bundle.name, "Exam Week Plus");
  assert.equal(updated.json.bundle.deviceLimit, 3);
  const deleted = await f.req("/api/admin/bundles/delete", {
    ...admin,
    method: "POST",
    body: { bundleId: created.json.bundle.id },
  });
  assert.equal(deleted.response.status, 200);
  const final = await f.req("/api/admin/dashboard", admin);
  assert.ok(
    !final.json.bundles.some((bundle) => bundle.id === created.json.bundle.id),
  );
  const actions = (await f.store.snapshot()).auditLogs.map((entry) =>
    entry.action
  );
  assert.ok(actions.includes("bundle.created"));
  assert.ok(actions.includes("bundle.updated"));
  assert.ok(actions.includes("bundle.deleted"));
});
test("administrators can edit built-in bundles", async (t) => {
  const f = await setup();
  t.after(f.close);
  const login = await f.req("/api/admin/login", {
      method: "POST",
      body: { pin: "9999" },
      origin: "http://admin.test",
    }),
    admin = { cookie: login.cookie, origin: "http://admin.test" };
  const updated = await f.req("/api/admin/bundles/update", {
    ...admin,
    method: "POST",
    body: {
      bundleId: "daily",
      name: "Daily Flex",
      price: 150,
      quotaGb: 2,
      validityHours: 36,
      deviceLimit: 2,
    },
  });
  assert.equal(updated.response.status, 200);
  assert.equal(updated.json.bundle.name, "Daily Flex");
  const dashboard = await f.req("/api/admin/dashboard", admin);
  assert.equal(
    dashboard.json.bundles.find((bundle) => bundle.id === "daily").price,
    150,
  );
  const state = await f.store.snapshot();
  assert.equal(state.bundleOverrides.daily.name, "Daily Flex");
  assert.ok(
    state.auditLogs.some((entry) =>
      entry.action === "bundle.updated" && entry.meta.bundleId === "daily"
    ),
  );
});
