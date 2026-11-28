import assert from "node:assert/strict";
import test from "node:test";
import type { StocktakePhotoAnalysisInput } from "../stocktakePhotoAnalysis.js";
import {
  enrichStocktakePhotoAnalysisProducts,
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
