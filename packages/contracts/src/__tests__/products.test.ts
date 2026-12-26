import assert from "node:assert/strict";
import test from "node:test";
import {
  createManualProductRequestSchema,
  conversionProvenanceSchema,
  externalProductSearchRequestSchema,
  externalProductImportRequestSchema,
  manualProductFieldCommandSchema,
  manualProductFieldRequestSchema,
  globalGtin,
  normalizeGtin,
  productConversionEdgeRequestSchema,
  productNutritionSchema,
  productUnitPreferencesRequestSchema,
  unitSchema,
  usdaMapRequestSchema,
  usdaSearchRequestSchema,
} from "@groceries/contracts";

test("scanned UPC-E codes use the same validated GTIN normalization as catalog imports", () => {
  assert.equal(normalizeGtin("04252614", "upc_e"), "042100005264");
  assert.equal(normalizeGtin(" 4006 3813-33931 "), "4006381333931");
  assert.throws(() => normalizeGtin("04252615", "upc_e"), /check digit/);
  assert.throws(() => normalizeGtin("24252614", "upc_e"), /number system/);
  assert.deepEqual(
    externalProductImportRequestSchema.parse({ barcode: "04252614", barcodeType: "upc_e" }),
    { barcode: "04252614", barcodeType: "upc_e" },
  );
  assert.equal(externalProductImportRequestSchema.safeParse({ barcode: "04252614", barcodeType: "ean8" }).success, false);
});

test("manual household product names are normalized and limited to 150 characters", () => {
  assert.deepEqual(
    createManualProductRequestSchema.parse({ displayName: "  Fresh   basil\n  leaves  " }),
    { displayName: "Fresh basil leaves" },
  );
  assert.equal(createManualProductRequestSchema.parse({ displayName: "x".repeat(150) }).displayName.length, 150);
  for (const displayName of ["", " \t ", "x".repeat(151), 42, null]) {
    assert.equal(createManualProductRequestSchema.safeParse({ displayName }).success, false);
  }
  assert.equal(createManualProductRequestSchema.safeParse({ displayName: "Mint", extra: true }).success, false);
});

test("manual product facts accept verified text and per-100-g nutrition only", () => {
  assert.deepEqual(
    manualProductFieldRequestSchema.parse({ fieldName: "ingredients", value: "  Milk, cocoa  " }),
    { fieldName: "ingredients", value: "Milk, cocoa" },
  );
  assert.deepEqual(
    manualProductFieldRequestSchema.parse({ fieldName: "allergens", value: "  Contains milk  " }),
    { fieldName: "allergens", value: "Contains milk" },
  );
  assert.deepEqual(
    manualProductFieldRequestSchema.parse({
      fieldName: "nutriments",
      value: {
        "energy-kcal_100g": 64,
        proteins_100g: 3.4,
        fat_100g: 3.6,
        carbohydrates_100g: null,
      },
    }),
    {
      fieldName: "nutriments",
      value: {
        "energy-kcal_100g": 64,
        proteins_100g: 3.4,
        fat_100g: 3.6,
        carbohydrates_100g: null,
      },
    },
  );
  assert.equal(manualProductFieldRequestSchema.safeParse({ fieldName: "allergens", value: "   " }).success, false);
  assert.equal(manualProductFieldRequestSchema.safeParse({
    fieldName: "nutriments",
    value: {
      "energy-kcal_100g": null,
      proteins_100g: null,
      fat_100g: null,
      carbohydrates_100g: null,
    },
  }).success, false);
  assert.equal(manualProductFieldRequestSchema.safeParse({
    fieldName: "nutriments",
    value: {
      "energy-kcal_100g": -1,
      proteins_100g: null,
      fat_100g: null,
      carbohydrates_100g: null,
    },
  }).success, false);
});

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

test("global barcode comparison respects carrier, restricted scope, padding and case indicators", () => {
  assert.equal(globalGtin("04252614", "upc_e"), "042100005264");
  assert.throws(() => globalGtin("04252614"), /check digit/);
  assert.throws(() => globalGtin("https://example.test/036000291452"), /barcode/);
  assert.equal(globalGtin("00036000291452"), "036000291452");
  assert.equal(globalGtin("20000000000004"), "20000000000004");
  for (const local of ["2000000000008", "0200000000004", "0400000000008", "200000000004", "22160195"]) {
    assert.throws(() => globalGtin(local), /retailer-local/);
    assert.throws(() => globalGtin(local.padStart(14, "0")), /retailer-local/);
  }
});

test("nutrition decisions reject duplicate keys and unsupported or unattributed values", () => {
  const components = ["energyKcal", "proteinG", "fatG", "carbohydrateG"].map(key => ({
    key, unit: key === "energyKcal" ? "kcal" : "g", per100: null, decision: "missing", sourceIds: [],
  }));
  const panel = { basisUnit: null, sources: [], components };
  assert.equal(productNutritionSchema.safeParse(panel).success, true);
  for (const change of [{ key: "fatG" }, { unit: "g" }, { per100: 0 }, { per100: 0, decision: "accepted" }]) {
    assert.equal(productNutritionSchema.safeParse({
      ...panel, components: [{ ...components[0], ...change }, ...components.slice(1)],
    }).success, false);
  }
});

test("guarded manual nutrition commands require an explicit action and keep omitted keys absent", () => {
  const edit = { fieldName: "nutriments", eventAt: "2026-12-01T10:00:00Z", operationId: "manual-one",
    expectedRevision: "a".repeat(64), value: { fat_100g: 0, proteins_100g: "clear", carbohydrates_100g: "unknown" } };
  assert.deepEqual(manualProductFieldCommandSchema.parse(edit), edit);
  for (const value of [{}, { fat_100g: null }, { protein: 5 }, { fat_100g: -1 }, { fat_100g: "0" }]) {
    assert.equal(manualProductFieldCommandSchema.safeParse({ ...edit, value }).success, false);
  }
  for (const key of ["eventAt", "expectedRevision", "operationId"]) {
    assert.equal(manualProductFieldCommandSchema.safeParse({ ...edit, [key]: undefined }).success, false);
  }
});
