import assert from "node:assert/strict";
import test from "node:test";
import {
  preparedDishCloseRequestSchema,
  preparedDishEatRequestSchema,
  preparedDishFreezeRequestSchema,
} from "@groceries/contracts";

const operationId = "operation-0001";

test("prepared dish consumption requires quantity and keeps optional member identity optional", () => {
  const payload = { operationId, expectedRemaining: 4, quantity: 1, unit: "piece", memberId: "member-001" };
  assert.deepEqual(preparedDishEatRequestSchema.parse(payload), payload);
  assert.deepEqual(preparedDishEatRequestSchema.parse({ operationId, expectedRemaining: 4, quantity: 1, unit: "piece" }), {
    operationId,
    expectedRemaining: 4,
    quantity: 1,
    unit: "piece",
  });
  assert.equal(preparedDishEatRequestSchema.safeParse({ operationId, expectedRemaining: 4, unit: "piece" }).success, false);
  assert.equal(preparedDishEatRequestSchema.safeParse({ ...payload, operationId: "short" }).success, false);
});

test("prepared dish closure requires a positive remaining quantity", () => {
  const payload = { operationId, expectedRemaining: 1 };
  assert.deepEqual(preparedDishCloseRequestSchema.parse(payload), payload);
  assert.equal(preparedDishCloseRequestSchema.safeParse({ ...payload, expectedRemaining: 0 }).success, false);
});

test("prepared dish freezing requires a positive remaining quantity", () => {
  const payload = { operationId, expectedRemaining: 1 };
  assert.deepEqual(preparedDishFreezeRequestSchema.parse(payload), payload);
  assert.equal(preparedDishFreezeRequestSchema.safeParse({ ...payload, expectedRemaining: 0 }).success, false);
});
