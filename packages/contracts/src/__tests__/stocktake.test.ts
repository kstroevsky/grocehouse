import assert from "node:assert/strict";
import test from "node:test";
import {
  applyStocktakeRequestSchema,
  createStocktakeRequestSchema,
  undoMovementRequestSchema,
  updateStocktakeItemRequestSchema,
} from "@groceries/contracts";

const operationId = "operation-0001";

test("stocktake creation validates stable session identity and optional scope", () => {
  const payload = { sessionId: "stocktake-2026-001", locationScope: "fridge" };
  assert.deepEqual(createStocktakeRequestSchema.parse(payload), payload);
  assert.deepEqual(createStocktakeRequestSchema.parse({ sessionId: "stocktake-2026-001" }), {
    sessionId: "stocktake-2026-001",
  });
  assert.equal(createStocktakeRequestSchema.safeParse({ sessionId: "bad id" }).success, false);
});

test("count and skip actions preserve their distinct expected-state payloads", () => {
  const count = {
    action: "count",
    countedRemaining: 2,
    expectedState: "counted",
    expectedCountedRemaining: 1,
    operationId,
  };
  const skip = { action: "skip", expectedState: "unseen", operationId };
  assert.deepEqual(updateStocktakeItemRequestSchema.parse(count), count);
  assert.deepEqual(updateStocktakeItemRequestSchema.parse(skip), skip);
  assert.equal(updateStocktakeItemRequestSchema.safeParse({ ...skip, action: "count" }).success, false);
  assert.equal(updateStocktakeItemRequestSchema.safeParse({ ...count, operationId: "short" }).success, false);
});

test("stocktake apply and movement undo keep optional event timestamps optional", () => {
  assert.deepEqual(applyStocktakeRequestSchema.parse({ operationId }), { operationId });
  assert.deepEqual(undoMovementRequestSchema.parse({ operationId }), { operationId });
});
