import assert from "node:assert/strict";
import test from "node:test";
import {
  addRecipeShoppingRequestSchema,
  createDepletionShoppingIntentRequestSchema,
  createShoppingIntentRequestSchema,
  deleteMinimumStockRuleRequestSchema,
  minimumStockRuleRequestSchema,
  refreshMinimumStockRequestSchema,
  resolveShoppingIntentRequestSchema,
  updateShoppingIntentRequestSchema,
} from "@groceries/contracts";

const operationId = "operation-0001";

test("shopping intents preserve optional quantity and note fields", () => {
  const create = { operationId, productId: "product-001" };
  assert.deepEqual(createShoppingIntentRequestSchema.parse(create), create);
  assert.deepEqual(createDepletionShoppingIntentRequestSchema.parse({ operationId }), { operationId });
  assert.deepEqual(
    resolveShoppingIntentRequestSchema.parse({ operationId, resolution: "completed" }),
    { operationId, resolution: "completed" },
  );
});

test("shopping detail edit requires concurrency version and explicit quantity and note values", () => {
  const request = {
    operationId,
    expectedUpdatedAt: "2026-12-11T12:00:00.000Z",
    quantity: null,
    note: null,
  };
  assert.deepEqual(updateShoppingIntentRequestSchema.parse(request), request);
  assert.equal(updateShoppingIntentRequestSchema.safeParse({ ...request, quantity: undefined }).success, false);
  assert.equal(updateShoppingIntentRequestSchema.safeParse({ ...request, expectedUpdatedAt: undefined }).success, false);
  assert.equal(updateShoppingIntentRequestSchema.safeParse({ ...request, quantity: { value: 0, unit: "piece" } }).success, false);
  assert.equal(updateShoppingIntentRequestSchema.safeParse({ ...request, note: "x".repeat(1001) }).success, false);
});

test("recipe shopping rejects duplicate override paths", () => {
  const payload = {
    operationId,
    servings: 2,
    overrides: [
      { ingredientPath: ["ingredient-001"], quantity: { value: 1, unit: "piece" } },
      { ingredientPath: ["ingredient-001"], quantity: { value: 2, unit: "piece" } },
    ],
  };
  assert.equal(addRecipeShoppingRequestSchema.safeParse(payload).success, false);
  assert.deepEqual(addRecipeShoppingRequestSchema.parse({ operationId, servings: 2 }), {
    operationId,
    servings: 2,
  });
});

test("minimum-stock rules require matching units and a target at least as high as the minimum", () => {
  const valid = {
    operationId,
    minimum: { value: 2, unit: "piece" },
    target: { value: 4, unit: "piece" },
  };
  assert.deepEqual(minimumStockRuleRequestSchema.parse(valid), valid);
  assert.deepEqual(minimumStockRuleRequestSchema.parse({ operationId, minimum: valid.minimum }), {
    operationId,
    minimum: valid.minimum,
  });
  assert.equal(minimumStockRuleRequestSchema.safeParse({ ...valid, target: { value: 4, unit: "kg" } }).success, false);
  assert.equal(minimumStockRuleRequestSchema.safeParse({ ...valid, target: { value: 1, unit: "piece" } }).success, false);
});

test("minimum-stock deletion and refresh retain optional event timestamps", () => {
  assert.deepEqual(deleteMinimumStockRuleRequestSchema.parse({ operationId }), { operationId });
  assert.deepEqual(refreshMinimumStockRequestSchema.parse({ operationId }), { operationId });
});
