import assert from "node:assert/strict";
import test from "node:test";
import { resolveStocktakePhotoAnalysisConfig } from "../stocktakePhotoAnalysisConfig.js";

test("stocktake photo analysis config remains disabled when no vLLM settings are present", () => {
  assert.equal(resolveStocktakePhotoAnalysisConfig({}), undefined);
  assert.equal(resolveStocktakePhotoAnalysisConfig({
    STOCKTAKE_VLLM_MODEL: " ",
    STOCKTAKE_VLLM_CHAT_COMPLETIONS_ENDPOINT: " ",
  }), undefined);
});

test("stocktake photo analysis config resolves scoped vLLM settings", () => {
  assert.deepEqual(resolveStocktakePhotoAnalysisConfig({
    STOCKTAKE_VLLM_CHAT_COMPLETIONS_ENDPOINT: " http://127.0.0.1:8000/v1/chat/completions ",
    STOCKTAKE_VLLM_MODEL: " vision-model ",
    STOCKTAKE_VLLM_API_KEY: " vllm-secret ",
    STOCKTAKE_VLLM_REQUEST_TIMEOUT_MS: "180000",
  }), {
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-model",
    apiKey: "vllm-secret",
    timeoutMs: 180000,
  });
});

test("stocktake photo analysis config rejects partial and invalid settings", () => {
  assert.throws(
    () => resolveStocktakePhotoAnalysisConfig({ STOCKTAKE_VLLM_MODEL: "vision-model" }),
    /STOCKTAKE_VLLM_CHAT_COMPLETIONS_ENDPOINT is required/,
  );
  assert.throws(
    () => resolveStocktakePhotoAnalysisConfig({
      STOCKTAKE_VLLM_CHAT_COMPLETIONS_ENDPOINT: "http://127.0.0.1:8000/v1/chat/completions",
    }),
    /STOCKTAKE_VLLM_MODEL is required/,
  );
  assert.throws(
    () => resolveStocktakePhotoAnalysisConfig({
      STOCKTAKE_VLLM_REQUEST_TIMEOUT_MS: "later",
    }),
    /STOCKTAKE_VLLM_REQUEST_TIMEOUT_MS must be a positive integer/,
  );
});
