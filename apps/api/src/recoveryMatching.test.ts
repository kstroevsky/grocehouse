import assert from "node:assert/strict";
import test from "node:test";
import { suggestRecoveryReceiptLine } from "./recoveryMatching.js";

test("recovery matching uses label, brand, and package evidence to rank a receipt line", () => {
  const suggestion = suggestRecoveryReceiptLine(
    {
      label: "Lipton Ice Tea Lemon",
      brand: "Lipton",
      packQuantity: { value: 1.5, unit: "l" },
    },
    [
      { id: "line:tea", rawText: "LIPTON ICE TEA LEMON 1,5L", packageQuantity: { value: 1.5, unit: "l" } },
      { id: "line:cola", rawText: "COCA COLA ZERO 1,5L", packageQuantity: { value: 1.5, unit: "l" } },
    ],
  );

  assert.equal(suggestion?.lineId, "line:tea");
  assert.deepEqual(suggestion?.reasons, ["label", "brand", "package_quantity"]);
});

test("recovery matching leaves near-identical receipt lines unresolved", () => {
  const suggestion = suggestRecoveryReceiptLine(
    { label: "Greek yogurt", packQuantity: { value: 500, unit: "g" } },
    [
      { id: "line:a", rawText: "GREEK YOGURT 500G", packageQuantity: { value: 500, unit: "g" } },
      { id: "line:b", rawText: "GREEK YOGURT 500G", packageQuantity: { value: 500, unit: "g" } },
    ],
  );

  assert.equal(suggestion, undefined);
});

test("package evidence can break a text tie without making quantity-only guesses", () => {
  const withText = suggestRecoveryReceiptLine(
    { label: "Orange juice", packQuantity: { value: 1, unit: "l" } },
    [
      { id: "line:small", rawText: "ORANGE JUICE", packageQuantity: { value: 500, unit: "ml" } },
      { id: "line:large", rawText: "ORANGE JUICE", packageQuantity: { value: 1, unit: "l" } },
    ],
  );
  assert.equal(withText?.lineId, "line:large");
  assert.ok(withText?.reasons.includes("package_quantity"));

  const quantityOnly = suggestRecoveryReceiptLine(
    { packQuantity: { value: 1, unit: "l" } },
    [{ id: "line:large", rawText: "UNKNOWN PRODUCT", packageQuantity: { value: 1, unit: "l" } }],
  );
  assert.equal(quantityOnly, undefined);
});

test("barcode printed in a receipt line is strong evidence for a suggestion", () => {
  const suggestion = suggestRecoveryReceiptLine(
    { barcode: "4000000000100" },
    [
      { id: "line:barcode", rawText: "ITEM 4000000000100" },
      { id: "line:other", rawText: "OTHER ITEM" },
    ],
  );

  assert.equal(suggestion?.lineId, "line:barcode");
  assert.deepEqual(suggestion?.reasons, ["barcode"]);
});

test("punctuation-only receipt text does not become an exact label match", () => {
  const suggestion = suggestRecoveryReceiptLine(
    { label: "Tea" },
    [{ id: "line:punctuation", rawText: "---" }],
  );

  assert.equal(suggestion, undefined);
});
