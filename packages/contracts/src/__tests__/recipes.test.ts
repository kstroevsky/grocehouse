import assert from "node:assert/strict";
import test from "node:test";
import {
  recipeBatchIngredientOverrideRequestSchema,
  recipeBatchSelectionRequestSchema,
  recipeCookRequestSchema,
  recipeDefinitionRequestSchema,
  recipeIngredientRequestSchema,
  recipePreviewRequestSchema,
  recipeProductSubstitutionRequestSchema,
} from "@groceries/contracts";

const operationId = "operation-0001";

test("recipe ingredient unions preserve product, substitution and nested-recipe variants", () => {
  const substitution = {
    id: "substitution-001",
    productId: "product-002",
    quantity: { value: 100, unit: "g" },
    status: "exact",
    provenance: { kind: "manual" },
  };
  const productIngredient = {
    id: "ingredient-001",
    kind: "product",
    productId: "product-001",
    quantity: { value: 100, unit: "g" },
    substitutions: [substitution],
  };
  const nestedRecipeIngredient = {
    id: "ingredient-002",
    kind: "recipe",
    recipeId: "recipe-001",
    recipeVersion: 2,
    servings: 1,
  };
  assert.deepEqual(recipeProductSubstitutionRequestSchema.parse(substitution), substitution);
  assert.deepEqual(recipeIngredientRequestSchema.parse(productIngredient), productIngredient);
  assert.deepEqual(recipeIngredientRequestSchema.parse(nestedRecipeIngredient), nestedRecipeIngredient);
  assert.equal(recipeIngredientRequestSchema.safeParse({ ...productIngredient, kind: "unknown" }).success, false);
});

test("recipe batch selection supports substitution and custom-product branches", () => {
  const selections = [
    { kind: "substitution", substitutionId: "substitution-001" },
    {
      kind: "custom_product",
      productId: "product-001",
      status: "estimated",
      provenance: { kind: "manual" },
    },
  ];
  for (const selection of selections) assert.deepEqual(recipeBatchSelectionRequestSchema.parse(selection), selection);
});

test("recipe definitions reject duplicate ingredient and substitution identities", () => {
  const duplicateIngredients = {
    name: "Soup",
    servings: 2,
    ingredients: [
      { id: "ingredient-001", kind: "product", productId: "product-1", quantity: { value: 1, unit: "piece" } },
      { id: "ingredient-001", kind: "product", productId: "product-2", quantity: { value: 2, unit: "piece" } },
    ],
  };
  assert.equal(recipeDefinitionRequestSchema.safeParse(duplicateIngredients).success, false);

  const duplicateSubstitutions = {
    name: "Soup",
    servings: 2,
    ingredients: [{
      id: "ingredient-001",
      kind: "product",
      productId: "product-1",
      quantity: { value: 1, unit: "piece" },
      substitutions: [
        { id: "sub-001", productId: "product-2", quantity: { value: 1, unit: "piece" }, status: "exact", provenance: { kind: "manual" } },
        { id: "sub-001", productId: "product-3", quantity: { value: 1, unit: "piece" }, status: "exact", provenance: { kind: "manual" } },
      ],
    }],
  };
  assert.equal(recipeDefinitionRequestSchema.safeParse(duplicateSubstitutions).success, false);
});

test("recipe previews and cooking reject duplicate paths and repeated lot inputs", () => {
  const validOverride = {
    ingredientPath: ["ingredient-001"],
    selection: { kind: "substitution", substitutionId: "substitution-001" },
    quantity: { value: 1, unit: "piece" },
  };
  assert.deepEqual(recipeBatchIngredientOverrideRequestSchema.parse(validOverride), validOverride);
  assert.deepEqual(recipePreviewRequestSchema.parse({ servings: 2, overrides: [validOverride] }), {
    servings: 2,
    overrides: [validOverride],
  });

  const duplicateOverrides = {
    servings: 2,
    overrides: [
      { ingredientPath: ["ingredient-001"], quantity: { value: 1, unit: "piece" } },
      { ingredientPath: ["ingredient-001"], quantity: { value: 2, unit: "piece" } },
    ],
  };
  assert.equal(recipePreviewRequestSchema.safeParse(duplicateOverrides).success, false);

  const duplicateCookInputs = {
    operationId,
    servings: 2,
    overrides: duplicateOverrides.overrides,
    inputs: [
      { ingredientPath: ["ingredient-001"], lotId: "lot-001", expectedRemaining: 4, quantity: 1, unit: "piece" },
      { ingredientPath: ["ingredient-001"], lotId: "lot-001", expectedRemaining: 4, quantity: 1, unit: "piece" },
    ],
    output: { quantity: 2, unit: "piece" },
  };
  assert.equal(recipeCookRequestSchema.safeParse(duplicateCookInputs).success, false);

  const validCookRequest = {
    operationId,
    servings: 2,
    inputs: [
      { ingredientPath: ["ingredient-001"], lotId: "lot-001", expectedRemaining: 4, quantity: 1, unit: "piece" },
      { ingredientPath: ["ingredient-002"], linkedMovementId: "movement-001" },
    ],
    output: { quantity: 2, unit: "piece" },
  };
  assert.deepEqual(recipeCookRequestSchema.parse(validCookRequest), validCookRequest);

  const duplicateLinkedMovement = {
    ...validCookRequest,
    inputs: [
      { ingredientPath: ["ingredient-001"], linkedMovementId: "movement-001" },
      { ingredientPath: ["ingredient-002"], linkedMovementId: "movement-001" },
    ],
  };
  assert.equal(recipeCookRequestSchema.safeParse(duplicateLinkedMovement).success, false);
});
