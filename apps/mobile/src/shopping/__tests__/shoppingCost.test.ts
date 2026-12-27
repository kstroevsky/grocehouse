import assert from "node:assert/strict";
import test from "node:test";
import type { PriceHistoryItem, ShoppingIntent } from "../../api";
import { estimateShoppingCost, shoppingPrices } from "../shoppingCost";

const item: ShoppingIntent = {
  id: "request", productId: "rice", productName: "Rice", origin: { kind: "explicit_user" },
  quantityStatus: "exact", quantity: { value: 1.5, unit: "kg" }, unit: "kg", state: "active", resolution: null,
  createdAt: "2026-11-30", updatedAt: "2026-11-30", createdByMemberId: "one", resolvedByMemberId: null,
  resolvedAt: null, sourceMovementId: null,
};
const price: PriceHistoryItem = {
  id: "price", purchaseLineId: "line", productId: "rice", displayName: "Rice", rawText: "Rice", storeName: "Shop",
  observedAt: "2026-11-28T15:00:00Z", paidMinor: 199, currency: "EUR",
  basis: { kind: "mass", paid: { minor: 199, currency: "EUR" }, quantity: { value: 750, unit: "g" } },
};
const catalog = new Map([["rice", true], ["milk", true], ["eggs", true]]);
function estimate(items: ShoppingIntent[], history: PriceHistoryItem[], all = items) {
  return estimateShoppingCost(items, all, shoppingPrices(history, catalog));
}

test("estimates exact compatible quantities from receipt lines and rounds once per requested item", () => {
  const milk: ShoppingIntent = { ...item, id: "r2", productId: "milk", quantity: { value: 250, unit: "ml" }, unit: "ml" };
  const eggs: ShoppingIntent = { ...item, id: "r3", productId: "eggs", quantity: { value: 2, unit: "piece" }, unit: "piece" };
  const result = estimate([item, milk, eggs], [
    price,
    { ...price, productId: "milk", basis: { kind: "volume", quantity: { value: 1, unit: "l" }, paid: price.basis.paid } },
    { ...price, productId: "eggs", basis: { kind: "piece", pieces: 3, paid: price.basis.paid } },
  ]);
  assert.deepEqual([...result.lines.values()], [{ minor: 398 }, { minor: 50 }, { minor: 133 }]);
  assert.equal(result.total, 581);
  assert.equal(result.priced, 3);
});

test("a hidden overlapping request blocks double counting while resolved requests have no effect", () => {
  const second: ShoppingIntent = { ...item, id: "recipe", origin: { kind: "recipe" } };
  const hidden = estimate([item], [price], [item, second]);
  assert.equal(hidden.total, null);
  assert.equal(hidden.priced, 0);
  assert.equal(estimate([item, second], [price]).total, null);
  assert.equal(estimate([item], [price], [item, { ...second, state: "resolved" }]).total, 398);
});

test("a newer unsupported basis or tied conflicting rate cannot be replaced with a convenient price", () => {
  const other: PriceHistoryItem = { ...price, id: "other", purchaseLineId: "other-line",
    basis: { kind: "mass", quantity: { value: 1, unit: "kg" }, paid: price.basis.paid } };
  assert.equal(estimate([item], [price, other]).total, null);
  const latest = { ...price, observedAt: "2026-11-29T15:00:00Z" };
  assert.equal(estimate([item], [price, other, latest]).total, 398);
  assert.equal(estimate([item], [latest, other, price]).total, 398);
  assert.equal(estimate([item], [price, { ...latest, basis: { kind: "package", packages: 1, paid: price.basis.paid } }]).total, null);
});

test("missing, invalid or incomparable evidence stays unpriced while an explicit zero is preserved", () => {
  for (const request of [{ ...item, quantity: null }, { ...item, quantityStatus: "estimated" as const },
    { ...item, unit: "l" as const, quantity: { value: 1, unit: "l" as const } },
    { ...item, quantity: { value: NaN, unit: "kg" as const } }]) {
    assert.equal(estimate([request], [price]).total, null);
  }
  for (const invalid of [{ ...price, purchaseLineId: "" }, { ...price, storeName: "  " }, { ...price, paidMinor: 200 },
    { ...price, currency: "USD" as "EUR" }, { ...price, productId: "other" }, { ...price, observedAt: "invalid" }]) {
    assert.equal(estimate([item], [invalid]).total, null);
  }
  assert.equal(estimate([item], []).total, null);
  assert.equal(estimate([item], [{ ...price, paidMinor: 0, basis: { ...price.basis, paid: { minor: 0, currency: "EUR" } } }]).total, 0);
});

test("half cents round up after scaling the paid amount, without a floating unit-price intermediate", () => {
  const prior: PriceHistoryItem = { ...price, paidMinor: 113,
    basis: { kind: "mass", paid: { minor: 113, currency: "EUR" }, quantity: { value: 102, unit: "g" } } };
  const half: ShoppingIntent = { ...item, quantity: { value: 0.051, unit: "kg" } };
  assert.equal(estimate([half], [prior]).total, 57);
  assert.equal(estimate([{ ...half, quantity: { value: 0.050999, unit: "kg" } }], [prior]).total, 56);
});
