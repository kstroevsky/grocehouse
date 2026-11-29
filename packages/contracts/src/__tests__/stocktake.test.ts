import assert from "node:assert/strict";
import test from "node:test";
import {
  applyStocktakeRequestSchema,
  createStocktakeRequestSchema,
  resolveStocktakePhotoBarcodeRequestSchema,
  stocktakePhotoAnalysisSchema,
  uploadStocktakeObservationQuerySchema,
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

test("stocktake photo observations validate stable identity, view type, and optional capture time", () => {
  const payload = {
    observationId: "fridge-view-0001",
    viewType: "perspective",
    capturedAt: "2026-11-27T20:10:00.000Z",
  };
  assert.deepEqual(uploadStocktakeObservationQuerySchema.parse(payload), payload);
  assert.equal(uploadStocktakeObservationQuerySchema.safeParse({ ...payload, viewType: "unknown" }).success, false);
  assert.equal(uploadStocktakeObservationQuerySchema.safeParse({ ...payload, observationId: "bad id" }).success, false);
});

test("stocktake photo analysis keeps unknown quantities and targeted follow-ups explicit", () => {
  const analysis = {
    proposals: [{
      proposalId: "proposal-1",
      displayName: "Opened yogurt",
      stocktakeItemId: "stocktake-item-1",
      packageState: "opened",
      quantity: { status: "unknown" },
      confidence: 0.78,
      evidenceObservationIds: ["fridge-view-0001", "fridge-view-0002"],
      labelFacts: [{
        fieldName: "variant",
        value: "Greek style",
        confidence: 0.91,
        evidenceObservationId: "fridge-view-0002",
      }, {
        fieldName: "package_quantity",
        value: { value: 500, unit: "g" },
        confidence: 0.98,
        evidenceObservationId: "fridge-view-0002",
      }, {
        fieldName: "pack_count",
        value: 4,
        confidence: 0.97,
        evidenceObservationId: "fridge-view-0002",
      }, {
        fieldName: "ingredients",
        value: "Milk, yogurt cultures",
        confidence: 0.96,
        evidenceObservationId: "fridge-view-0002",
      }, {
        fieldName: "allergens",
        value: "Contains milk",
        confidence: 0.99,
        evidenceObservationId: "fridge-view-0002",
      }, {
        fieldName: "nutriments",
        value: {
          basis: {
            kind: "per_quantity",
            value: 100,
            unit: "ml",
            printedText: "per 100 ml",
          },
          "energy-kcal": 61,
          proteins_g: 3.2,
          fat_g: 3.5,
          carbohydrates_g: 4.7,
        },
        confidence: 0.94,
        evidenceObservationId: "fridge-view-0002",
      }],
    }],
    followUps: [{
      requestId: "follow-up-1",
      viewType: "label",
      prompt: "Photograph the yogurt label so the exact variant can be checked.",
      relatedProposalIds: ["proposal-1"],
    }],
  };

  assert.deepEqual(stocktakePhotoAnalysisSchema.parse(analysis), analysis);
  assert.equal(stocktakePhotoAnalysisSchema.safeParse({
    ...analysis,
    proposals: [{
      ...analysis.proposals[0],
      labelFacts: [{
        fieldName: "nutriments",
        value: {
          "energy-kcal_100g": 97,
          proteins_100g: 9,
          fat_100g: 5,
          carbohydrates_100g: null,
        },
        confidence: 0.94,
        evidenceObservationId: "fridge-view-0002",
      }],
    }],
  }).success, true);
  assert.equal(stocktakePhotoAnalysisSchema.safeParse({
    ...analysis,
    proposals: [{ ...analysis.proposals[0], confidence: 1.1 }],
  }).success, false);
  assert.equal(stocktakePhotoAnalysisSchema.safeParse({
    ...analysis,
    followUps: [{ ...analysis.followUps[0], viewType: "overview" }],
  }).success, false);
  assert.equal(stocktakePhotoAnalysisSchema.safeParse({
    ...analysis,
    proposals: [{
      ...analysis.proposals[0],
      labelFacts: [{
        fieldName: "package_quantity",
        value: { value: 500, unit: "oz" },
        confidence: 0.98,
        evidenceObservationId: "fridge-view-0002",
      }],
    }],
  }).success, false);
  assert.equal(stocktakePhotoAnalysisSchema.safeParse({
    ...analysis,
    proposals: [{
      ...analysis.proposals[0],
      labelFacts: [{
        fieldName: "pack_count",
        value: 2.5,
        confidence: 0.98,
        evidenceObservationId: "fridge-view-0002",
      }],
    }],
  }).success, false);
  assert.equal(stocktakePhotoAnalysisSchema.safeParse({
    ...analysis,
    proposals: [{
      ...analysis.proposals[0],
      labelFacts: [{
        fieldName: "nutriments",
        value: {
          basis: {
            kind: "serving",
            printedText: "per serving",
          },
          "energy-kcal": null,
          proteins_g: null,
          fat_g: null,
          carbohydrates_g: null,
        },
        confidence: 0.98,
        evidenceObservationId: "fridge-view-0002",
      }],
    }],
  }).success, false);
  assert.equal(stocktakePhotoAnalysisSchema.safeParse({
    ...analysis,
    proposals: [{
      ...analysis.proposals[0],
      labelFacts: [{
        fieldName: "nutriments",
        value: {
          "energy-kcal_100g": null,
          proteins_100g: null,
          fat_100g: null,
          carbohydrates_100g: null,
        },
        confidence: 0.98,
        evidenceObservationId: "fridge-view-0002",
      }],
    }],
  }).success, false);
});

test("stocktake barcode follow-up resolution validates analysis and scanner identity", () => {
  const analysis = {
    proposals: [{
      proposalId: "proposal-1",
      displayName: "Opened yogurt",
      packageState: "opened" as const,
      quantity: { status: "unknown" as const },
      confidence: 0.78,
      evidenceObservationIds: ["fridge-view-0001"],
    }],
    followUps: [{
      requestId: "follow-up-barcode",
      viewType: "barcode" as const,
      prompt: "Scan the yogurt barcode.",
      relatedProposalIds: ["proposal-1"],
    }],
  };
  const payload = {
    analysis,
    requestId: "follow-up-barcode",
    proposalId: "proposal-1",
    barcode: "5410126262025",
  };
  assert.deepEqual(resolveStocktakePhotoBarcodeRequestSchema.parse(payload), payload);
  assert.equal(resolveStocktakePhotoBarcodeRequestSchema.safeParse({ ...payload, barcode: "123" }).success, false);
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
