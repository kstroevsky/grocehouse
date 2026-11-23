import assert from "node:assert/strict";
import test from "node:test";
import {
  deriveRecipeDemand,
  validateRecipeDefinition,
  type RecipeDefinition,
} from "../recipe.js";
import type { QuantityConversionEdge } from "../../shared/model.js";

function recipe(overrides: Partial<RecipeDefinition> = {}): RecipeDefinition {
  return {
    id: "pancakes",
    version: 1,
    name: "Pancakes",
    servings: 2,
    ingredients: [
      { id: "flour", kind: "product", productId: "flour", quantity: { value: 200, unit: "g" } },
      { id: "milk", kind: "product", productId: "milk", quantity: { value: 300, unit: "ml" } },
    ],
    ...overrides,
  };
}

test("scales reusable recipe demand without mutating the saved recipe", () => {
  const saved = recipe();
  const before = structuredClone(saved);
  const result = deriveRecipeDemand({
    recipe: saved,
    servings: 3,
    resolveRecipe: () => undefined,
  });

  assert.equal(result.status, "exact");
  assert.deepEqual(result.demands.map((demand) => [demand.productId, demand.requested.value, demand.requested.unit]), [
    ["flour", 300, "g"],
    ["milk", 450, "ml"],
  ]);
  assert.deepEqual(saved, before);
});

test("preferred use units preserve conversion path provenance and uncertainty", () => {
  const edges: QuantityConversionEdge[] = [{
    id: "flour-cup-g",
    fromUnit: "piece",
    toUnit: "g",
    factor: 120,
    status: "estimated",
    provenance: { kind: "household_measure", note: "1 cup flour" },
  }];
  const result = deriveRecipeDemand({
    recipe: recipe({
      ingredients: [{ id: "flour", kind: "product", productId: "flour", quantity: { value: 2, unit: "piece" } }],
    }),
    servings: 2,
    resolveRecipe: () => undefined,
    preferredUseUnitForProduct: () => "kg",
    conversionEdgesForProduct: () => edges,
  });

  assert.equal(result.status, "estimated");
  assert.equal(result.demands[0]?.status, "estimated");
  assert.deepEqual(result.demands[0]?.conversion.output, { value: 0.24, unit: "kg" });
  assert.deepEqual(result.demands[0]?.conversion.path.map((step) => step.edgeId), ["flour-cup-g", "metric:g:kg"]);
  assert.deepEqual(result.demands[0]?.conversion.path[0]?.provenance, {
    kind: "household_measure",
    note: "1 cup flour",
  });
});

test("missing cross-dimension evidence stays incomplete", () => {
  const result = deriveRecipeDemand({
    recipe: recipe({
      ingredients: [{ id: "yogurt", kind: "product", productId: "yogurt", quantity: { value: 100, unit: "g" } }],
    }),
    servings: 2,
    resolveRecipe: () => undefined,
    preferredUseUnitForProduct: () => "ml",
  });

  assert.equal(result.status, "incomplete");
  assert.equal(result.demands[0]?.status, "incomplete");
  assert.equal(result.demands[0]?.conversion.output, undefined);
});

test("substitutions are explicit batch choices and retain their provenance", () => {
  const saved = recipe({
    ingredients: [{
      id: "milk",
      kind: "product",
      productId: "milk",
      quantity: { value: 300, unit: "ml" },
      substitutions: [{
        id: "oat-milk",
        productId: "oat-milk",
        quantity: { value: 300, unit: "ml" },
        status: "estimated",
        provenance: { kind: "recipe_author", note: "1:1 substitution" },
      }],
    }],
  });
  const before = structuredClone(saved);
  const result = deriveRecipeDemand({
    recipe: saved,
    servings: 4,
    resolveRecipe: () => undefined,
    overrides: [{ ingredientPath: ["milk"], selection: { kind: "substitution", substitutionId: "oat-milk" } }],
  });

  assert.equal(result.status, "estimated");
  assert.deepEqual(result.demands[0], {
    ingredientPath: ["milk"],
    productId: "oat-milk",
    requested: { value: 600, unit: "ml" },
    conversion: {
      status: "exact",
      input: { value: 600, unit: "ml" },
      output: { value: 600, unit: "ml" },
      path: [],
    },
    status: "estimated",
    selection: "substitution",
    selectionId: "oat-milk",
    selectionProvenance: { kind: "recipe_author", note: "1:1 substitution" },
  });
  assert.deepEqual(saved, before);
});

test("batch quantity and custom-product overrides stay outside the reusable recipe", () => {
  const saved = recipe();
  const before = structuredClone(saved);
  const result = deriveRecipeDemand({
    recipe: saved,
    servings: 4,
    resolveRecipe: () => undefined,
    overrides: [{
      ingredientPath: ["flour"],
      selection: {
        kind: "custom_product",
        productId: "buckwheat-flour",
        status: "estimated",
        provenance: { kind: "user", note: "Batch experiment" },
      },
      quantity: { value: 250, unit: "g" },
    }],
  });

  assert.equal(result.status, "estimated");
  assert.equal(result.demands[0]?.productId, "buckwheat-flour");
  assert.deepEqual(result.demands[0]?.requested, { value: 250, unit: "g" });
  assert.deepEqual(saved, before);
});

test("sub-recipes scale recursively and keep path-addressable overrides distinct", () => {
  const sauce = recipe({
    id: "sauce",
    name: "Sauce",
    servings: 4,
    ingredients: [{ id: "oil", kind: "product", productId: "oil", quantity: { value: 40, unit: "ml" } }],
  });
  const dinner = recipe({
    id: "dinner",
    name: "Dinner",
    servings: 2,
    ingredients: [
      { id: "left-sauce", kind: "recipe", recipeId: "sauce", recipeVersion: 1, servings: 2 },
      { id: "right-sauce", kind: "recipe", recipeId: "sauce", recipeVersion: 1, servings: 1 },
    ],
  });
  const result = deriveRecipeDemand({
    recipe: dinner,
    servings: 4,
    resolveRecipe: (ref) => ref.id === "sauce" ? sauce : undefined,
    overrides: [{ ingredientPath: ["right-sauce", "oil"], quantity: { value: 5, unit: "ml" } }],
  });

  assert.equal(result.status, "exact");
  assert.deepEqual(result.demands.map((demand) => [demand.ingredientPath, demand.requested.value]), [
    [["left-sauce", "oil"], 40],
    [["right-sauce", "oil"], 5],
  ]);
});

test("recursive sub-recipes report a cycle without producing invented demand", () => {
  const a = recipe({
    id: "a",
    name: "A",
    servings: 1,
    ingredients: [{ id: "b", kind: "recipe", recipeId: "b", recipeVersion: 1, servings: 1 }],
  });
  const b = recipe({
    id: "b",
    name: "B",
    servings: 1,
    ingredients: [{ id: "a", kind: "recipe", recipeId: "a", recipeVersion: 1, servings: 1 }],
  });
  const result = deriveRecipeDemand({
    recipe: a,
    servings: 1,
    resolveRecipe: (ref) => ref.id === "a" ? a : ref.id === "b" ? b : undefined,
  });

  assert.equal(result.status, "incomplete");
  assert.deepEqual(result.demands, []);
  assert.deepEqual(result.issues, [{
    kind: "recipe_cycle",
    ingredientPath: ["b", "a"],
    cycle: [{ id: "a", version: 1 }, { id: "b", version: 1 }, { id: "a", version: 1 }],
  }]);
});

test("missing sub-recipes and stale override paths remain explicit incomplete issues", () => {
  const result = deriveRecipeDemand({
    recipe: recipe({
      ingredients: [{ id: "sauce", kind: "recipe", recipeId: "sauce", recipeVersion: 3, servings: 1 }],
    }),
    servings: 2,
    resolveRecipe: () => undefined,
    overrides: [{ ingredientPath: ["old-row"], quantity: { value: 10, unit: "g" } }],
  });

  assert.equal(result.status, "incomplete");
  assert.deepEqual(result.issues, [
    { kind: "missing_recipe", ingredientPath: ["sauce"], recipe: { id: "sauce", version: 3 } },
    { kind: "override_not_found", ingredientPath: ["old-row"] },
  ]);
});

test("invalid substitution selection is incomplete while malformed recipes are rejected", () => {
  const result = deriveRecipeDemand({
    recipe: recipe(),
    servings: 2,
    resolveRecipe: () => undefined,
    overrides: [{ ingredientPath: ["flour"], selection: { kind: "substitution", substitutionId: "missing" } }],
  });
  assert.equal(result.status, "incomplete");
  assert.deepEqual(result.demands.map((demand) => demand.productId), ["milk"]);
  assert.equal(result.issues[0]?.kind, "invalid_override");

  assert.throws(() => validateRecipeDefinition(recipe({ servings: 0 })), /positive finite/);
  assert.throws(() => validateRecipeDefinition(recipe({
    ingredients: [
      { id: "dup", kind: "product", productId: "a", quantity: { value: 1, unit: "piece" } },
      { id: "dup", kind: "product", productId: "b", quantity: { value: 1, unit: "piece" } },
    ],
  })), /Duplicate recipe ingredient id/);
});
