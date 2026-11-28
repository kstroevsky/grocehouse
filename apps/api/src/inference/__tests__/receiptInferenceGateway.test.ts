import assert from "node:assert/strict";
import test from "node:test";
import type { ReceiptDraft } from "@groceries/domain";
import { createReceiptInferenceGateway } from "../receiptInferenceGateway.js";

const identity = {
  provider: "vllm-test",
  model: "vision-test",
  parserVersion: "receipt-v1",
};

function draft(id: string): ReceiptDraft {
  return {
    id,
    storeName: "Test Market",
    purchasedAt: "2026-11-27T12:00:00.000Z",
    currency: "EUR",
    printedTotal: { minor: 199, currency: "EUR" },
    parser: { provider: identity.provider, version: identity.parserVersion },
    lines: [{
      id: "line-1",
      sequence: 1,
      rawText: "MILCH",
      role: "stock",
      paidAmount: { minor: 199, currency: "EUR" },
    }],
  };
}

test("receipt inference gateway authenticates binary extraction requests and returns a validated draft", async (context) => {
  let received: { image: Buffer; draftId: string } | undefined;
  const app = createReceiptInferenceGateway({
    bearerToken: "worker-secret",
    identity,
    extractor: async (image, draftId) => {
      received = { image, draftId };
      return draft(draftId);
    },
  });
  context.after(() => app.close());

  const response = await app.inject({
    method: "POST",
    url: "/receipts/extract",
    headers: {
      authorization: "Bearer worker-secret",
      "content-type": "application/octet-stream",
      "x-grocehouse-receipt-draft-id": "draft-123",
    },
    payload: Buffer.from([1, 2, 3]),
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.deepEqual(received, { image: Buffer.from([1, 2, 3]), draftId: "draft-123" });
  assert.equal(response.json().id, "draft-123");
});

test("receipt inference gateway rejects unauthenticated requests before extraction", async (context) => {
  let called = false;
  const app = createReceiptInferenceGateway({
    bearerToken: "worker-secret",
    identity,
    extractor: async (_image, draftId) => {
      called = true;
      return draft(draftId);
    },
  });
  context.after(() => app.close());

  const response = await app.inject({
    method: "POST",
    url: "/receipts/extract",
    headers: {
      "content-type": "application/octet-stream",
      "x-grocehouse-receipt-draft-id": "draft-123",
    },
    payload: Buffer.from([1]),
  });

  assert.equal(response.statusCode, 401);
  assert.equal(called, false);
});

test("receipt inference gateway requires the draft id header", async (context) => {
  const app = createReceiptInferenceGateway({
    bearerToken: "worker-secret",
    identity,
    extractor: async (_image, draftId) => draft(draftId),
  });
  context.after(() => app.close());

  const response = await app.inject({
    method: "POST",
    url: "/receipts/extract",
    headers: {
      authorization: "Bearer worker-secret",
      "content-type": "application/octet-stream",
    },
    payload: Buffer.from([1]),
  });

  assert.equal(response.statusCode, 400);
});

test("receipt inference gateway converts extractor failures into a bounded upstream error", async (context) => {
  const app = createReceiptInferenceGateway({
    bearerToken: "worker-secret",
    identity,
    extractor: async () => {
      throw new Error("provider detail that should not cross the boundary");
    },
  });
  context.after(() => app.close());

  const response = await app.inject({
    method: "POST",
    url: "/receipts/extract",
    headers: {
      authorization: "Bearer worker-secret",
      "content-type": "application/octet-stream",
      "x-grocehouse-receipt-draft-id": "draft-123",
    },
    payload: Buffer.from([1]),
  });

  assert.equal(response.statusCode, 502);
  assert.deepEqual(response.json(), { error: "Receipt inference failed" });
  assert.equal(response.body.includes("provider detail"), false);
});

test("receipt inference gateway rejects inconsistent extractor identity", async (context) => {
  const app = createReceiptInferenceGateway({
    bearerToken: "worker-secret",
    identity,
    extractor: async (_image, draftId) => ({
      ...draft(draftId),
      parser: { provider: "other-provider", version: identity.parserVersion },
    }),
  });
  context.after(() => app.close());

  const response = await app.inject({
    method: "POST",
    url: "/receipts/extract",
    headers: {
      authorization: "Bearer worker-secret",
      "content-type": "application/octet-stream",
      "x-grocehouse-receipt-draft-id": "draft-123",
    },
    payload: Buffer.from([1]),
  });

  assert.equal(response.statusCode, 502);
});
