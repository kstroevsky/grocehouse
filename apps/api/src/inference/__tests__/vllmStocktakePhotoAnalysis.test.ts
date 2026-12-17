import assert from "node:assert/strict";
import test from "node:test";
import type { StocktakePhotoAnalysisInput } from "../../inventory/stocktakePhotoAnalysis.js";
import { createVllmStocktakePhotoAnalyzer } from "../vllmStocktakePhotoAnalysis.js";

function analysisInput(): StocktakePhotoAnalysisInput {
  return {
    sessionId: "stocktake-session-1",
    locationScope: "fridge",
    items: [{
      id: "stocktake-item-yogurt",
      lotId: "lot-yogurt",
      productId: "product-yogurt",
      displayName: "Greek yogurt",
      expectedRemaining: 2,
      unit: "piece",
      location: "fridge",
      state: "unseen",
    }],
    observations: [{
      id: "fridge-perspective-1",
      viewType: "perspective",
      contentType: "image/jpeg",
      image: Buffer.from([0xff, 0xd8, 0xff, 0x01]),
    }, {
      id: "fridge-label-1",
      viewType: "label",
      contentType: "image/png",
      image: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]),
    }],
  };
}

function reconciliationInput(): StocktakePhotoAnalysisInput {
  return {
    ...analysisInput(),
    observations: [{
      id: "fridge-overview-1",
      viewType: "overview",
      contentType: "image/jpeg",
      image: Buffer.from([0xff, 0xd8, 0xff, 0x02]),
    }, {
      id: "fridge-perspective-1",
      viewType: "perspective",
      contentType: "image/jpeg",
      image: Buffer.from([0xff, 0xd8, 0xff, 0x03]),
    }],
  };
}

function modelAnalysis(overrides: Record<string, unknown> = {}) {
  return {
    proposals: [{
      displayName: "Greek yogurt",
      stocktakeItemId: "stocktake-item-yogurt",
      packageState: "opened",
      quantity: { status: "unknown" },
      confidence: 0.84,
      evidenceObservationIds: ["fridge-perspective-1", "fridge-label-1"],
      labelFacts: [{
        fieldName: "variant",
        value: "Greek style",
        confidence: 0.92,
        evidenceObservationId: "fridge-label-1",
      }],
    }],
    followUps: [{
      viewType: "barcode",
      prompt: "Photograph the barcode on the yogurt package.",
      relatedProposalIndexes: [0],
    }],
    ...overrides,
  };
}

function completion(content: unknown): Response {
  return Response.json({ choices: [{ message: { content: JSON.stringify(content) } }] });
}

test("vLLM stocktake analyzer uses a compact reconciliation schema for overview and perspective views", async () => {
  let requestBody: Record<string, unknown> | undefined;
  const analyzer = createVllmStocktakePhotoAnalyzer({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-test",
    fetcher: async (_input, init) => {
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return completion({
        proposals: [{
          displayName: "Greek yogurt",
          stocktakeItemId: "stocktake-item-yogurt",
          quantityStatus: "observed",
          quantityValue: 3,
          quantityUnit: "piece",
          confidence: 0.96,
          evidenceObservationIds: ["fridge-overview-1", "fridge-perspective-1"],
          overlapGroupId: null,
        }],
        followUps: [],
      });
    },
  });

  const analysis = await analyzer(reconciliationInput());

  const messages = requestBody?.messages as Array<{ content: Array<Record<string, unknown>> }>;
  const prompt = String(messages[0]?.content[0]?.text);
  assert.match(prompt, /Current item "stocktake-item-yogurt" is "Greek yogurt" with unit piece/i);
  assert.match(prompt, /Observation "fridge-overview-1" has viewType overview/i);
  assert.match(prompt, /If N separate "Greek yogurt" packages are directly visible/i);
  assert.match(prompt, /Do not mark a directly countable package total estimated/i);
  assert.match(prompt, /empty lids, sleeves, rings, trays, wrappers/i);
  assert.doesNotMatch(prompt, /nutriments/i);
  assert.doesNotMatch(prompt, /expectedRemaining/);
  const responseSchema = (requestBody?.response_format as {
    json_schema?: { schema?: { properties?: Record<string, unknown> } };
  })?.json_schema?.schema;
  const proposalsSchema = responseSchema?.properties?.proposals as {
    items?: { properties?: Record<string, unknown> };
  };
  const proposalProperties = proposalsSchema.items?.properties;
  assert.ok(proposalProperties);
  assert.equal("packageState" in proposalProperties, false);
  assert.equal("labelFacts" in proposalProperties, false);
  assert.deepEqual(proposalProperties.stocktakeItemId, {
    anyOf: [{ type: "string", enum: ["stocktake-item-yogurt"] }, { type: "null" }],
  });
  assert.deepEqual(
    (proposalProperties.evidenceObservationIds as { items?: unknown }).items,
    { type: "string", enum: ["fridge-overview-1", "fridge-perspective-1"] },
  );
  assert.equal(analysis.proposals[0]?.packageState, "unknown");
  assert.deepEqual(analysis.proposals[0]?.quantity, {
    status: "observed",
    value: 3,
    unit: "piece",
  });
  assert.deepEqual(analysis.proposals[0]?.evidenceObservationIds, [
    "fridge-overview-1",
    "fridge-perspective-1",
  ]);
  assert.equal(analysis.followUps.length, 0);
});

test("vLLM compact overview and perspective reconciliation preserves observed-estimated disagreement", async () => {
  const analyzer = createVllmStocktakePhotoAnalyzer({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-test",
    fetcher: async () => completion({
      proposals: [{
        displayName: "Greek yogurt",
        stocktakeItemId: "stocktake-item-yogurt",
        quantityStatus: "observed",
        quantityValue: 1,
        quantityUnit: "piece",
        confidence: 0.9,
        evidenceObservationIds: ["fridge-overview-1"],
        overlapGroupId: "front-shelf",
      }, {
        displayName: "Greek yogurt",
        stocktakeItemId: "stocktake-item-yogurt",
        quantityStatus: "estimated",
        quantityValue: 2,
        quantityUnit: "piece",
        confidence: 0.65,
        evidenceObservationIds: ["fridge-perspective-1"],
        overlapGroupId: "front-shelf",
      }],
      followUps: [],
    }),
  });

  const analysis = await analyzer(reconciliationInput());

  assert.deepEqual(analysis.proposals.map((proposal) => proposal.quantity), [
    { status: "observed", value: 1, unit: "piece" },
    { status: "estimated", value: 2, unit: "piece" },
  ]);
  assert.equal(analysis.proposals.every((proposal) => proposal.packageState === "unknown"), true);
  assert.equal(analysis.followUps.length, 1);
  assert.deepEqual(analysis.followUps[0]?.relatedProposalIds, analysis.proposals.map((proposal) => proposal.proposalId));
});

test("vLLM compact reconciliation preserves disagreeing estimates and their follow-up references", async () => {
  const input = reconciliationInput();
  input.observations.push({
    id: "fridge-perspective-2",
    viewType: "perspective",
    contentType: "image/jpeg",
    image: Buffer.from([0xff, 0xd8, 0xff, 0x04]),
  });
  const candidates = [
    { quantityValue: 2, confidence: 0.72, evidenceObservationIds: ["fridge-overview-1"] },
    { quantityValue: 4, confidence: 0.63, evidenceObservationIds: ["fridge-perspective-1"] },
    { quantityValue: 2, confidence: 0.81, evidenceObservationIds: ["fridge-perspective-2"] },
  ];
  const createAnalyzer = (ordered: typeof candidates) => createVllmStocktakePhotoAnalyzer({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-test",
    fetcher: async () => completion({
      proposals: ordered.map((candidate) => ({
        displayName: "Greek yogurt",
        stocktakeItemId: "stocktake-item-yogurt",
        quantityStatus: "estimated",
        quantityUnit: "piece",
        overlapGroupId: "front-shelf",
        ...candidate,
      })),
      followUps: [{
        viewType: "package",
        prompt: "Check the yogurt package sizes.",
        relatedProposalIndexes: [0, 1, 2],
      }],
    }),
  });

  const analysis = await createAnalyzer(candidates)(input);
  const reordered = await createAnalyzer([...candidates].reverse())(input);

  assert.deepEqual(analysis.proposals.map((proposal) => proposal.quantity), [
    { status: "estimated", value: 2, unit: "piece" },
    { status: "estimated", value: 4, unit: "piece" },
  ]);
  assert.deepEqual(analysis.proposals.map((proposal) => proposal.evidenceObservationIds), [
    ["fridge-overview-1", "fridge-perspective-2"],
    ["fridge-perspective-1"],
  ]);
  assert.deepEqual(analysis.proposals.map((proposal) => proposal.confidence), [0.81, 0.63]);
  assert.equal(analysis.followUps.length, 2);
  for (const followUp of analysis.followUps) {
    assert.deepEqual([...followUp.relatedProposalIds].sort(), analysis.proposals.map((proposal) => proposal.proposalId).sort());
  }
  assert.match(analysis.followUps.find((followUp) => followUp.viewType === "perspective")?.prompt ?? "", /disagree on their quantity/);
  assert.deepEqual(
    [...reordered.proposals.map((proposal) => proposal.proposalId)].sort(),
    [...analysis.proposals.map((proposal) => proposal.proposalId)].sort(),
  );
  assert.deepEqual(
    [...reordered.followUps.map((followUp) => followUp.requestId)].sort(),
    [...analysis.followUps.map((followUp) => followUp.requestId)].sort(),
  );
});

test("vLLM stocktake analyzer sends every retained view in one structured request", async () => {
  let requestBody: Record<string, unknown> | undefined;
  const analyzer = createVllmStocktakePhotoAnalyzer({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-test",
    apiKey: "vllm-secret",
    fetcher: async (input, init) => {
      assert.equal(String(input), "http://127.0.0.1:8000/v1/chat/completions");
      assert.equal(init?.method, "POST");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), "Bearer vllm-secret");
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return completion(modelAnalysis());
    },
  });

  const analysis = await analyzer(analysisInput());

  assert.equal(requestBody?.model, "vision-test");
  assert.equal(requestBody?.temperature, 0);
  assert.equal(requestBody?.max_tokens, 1024);
  const messages = requestBody?.messages as Array<{ content: Array<Record<string, unknown>> }>;
  const content = messages[0]?.content ?? [];
  const imageUrls = content
    .filter((block) => block.type === "image_url")
    .map((block) => (block.image_url as { url: string }).url);
  assert.equal(imageUrls.length, 2);
  assert.match(imageUrls[0] ?? "", /^data:image\/jpeg;base64,/);
  assert.match(imageUrls[1] ?? "", /^data:image\/png;base64,/);
  assert.match(String(content[0]?.text), /fridge-perspective-1/);
  assert.match(String(content[0]?.text), /fridge-label-1/);
  assert.match(String(content[0]?.text), /stocktake-item-yogurt/);
  assert.match(String(content[0]?.text), /only grocery inventory products or packages/i);
  assert.match(String(content[0]?.text), /empty proposals and followUps/i);
  assert.match(String(content[0]?.text), /only an identity reference/i);
  assert.match(String(content[0]?.text), /Never copy a current item's expected inventory quantity/i);
  assert.match(String(content[0]?.text), /Omit barcode unless its digits are directly readable/i);
  assert.match(String(content[0]?.text), /Use labelFacts only/i);
  assert.match(String(content[0]?.text), /package_quantity, pack_count, ingredients, allergens, or nutriments/i);
  assert.match(String(content[0]?.text), /another directly printed basis/i);
  assert.match(String(content[0]?.text), /Never derive pack_count/i);
  assert.match(String(content[0]?.text), /Never convert between nutrition bases or units/i);
  assert.match(String(content[0]?.text), /Never infer allergens from ingredient names/i);
  assert.match(String(content[0]?.text), /Count each visibly intact retail package as one unit/i);
  assert.match(String(content[0]?.text), /packageState must not suppress a directly visible package count/i);
  assert.match(String(content[0]?.text), /visibly empty packaging/i);
  assert.match(String(content[0]?.text), /reuse one overlapGroupId/i);
  assert.doesNotMatch(String(content[0]?.text), /expectedRemaining/);
  assert.equal((requestBody?.response_format as { type?: string })?.type, "json_schema");
  const responseSchema = (requestBody?.response_format as {
    json_schema?: { schema?: { properties?: Record<string, unknown> } };
  })?.json_schema?.schema;
  assert.ok(responseSchema?.properties);

  assert.equal(analysis.proposals.length, 1);
  assert.match(analysis.proposals[0]?.proposalId ?? "", /^proposal-[0-9a-f]{20}$/);
  assert.equal(analysis.proposals[0]?.quantity.status, "unknown");
  assert.deepEqual(analysis.proposals[0]?.evidenceObservationIds, [
    "fridge-perspective-1",
    "fridge-label-1",
  ]);
  assert.deepEqual(analysis.proposals[0]?.labelFacts, [{
    fieldName: "variant",
    value: "Greek style",
    confidence: 0.92,
    evidenceObservationId: "fridge-label-1",
  }]);
  assert.match(analysis.followUps[0]?.requestId ?? "", /^follow-up-[0-9a-f]{20}$/);
  assert.deepEqual(analysis.followUps[0]?.relatedProposalIds, [
    analysis.proposals[0]?.proposalId,
  ]);
});

test("vLLM stocktake analyzer keeps directly readable product facts in the label evidence", async () => {
  const analyzer = createVllmStocktakePhotoAnalyzer({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-test",
    fetcher: async () => completion(modelAnalysis({
      proposals: [{
        ...modelAnalysis().proposals[0],
        labelFacts: [{
          fieldName: "pack_count",
          value: 4,
          confidence: 0.97,
          evidenceObservationId: "fridge-label-1",
        }, {
          fieldName: "ingredients",
          value: "Milk, yogurt cultures",
          confidence: 0.96,
          evidenceObservationId: "fridge-label-1",
        }, {
          fieldName: "allergens",
          value: "Contains milk",
          confidence: 0.99,
          evidenceObservationId: "fridge-label-1",
        }, {
          fieldName: "nutriments",
          value: {
            basis: {
              kind: "serving",
              printedText: "per portion (150 g)",
            },
            "energy-kcal": 146,
            proteins_g: 13.5,
            fat_g: 7.5,
            carbohydrates_g: null,
          },
          confidence: 0.94,
          evidenceObservationId: "fridge-label-1",
        }],
      }],
    })),
  });

  const analysis = await analyzer(analysisInput());

  assert.deepEqual(analysis.proposals[0]?.labelFacts, [{
    fieldName: "pack_count",
    value: 4,
    confidence: 0.97,
    evidenceObservationId: "fridge-label-1",
  }, {
    fieldName: "ingredients",
    value: "Milk, yogurt cultures",
    confidence: 0.96,
    evidenceObservationId: "fridge-label-1",
  }, {
    fieldName: "allergens",
    value: "Contains milk",
    confidence: 0.99,
    evidenceObservationId: "fridge-label-1",
  }, {
    fieldName: "nutriments",
    value: {
      basis: {
        kind: "serving",
        printedText: "per portion (150 g)",
      },
      "energy-kcal": 146,
      proteins_g: 13.5,
      fat_g: 7.5,
      carbohydrates_g: null,
    },
    confidence: 0.94,
    evidenceObservationId: "fridge-label-1",
  }]);
});

test("vLLM stocktake analyzer generates stable server-owned identities", async () => {
  const analyzer = createVllmStocktakePhotoAnalyzer({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-test",
    fetcher: async () => completion(modelAnalysis()),
  });

  const first = await analyzer(analysisInput());
  const second = await analyzer(analysisInput());

  assert.equal(first.proposals[0]?.proposalId, second.proposals[0]?.proposalId);
  assert.equal(first.followUps[0]?.requestId, second.followUps[0]?.requestId);
});

test("vLLM stocktake analyzer reconciles compatible repeated sightings across views", async () => {
  const analyzer = createVllmStocktakePhotoAnalyzer({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-test",
    fetcher: async () => completion(modelAnalysis({
      proposals: [{
        ...modelAnalysis().proposals[0],
        confidence: 0.72,
        evidenceObservationIds: ["fridge-perspective-1"],
      }, {
        ...modelAnalysis().proposals[0],
        displayName: "Greek yoghurt 500 g",
        confidence: 0.91,
        evidenceObservationIds: ["fridge-label-1"],
      }],
      followUps: [{
        viewType: "barcode",
        prompt: "Capture the barcode from the first view.",
        relatedProposalIndexes: [0],
      }, {
        viewType: "barcode",
        prompt: "Capture the barcode from the second view.",
        relatedProposalIndexes: [1],
      }, {
        viewType: "perspective",
        prompt: "Capture another angle.",
        relatedProposalIndexes: [0, 1],
      }],
    })),
  });

  const analysis = await analyzer(analysisInput());

  assert.equal(analysis.proposals.length, 1);
  assert.equal(analysis.proposals[0]?.displayName, "Greek yogurt");
  assert.equal(analysis.proposals[0]?.confidence, 0.91);
  assert.deepEqual(analysis.proposals[0]?.evidenceObservationIds, [
    "fridge-perspective-1",
    "fridge-label-1",
  ]);
  assert.equal(analysis.followUps.length, 2);
  assert.deepEqual(analysis.followUps[0]?.relatedProposalIds, [analysis.proposals[0]?.proposalId]);
  assert.deepEqual(analysis.followUps[1]?.relatedProposalIds, [analysis.proposals[0]?.proposalId]);
});

test("vLLM stocktake analyzer keeps conflicting sightings separate for review", async () => {
  const analyzer = createVllmStocktakePhotoAnalyzer({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-test",
    fetcher: async () => completion(modelAnalysis({
      proposals: [{
        ...modelAnalysis().proposals[0],
        packageState: "opened",
        evidenceObservationIds: ["fridge-perspective-1"],
      }, {
        ...modelAnalysis().proposals[0],
        displayName: "Greek yoghurt 500 g",
        packageState: "sealed",
        evidenceObservationIds: ["fridge-label-1"],
      }],
      followUps: [],
    })),
  });

  const analysis = await analyzer(analysisInput());

  assert.equal(analysis.proposals.length, 2);
  assert.deepEqual(analysis.proposals.map((proposal) => proposal.displayName), [
    "Greek yogurt",
    "Greek yogurt",
  ]);
  assert.notEqual(analysis.proposals[0]?.proposalId, analysis.proposals[1]?.proposalId);
});

test("vLLM stocktake analyzer leaves cross-view observed quantities separate for overlap review", async () => {
  const analyzer = createVllmStocktakePhotoAnalyzer({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-test",
    fetcher: async () => completion(modelAnalysis({
      proposals: [{
        ...modelAnalysis().proposals[0],
        quantity: { status: "observed", value: 1, unit: "piece" },
        evidenceObservationIds: ["fridge-perspective-1"],
      }, {
        ...modelAnalysis().proposals[0],
        quantity: { status: "observed", value: 1, unit: "piece" },
        evidenceObservationIds: ["fridge-label-1"],
      }],
      followUps: [],
    })),
  });

  const analysis = await analyzer(analysisInput());

  assert.equal(analysis.proposals.length, 2);
  assert.notEqual(analysis.proposals[0]?.proposalId, analysis.proposals[1]?.proposalId);
  assert.equal(analysis.followUps.length, 1);
  assert.equal(analysis.followUps[0]?.viewType, "perspective");
  assert.match(analysis.followUps[0]?.prompt ?? "", /Greek yogurt/);
  assert.deepEqual(analysis.followUps[0]?.relatedProposalIds, analysis.proposals.map((proposal) => proposal.proposalId));
});

test("vLLM stocktake analyzer preserves observed versus estimated overlap disagreement for review", async () => {
  const analyzer = createVllmStocktakePhotoAnalyzer({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-test",
    fetcher: async () => completion(modelAnalysis({
      proposals: [{
        ...modelAnalysis().proposals[0],
        overlapGroupId: "yogurt-front-shelf",
        quantity: { status: "observed", value: 1, unit: "piece" },
        confidence: 0.76,
        evidenceObservationIds: ["fridge-perspective-1"],
      }, {
        ...modelAnalysis().proposals[0],
        displayName: "Yogurt pot",
        overlapGroupId: "yogurt-front-shelf",
        quantity: { status: "estimated", value: 2, unit: "piece" },
        confidence: 0.9,
        evidenceObservationIds: ["fridge-label-1"],
      }],
      followUps: [{
        viewType: "perspective",
        prompt: "Capture another angle of the yogurt group.",
        relatedProposalIndexes: [0, 1],
      }],
    })),
  });

  const analysis = await analyzer(analysisInput());
  const repeated = await analyzer(analysisInput());

  assert.equal(analysis.proposals.length, 2);
  assert.deepEqual(analysis.proposals.map((proposal) => proposal.quantity), [
    { status: "observed", value: 1, unit: "piece" },
    { status: "estimated", value: 2, unit: "piece" },
  ]);
  assert.deepEqual(analysis.proposals.map((proposal) => proposal.evidenceObservationIds), [
    ["fridge-perspective-1"],
    ["fridge-label-1"],
  ]);
  assert.deepEqual(analysis.proposals.map((proposal) => proposal.confidence), [0.76, 0.9]);
  assert.equal(analysis.proposals.every((proposal) => proposal.displayName === "Greek yogurt"), true);
  assert.ok(analysis.proposals[0]?.overlapGroupId?.startsWith("overlap-"));
  assert.equal(analysis.proposals[0]?.overlapGroupId, analysis.proposals[1]?.overlapGroupId);
  assert.notEqual(analysis.proposals[0]?.proposalId, analysis.proposals[1]?.proposalId);
  assert.equal(analysis.followUps.length, 1);
  assert.deepEqual(analysis.followUps[0]?.relatedProposalIds, analysis.proposals.map((proposal) => proposal.proposalId));
  assert.deepEqual(repeated, analysis);
});

test("vLLM stocktake analyzer requests a view for a smaller estimate contradicting an observed count", async () => {
  const proposals = [{
    ...modelAnalysis().proposals[0],
    overlapGroupId: "yogurt-front-shelf",
    quantity: { status: "observed", value: 3, unit: "piece" },
    evidenceObservationIds: ["fridge-perspective-1"],
  }, {
    ...modelAnalysis().proposals[0],
    overlapGroupId: "yogurt-front-shelf",
    quantity: { status: "estimated", value: 2, unit: "piece" },
    evidenceObservationIds: ["fridge-label-1"],
  }];
  const createAnalyzer = (orderedProposals: typeof proposals) => createVllmStocktakePhotoAnalyzer({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-test",
    fetcher: async () => completion(modelAnalysis({ proposals: orderedProposals, followUps: [] })),
  });

  const analysis = await createAnalyzer(proposals)(analysisInput());
  const reordered = await createAnalyzer([...proposals].reverse())(analysisInput());

  assert.deepEqual(analysis.proposals.map((proposal) => proposal.quantity), [
    { status: "observed", value: 3, unit: "piece" },
    { status: "estimated", value: 2, unit: "piece" },
  ]);
  assert.equal(analysis.followUps.length, 1);
  assert.equal(analysis.followUps[0]?.viewType, "perspective");
  assert.match(analysis.followUps[0]?.prompt ?? "", /disagree on their quantity/);
  assert.deepEqual(analysis.followUps[0]?.relatedProposalIds, analysis.proposals.map((proposal) => proposal.proposalId));
  assert.deepEqual(
    [...analysis.proposals.map((proposal) => proposal.proposalId)].sort(),
    [...reordered.proposals.map((proposal) => proposal.proposalId)].sort(),
  );
  assert.equal(reordered.followUps[0]?.requestId, analysis.followUps[0]?.requestId);
});

test("vLLM stocktake analyzer merges equal observed and estimated overlap counts as observed", async () => {
  const analyzer = createVllmStocktakePhotoAnalyzer({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-test",
    fetcher: async () => completion(modelAnalysis({
      proposals: [{
        ...modelAnalysis().proposals[0],
        overlapGroupId: "yogurt-front-shelf",
        quantity: { status: "estimated", value: 2, unit: "piece" },
        confidence: 0.9,
        evidenceObservationIds: ["fridge-label-1"],
      }, {
        ...modelAnalysis().proposals[0],
        overlapGroupId: "yogurt-front-shelf",
        quantity: { status: "observed", value: 2, unit: "piece" },
        confidence: 0.7,
        evidenceObservationIds: ["fridge-perspective-1"],
      }],
      followUps: [],
    })),
  });

  const analysis = await analyzer(analysisInput());

  assert.equal(analysis.proposals.length, 1);
  assert.deepEqual(analysis.proposals[0]?.quantity, { status: "observed", value: 2, unit: "piece" });
  assert.equal(analysis.proposals[0]?.confidence, 0.9);
  assert.deepEqual(analysis.proposals[0]?.evidenceObservationIds, ["fridge-label-1", "fridge-perspective-1"]);
  assert.equal(analysis.followUps.length, 0);
});

test("vLLM stocktake analyzer keeps matching observed overlap quantities authoritative", async () => {
  const analyzer = createVllmStocktakePhotoAnalyzer({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-test",
    fetcher: async () => completion(modelAnalysis({
      proposals: [{
        ...modelAnalysis().proposals[0],
        overlapGroupId: "yogurt-front-shelf",
        quantity: { status: "observed", value: 3, unit: "piece" },
        evidenceObservationIds: ["fridge-perspective-1"],
      }, {
        ...modelAnalysis().proposals[0],
        overlapGroupId: "yogurt-front-shelf",
        quantity: { status: "observed", value: 3, unit: "piece" },
        evidenceObservationIds: ["fridge-label-1"],
      }],
      followUps: [],
    })),
  });

  const analysis = await analyzer(analysisInput());

  assert.equal(analysis.proposals.length, 1);
  assert.deepEqual(analysis.proposals[0]?.quantity, {
    status: "observed",
    value: 3,
    unit: "piece",
  });
  assert.deepEqual(analysis.proposals[0]?.evidenceObservationIds, [
    "fridge-perspective-1",
    "fridge-label-1",
  ]);
  assert.equal(analysis.followUps.length, 0);
});

test("vLLM stocktake analyzer keeps conflicting observed overlap proposals separate for review", async () => {
  const analyzer = createVllmStocktakePhotoAnalyzer({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-test",
    fetcher: async () => completion(modelAnalysis({
      proposals: [{
        ...modelAnalysis().proposals[0],
        overlapGroupId: "yogurt-front-shelf",
        quantity: { status: "observed", value: 2, unit: "piece" },
        evidenceObservationIds: ["fridge-perspective-1"],
      }, {
        ...modelAnalysis().proposals[0],
        overlapGroupId: "yogurt-front-shelf",
        quantity: { status: "observed", value: 3, unit: "piece" },
        evidenceObservationIds: ["fridge-label-1"],
      }],
      followUps: [],
    })),
  });

  const analysis = await analyzer(analysisInput());

  assert.equal(analysis.proposals.length, 2);
  assert.deepEqual(analysis.proposals.map((proposal) => proposal.quantity), [
    { status: "observed", value: 2, unit: "piece" },
    { status: "observed", value: 3, unit: "piece" },
  ]);
  assert.deepEqual(analysis.proposals.map((proposal) => proposal.evidenceObservationIds), [
    ["fridge-perspective-1"],
    ["fridge-label-1"],
  ]);
  assert.notEqual(analysis.proposals[0]?.proposalId, analysis.proposals[1]?.proposalId);
  assert.equal(analysis.followUps.length, 1);
  assert.equal(analysis.followUps[0]?.viewType, "perspective");
  assert.match(analysis.followUps[0]?.prompt ?? "", /Greek yogurt/);
  assert.deepEqual(analysis.followUps[0]?.relatedProposalIds, analysis.proposals.map((proposal) => proposal.proposalId));
});

test("vLLM stocktake analyzer combines matching sightings within a conflicting overlap group", async () => {
  const input = analysisInput();
  input.observations.push({
    id: "fridge-perspective-2",
    viewType: "perspective",
    contentType: "image/jpeg",
    image: Buffer.from([0xff, 0xd8, 0xff, 0x02]),
  });
  const analyzer = createVllmStocktakePhotoAnalyzer({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-test",
    fetcher: async () => completion(modelAnalysis({
      proposals: [
        { ...modelAnalysis().proposals[0], overlapGroupId: "same-shelf", quantity: { status: "observed", value: 2, unit: "piece" }, evidenceObservationIds: ["fridge-perspective-1"] },
        { ...modelAnalysis().proposals[0], overlapGroupId: "same-shelf", quantity: { status: "estimated", value: 2, unit: "piece" }, evidenceObservationIds: ["fridge-label-1"] },
        { ...modelAnalysis().proposals[0], overlapGroupId: "same-shelf", quantity: { status: "observed", value: 3, unit: "piece" }, evidenceObservationIds: ["fridge-perspective-2"] },
      ],
      followUps: [{ viewType: "perspective", prompt: "Check the shelf count.", relatedProposalIndexes: [0, 1, 2] }],
    })),
  });

  const analysis = await analyzer(input);

  assert.deepEqual(analysis.proposals.map((proposal) => proposal.quantity), [
    { status: "observed", value: 2, unit: "piece" },
    { status: "observed", value: 3, unit: "piece" },
  ]);
  assert.deepEqual(analysis.proposals[0]?.evidenceObservationIds, ["fridge-perspective-1", "fridge-label-1"]);
  assert.deepEqual(analysis.proposals[1]?.evidenceObservationIds, ["fridge-perspective-2"]);
  assert.equal(analysis.followUps.length, 1);
  assert.deepEqual(analysis.followUps[0]?.relatedProposalIds, analysis.proposals.map((proposal) => proposal.proposalId));
});

test("vLLM stocktake analyzer requests a recheck for differing estimates without observed evidence", async () => {
  const analyzer = createVllmStocktakePhotoAnalyzer({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-test",
    fetcher: async () => completion(modelAnalysis({
      proposals: [{
        ...modelAnalysis().proposals[0],
        overlapGroupId: "same-shelf",
        quantity: { status: "estimated", value: 1, unit: "piece" },
        evidenceObservationIds: ["fridge-perspective-1"],
      }, {
        ...modelAnalysis().proposals[0],
        overlapGroupId: "same-shelf",
        quantity: { status: "estimated", value: 2, unit: "piece" },
        evidenceObservationIds: ["fridge-label-1"],
      }],
      followUps: [],
    })),
  });

  const analysis = await analyzer(analysisInput());

  assert.deepEqual(analysis.proposals.map((proposal) => proposal.quantity), [
    { status: "estimated", value: 1, unit: "piece" },
    { status: "estimated", value: 2, unit: "piece" },
  ]);
  assert.deepEqual(analysis.proposals.map((proposal) => proposal.evidenceObservationIds), [
    ["fridge-perspective-1"],
    ["fridge-label-1"],
  ]);
  assert.equal(analysis.followUps.length, 1);
  assert.equal(analysis.followUps[0]?.viewType, "perspective");
  assert.deepEqual(analysis.followUps[0]?.relatedProposalIds, analysis.proposals.map((proposal) => proposal.proposalId));
});

test("vLLM stocktake analyzer keeps distinct physical overlap groups independent", async () => {
  const analyzer = createVllmStocktakePhotoAnalyzer({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-test",
    fetcher: async () => completion(modelAnalysis({
      proposals: [{
        ...modelAnalysis().proposals[0],
        overlapGroupId: "left-shelf",
        quantity: { status: "observed", value: 1, unit: "piece" },
        evidenceObservationIds: ["fridge-perspective-1"],
      }, {
        ...modelAnalysis().proposals[0],
        overlapGroupId: "right-shelf",
        quantity: { status: "estimated", value: 2, unit: "piece" },
        evidenceObservationIds: ["fridge-label-1"],
      }],
      followUps: [],
    })),
  });

  const analysis = await analyzer(analysisInput());

  assert.deepEqual(analysis.proposals.map((proposal) => proposal.quantity), [
    { status: "observed", value: 1, unit: "piece" },
    { status: "estimated", value: 2, unit: "piece" },
  ]);
  assert.notEqual(analysis.proposals[0]?.proposalId, analysis.proposals[1]?.proposalId);
  assert.notEqual(analysis.proposals[0]?.overlapGroupId, analysis.proposals[1]?.overlapGroupId);
});

test("vLLM overlap identity survives appended photo evidence but isolates an independent view", async () => {
  const firstView = {
    ...modelAnalysis().proposals[0],
    displayName: "Pears", overlapGroupId: "same-model-label",
    quantity: { status: "observed", value: 2, unit: "piece" },
    evidenceObservationIds: ["fridge-perspective-1"],
  };
  const secondView = {
    ...firstView, quantity: { status: "estimated", value: 3, unit: "piece" },
    evidenceObservationIds: ["fridge-label-1"],
  };
  const extraView = { ...secondView, evidenceObservationIds: ["fridge-view-3"] };
  const analyze = (proposals: unknown[], input: StocktakePhotoAnalysisInput) =>
    createVllmStocktakePhotoAnalyzer({
      endpoint: "http://127.0.0.1:8000/v1/chat/completions",
      model: "vision-test",
      fetcher: async () => completion(modelAnalysis({ proposals, followUps: [] })),
    })(input);
  const input = analysisInput();
  const original = await analyze([firstView, secondView], input);
  const expandedInput = {
    ...input,
    observations: [...input.observations, {
      id: "fridge-view-3", viewType: "perspective" as const,
      contentType: "image/jpeg" as const, image: Buffer.from([0xff, 0xd8, 0xff, 0x03]),
    }],
  };
  const expanded = await analyze([firstView, secondView, extraView], expandedInput);
  assert.ok(original.proposals[0]?.overlapGroupId);
  assert.deepEqual(new Set(expanded.proposals.map((proposal) => proposal.overlapGroupId)),
    new Set([original.proposals[0]?.overlapGroupId]));

  const unrelated = await analyze([extraView], expandedInput);
  assert.notEqual(unrelated.proposals[0]?.overlapGroupId, original.proposals[0]?.overlapGroupId);
});

test("vLLM stocktake analyzer only keeps barcodes backed by a barcode view", async () => {
  const barcode = "4006381333931";
  const analyzer = createVllmStocktakePhotoAnalyzer({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-test",
    fetcher: async () => completion(modelAnalysis({
      proposals: [{
        ...modelAnalysis().proposals[0],
        barcode,
        evidenceObservationIds: ["fridge-label-1"],
      }],
      followUps: [],
    })),
  });

  const withoutBarcodeView = await analyzer(analysisInput());
  assert.equal(withoutBarcodeView.proposals[0]?.barcode, undefined);

  const inputWithBarcodeView = analysisInput();
  inputWithBarcodeView.observations[1] = {
    ...inputWithBarcodeView.observations[1]!,
    viewType: "barcode",
  };
  const withBarcodeView = await analyzer(inputWithBarcodeView);
  assert.equal(withBarcodeView.proposals[0]?.barcode, barcode);
});

test("vLLM stocktake analyzer withholds label facts without direct package or label evidence", async () => {
  const analyzer = createVllmStocktakePhotoAnalyzer({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-test",
    fetcher: async () => completion(modelAnalysis({
      proposals: [{
        ...modelAnalysis().proposals[0],
        evidenceObservationIds: ["fridge-perspective-1"],
        labelFacts: [{
          fieldName: "brand",
          value: "Inferred Dairy",
          confidence: 0.95,
          evidenceObservationId: "fridge-perspective-1",
        }],
      }],
      followUps: [],
    })),
  });

  const analysis = await analyzer(analysisInput());
  assert.equal(analysis.proposals[0]?.labelFacts, undefined);
});

test("vLLM stocktake analyzer enforces its timeout when transport ignores abort", async () => {
  const analyzer = createVllmStocktakePhotoAnalyzer({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-test",
    timeoutMs: 20,
    fetcher: async () => new Promise<Response>(() => {}),
  });

  const boundedAnalysis = Promise.race([
    analyzer(analysisInput()),
    new Promise<never>((_resolve, reject) => {
      setTimeout(() => reject(new Error("test harness timeout")), 1_000);
    }),
  ]);
  await assert.rejects(boundedAnalysis, /timed out after 20 ms/);
});

test("vLLM stocktake analyzer rejects provider references outside the current stocktake", async () => {
  const analyzer = createVllmStocktakePhotoAnalyzer({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-test",
    fetcher: async () => completion(modelAnalysis({
      proposals: [{
        ...modelAnalysis().proposals[0],
        evidenceObservationIds: ["another-session-view"],
      }],
    })),
  });

  await assert.rejects(
    () => analyzer(analysisInput()),
    /referenced unknown evidence/,
  );
});

test("vLLM stocktake analyzer rejects invalid follow-up proposal indexes", async () => {
  const analyzer = createVllmStocktakePhotoAnalyzer({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-test",
    fetcher: async () => completion(modelAnalysis({
      followUps: [{
        ...modelAnalysis().followUps[0],
        relatedProposalIndexes: [4],
      }],
    })),
  });

  await assert.rejects(
    () => analyzer(analysisInput()),
    /unknown proposal index/,
  );
});

test("vLLM stocktake analyzer maps upstream failures and bounds response size", async () => {
  const upstreamFailure = createVllmStocktakePhotoAnalyzer({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-test",
    fetcher: async () => new Response("unavailable", { status: 503 }),
  });
  await assert.rejects(
    () => upstreamFailure(analysisInput()),
    /HTTP 503/,
  );

  const oversizedResponse = createVllmStocktakePhotoAnalyzer({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-test",
    maxResponseBytes: 8,
    fetcher: async () => completion(modelAnalysis()),
  });
  await assert.rejects(
    () => oversizedResponse(analysisInput()),
    /response exceeded 8 bytes/,
  );
});

test("vLLM stocktake analyzer requires observations before transport", async () => {
  let called = false;
  const analyzer = createVllmStocktakePhotoAnalyzer({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-test",
    fetcher: async () => {
      called = true;
      return completion(modelAnalysis());
    },
  });

  await assert.rejects(
    () => analyzer({ ...analysisInput(), observations: [] }),
    /requires at least one observation/,
  );
  assert.equal(called, false);
});
