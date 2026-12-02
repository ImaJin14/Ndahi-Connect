// The in-memory store's check of targeted loads (#283): with `verifyTargeted`
// (STORE_VERIFY_TARGETED=1 for a whole test run, `npm run test:targeted`), a
// targeted transaction also runs on the whole state and must give the same
// outcome. The guards catch a read of something that was not loaded at all;
// this catches a search of a partly loaded collection for a row its load left
// out, which otherwise reads as "no such row".
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createStore } from "../server.mjs";
import { firstDifference, stateDifference } from "../lib/store-selection.mjs";

async function seeded(verifyTargeted = true) {
  const store = createStore({ persistent: false, verifyTargeted });
  await store.transaction((s) => {
    s.customers.push({ id: "c1", phone: "670000001" }, { id: "c2", phone: "670000002" });
    s.vouchers.push({ id: "v1", customerId: "c1", status: "active" }, { id: "v2", customerId: "c2", status: "active" });
  });
  return store;
}
const ownBundles = [{ rows: { vouchers: { customerId: ["c1"] } } }];
const mismatch = (pattern) => (error) => error.code === "STORE_TARGETED_MISMATCH" && pattern.test(error.message);

test("a row the load left out fails the transaction, whatever it would have changed", async () => {
  const store = await seeded(), before = JSON.stringify(await store.snapshot());
  // It changes a loaded row…
  await assert.rejects(store.transaction((s) => { s.vouchers.find((v) => v.id === "v1").note = s.vouchers.some((v) => v.id === "v2") ? "found" : "missing"; }, { load: ownBundles }),
    mismatch(/state\.vouchers\[v1\]\.note: "found" on the whole state, "missing" on the targeted load/));
  // …only the row that was left out…
  await assert.rejects(store.transaction((s) => { for (const v of s.vouchers) v.seen = true; }, { load: ownBundles }), mismatch(/state\.vouchers\[v2\]\.seen/));
  // …what the callback returns…
  await assert.rejects(store.transaction((s) => s.vouchers.length, { load: ownBundles }), mismatch(/returned: 2 on the whole state, 1 on the targeted load/));
  // …or what it throws.
  await assert.rejects(store.transaction((s) => { if (!s.vouchers.some((v) => v.id === "v2")) throw Object.assign(Error("No such bundle."), { status: 404 }); }, { load: ownBundles }),
    mismatch(/thrown: undefined on the whole state/));
  assert.equal(JSON.stringify(await store.snapshot()), before, "nothing was saved");
  assert.equal(store.stats.mismatches.length, 4);
});

test("a load that covers the callback passes, and what each run makes up is not a difference", async () => {
  const store = await seeded();
  const value = await store.transaction((s) => {
    s.vouchers.find((v) => v.id === "v1").note = "kept";
    s.routerCommands.push({ id: randomUUID(), token: randomUUID().replaceAll("-", ""), at: new Date().toISOString(), code: `NC-${randomUUID().slice(0, 4).toUpperCase()}-${randomUUID().slice(0, 4).toUpperCase()}` });
    return { done: true, at: new Date() };
  }, { load: [{ rows: { vouchers: { id: ["v1"] }, routerCommands: { id: ["none"] } } }] });
  assert.equal(value.done, true);
  const s = await store.snapshot();
  assert.deepEqual([s.vouchers.find((v) => v.id === "v1").note, s.routerCommands.length], ["kept", 1]);
  // The same error on both is the callback's own answer, passed on as it is.
  await assert.rejects(store.transaction(() => { throw Object.assign(Error("Not allowed."), { status: 403 }); }, { load: ownBundles }), (error) => error.status === 403 && !error.code);
  assert.deepEqual([store.stats.mismatches.length, store.stats.targeted], [0, 1]);
});

test("housekeeping outside the load is allowed only where the transaction declares it", async () => {
  const store = await seeded();
  const tidy = (s) => { for (const v of s.vouchers) if (v.status === "active") v.checked = true; };
  const run = (options) => store.transaction((s) => { tidy(s); s.vouchers.find((v) => v.id === "v1").note = "x"; }, { load: ownBundles, ...options });
  await assert.rejects(run(), mismatch(/state\.vouchers\[v2\]\.checked/));
  await run({ tidy });
  assert.deepEqual((await store.snapshot()).vouchers.map((v) => [v.id, v.checked, v.note]), [["v1", true, "x"], ["v2", true, undefined]], "the whole-state run is the one kept");
});

test("a row housekeeping adds outside the load is allowed, like a row it changes", async () => {
  const store = await seeded();
  // Housekeeping expires c2's bundle and queues its disconnection; the request loaded only c1's.
  const tidy = (s) => { for (const v of s.vouchers) if (v.customerId === "c2" && v.status === "active") { v.status = "expired"; s.routerCommands.push({ id: `router:disconnect_voucher:${v.id}`, status: "queued" }); } };
  const run = (extra, options) => store.transaction((s) => { tidy(s); extra?.(s); }, { load: [{ rows: { vouchers: { customerId: ["c1"] }, routerCommands: { id: ["none"] } } }], ...options });
  await assert.rejects(run(), mismatch(/state\.vouchers\[v2\]\.status/));
  await run(null, { tidy });
  assert.deepEqual((await store.snapshot()).routerCommands.map((c) => c.id), ["router:disconnect_voucher:v2"], "the whole-state run is kept");
  // A command the callback itself adds only on the whole state is still a difference.
  const again = await seeded();
  await assert.rejects(again.transaction((s) => { tidy(s); if (s.vouchers.length > 1) s.routerCommands.push({ id: "router:sync_usage:global", status: "queued" }); },
    { load: [{ rows: { vouchers: { customerId: ["c1"] }, routerCommands: { id: ["none"] } } }], tidy }), mismatch(/state\.routerCommands \(rows added\)/));
});

test("a transaction that falls back is not compared, and without the option nothing is", async () => {
  const store = await seeded();
  // Reads a collection it did not load: rerun on the whole state, as always.
  assert.equal(await store.transaction((s) => s.customers.length + s.vouchers.length, { load: ownBundles }), 4);
  assert.deepEqual([store.stats.fullFallbacks, store.stats.mismatches.length], [1, 0]);
  const plain = await seeded(false);
  assert.equal(await plain.transaction((s) => s.vouchers.length, { load: ownBundles }), 1, "the targeted result, unchecked");
});

test("differences are reported by row and field; ids, tokens, codes and times a run makes up are not differences", () => {
  assert.equal(firstDifference({ a: [1, { b: "x" }] }, { a: [1, { b: "y" }] }), 'returned.a.1.b: "x" on the whole state, "y" on the targeted load');
  assert.equal(firstDifference({ id: randomUUID(), at: "2031-01-01T10:00:00.000Z", code: "NC-ABCD-2345", pin: "482916" },
    { id: randomUUID(), at: "2031-01-01T10:00:00.250Z", code: "NC-WXYZ-6789", pin: "135790" }), null);
  assert.match(firstDifference({ status: "queued" }, { status: "failed" }), /returned\.status/);
  // Two salted hashes of the same PIN differ in every run, whatever their salts look like (#680);
  // a hash where the other run has none, or other parameters, is a difference.
  const salted = (parameters, salt, digest) => ["", "argon2id", "v=19", parameters, salt, digest].join("$");
  const one = salted("m=65536,t=3,p=4", "abcdefghijklmnopqrstuv", "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq");
  assert.equal(firstDifference({ pinHash: one }, { pinHash: salted("m=65536,t=3,p=4", "qrstuvwxyzabcdefghijkl", "zyxwvutsrqponmlkjihgfedcbaZYXWVUTSRQPONMLKJ") }), null);
  assert.match(firstDifference({ pinHash: one }, { pinHash: "x" }), /pinHash/);
  assert.match(firstDifference({ pinHash: one }, { pinHash: salted("m=1024,t=1,p=1", "abcdefghijklmnopqrstuv", "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq") }), /pinHash/);
  // A token inside a link is made up; two ids that merely differ are not, however long.
  assert.equal(firstDifference("https://portal.test/connect.html?action=connect#qr=SeZMlyLGY5mM5We8gWWr33mG7THZyZ495OO73P-SIXY",
    "https://portal.test/connect.html?action=connect#qr=teA_JHiVcN2juqSbYV0-pqbKdUS4DKXjrI4q1T9rcfM"), null);
  assert.match(firstDifference("router:disconnect_wifi_device:mine-done", "router:disconnect_wifi_device:mine-old1"), /returned: /);
  assert.match(firstDifference({ id: "router:sync_voucher:v1" }, { id: "router:sync_voucher:v2" }), /returned\.id/);
  assert.equal(firstDifference("$argon2id$v=19$m=65536,t=3,p=4$c29tZVNhbHRWYWx1ZTEyMzQ1$Qm9keU9mVGhlSGFzaFZhbHVlMTIzNDU2Nzg5MA", "$argon2id$v=19$m=65536,t=3,p=4$b3RoZXJTYWx0VmFsdWU5ODc2$QW5vdGhlckhhc2hWYWx1ZTk4NzY1NDMyMTBhYg"), null);
  assert.match(firstDifference({ at: "2031-01-01T10:00:00Z" }, { at: "2031-01-01T12:00:00Z" }), /returned\.at/, "two hours apart is not the clock");
  const base = { vouchers: [{ id: "v1", n: 1 }, { id: "v2", n: 1 }], zone: { status: "online" } };
  const whole = { vouchers: [{ id: "v2", n: 1 }, { id: "v1", n: 2 }, { id: randomUUID(), n: 0 }], zone: { status: "online" } };
  assert.equal(stateDifference({ base, whole, targeted: { vouchers: [{ id: "v1", n: 2 }, { id: "v2", n: 1 }, { id: randomUUID(), n: 0 }], zone: { status: "online" } } }), null,
    "rows are matched by id; added rows by their place");
  assert.match(stateDifference({ base, whole, targeted: { vouchers: [{ id: "v1", n: 2 }, { id: "v2", n: 1 }], zone: { status: "online" } } }), /state\.vouchers \(rows added\)/);
  assert.match(stateDifference({ base, whole, targeted: { ...whole, zone: { status: "down" } } }), /state\.zone\.status/);
  assert.equal(stateDifference({ base, whole: { ...whole, sessions: [] }, targeted: { ...whole } }), null, "a missing collection is an empty one");
});
