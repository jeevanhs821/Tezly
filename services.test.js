import test from "node:test";
import assert from "node:assert/strict";
import { products } from "./data.js";
import { canCancel, createSession, priceCart, refundDecision, resolveLocation, rules, searchProducts, simulateOrder } from "./services.js";

test("location resolves a selected delivery area and does not claim service without one", () => {
  assert.equal(resolveLocation("").serviceable, false);
  assert.equal(resolveLocation("A place outside demo zones").serviceable, false);
  assert.equal(resolveLocation("Kondapur").etaMinutes, 10);
});

test("catalogue search, category filters, and sort order are deterministic", () => {
  assert.deepEqual(searchProducts(products, "mango").map((p) => p.id), [5]);
  assert.ok(searchProducts(products, "", "Bakery").every((p) => p.category === "Bakery"));
  const sorted = searchProducts(products, "", "", "price-low");
  assert.ok(sorted[0].price <= sorted.at(-1).price);
});

test("server pricing applies stock caps and unavailable lines", () => {
  const priced = priceCart([{ id: 3, qty: 20 }, { id: 14, qty: 1 }], products);
  assert.equal(priced.lines[0].qty, 6);
  assert.equal(priced.outcomes[0].status, "capped");
  assert.deepEqual(priced.dropped, [14]);
});

test("pricing includes delivery, handling, small-cart and threshold waiver rules", () => {
  const small = priceCart([{ id: 6, qty: 1 }], products);
  assert.equal(small.bill.deliveryFee, rules.deliveryFee);
  assert.equal(small.bill.handlingFee, rules.handlingFee);
  assert.equal(small.bill.smallCartFee, rules.smallCartFee);
  const qualifying = priceCart([{ id: 9, qty: 2 }], products);
  assert.equal(qualifying.bill.deliveryFee, 0);
  assert.equal(qualifying.bill.deliveryFeeWaived, true);
});

test("checkout requires address and returns changed cart before creating a payment session", () => {
  assert.throws(() => createSession({ lines: [{ id: 1, qty: 1 }], catalogue: products }), /address/i);
  assert.equal(createSession({ address: {}, lines: [{ id: 1, qty: 1 }, { id: 14, qty: 1 }], catalogue: products }).changed, true);
  const ready = createSession({ address: { area: "Madhapur" }, lines: [{ id: 1, qty: 1 }], catalogue: products, now: 1000 });
  assert.equal(ready.changed, false);
  assert.equal(ready.session.expiresAt, 1000 + 15 * 60_000);
  assert.equal(ready.session.bill.lines[0].id, 1);
});

test("order stages progress over time and cancellation closes after packing", () => {
  const placed = 1_000_000;
  assert.equal(simulateOrder(placed, placed).status, "placed");
  assert.equal(simulateOrder(placed, placed + 2 * rules.stageSeconds * 1000).status, "packing");
  assert.equal(simulateOrder(placed, placed + 5 * rules.stageSeconds * 1000).status, "delivered");
  assert.equal(canCancel("confirmed"), true);
  assert.equal(canCancel("packing"), false);
});

test("support refunds auto-approve only for small, recent delivered orders", () => {
  const now = 1_000_000_000;
  assert.equal(refundDecision({ status: "delivered", deliveredAt: now - 1000, itemsTotal: 250 }, 50, now), "auto_approved");
  assert.equal(refundDecision({ status: "delivered", deliveredAt: now - 1000, itemsTotal: 250 }, 101, now), "needs_review");
  assert.equal(refundDecision({ status: "packing", deliveredAt: null, itemsTotal: 250 }, 50, now), "needs_review");
});
