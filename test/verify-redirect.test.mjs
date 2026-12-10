import test from "node:test";
import assert from "node:assert/strict";
import { createStaticServer } from "../static-server.mjs";

// #762: Create your PIN moved into the v2 Sign in page. Old /verify.html links
// (emails, bookmarks, the paid-guest step) open Sign in with the same query.
async function site(t, env = {}) {
  const server = createStaticServer("customer", { apiUrl: "https://api.test", env });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}
const get = (base, path) => fetch(base + path, { redirect: "manual" });

test("v2: an old /verify.html link opens Sign in with the same query (#762)", async (t) => {
  const base = await site(t);
  for (const [path, location] of [
    ["/verify.html?setup=checkout", "/login?setup=checkout"],
    ["/verify.html?setup=checkout&from=scan", "/login?setup=checkout&from=scan"],
    ["/verify.html", "/login"],
  ]) {
    const response = await get(base, path);
    assert.equal(response.status, 302, path);
    assert.equal(response.headers.get("location"), location, path);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("set-cookie"), null);
  }
  // The new address is the Sign in page itself, and the old script is gone.
  const signIn = await get(base, "/login?setup=checkout");
  assert.equal(signIn.status, 200);
  assert.match(await signIn.text(), /id="setupNotice"/);
  assert.equal((await get(base, "/verify.js")).status, 404);
  // Only the exact old page moves: a look-alike path is not redirected.
  assert.notEqual((await get(base, "/verify.html.bak")).status, 302);
});

test("v1 (kill switch) keeps its own Create your PIN page", async (t) => {
  for (const env of [{ UI_V2_OFF: "true" }, { CUSTOMER_UI_DEFAULT: "v1" }]) {
    const response = await get(await site(t, env), "/verify.html?setup=checkout");
    assert.equal(response.status, 200, JSON.stringify(env));
    assert.match(await response.text(), /id="verify"/);
  }
});
