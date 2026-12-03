// A bundle bought or given that hasn't started (owner, 3 Dec): it never reads
// "still active", and a running bundle beside it is the one Home shows.
import test from "node:test";
import assert from "node:assert/strict";
import { blank } from "../server.mjs";
import { activeSubscription, subscriptionPurchaseAccess, waitingSubscription } from "../lib/subscription-policy.mjs";
import { bundleStatus } from "../lib/bundle-status.mjs";

const now = new Date("2026-12-03T05:00:00Z");
const hours = (n) => new Date(+now + n * 36e5).toISOString();
const unlimited = (extra) => ({ customerId: "c1", planId: "pu", accessType: "personal_unlimited", deviceSlots: 1, deviceLimit: 1, quotaBytes: null, usedBytes: 0, validityHours: 5, ...extra });
const waiting = () => unlimited({ id: "wait", status: "available", startsOnFirstConnection: true, activatedAt: null, expiresAt: null });
const state = (...vouchers) => {
  const s = blank();
  s.customers.push({ id: "c1", phone: "670001245", status: "active" });
  s.bundles.push({ id: "pu", name: "Personal Unlimited", validityHours: 168, accessType: "personal_unlimited", quotaGb: null });
  s.vouchers.push(...vouchers);
  return s;
};

test("a running bundle comes first, wherever a waiting one sits", () => {
  const s = state(waiting(), unlimited({ id: "run", status: "active", activatedAt: hours(-100), expiresAt: hours(60) }));
  assert.equal(activeSubscription(s, "c1", now).id, "run");
  assert.equal(waitingSubscription(s, "c1").id, "wait");
  const snapshot = bundleStatus(s, s.customers[0], now);
  assert.equal(snapshot.activeId, "run");
  assert.equal(snapshot.bundle.id, "run");
  assert.equal(snapshot.bundle.waiting, undefined);
  // Once it ends, the waiting one is the customer's bundle again.
  s.vouchers[1].expiresAt = hours(-1);
  assert.equal(activeSubscription(s, "c1", now).id, "wait");
});

test("a waiting bundle says it hasn't started, with its own length", () => {
  const s = state(unlimited({ id: "ended", status: "expired", activatedAt: hours(-17), expiresAt: hours(-12), usedBytes: 1.1e9 }), waiting());
  const snapshot = bundleStatus(s, s.customers[0], now);
  assert.equal(snapshot.bundle.id, "wait");
  assert.equal(snapshot.bundle.status, "available");
  assert.equal(snapshot.bundle.waiting, true);
  assert.equal(snapshot.bundle.validityHours, 5, "the voucher's own 5 hours, not the plan's 7 days");
  const access = subscriptionPurchaseAccess(s, s.customers[0], now);
  assert.equal(access.allowed, false);
  assert.equal(access.code, "ACTIVE_BUNDLE_EXISTS", "clients keep the code they know");
  assert.equal(access.waiting, true);
  assert.doesNotMatch(access.message, /still active/);
  assert.match(access.message, /waiting to start/);
});

test("a running bundle keeps the still-active message and no waiting flag", () => {
  const s = state(unlimited({ id: "run", status: "active", activatedAt: hours(-1), expiresAt: hours(4) }));
  const access = subscriptionPurchaseAccess(s, s.customers[0], now);
  assert.equal(access.waiting, undefined);
  assert.match(access.message, /still active/);
  assert.equal(bundleStatus(s, s.customers[0], now).bundle.waiting, undefined);
});
