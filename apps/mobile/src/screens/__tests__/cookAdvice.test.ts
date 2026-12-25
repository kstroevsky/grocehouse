import test from "node:test";
import assert from "node:assert/strict";
import type { PantryItem, RecipePreview } from "../../api";
import { reviewStock } from "../cookAdvice";

const lot: PantryItem = { lotId: "a", productId: "milk", displayName: "Milk", remaining: 100, acquired: 100, unit: "ml" };
function preview(): RecipePreview {
  return {
    recipe: { id: "soup", version: 1, name: "Soup" }, servings: 2,
    availability: { issues: [], status: "exact", demands: [{
      ingredientPath: ["milk"], productId: "milk", required: { value: 200, unit: "ml" },
      available: { value: 200, unit: "ml" }, missing: { value: 0, unit: "ml" },
      status: "exact", conversionGapLotIds: [], candidateLots: ["a", "b"].map(lotId => ({
        lotId, remaining: { value: 100, unit: "ml", dimension: "volume" },
        conversion: { input: { value: 100, unit: "ml" }, output: { value: 100, unit: "ml" }, path: [], status: "exact" },
      })),
    }] },
  };
}

test("past, missing and changed lots cannot make a meal look ready", () => {
  const b = { ...lot, lotId: "b" };
  const dated = { ...b, effectiveExpiry: { date: "2001-01-01", basis: ["printed_expiry" as const] } };
  const checked = reviewStock(preview(), [lot, dated]);
  assert.match(checked.summary, /100 ml unflagged.*100 ml.*check/i);
  assert.equal(checked.inputs, null);
  for (const other of [[], [{ ...b, remaining: 120 }], [{ ...b, productId: "other" }]]) {
    assert.equal(reviewStock(preview(), [lot, ...other]).inputs, null);
  }
  assert.equal(reviewStock(preview(), [lot, b]).inputs?.length, 2);
});

test("estimates stay visible and a spare estimate cannot demote sufficient exact stock", () => {
  const p = preview();
  const demand = p.availability.demands[0]!;
  demand.candidateLots[1]!.conversion.status = "estimated";
  const pantry = [lot, { ...lot, lotId: "b" }];
  assert.match(reviewStock(p, pantry).summary, /estimated/i);
  demand.required.value = 100;
  assert.equal(reviewStock(p, pantry).summary, "Enough stock");
});
