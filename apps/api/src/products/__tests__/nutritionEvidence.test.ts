import assert from "node:assert/strict";
import test from "node:test";
import { productNutritionSchema } from "@groceries/contracts";
import { nutritionContribution, resolveNutrition } from "../nutritionEvidence.js";

function field(id: string, value_json: unknown, provider = "stocktake_label") {
  return { id, provider, product_id: "item", provider_record_id: id, fetched_at: "2026-01-02T00:00:00Z",
    value_json, user_override: provider === "manual", confidence: null };
}

test("compatible declarations preserve missing components, isolate disagreement and respect zero", () => {
  const a = field("a", { proteins_100g: 5, fat_100g: 1 });
  const b = field("b", { basis: { kind: "per_quantity", value: 200, unit: "g" }, proteins_g: 10 });
  const c = field("c", { proteins_100g: 5, fat_100g: 2 });
  const agreed = productNutritionSchema.parse(resolveNutrition([a, b]));
  assert.deepEqual(agreed.components.map(n => n.per100), [null, 5, 1, null]);
  assert.deepEqual(agreed.components[1]?.sourceIds, ["a", "b"]);
  const disputed = resolveNutrition([a, c]);
  assert.deepEqual(disputed.components.map(n => n.decision), ["missing", "accepted", "conflict", "missing"]);
  assert.deepEqual(disputed.components[2]?.sourceIds, ["a", "c"]);
  const corrected = resolveNutrition([field("m", { fat_100g: 0 }, "manual"), a, c]);
  assert.deepEqual(corrected.components.map(n => n.per100), [null, 5, 0, null]);
  assert.deepEqual(corrected.components[2]?.sourceIds, ["m"]);
  const legacy = resolveNutrition([field("m", { fat_100g: 0, proteins_100g: null }, "manual"), a]);
  assert.equal(legacy.components[1]?.decision, "unknown");
  assert.equal(legacy.components[1]?.per100, null);
});

test("declared volume scales without a mass assumption and incompatible panels cannot be combined", () => {
  const label = field("drink", { basis: { kind: "per_quantity", value: 100, unit: "ml" }, proteins_g: 3.2 });
  const panel = resolveNutrition([label]);
  assert.equal(nutritionContribution(panel, { value: 250, unit: "ml" }, []).nutrients[1]?.value, 8);
  assert.equal(nutritionContribution(panel, { value: 250, unit: "g" }, []).nutrients[1]?.value, null);
  const mixed = resolveNutrition([label, field("other", { fat_100g: 1 })]);
  assert.ok(mixed.components.every(n => n.per100 === null && n.decision === "unverified_basis"));
  for (const value of [
    { basis: { kind: "serving", printedText: "1 portion" }, proteins_g: 6 },
    { basis: { kind: "package" }, proteins_g: 6 },
    { basis: { kind: "per_quantity", unit: "g", value: 0 }, proteins_g: 6 },
  ]) assert.equal(resolveNutrition([field("unknown", value)]).basisUnit, null);
});

test("unverified provider basis, invalid quantities and conflicting aliases cannot produce nutrition", () => {
  const raw = { proteins_100g: 6, energy_100g: 100 };
  for (const declared of [undefined, "serving", "100ml"]) {
    const panel = resolveNutrition([field("off", { ...raw, nutrition_data_per: declared }, "openfoodfacts")]);
    assert.ok(panel.components.every(n => n.per100 === null));
  }
  const invalid = resolveNutrition([field("label", { ...raw, protein_100g: 7, fat_100g: -1, carbohydrates_100g: " " })]);
  assert.equal(invalid.components[1]?.decision, "conflict");
  assert.ok(invalid.components.every(n => n.per100 === null));
});
