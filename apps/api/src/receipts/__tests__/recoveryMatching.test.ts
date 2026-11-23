import assert from "node:assert/strict";
import test from "node:test";
import { suggestRecoveryReceiptLine, suggestRecoveryReceiptLines } from "../recoveryMatching.js";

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

test("global matching gives a contested line to the stronger candidate only", () => {
  const suggestions = suggestRecoveryReceiptLines(
    [
      {
        id: "candidate:strong",
        label: "Lipton Ice Tea Lemon",
        brand: "Lipton",
        packQuantity: { value: 1.5, unit: "l" },
      },
      { id: "candidate:weak", label: "Lipton Ice Tea Lemon" },
    ],
    [{ id: "line:tea", rawText: "LIPTON ICE TEA LEMON 1,5L", packageQuantity: { value: 1.5, unit: "l" } }],
  );

  assert.equal(suggestions.get("candidate:strong")?.lineId, "line:tea");
  assert.equal(suggestions.has("candidate:weak"), false);
});

test("global matching can choose a candidate's second-best line to maximize the joint assignment", () => {
  const suggestions = suggestRecoveryReceiptLines(
    [
      {
        id: "candidate:flexible",
        label: "Alpha Product",
        brand: "Brand",
        packQuantity: { value: 1, unit: "l" },
      },
      { id: "candidate:specific", label: "Alpha Brand Product", brand: "Brand" },
    ],
    [
      { id: "line:shared", rawText: "ALPHA BRAND PRODUCT 1L", packageQuantity: { value: 1, unit: "l" } },
      { id: "line:alternative", rawText: "ALPHA PRODUCT 500G", packageQuantity: { value: 500, unit: "g" } },
    ],
  );

  assert.equal(suggestions.get("candidate:flexible")?.lineId, "line:alternative");
  assert.equal(suggestions.get("candidate:specific")?.lineId, "line:shared");
});

test("identical candidates competing for one line remain unresolved", () => {
  const suggestions = suggestRecoveryReceiptLines(
    [
      { id: "candidate:first", label: "Greek yogurt 500g" },
      { id: "candidate:second", label: "Greek yogurt 500g" },
    ],
    [{ id: "line:yogurt", rawText: "GREEK YOGURT 500G" }],
  );

  assert.equal(suggestions.size, 0);
});

test("equally good global assignments remain unresolved", () => {
  const suggestions = suggestRecoveryReceiptLines(
    [
      { id: "candidate:first", label: "Greek yogurt 500g" },
      { id: "candidate:second", label: "Greek yogurt 500g" },
    ],
    [
      { id: "line:first", rawText: "GREEK YOGURT 500G" },
      { id: "line:second", rawText: "GREEK YOGURT 500G" },
    ],
  );

  assert.equal(suggestions.size, 0);
});

test("global matching leaves weak and impossible evidence unresolved", () => {
  const suggestions = suggestRecoveryReceiptLines(
    [
      { id: "candidate:quantity-only", packQuantity: { value: 1, unit: "l" } },
      { id: "candidate:unmatched", label: "Completely different product" },
    ],
    [{ id: "line:juice", rawText: "ORANGE JUICE 1L", packageQuantity: { value: 1, unit: "l" } }],
  );

  assert.equal(suggestions.size, 0);
});

test("global matching handles empty inputs and preserves single-candidate behavior", () => {
  assert.equal(suggestRecoveryReceiptLines([], [{ id: "line:tea", rawText: "LIPTON TEA" }]).size, 0);
  assert.equal(suggestRecoveryReceiptLines([{ id: "candidate:tea", label: "Lipton tea" }], []).size, 0);

  const evidence = { label: "Lipton tea", brand: "Lipton" };
  const lines = [{ id: "line:tea", rawText: "LIPTON TEA" }];
  assert.deepEqual(
    suggestRecoveryReceiptLines([{ id: "candidate:tea", ...evidence }], lines).get("candidate:tea"),
    suggestRecoveryReceiptLine(evidence, lines),
  );
});
