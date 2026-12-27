import assert from "node:assert/strict";
import test from "node:test";
import type { ReceiptDraft } from "@groceries/domain";
import { edekaReceipt } from "@groceries/testing";
import {
  createRemoteReceiptExtractionStrategy,
  resolveRemoteReceiptExtractionOptions,
} from "../remoteReceiptExtractor.js";
import { RECEIPT_EXTRACTION_MAX_INFERENCE_TIMEOUT_MS } from "../receiptExtraction.js";

function remoteDraft(draftId: string): ReceiptDraft {
  return {
    ...edekaReceipt,
    id: draftId,
    parser: { provider: "remote-receipt-test", version: "remote-parser-v1" },
    lines: edekaReceipt.lines.map((line) => ({ ...line })),
  };
}

test("remote receipt inference configuration preserves provider and parser provenance", () => {
  assert.equal(resolveRemoteReceiptExtractionOptions({}), undefined);
  assert.deepEqual(resolveRemoteReceiptExtractionOptions({
    RECEIPT_INFERENCE_ENDPOINT: " https://inference.example/receipts/extract ",
    RECEIPT_INFERENCE_TOKEN: " test-token ",
    RECEIPT_INFERENCE_PROVIDER: " remote-receipt-test ",
    RECEIPT_INFERENCE_MODEL: " vision-model-test ",
    RECEIPT_INFERENCE_PARSER_VERSION: " remote-parser-v1 ",
    RECEIPT_INFERENCE_TIMEOUT_MS: "45000",
  }), {
    endpoint: "https://inference.example/receipts/extract",
    bearerToken: "test-token",
    identity: {
      provider: "remote-receipt-test",
      model: "vision-model-test",
      parserVersion: "remote-parser-v1",
    },
    timeoutMs: 45_000,
  });
});

test("remote receipt inference configuration rejects incomplete and unsafe timeouts", () => {
  assert.throws(
    () => resolveRemoteReceiptExtractionOptions({
      RECEIPT_INFERENCE_ENDPOINT: "https://inference.example/receipts/extract",
    }),
    /configuration is incomplete/,
  );
  const complete = {
    RECEIPT_INFERENCE_ENDPOINT: "https://inference.example/receipts/extract",
    RECEIPT_INFERENCE_PROVIDER: "remote-receipt-test",
    RECEIPT_INFERENCE_PARSER_VERSION: "remote-parser-v1",
  };
  assert.throws(
    () => resolveRemoteReceiptExtractionOptions({ ...complete, RECEIPT_INFERENCE_TIMEOUT_MS: "0" }),
    /RECEIPT_INFERENCE_TIMEOUT_MS must be a positive integer/,
  );
  assert.throws(
    () => resolveRemoteReceiptExtractionOptions({
      ...complete,
      RECEIPT_INFERENCE_TIMEOUT_MS: String(RECEIPT_EXTRACTION_MAX_INFERENCE_TIMEOUT_MS + 1),
    }),
    /RECEIPT_INFERENCE_TIMEOUT_MS must not exceed 300000/,
  );
  assert.throws(
    () => resolveRemoteReceiptExtractionOptions({ ...complete, RECEIPT_INFERENCE_ENDPOINT: "not-a-url" }),
    /must be an absolute HTTP or HTTPS URL/,
  );
  assert.throws(
    () => resolveRemoteReceiptExtractionOptions({
      ...complete,
      RECEIPT_INFERENCE_ENDPOINT: "https://user:password@inference.example/receipts/extract",
    }),
    /without embedded credentials/,
  );
});

test("remote receipt extraction sends bounded binary input and validates the returned draft", async () => {
  const image = Buffer.from("remote receipt image");
  const draftId = "draft:remote-test-001";
  const expected = remoteDraft(draftId);
  const strategy = createRemoteReceiptExtractionStrategy({
    endpoint: "https://inference.example/receipts/extract",
    bearerToken: "test-token",
    identity: {
      provider: "remote-receipt-test",
      model: "vision-model-test",
      parserVersion: "remote-parser-v1",
    },
    async fetcher(input, init) {
      assert.equal(String(input), "https://inference.example/receipts/extract");
      assert.equal(init?.method, "POST");
      assert.ok(init?.signal);
      assert.equal(init.signal.aborted, false);
      const headers = new Headers(init.headers);
      assert.equal(headers.get("accept"), "application/json");
      assert.equal(headers.get("authorization"), "Bearer test-token");
      assert.equal(headers.get("content-type"), "application/octet-stream");
      assert.equal(headers.get("x-grocehouse-receipt-draft-id"), draftId);
      assert.deepEqual(Buffer.from(init?.body as Uint8Array), image);
      return new Response(JSON.stringify(expected), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  assert.deepEqual(strategy.identity, {
    provider: "remote-receipt-test",
    model: "vision-model-test",
    parserVersion: "remote-parser-v1",
  });
  assert.deepEqual(
    await strategy.extractor(image, draftId),
    JSON.parse(JSON.stringify(expected)) as ReceiptDraft,
  );
});

test("remote receipt extraction rejects malformed and schema-invalid responses", async () => {
  const common = {
    endpoint: "https://inference.example/receipts/extract",
    identity: { provider: "remote-receipt-test", parserVersion: "remote-parser-v1" },
  } as const;

  const malformed = createRemoteReceiptExtractionStrategy({
    ...common,
    async fetcher() {
      return new Response("{not-json", { status: 200 });
    },
  });
  await assert.rejects(
    malformed.extractor(Buffer.from("image"), "draft:remote-test-002"),
    /not valid JSON/,
  );

  const invalid = createRemoteReceiptExtractionStrategy({
    ...common,
    async fetcher() {
      return new Response(JSON.stringify({ id: "draft:remote-test-002" }), { status: 200 });
    },
  });
  await assert.rejects(
    invalid.extractor(Buffer.from("image"), "draft:remote-test-002"),
    /did not match the receipt draft schema/,
  );
});

test("remote receipt extraction rejects inconsistent draft and parser identities", async () => {
  const draftId = "draft:remote-test-003";
  const wrongDraftId = createRemoteReceiptExtractionStrategy({
    endpoint: "https://inference.example/receipts/extract",
    identity: { provider: "remote-receipt-test", parserVersion: "remote-parser-v1" },
    async fetcher() {
      return new Response(JSON.stringify(remoteDraft("draft:other")), { status: 200 });
    },
  });
  await assert.rejects(wrongDraftId.extractor(Buffer.from("image"), draftId), /different draft ID/);

  const wrongParser = createRemoteReceiptExtractionStrategy({
    endpoint: "https://inference.example/receipts/extract",
    identity: { provider: "remote-receipt-test", parserVersion: "remote-parser-v2" },
    async fetcher() {
      return new Response(JSON.stringify(remoteDraft(draftId)), { status: 200 });
    },
  });
  await assert.rejects(wrongParser.extractor(Buffer.from("image"), draftId), /parser identity/);
});

test("remote receipt extraction aborts requests after the configured timeout", async () => {
  const strategy = createRemoteReceiptExtractionStrategy({
    endpoint: "https://inference.example/receipts/extract",
    identity: { provider: "remote-receipt-test", parserVersion: "remote-parser-v1" },
    timeoutMs: 15,
    async fetcher(_input, init) {
      const signal = init?.signal;
      assert.ok(signal);
      return new Promise<Response>((_resolve, reject) => {
        // AbortSignal.timeout alone does not keep Node alive. Model a pending
        // network request and fail with a different error if it never aborts.
        const deadline = setTimeout(() => reject(new Error("Request did not abort")), 1000);
        signal.addEventListener("abort", () => {
          clearTimeout(deadline);
          reject(signal.reason);
        }, { once: true });
      });
    },
  });

  await assert.rejects(
    strategy.extractor(Buffer.from("image"), "draft:remote-test-timeout"),
    (error: unknown) => {
      if (!(error instanceof Error) || error.message !== "Remote receipt extraction request failed") return false;
      const cause = (error as Error & { cause?: unknown }).cause;
      return cause instanceof Error && cause.name === "TimeoutError";
    },
  );
});

test("remote receipt extraction maps upstream failures and enforces the response size limit", async () => {
  const upstreamFailure = new Error("provider timed out");
  upstreamFailure.name = "TimeoutError";
  const failing = createRemoteReceiptExtractionStrategy({
    endpoint: "https://inference.example/receipts/extract",
    identity: { provider: "remote-receipt-test", parserVersion: "remote-parser-v1" },
    async fetcher(_input, init) {
      assert.ok(init?.signal);
      throw upstreamFailure;
    },
  });
  await assert.rejects(
    failing.extractor(Buffer.from("image"), "draft:remote-test-004"),
    (error: unknown) => (
      error instanceof Error
      && error.message === "Remote receipt extraction request failed"
      && (error as Error & { cause?: unknown }).cause === upstreamFailure
    ),
  );

  let unavailableBodyCancelled = false;
  const unavailable = createRemoteReceiptExtractionStrategy({
    endpoint: "https://inference.example/receipts/extract",
    identity: { provider: "remote-receipt-test", parserVersion: "remote-parser-v1" },
    async fetcher() {
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new TextEncoder().encode("unavailable"));
        },
        cancel() {
          unavailableBodyCancelled = true;
        },
      });
      return new Response(body, { status: 503 });
    },
  });
  await assert.rejects(
    unavailable.extractor(Buffer.from("image"), "draft:remote-test-004"),
    /HTTP 503/,
  );
  assert.equal(unavailableBodyCancelled, true);

  let streamCancelled = false;
  const oversized = createRemoteReceiptExtractionStrategy({
    endpoint: "https://inference.example/receipts/extract",
    identity: { provider: "remote-receipt-test", parserVersion: "remote-parser-v1" },
    maxResponseBytes: 16,
    async fetcher() {
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(12));
        },
        cancel() {
          streamCancelled = true;
        },
      });
      return new Response(body, { status: 200 });
    },
  });
  await assert.rejects(
    oversized.extractor(Buffer.from("image"), "draft:remote-test-004"),
    /response exceeded 16 bytes/,
  );
  assert.equal(streamCancelled, true);
});
