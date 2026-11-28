import assert from "node:assert/strict";
import test from "node:test";
import type { ReceiptDraft } from "@groceries/domain";
import { edekaReceipt } from "@groceries/testing";
import { createRemoteReceiptExtractionStrategy } from "../remoteReceiptExtractor.js";

function remoteDraft(draftId: string): ReceiptDraft {
  return {
    ...edekaReceipt,
    id: draftId,
    parser: { provider: "remote-receipt-test", version: "remote-parser-v1" },
    lines: edekaReceipt.lines.map((line) => ({ ...line })),
  };
}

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

  const unavailable = createRemoteReceiptExtractionStrategy({
    endpoint: "https://inference.example/receipts/extract",
    identity: { provider: "remote-receipt-test", parserVersion: "remote-parser-v1" },
    async fetcher() {
      return new Response("unavailable", { status: 503 });
    },
  });
  await assert.rejects(
    unavailable.extractor(Buffer.from("image"), "draft:remote-test-004"),
    /HTTP 503/,
  );

  const oversized = createRemoteReceiptExtractionStrategy({
    endpoint: "https://inference.example/receipts/extract",
    identity: { provider: "remote-receipt-test", parserVersion: "remote-parser-v1" },
    maxResponseBytes: 16,
    async fetcher() {
      return new Response(JSON.stringify(remoteDraft("draft:remote-test-004")), { status: 200 });
    },
  });
  await assert.rejects(
    oversized.extractor(Buffer.from("image"), "draft:remote-test-004"),
    /response exceeded 16 bytes/,
  );
});
