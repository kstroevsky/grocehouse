import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { edekaReceipt } from "@groceries/testing";
import type { StocktakePhotoAnalysisInput } from "../inventory/stocktakePhotoAnalysis.js";
import { extractReceiptFromImage, receiptOcrIdentity } from "../ocr/receiptOcr.js";
import { createNodeP1RouteDependencies } from "../p1NodeDependencies.js";

const remoteReceiptEnvironment = {
  RECEIPT_INFERENCE_ENDPOINT: "https://inference.example/receipts/extract",
  RECEIPT_INFERENCE_PROVIDER: "node-remote-receipt-test",
  RECEIPT_INFERENCE_MODEL: "vision-model-test",
  RECEIPT_INFERENCE_PARSER_VERSION: "node-parser-v1",
  RECEIPT_INFERENCE_TIMEOUT_MS: "5000",
};

const remoteReceiptIdentity = {
  provider: remoteReceiptEnvironment.RECEIPT_INFERENCE_PROVIDER,
  model: remoteReceiptEnvironment.RECEIPT_INFERENCE_MODEL,
  parserVersion: remoteReceiptEnvironment.RECEIPT_INFERENCE_PARSER_VERSION,
};

function stocktakeAnalysisInput(): StocktakePhotoAnalysisInput {
  return {
    sessionId: "stocktake-session-node-timeout",
    items: [],
    observations: [{
      id: "stocktake-view-node-timeout",
      viewType: "perspective",
      contentType: "image/jpeg",
      image: Buffer.from([0xff, 0xd8, 0xff, 0x01]),
    }],
  };
}

test("node route dependencies leave stocktake photo analysis disabled without configuration", () => {
  const dependencies = createNodeP1RouteDependencies({}, {});
  assert.equal(dependencies.stocktakePhotoAnalyzer, undefined);
  assert.equal(dependencies.recoveryPhotoDetector, undefined);
  assert.equal(dependencies.recoveryPhotoDetectorIdentity, undefined);
});

test("node receipt extraction keeps local OCR as the macOS default without remote configuration", () => {
  const dependencies = createNodeP1RouteDependencies({}, {}, "darwin");

  assert.equal(dependencies.receiptExtractor, extractReceiptFromImage);
  assert.equal(dependencies.receiptExtractorIdentity, receiptOcrIdentity);
  assert.equal(dependencies.receiptFallbackExtractors, undefined);
});

test("node receipt extraction stays disabled on Linux without remote configuration", () => {
  const dependencies = createNodeP1RouteDependencies({}, {}, "linux");

  assert.equal(dependencies.receiptExtractor, undefined);
  assert.equal(dependencies.receiptExtractorIdentity, undefined);
  assert.equal(dependencies.receiptFallbackExtractors, undefined);
});

test("node receipt extraction uses remote inference on non-macOS platforms and preserves its identity", () => {
  for (const platform of ["linux", "win32"] as const) {
    const dependencies = createNodeP1RouteDependencies({}, remoteReceiptEnvironment, platform);

    assert.equal(typeof dependencies.receiptExtractor, "function", platform);
    assert.deepEqual(dependencies.receiptExtractorIdentity, remoteReceiptIdentity, platform);
    assert.equal(dependencies.receiptFallbackExtractors, undefined, platform);
  }
});

test("node receipt extraction keeps local OCR primary and configures remote fallback on macOS", () => {
  const dependencies = createNodeP1RouteDependencies({}, remoteReceiptEnvironment, "darwin");

  assert.equal(dependencies.receiptExtractor, extractReceiptFromImage);
  assert.equal(dependencies.receiptExtractorIdentity, receiptOcrIdentity);
  assert.equal(dependencies.receiptFallbackExtractors?.length, 1);
  assert.deepEqual(dependencies.receiptFallbackExtractors?.[0]?.identity, remoteReceiptIdentity);
  assert.equal(typeof dependencies.receiptFallbackExtractors?.[0]?.extractor, "function");
});

test("node receipt extractor overrides take precedence over invalid remote environment settings", () => {
  const extractor = async () => ({ ...edekaReceipt });
  const identity = { provider: "injected-receipt-test", parserVersion: "injected-parser-v1" };
  const dependencies = createNodeP1RouteDependencies({
    receiptExtractor: extractor,
    receiptExtractorIdentity: identity,
  }, {
    RECEIPT_INFERENCE_ENDPOINT: "https://inference.example/receipts/extract",
  }, "linux");

  assert.equal(dependencies.receiptExtractor, extractor);
  assert.equal(dependencies.receiptExtractorIdentity, identity);
  assert.equal(dependencies.receiptFallbackExtractors, undefined);
});

test("node route dependencies configure vLLM photo inference from scoped settings", () => {
  const dependencies = createNodeP1RouteDependencies({}, {
    STOCKTAKE_VLLM_CHAT_COMPLETIONS_ENDPOINT: "http://127.0.0.1:8000/v1/chat/completions",
    STOCKTAKE_VLLM_MODEL: "vision-model",
    STOCKTAKE_VLLM_REQUEST_TIMEOUT_MS: "180000",
  });
  assert.equal(typeof dependencies.stocktakePhotoAnalyzer, "function");
  assert.equal(typeof dependencies.recoveryPhotoDetector, "function");
  assert.deepEqual(dependencies.recoveryPhotoDetectorIdentity, {
    provider: "vllm-recovery-photo",
    providerVersion: "1:vision-model",
    retryAfterMs: 210_000,
  });
});

test("node stocktake photo inference keeps its configured timeout beyond the global Undici dispatcher", async () => {
  const responseBody = JSON.stringify({
    choices: [{ message: { content: JSON.stringify({ proposals: [], followUps: [] }) } }],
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
    const dependencies = createNodeP1RouteDependencies({}, {
      STOCKTAKE_VLLM_CHAT_COMPLETIONS_ENDPOINT: `http://127.0.0.1:${address.port}/v1/chat/completions`,
      STOCKTAKE_VLLM_MODEL: "vision-model",
      STOCKTAKE_VLLM_REQUEST_TIMEOUT_MS: "5000",
    });
    const analysis = await dependencies.stocktakePhotoAnalyzer?.(stocktakeAnalysisInput());
    assert.deepEqual(analysis, { proposals: [], followUps: [] });
  } finally {
    setGlobalDispatcher(previousDispatcher);
    await shortTimeoutDispatcher.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("node remote receipt inference keeps its configured timeout beyond the global Undici dispatcher", async () => {
  const draftId = "draft:node-remote-timeout-001";
  const responseBody = JSON.stringify({
    ...edekaReceipt,
    id: draftId,
    parser: {
      provider: remoteReceiptEnvironment.RECEIPT_INFERENCE_PROVIDER,
      version: remoteReceiptEnvironment.RECEIPT_INFERENCE_PARSER_VERSION,
    },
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
    const dependencies = createNodeP1RouteDependencies({}, {
      ...remoteReceiptEnvironment,
      RECEIPT_INFERENCE_ENDPOINT: `http://127.0.0.1:${address.port}/receipts/extract`,
    }, "linux");
    const extracted = await dependencies.receiptExtractor?.(Buffer.from("receipt image"), draftId);

    assert.ok(extracted);
    assert.equal(extracted.id, draftId);
    assert.deepEqual(extracted.parser, {
      provider: remoteReceiptEnvironment.RECEIPT_INFERENCE_PROVIDER,
      version: remoteReceiptEnvironment.RECEIPT_INFERENCE_PARSER_VERSION,
    });
    assert.deepEqual(dependencies.receiptExtractorIdentity, remoteReceiptIdentity);
  } finally {
    setGlobalDispatcher(previousDispatcher);
    await shortTimeoutDispatcher.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("node route dependency overrides take precedence over stocktake environment settings", () => {
  const analyzer = async () => ({ proposals: [], followUps: [] });
  const dependencies = createNodeP1RouteDependencies({ stocktakePhotoAnalyzer: analyzer }, {
    STOCKTAKE_VLLM_MODEL: "incomplete-on-purpose",
  });
  assert.equal(dependencies.stocktakePhotoAnalyzer, analyzer);
  assert.equal(dependencies.recoveryPhotoDetector, undefined);
  assert.equal(dependencies.recoveryPhotoDetectorIdentity, undefined);
});
