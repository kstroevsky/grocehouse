import assert from "node:assert/strict";
import test from "node:test";
import type { PriceHistoryItem } from "../../api";
import { euro, formatProductValue, isUnresolvedProductId, paidUnitPriceLabel, priceBasisLabel, quantity } from "../displayFormatting";

function priceWithBasis(basis: PriceHistoryItem["basis"]): PriceHistoryItem {
  return {
    id: "price-1",
    purchaseLineId: "line-1",
    productId: "product-1",
    displayName: "Milk",
    rawText: "MILK",
    storeName: "Store",
    observedAt: "2026-11-22T12:00:00.000Z",
    paidMinor: 199,
    currency: "EUR",
    basis,
  };
}

test("receipt and inventory display formatting preserves existing locale and quantity output", () => {
  assert.equal(euro(1234), "12,34 €");
  assert.equal(quantity(2, "piece"), "2×");
  assert.equal(quantity(1.5, "kg"), "1.5 kg");
});

test("unresolved product ids preserve OCR and fixture placeholders", () => {
  assert.equal(isUnresolvedProductId(), true);
  assert.equal(isUnresolvedProductId("ocr:milk"), true);
  assert.equal(isUnresolvedProductId("fixture:milk"), true);
  assert.equal(isUnresolvedProductId("product-1"), false);
});

test("product field values preserve readable scalar and structured rendering", () => {
  assert.equal(formatProductValue(null), "Unknown");
  assert.equal(formatProductValue("organic"), "organic");
  assert.equal(formatProductValue(3), "3");
  assert.equal(formatProductValue({ source: "label" }), '{\n  "source": "label"\n}');
});

test("price history basis labels preserve package, piece, and normalized quantity wording", () => {
  const paid = { minor: 199, currency: "EUR" as const };
  assert.equal(priceBasisLabel(priceWithBasis({ kind: "line", paid })), "receipt line");
  assert.equal(priceBasisLabel(priceWithBasis({ kind: "package", paid, packages: 2 })), "2 packages");
  assert.equal(priceBasisLabel(priceWithBasis({ kind: "piece", paid, pieces: 1 })), "1 piece");
  assert.equal(priceBasisLabel(priceWithBasis({ kind: "mass", paid, quantity: { value: 750, unit: "g" } })), "750 g");
  assert.equal(priceBasisLabel(priceWithBasis({ kind: "volume", paid, quantity: { value: 500, unit: "ml" } })), "500 ml");
});

function observedPrice(basis: PriceHistoryItem["basis"], paidMinor = basis.paid.minor): PriceHistoryItem {
  return {
    ...priceWithBasis(basis),
    paidMinor,
  };
}

test("unit-price display normalizes recorded piece, mass, and volume quantities", () => {
  const cases: Array<[PriceHistoryItem["basis"], RegExp]> = [
    [{ kind: "piece", paid: { minor: 100, currency: "EUR" }, pieces: 3 }, /^≈0,33.*€ \/ piece$/],
    [{ kind: "mass", paid: { minor: 250, currency: "EUR" }, quantity: { value: 500, unit: "g" } }, /^5,00.*€ \/ kg$/],
    [{ kind: "mass", paid: { minor: 600, currency: "EUR" }, quantity: { value: 0.75, unit: "kg" } }, /^8,00.*€ \/ kg$/],
    [{ kind: "volume", paid: { minor: 300, currency: "EUR" }, quantity: { value: 750, unit: "ml" } }, /^4,00.*€ \/ l$/],
    [{ kind: "volume", paid: { minor: 300, currency: "EUR" }, quantity: { value: 1.5, unit: "l" } }, /^2,00.*€ \/ l$/],
  ];
  for (const [basis, expected] of cases) {
    assert.match(paidUnitPriceLabel(observedPrice(basis)) ?? "", expected);
  }
});

test("unit price requires valid comparable evidence from the original paid basis", () => {
  const paid = { minor: 250, currency: "EUR" as const };
  const invalid: PriceHistoryItem[] = [
    observedPrice({ kind: "line", paid }),
    observedPrice({ kind: "package", paid, packages: 2 }),
    observedPrice({ kind: "piece", paid, pieces: 0 }),
    observedPrice({ kind: "piece", paid, pieces: -2 }),
    observedPrice({ kind: "mass", paid, quantity: { value: -1, unit: "g" } }),
    observedPrice({ kind: "mass", paid, quantity: { value: 1, unit: "ml" } }),
    observedPrice({ kind: "volume", paid, quantity: { value: Number.NaN, unit: "ml" } }),
    observedPrice({ kind: "volume", paid, quantity: { value: Number.POSITIVE_INFINITY, unit: "l" } }),
    observedPrice({ kind: "piece", paid, pieces: 1 }, 200),
    observedPrice({ kind: "piece", paid, pieces: 1 }, -1),
    { ...observedPrice({ kind: "piece", paid, pieces: 1 }), currency: "USD" as PriceHistoryItem["currency"] },
  ];
  for (const item of invalid) assert.equal(paidUnitPriceLabel(item), null);
  assert.match(paidUnitPriceLabel(observedPrice({
    kind: "piece", paid: { minor: 0, currency: "EUR" }, pieces: 1,
  })) ?? "", /^0,00.*€ \/ piece$/);
});
