import assert from "node:assert/strict";
import test from "node:test";
import { euro, formatProductValue, isUnresolvedProductId, quantity } from "./displayFormatting";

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
