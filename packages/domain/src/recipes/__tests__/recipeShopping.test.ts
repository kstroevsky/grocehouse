import assert from "node:assert/strict";
import test from "node:test";
import type { RecipeDemandResult, RecipeRef } from "../recipe.js";
import { deriveRecipeAvailability } from "../recipeAvailability.js";
import { deriveShoppingRequirements, type RecipeShoppingSource } from "../recipeShopping.js";

function demand(args: {
  productId: string;
  path: string;
  value: number;
  unit: "piece" | "g" | "kg" | "ml" | "l";
  status?: "exact" | "estimated";
}): RecipeDemandResult["demands"][number] {
  const status = args.status ?? "exact";
  return {
    ingredientPath: [args.path],
    productId: args.productId,
    requested: { value: args.value, unit: args.unit },
    conversion: {
      status,
      input: { value: args.value, unit: args.unit },
      output: { value: args.value, unit: args.unit },
      path: [],
    },
    status,
    selection: "recipe",
  };
}

function source(args: {
  recipe: RecipeRef;
  recipeServings?: number;
  servings?: number;
  demands: RecipeDemandResult["demands"];
  lots?: Parameters<typeof deriveRecipeAvailability>[0]["lots"];
}): RecipeShoppingSource {
  const recipeDemand: RecipeDemandResult = { status: "exact", demands: args.demands, issues: [] };
  return {
    recipe: args.recipe,
    recipeServings: args.recipeServings ?? 1,
    servings: args.servings ?? 1,
    demand: recipeDemand,
    availability: deriveRecipeAvailability({
      demand: recipeDemand,
      lots: args.lots ?? [],
    }),
  };
}

test("derives the exact recipe shortage from edible stock", () => {
  const result = deriveShoppingRequirements({
    sources: [source({
      recipe: { id: "bread", version: 2 },
      demands: [demand({ productId: "flour", path: "flour", value: 500, unit: "g" })],
      lots: [{
        lotId: "flour-lot",
        productId: "flour",
        remaining: { value: 200, unit: "g", dimension: "mass" },
      }],
    })],
  });

  assert.equal(result.status, "exact");
  assert.deepEqual(result.requirements[0]?.quantity, { value: 300, unit: "g" });
  assert.deepEqual(result.requirements[0]?.contributions[0]?.recipe, { id: "bread", version: 2 });
});

test("does not create a shopping requirement when stock covers demand", () => {
  const result = deriveShoppingRequirements({
    sources: [source({
      recipe: { id: "bread", version: 1 },
      demands: [demand({ productId: "flour", path: "flour", value: 500, unit: "g" })],
      lots: [{
        lotId: "flour-lot",
        productId: "flour",
        remaining: { value: 750, unit: "g", dimension: "mass" },
      }],
    })],
  });

  assert.deepEqual(result.requirements, []);
});

test("converts a shortage into the separate preferred shopping unit", () => {
  const result = deriveShoppingRequirements({
    sources: [source({
      recipe: { id: "bread", version: 1 },
      demands: [demand({ productId: "flour", path: "flour", value: 500, unit: "g" })],
    })],
    preferredShoppingUnitForProduct: () => "kg",
  });

  const requirement = result.requirements[0]!;
  assert.deepEqual(requirement.quantity, { value: 0.5, unit: "kg" });
  assert.equal(requirement.targetUnit, "kg");
  assert.equal(requirement.contributions[0]?.shoppingConversion?.path[0]?.edgeId, "metric:g:kg");
});

test("propagates estimated product-specific shopping conversions", () => {
  const result = deriveShoppingRequirements({
    sources: [source({
      recipe: { id: "cake", version: 1 },
      demands: [demand({ productId: "yogurt", path: "yogurt", value: 300, unit: "g" })],
    })],
    preferredShoppingUnitForProduct: () => "piece",
    conversionEdgesForProduct: () => [{
      id: "yogurt-cup-weight",
      fromUnit: "piece",
      toUnit: "g",
      factor: 250,
      status: "estimated",
      provenance: { kind: "package_label", reference: "250 g cup" },
    }],
  });

  const requirement = result.requirements[0]!;
  assert.equal(requirement.status, "estimated");
  assert.deepEqual(requirement.quantity, { value: 1.2, unit: "piece" });
  assert.equal(requirement.contributions[0]?.shoppingConversion?.path[0]?.provenance.reference, "250 g cup");
});

test("keeps an incompatible preferred shopping conversion unresolved", () => {
  const result = deriveShoppingRequirements({
    sources: [source({
      recipe: { id: "cake", version: 1 },
      demands: [demand({ productId: "yogurt", path: "yogurt", value: 300, unit: "g" })],
    })],
    preferredShoppingUnitForProduct: () => "piece",
  });

  const requirement = result.requirements[0]!;
  assert.equal(result.status, "incomplete");
  assert.equal(requirement.status, "incomplete");
  assert.equal(requirement.quantity, null);
  assert.deepEqual(requirement.contributions[0]?.availability.missing, { value: 300, unit: "g" });
  assert.equal(requirement.contributions[0]?.shoppingConversion?.status, "incomplete");
});

test("merges compatible shortages while retaining every recipe reference and scale", () => {
  const result = deriveShoppingRequirements({
    sources: [
      source({
        recipe: { id: "bread", version: 3 },
        recipeServings: 4,
        servings: 8,
        demands: [demand({ productId: "flour", path: "flour", value: 250, unit: "g" })],
      }),
      source({
        recipe: { id: "sauce", version: 2 },
        recipeServings: 2,
        servings: 1,
        demands: [demand({ productId: "flour", path: "thickener", value: 0.5, unit: "kg" })],
      }),
    ],
  });

  assert.equal(result.requirements.length, 1);
  assert.deepEqual(result.requirements[0]?.quantity, { value: 750, unit: "g" });
  assert.deepEqual(
    result.requirements[0]?.contributions.map((contribution) => ({
      recipe: contribution.recipe,
      servings: contribution.servings,
      scale: contribution.scale,
    })),
    [
      { recipe: { id: "bread", version: 3 }, servings: 8, scale: 2 },
      { recipe: { id: "sauce", version: 2 }, servings: 1, scale: 0.5 },
    ],
  );
});

test("does not merge incompatible dimensions without product-specific evidence", () => {
  const result = deriveShoppingRequirements({
    sources: [source({
      recipe: { id: "mixed", version: 1 },
      demands: [
        demand({ productId: "mixed-product", path: "mass", value: 250, unit: "g" }),
        demand({ productId: "mixed-product", path: "volume", value: 300, unit: "ml" }),
      ],
    })],
  });

  assert.equal(result.requirements.length, 2);
  assert.deepEqual(result.requirements.map((requirement) => requirement.quantity), [
    { value: 250, unit: "g" },
    { value: 300, unit: "ml" },
  ]);
});

test("keeps stock conversion gaps as unresolved shopping evidence", () => {
  const recipeDemand: RecipeDemandResult = {
    status: "exact",
    demands: [demand({ productId: "lemons", path: "lemon", value: 100, unit: "ml" })],
    issues: [],
  };
  const availability = deriveRecipeAvailability({
    demand: recipeDemand,
    lots: [
      { lotId: "juice", productId: "lemons", remaining: { value: 40, unit: "ml", dimension: "volume" } },
      { lotId: "whole", productId: "lemons", remaining: { value: 2, unit: "piece", dimension: "count" } },
    ],
  });
  const result = deriveShoppingRequirements({
    sources: [{
      recipe: { id: "lemonade", version: 1 },
      recipeServings: 1,
      servings: 1,
      demand: recipeDemand,
      availability,
    }],
  });

  assert.equal(result.requirements[0]?.quantity, null);
  assert.deepEqual(result.requirements[0]?.contributions[0]?.availability.conversionGapLotIds, ["whole"]);
});
