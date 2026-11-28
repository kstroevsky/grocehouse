import assert from "node:assert/strict";
import test from "node:test";
import { createNodeP1RouteDependencies } from "../p1NodeDependencies.js";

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
  });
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
