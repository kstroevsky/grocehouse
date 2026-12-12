import assert from "node:assert/strict";
import test from "node:test";
import {
  correctStockRequestSchema,
  openLotRequestSchema,
  recordFreshnessAssessmentRequestSchema,
  recordPrintedExpiryRequestSchema,
  stockActionRequestSchema,
  undoMovementRequestSchema,
} from "@groceries/contracts";

const operationId = "operation-0001";

test("stock actions and corrections preserve current request payloads", () => {
  const action = { operationId, kind: "consume", quantity: 1, unit: "piece" };
  const correction = {
    operationId,
    expectedRemaining: 3,
    correctedRemaining: 2,
    unit: "piece",
  };
  assert.deepEqual(stockActionRequestSchema.parse(action), action);
  assert.deepEqual(correctStockRequestSchema.parse(correction), correction);
  assert.equal(stockActionRequestSchema.safeParse({ ...action, operationId: "short" }).success, false);
  assert.equal(stockActionRequestSchema.safeParse({ ...action, quantity: 0 }).success, false);
  assert.equal(correctStockRequestSchema.safeParse({ ...correction, expectedRemaining: -1 }).success, false);
});

test("stock movement reasons match action kinds and approximate use requires a boolean", () => {
  const action = { operationId, kind: "consume", quantity: 0.25, unit: "piece" };
  assert.deepEqual(stockActionRequestSchema.parse({ ...action, reason: "cooking", approximate: true }), {
    ...action, reason: "cooking", approximate: true,
  });
  assert.equal(stockActionRequestSchema.safeParse({ ...action, approximate: "true" }).success, false);
  assert.equal(stockActionRequestSchema.safeParse({ ...action, reason: "unknown" }).success, false);
  assert.equal(stockActionRequestSchema.safeParse({ ...action, reason: "spoilage" }).success, false);
  assert.equal(stockActionRequestSchema.safeParse({ ...action, reason: "waste" }).success, false);
  assert.equal(stockActionRequestSchema.safeParse({ ...action, kind: "discard", reason: "cooking" }).success, false);
  assert.equal(stockActionRequestSchema.safeParse({ ...action, kind: "discard", reason: "direct_use" }).success, false);
  assert.equal(stockActionRequestSchema.safeParse({ ...action, kind: "discard", reason: "spoilage" }).success, true);
  assert.equal(stockActionRequestSchema.safeParse({ ...action, kind: "discard", reason: "other" }).success, true);
});

test("lot opening and freshness assessment preserve optional event and note fields", () => {
  assert.deepEqual(openLotRequestSchema.parse({ operationId }), { operationId });
  const assessment = { operationId, assessment: "use_soon", note: "  use today  " };
  assert.deepEqual(recordFreshnessAssessmentRequestSchema.parse(assessment), {
    operationId,
    assessment: "use_soon",
    note: "use today",
  });
  assert.equal(recordFreshnessAssessmentRequestSchema.safeParse({ operationId, assessment: "unknown" }).success, false);
});

test("printed expiry accepts real calendar dates and rejects impossible dates", () => {
  const valid = { operationId, date: "2026-12-31", source: "package label" };
  assert.deepEqual(recordPrintedExpiryRequestSchema.parse(valid), valid);
  assert.equal(recordPrintedExpiryRequestSchema.safeParse({ ...valid, date: "2026-02-30" }).success, false);
  assert.deepEqual(undoMovementRequestSchema.parse({ operationId }), { operationId });
});
