import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeProductAliasLabel,
  normalizeRetailerScope,
  provisionalProductId,
} from "../productIdentity.js";

test("product identity normalization preserves German retailer and label matching", () => {
  assert.equal(normalizeProductAliasLabel("Straße"), "strasse");
  assert.equal(normalizeProductAliasLabel("Äpfel"), "aepfel");
  assert.equal(normalizeRetailerScope("E-CENTER PLÄRRER"), "e center");
  assert.equal(normalizeRetailerScope("Kaufland Nürnberg"), "kaufland");
});

test("portable provisional IDs preserve the existing SHA-256 identity", () => {
  assert.equal(provisionalProductId("E-CENTER PLÄRRER", "Äpfel"), "ocr:8c4075cc6daf706b828f");
  assert.equal(provisionalProductId("Kaufland", "Bio Äpfel"), "ocr:7a0c153b04f2fd4b2110");
  assert.equal(
    provisionalProductId("E-CENTER PLÄRRER", "Äpfel"),
    provisionalProductId("E-CENTER FÜRTH", "Aepfel"),
  );
  assert.notEqual(
    provisionalProductId("E-CENTER PLÄRRER", "Äpfel"),
    provisionalProductId("Kaufland", "Äpfel"),
  );
});
