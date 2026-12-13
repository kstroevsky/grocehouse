import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import type { StocktakePhotoAnalysisInput } from "../inventory/stocktakePhotoAnalysis.js";
import { createNodeP1RouteDependencies } from "../p1NodeDependencies.js";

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

test("node route dependency overrides take precedence over stocktake environment settings", () => {
  const analyzer = async () => ({ proposals: [], followUps: [] });
  const dependencies = createNodeP1RouteDependencies({ stocktakePhotoAnalyzer: analyzer }, {
    STOCKTAKE_VLLM_MODEL: "incomplete-on-purpose",
  });
  assert.equal(dependencies.stocktakePhotoAnalyzer, analyzer);
  assert.equal(dependencies.recoveryPhotoDetector, undefined);
  assert.equal(dependencies.recoveryPhotoDetectorIdentity, undefined);
});
