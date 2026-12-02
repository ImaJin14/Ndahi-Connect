// A promotion whose free bundle was saved from the earlier catalogue, after
// Unlimited is switched on (#596): the store can no longer give that bundle.
// Saving such a promotion is refused; an order placed while it stands records
// that the bundle couldn't be given, promises nothing on its receipt, and goes
// to staff for review as soon as it is paid. Nothing is dropped silently.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { storeState, reserveOrder, settleOrder, catalogue } from "../lib/device-store.mjs";
import { seedCatalogue } from "../lib/catalogue.mjs";
import { promotionInput, bonusPlan, BONUS_ARCHIVED } from "../lib/store-promotions.mjs";
import { issuePromotionBonus, bonusView } from "../lib/store-promotion-bonus.mjs";
import { storeReceipt } from "../lib/store-receipt.mjs";

const now = new Date("2026-11-29T10:00:00Z"), secret = "promotions-archived-bonus", text = { en: "Router", fr: "Routeur" };
// The earlier catalogue's plan as the promotion named it, and the catalogue once Unlimited is on.
const EARLIER = { id: "home-unlimited", name: "Unlimited Home", price: 30000, quotaGb: null, deviceLimit: 5, validityHours: 720 };
const input = (bonus, extra = {}) => ({ enabled: true, name: { en: "Black Friday", fr: "Black Friday" }, terms: text, productIds: ["ax1500"], salePrice: 100000,
  startsAt: "2026-11-26T23:00:00Z", endsAt: "2026-11-30T23:00:00Z", perNumberLimit: 1, bonus, ...extra });
function state() {
  const s = storeState({ bundles: [], vouchers: [], payments: [], customers: [{ id: "amina", phone: "670000001", name: "Amina Ndi" }], auditLogs: [], routerCommands: [] });
  seedCatalogue(s, now);
  Object.assign(s.storeSettings, { open: true, pickup: "Akwa", warranty: text, returns: text });
  s.storeProducts.push({ id: "ax1500", version: 1, sku: "AX1500", name: { en: "AX1500", fr: "AX1500" }, description: text, warranty: text, images: [], price: 120000, cost: 1, stock: 10, status: "published", categoryId: "" });
  // Saved before the switch, while the earlier plan was on sale: 45 days from the earlier catalogue.
  // (Since #345 a new promotion can't name a plan; one saved earlier keeps its plan, as this one does.)
  const bonus = { planId: EARLIER.id, validityHours: 45 * 24, startsAt: "customer_start", startWithinDays: 60 };
  const promotion = promotionInput(s, input(bonus), { id: "promo-bf", bonus, version: 1 }, new Date("2026-11-20T00:00:00Z"), [EARLIER]);
  s.storeSettings.promotions = [promotion];
  return s;
}
// After the switch the catalogue has no earlier plan.
const AFTER = [];

test("after the switch the store shows the offer without a free bundle, and the promotion can't be saved until an Unlimited bundle is chosen", () => {
  const s = state(), p = s.storeSettings.promotions[0];
  assert.equal(bonusPlan(s, p.bonus, AFTER), null);
  const product = catalogue(s, now, {}, AFTER).products.find((x) => x.id === "ax1500");
  assert.deepEqual([product.price, product.promotion.bonus], [100000, null], "the price stands; no free bundle is described");
  // Saving it as it is, live or as a draft, is refused with the form's warning.
  for (const enabled of [true, false])
    assert.throws(() => promotionInput(s, input(p.bonus, { enabled }), p, now, AFTER), (error) => error.status === 400 && error.message === BONUS_ARCHIVED);
  assert.equal(BONUS_ARCHIVED, "This free bundle was archived when Unlimited was switched on. Choose an Unlimited bundle.");
  // A new promotion can't name an earlier plan either.
  assert.throws(() => promotionInput(s, input(p.bonus), null, now, AFTER), { message: BONUS_ARCHIVED });
  // With an Unlimited bundle it saves, and the store describes it again.
  const repaired = promotionInput(s, input({ bundleId: "unlimited-30d-1", givenAt: "collection", startWithinDays: 60 }), p, now, AFTER);
  assert.deepEqual([repaired.bonus.bundleId, repaired.bonus.validityHours], ["unlimited-30d-1", 720]);
  Object.assign(p, repaired);
  assert.equal(catalogue(s, now, {}, AFTER).products.find((x) => x.id === "ax1500").promotion.bonus.planName, "Personal Unlimited");
});

test("an order placed while the bundle can't be given says so, promises nothing, and goes to staff once paid", () => {
  const s = state();
  const o = reserveOrder(s, { productId: "ax1500", quantity: 1, expectedPrice: 100000, name: "Amina", phone: "670000001", payerPhone: "670000001", network: "mtn", checkoutKey: randomUUID() },
    { now, secret, customerId: "amina", provider: "mock", plans: AFTER }).order;
  assert.equal(o.unitPrice, 100000, "the offer's price is charged");
  assert.deepEqual([o.promotion.bonus.planId, o.promotion.bonus.unavailable, o.promotion.bonus.plan], [EARLIER.id, true, undefined], "the order records that the bundle couldn't be given");
  assert.equal(bonusView(o).status, "needs_review", "the customer's order says it is being checked, not that it is coming");
  settleOrder(s, o, { status: "paid", transactionReference: o.payment.id, providerReference: "r-1", amount: o.payment.amount, currency: "XAF" }, now);
  // Paid: for staff to review now, not at collection.
  const outcome = issuePromotionBonus(s, o, now, { plan: undefined, code: () => "NC-NONE-0001" });
  assert.deepEqual([outcome.status, outcome.reason], ["needs_review", "plan_unavailable"]);
  assert.equal(s.vouchers.length, 0, "no bundle is invented");
  const note = s.auditLogs.find((a) => a.action === "store.promotion_bonus_needs_review");
  assert.deepEqual([note.meta.orderId, note.meta.planId], [o.id, EARLIER.id]);
  assert.equal(issuePromotionBonus(s, o, now, { plan: undefined, code: () => "x" }), null, "once");
  // The receipt lists what was paid for and no free bundle.
  assert.equal(storeReceipt(o, s.storeSettings).included, undefined);
  // Collection doesn't change it.
  o.status = "collected";
  assert.equal(issuePromotionBonus(s, o, now, { plan: undefined, code: () => "x" }), null);
  assert.equal(bonusView(o).status, "needs_review");
});
