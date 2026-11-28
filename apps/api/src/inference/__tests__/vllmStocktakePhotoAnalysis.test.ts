import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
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

function modelAnalysis(overrides: Record<string, unknown> = {}) {
  return {
    proposals: [{
      displayName: "Greek yogurt",
      stocktakeItemId: "stocktake-item-yogurt",
      packageState: "opened",
      quantity: { status: "unknown" },
      confidence: 0.84,
      evidenceObservationIds: ["fridge-perspective-1", "fridge-label-1"],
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
  assert.match(analysis.followUps[0]?.requestId ?? "", /^follow-up-[0-9a-f]{20}$/);
  assert.deepEqual(analysis.followUps[0]?.relatedProposalIds, [
    analysis.proposals[0]?.proposalId,
  ]);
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

test("vLLM stocktake analyzer reconciles explicitly overlapping numeric quantities by maximum view amount", async () => {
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

  assert.equal(analysis.proposals.length, 1);
  assert.equal(analysis.proposals[0]?.displayName, "Greek yogurt");
  assert.deepEqual(analysis.proposals[0]?.quantity, {
    status: "estimated",
    value: 2,
    unit: "piece",
  });
  assert.equal(analysis.proposals[0]?.confidence, 0.9);
  assert.deepEqual(analysis.proposals[0]?.evidenceObservationIds, [
    "fridge-perspective-1",
    "fridge-label-1",
  ]);
  assert.equal("overlapGroupId" in (analysis.proposals[0] ?? {}), false);
  assert.deepEqual(analysis.followUps[0]?.relatedProposalIds, [analysis.proposals[0]?.proposalId]);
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

test("vLLM stocktake analyzer keeps its configured timeout beyond Undici's global headers timeout", async () => {
  const responseBody = JSON.stringify({
    choices: [{ message: { content: JSON.stringify(modelAnalysis()) } }],
  });
  const server = createServer((_request, response) => {
    setTimeout(() => {
      response.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(responseBody),
      });
      response.end(responseBody);
    }, 80);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const previousDispatcher = getGlobalDispatcher();
  const shortTimeoutDispatcher = new Agent({ headersTimeout: 20, bodyTimeout: 20 });
  setGlobalDispatcher(shortTimeoutDispatcher);
  try {
    const analyzer = createVllmStocktakePhotoAnalyzer({
      endpoint: `http://127.0.0.1:${address.port}/v1/chat/completions`,
      model: "vision-test",
      timeoutMs: 5_000,
    });

    const analysis = await analyzer(analysisInput());
    assert.equal(analysis.proposals[0]?.displayName, "Greek yogurt");
  } finally {
    setGlobalDispatcher(previousDispatcher);
    await shortTimeoutDispatcher.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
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
