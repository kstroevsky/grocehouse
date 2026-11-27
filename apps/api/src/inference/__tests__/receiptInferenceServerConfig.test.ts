import assert from "node:assert/strict";
import test from "node:test";
import { resolveReceiptInferenceServerConfig } from "../receiptInferenceServerConfig.js";

const required = {
  RECEIPT_INFERENCE_TOKEN: "worker-secret",
  RECEIPT_INFERENCE_PROVIDER: "vllm",
  RECEIPT_INFERENCE_PARSER_VERSION: "receipt-v1",
  VLLM_MODEL: "vision-model",
  VLLM_CHAT_COMPLETIONS_ENDPOINT: "http://127.0.0.1:8000/v1/chat/completions",
};

test("receipt inference server config resolves defaults and optional vLLM settings", () => {
  assert.deepEqual(resolveReceiptInferenceServerConfig({
    ...required,
    VLLM_API_KEY: "vllm-secret",
    VLLM_REQUEST_TIMEOUT_MS: "24000",
  }), {
    host: "127.0.0.1",
    port: 4314,
    bearerToken: "worker-secret",
    backend: "vllm",
    provider: "vllm",
    parserVersion: "receipt-v1",
    model: "vision-model",
    vllmEndpoint: "http://127.0.0.1:8000/v1/chat/completions",
    vllmApiKey: "vllm-secret",
    vllmTimeoutMs: 24000,
  });
});

test("receipt inference server config requires the Worker and vLLM contract fields", () => {
  for (const name of Object.keys(required)) {
    assert.throws(
      () => resolveReceiptInferenceServerConfig({ ...required, [name]: undefined }),
      new RegExp(`${name} is required`),
    );
  }
});

test("receipt inference server config supports the local macOS Vision backend without vLLM settings", () => {
  assert.deepEqual(resolveReceiptInferenceServerConfig({
    RECEIPT_INFERENCE_TOKEN: "worker-secret",
    RECEIPT_INFERENCE_BACKEND: "vision-macos",
    RECEIPT_INFERENCE_HOST: "localhost",
    RECEIPT_INFERENCE_PORT: "60608",
  }), {
    host: "localhost",
    port: 60608,
    bearerToken: "worker-secret",
    backend: "vision-macos",
  });
});

test("receipt inference server config rejects unsupported backends", () => {
  assert.throws(
    () => resolveReceiptInferenceServerConfig({
      RECEIPT_INFERENCE_TOKEN: "worker-secret",
      RECEIPT_INFERENCE_BACKEND: "other",
    }),
    /RECEIPT_INFERENCE_BACKEND must be vllm or vision-macos/,
  );
});

test("receipt inference server config rejects invalid numeric values", () => {
  assert.throws(
    () => resolveReceiptInferenceServerConfig({ ...required, RECEIPT_INFERENCE_PORT: "0" }),
    /RECEIPT_INFERENCE_PORT must be a positive integer/,
  );
  assert.throws(
    () => resolveReceiptInferenceServerConfig({ ...required, VLLM_REQUEST_TIMEOUT_MS: "later" }),
    /VLLM_REQUEST_TIMEOUT_MS must be a positive integer/,
  );
});
