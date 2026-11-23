import assert from "node:assert/strict";
import test from "node:test";
import {
  conversionProvenanceSchema,
  externalProductSearchRequestSchema,
  productConversionEdgeRequestSchema,
  productUnitPreferencesRequestSchema,
  unitSchema,
  usdaMapRequestSchema,
  usdaSearchRequestSchema,
} from "@groceries/contracts";

test("conversion edges require a coherent unit pair and factor for complete conversions", () => {
  const valid = {
    id: "conversion-001",
    fromUnit: "kg",
    toUnit: "g",
    factor: 1000,
    status: "exact",
    provenance: { kind: "package-label" },
  };
  assert.deepEqual(productConversionEdgeRequestSchema.parse(valid), valid);
  assert.equal(productConversionEdgeRequestSchema.safeParse({ ...valid, id: "" }).success, false);
  assert.equal(productConversionEdgeRequestSchema.safeParse({ ...valid, toUnit: "kg" }).success, false);
  assert.equal(productConversionEdgeRequestSchema.safeParse({ ...valid, factor: undefined }).success, false);
  assert.deepEqual(
    productConversionEdgeRequestSchema.parse({ ...valid, status: "incomplete", factor: undefined }),
    { ...valid, status: "incomplete", factor: undefined },
  );
  assert.deepEqual(conversionProvenanceSchema.parse({ kind: "  package-label  " }), { kind: "package-label" });
  assert.equal(conversionProvenanceSchema.safeParse({ kind: " " }).success, false);
  assert.equal(unitSchema.parse("kg"), "kg");
});

test("unit preferences preserve explicit null and product searches normalize input", () => {
  const preferences = { preferredUseUnit: null, preferredShoppingUnit: "kg" };
  assert.deepEqual(productUnitPreferencesRequestSchema.parse(preferences), preferences);
  assert.deepEqual(externalProductSearchRequestSchema.parse({ query: "  oat milk  " }), { query: "oat milk" });
  assert.deepEqual(usdaSearchRequestSchema.parse({ query: "  rolled oats  " }), { query: "rolled oats" });
  assert.deepEqual(usdaMapRequestSchema.parse({ fdcId: 123 }), { fdcId: 123 });
  assert.equal(usdaMapRequestSchema.safeParse({ fdcId: 0 }).success, false);
});
