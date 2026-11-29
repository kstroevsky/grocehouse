import assert from "node:assert/strict";
import test from "node:test";
import type { StocktakePhotoAnalysisInput } from "../stocktakePhotoAnalysis.js";
import {
  collectStocktakePhotoLabelEnrichments,
  enrichStocktakePhotoAnalysisProducts,
  resolveStocktakePhotoBarcodeFollowUp,
  validateStocktakePhotoAnalysis,
} from "../stocktakePhotoAnalysis.js";

function input(): StocktakePhotoAnalysisInput {
  return {
    sessionId: "stocktake-session-1",
    locationScope: "fridge",
    items: [{
      id: "stocktake-item-1",
      lotId: "lot-1",
      productId: "product-1",
      displayName: "Yogurt",
      expectedRemaining: 2,
      unit: "piece",
      location: "fridge",
      state: "unseen",
    }],
    observations: [{
      id: "fridge-view-1",
      viewType: "perspective",
      contentType: "image/jpeg",
      image: Buffer.from([0xff, 0xd8, 0xff, 0x01]),
    }],
  };
}

function validAnalysis() {
  return {
    proposals: [{
      proposalId: "proposal-1",
      displayName: "Opened yogurt",
      stocktakeItemId: "stocktake-item-1",
      packageState: "opened" as const,
      quantity: { status: "unknown" as const },
      confidence: 0.8,
      evidenceObservationIds: ["fridge-view-1"],
    }],
    followUps: [{
      requestId: "follow-up-1",
      viewType: "label" as const,
      prompt: "Photograph the yogurt label.",
      relatedProposalIds: ["proposal-1"],
    }],
  };
}

test("stocktake photo analysis accepts linked evidence and keeps unknown quantity explicit", () => {
  assert.deepEqual(validateStocktakePhotoAnalysis(input(), validAnalysis()), validAnalysis());
});

test("stocktake barcode follow-up resolves only its related proposal and preserves quantity", () => {
  const base = validAnalysis();
  const analysis = validateStocktakePhotoAnalysis(input(), {
    ...base,
    followUps: [{
      ...base.followUps[0],
      requestId: "follow-up-barcode",
      viewType: "barcode",
      prompt: "Scan the yogurt barcode.",
    }],
  });
  const resolved = resolveStocktakePhotoBarcodeFollowUp(analysis, {
    requestId: "follow-up-barcode",
    proposalId: "proposal-1",
    barcode: "5410126262025",
  });
  assert.equal(resolved.proposals[0]?.barcode, "5410126262025");
  assert.deepEqual(resolved.proposals[0]?.quantity, { status: "unknown" });
  assert.deepEqual(resolved.followUps, []);

  assert.throws(
    () => resolveStocktakePhotoBarcodeFollowUp(analysis, {
      requestId: "follow-up-barcode",
      proposalId: "another-proposal",
      barcode: "5410126262025",
    }),
    /does not reference proposal/,
  );

  assert.throws(
    () => resolveStocktakePhotoBarcodeFollowUp(analysis, {
      requestId: "missing-follow-up",
      proposalId: "proposal-1",
      barcode: "5410126262025",
    }),
    /was not found/,
  );

  assert.throws(
    () => resolveStocktakePhotoBarcodeFollowUp({
      ...analysis,
      followUps: [{ ...analysis.followUps[0]!, viewType: "label" }],
    }, {
      requestId: "follow-up-barcode",
      proposalId: "proposal-1",
      barcode: "5410126262025",
    }),
    /not a barcode request/,
  );

  assert.throws(
    () => resolveStocktakePhotoBarcodeFollowUp({
      ...analysis,
      proposals: [{ ...analysis.proposals[0]!, barcode: "4006381333931" }],
    }, {
      requestId: "follow-up-barcode",
      proposalId: "proposal-1",
      barcode: "5410126262025",
    }),
    /already has a different barcode/,
  );
});

test("stocktake photo analysis discards analyzer product IDs and derives trusted product identity", async () => {
  const analysis = validAnalysis();
  const validated = validateStocktakePhotoAnalysis(input(), {
    ...analysis,
    proposals: [{ ...analysis.proposals[0], productId: "product-from-model" }],
  });
  assert.equal(validated.proposals[0]?.productId, undefined);

  const enriched = await enrichStocktakePhotoAnalysisProducts(
    input(),
    validated,
    async () => "product-from-barcode",
  );
  assert.equal(enriched.proposals[0]?.productId, "product-1");
});

test("stocktake photo product enrichment reuses barcode lookup and keeps provider failures non-blocking", async () => {
  const base = validAnalysis();
  const analysis = validateStocktakePhotoAnalysis(input(), {
    proposals: [{
      ...base.proposals[0],
      proposalId: "proposal-barcode-1",
      stocktakeItemId: undefined,
      barcode: "4006381333931",
    }, {
      ...base.proposals[0],
      proposalId: "proposal-barcode-2",
      stocktakeItemId: undefined,
      barcode: "4006381333931",
    }, {
      ...base.proposals[0],
      proposalId: "proposal-barcode-failure",
      stocktakeItemId: undefined,
      barcode: "12345678",
    }],
    followUps: [],
  });
  const lookups: string[] = [];
  const enriched = await enrichStocktakePhotoAnalysisProducts(input(), analysis, async (barcode) => {
    lookups.push(barcode);
    if (barcode === "12345678") throw new Error("provider unavailable");
    return "gtin:4006381333931";
  });

  assert.deepEqual(lookups, ["4006381333931", "12345678"]);
  assert.equal(enriched.proposals[0]?.productId, "gtin:4006381333931");
  assert.equal(enriched.proposals[1]?.productId, "gtin:4006381333931");
  assert.equal(enriched.proposals[2]?.productId, undefined);
});

test("stocktake label facts require direct package evidence and retain source time", async () => {
  const analysisInput = input();
  analysisInput.observations.push({
    id: "fridge-label-1",
    viewType: "label",
    contentType: "image/jpeg",
    capturedAt: "2026-11-27T20:15:00.000Z",
    image: Buffer.from([0xff, 0xd8, 0xff, 0x02]),
  });
  const base = validAnalysis();
  const validated = validateStocktakePhotoAnalysis(analysisInput, {
    proposals: [{
      ...base.proposals[0],
      evidenceObservationIds: ["fridge-view-1", "fridge-label-1"],
      labelFacts: [{
        fieldName: "package_quantity",
        value: { value: 500, unit: "g" },
        confidence: 0.96,
        evidenceObservationId: "fridge-label-1",
      }, {
        fieldName: "pack_count",
        value: 4,
        confidence: 0.95,
        evidenceObservationId: "fridge-label-1",
      }, {
        fieldName: "ingredients",
        value: "Milk, yogurt cultures",
        confidence: 0.93,
        evidenceObservationId: "fridge-label-1",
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
        confidence: 0.91,
        evidenceObservationId: "fridge-label-1",
      }],
    }],
    followUps: [],
  });
  const enriched = await enrichStocktakePhotoAnalysisProducts(
    analysisInput,
    validated,
    async () => undefined,
  );
  assert.deepEqual(
    collectStocktakePhotoLabelEnrichments(
      analysisInput,
      enriched,
      "2026-11-27T21:00:00.000Z",
    ),
    [{
      productId: "product-1",
      fieldName: "package_quantity",
      value: { value: 500, unit: "g" },
      providerRecordId: "stocktake-session-1:fridge-label-1:proposal-1",
      fetchedAt: "2026-11-27T20:15:00.000Z",
      confidence: 0.96,
    }, {
      productId: "product-1",
      fieldName: "pack_count",
      value: 4,
      providerRecordId: "stocktake-session-1:fridge-label-1:proposal-1",
      fetchedAt: "2026-11-27T20:15:00.000Z",
      confidence: 0.95,
    }, {
      productId: "product-1",
      fieldName: "ingredients",
      value: "Milk, yogurt cultures",
      providerRecordId: "stocktake-session-1:fridge-label-1:proposal-1",
      fetchedAt: "2026-11-27T20:15:00.000Z",
      confidence: 0.93,
    }, {
      productId: "product-1",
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
      providerRecordId: "stocktake-session-1:fridge-label-1:proposal-1",
      fetchedAt: "2026-11-27T20:15:00.000Z",
      confidence: 0.91,
    }],
  );

  assert.throws(
    () => validateStocktakePhotoAnalysis(analysisInput, {
      proposals: [{
        ...base.proposals[0],
        labelFacts: [{
          fieldName: "brand",
          value: "Example",
          confidence: 0.9,
          evidenceObservationId: "fridge-view-1",
        }],
      }],
      followUps: [],
    }),
    /used non-label evidence for a label fact/,
  );
});

test("stocktake photo analysis rejects references outside the current stocktake", () => {
  const analysis = validAnalysis();
  assert.throws(
    () => validateStocktakePhotoAnalysis(input(), {
      ...analysis,
      proposals: [{ ...analysis.proposals[0], evidenceObservationIds: ["another-session-view"] }],
    }),
    /referenced unknown evidence/,
  );
  assert.throws(
    () => validateStocktakePhotoAnalysis(input(), {
      ...analysis,
      proposals: [{ ...analysis.proposals[0], stocktakeItemId: "another-stocktake-item" }],
    }),
    /referenced an unknown stocktake item/,
  );
  assert.throws(
    () => validateStocktakePhotoAnalysis(input(), {
      ...analysis,
      followUps: [{ ...analysis.followUps[0], relatedProposalIds: ["another-proposal"] }],
    }),
    /referenced an unknown proposal/,
  );
});
