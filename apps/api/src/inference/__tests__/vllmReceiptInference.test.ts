import assert from "node:assert/strict";
import test from "node:test";
import { createVllmReceiptExtractor } from "../vllmReceiptInference.js";

const identity = {
  provider: "vllm-test",
  model: "vision-test",
  parserVersion: "receipt-v1",
};

function pngBytes(): Buffer {
  return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
}

function modelDraft(overrides: Record<string, unknown> = {}) {
  return {
    id: "model-controlled-id",
    storeName: "Test Market",
    purchasedAt: "2026-11-27T12:00:00.000Z",
    currency: "EUR",
    printedTotal: { minor: 199, currency: "EUR" },
    parser: { provider: "model-controlled", version: "model-controlled" },
    lines: [{
      id: "model-line-id",
      sequence: 99,
      rawText: "MILCH",
      role: "stock",
      paidAmount: { minor: 199, currency: "EUR" },
      productId: "model-product-id",
      productResolution: "barcode",
      confirmationState: "confirmed",
      confidence: 0.91,
    }],
    reviewRevision: 8,
    productMatchRevision: 7,
    productMatchesReviewedRevision: 6,
    duplicateReview: { state: "clear" },
    ...overrides,
  };
}

function completion(content: unknown): Response {
  return Response.json({ choices: [{ message: { content: JSON.stringify(content) } }] });
}

test("vLLM receipt extractor sends a multimodal structured-output request and normalizes server-owned fields", async () => {
  let requestBody: Record<string, unknown> | undefined;
  const extractor = createVllmReceiptExtractor({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: identity.model,
    identity,
    apiKey: "vllm-secret",
    fetcher: async (input, init) => {
      assert.equal(String(input), "http://127.0.0.1:8000/v1/chat/completions");
      assert.equal(init?.method, "POST");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), "Bearer vllm-secret");
      assert.equal(headers.get("content-type"), "application/json");
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return completion(modelDraft());
    },
  });

  const draft = await extractor(pngBytes(), "draft-123");

  assert.equal(requestBody?.model, identity.model);
  assert.equal(requestBody?.temperature, 0);
  const messages = requestBody?.messages as Array<{ content: Array<Record<string, unknown>> }>;
  assert.match(String(messages[0]?.content[1]?.image_url && (messages[0].content[1].image_url as { url: string }).url), /^data:image\/png;base64,/);
  assert.equal((requestBody?.response_format as { type?: string })?.type, "json_schema");
  assert.equal(draft.id, "draft-123");
  assert.deepEqual(draft.parser, { provider: identity.provider, version: identity.parserVersion });
  assert.equal(draft.lines[0]?.id, "line-1");
  assert.equal(draft.lines[0]?.sequence, 1);
  assert.equal(draft.lines[0]?.productId, undefined);
  assert.equal(draft.lines[0]?.productResolution, undefined);
  assert.equal(draft.lines[0]?.confirmationState, undefined);
  assert.equal(draft.reviewRevision, undefined);
  assert.equal(draft.productMatchRevision, undefined);
  assert.equal(draft.productMatchesReviewedRevision, undefined);
  assert.equal(draft.duplicateReview, undefined);
});

test("vLLM receipt extractor rejects unsupported image formats before transport", async () => {
  let called = false;
  const extractor = createVllmReceiptExtractor({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: identity.model,
    identity,
    fetcher: async () => {
      called = true;
      return completion(modelDraft());
    },
  });

  await assert.rejects(() => extractor(Buffer.from("not-an-image"), "draft-123"), /Unsupported receipt image format/);
  assert.equal(called, false);
});

test("vLLM receipt extractor maps upstream HTTP failures", async () => {
  const extractor = createVllmReceiptExtractor({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: identity.model,
    identity,
    fetcher: async () => new Response("unavailable", { status: 503 }),
  });

  await assert.rejects(() => extractor(pngBytes(), "draft-123"), /HTTP 503/);
});

test("vLLM receipt extractor rejects schema-invalid structured content", async () => {
  const extractor = createVllmReceiptExtractor({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: identity.model,
    identity,
    fetcher: async () => completion({ storeName: "Missing receipt fields" }),
  });

  await assert.rejects(() => extractor(pngBytes(), "draft-123"), /did not match the receipt draft schema/);
});
