import { installGracefulShutdown } from "../serverLifecycle.js";
import { extractReceiptFromImage, receiptOcrIdentity } from "../ocr/receiptOcr.js";
import { createReceiptInferenceGateway } from "./receiptInferenceGateway.js";
import { resolveReceiptInferenceServerConfig } from "./receiptInferenceServerConfig.js";
import { createVllmReceiptExtractor } from "./vllmReceiptInference.js";

const config = resolveReceiptInferenceServerConfig(process.env);
const identity = config.backend === "vision-macos"
  ? receiptOcrIdentity
  : {
      provider: config.provider,
      model: config.model,
      parserVersion: config.parserVersion,
    };
const extractor = config.backend === "vision-macos"
  ? extractReceiptFromImage
  : createVllmReceiptExtractor({
      endpoint: config.vllmEndpoint,
      model: config.model,
      identity,
      apiKey: config.vllmApiKey,
      timeoutMs: config.vllmTimeoutMs,
    });
const app = createReceiptInferenceGateway({
  bearerToken: config.bearerToken,
  identity,
  extractor,
  logger: true,
});
installGracefulShutdown(app, process, () => {
  process.exitCode = 1;
  app.log.error("Graceful shutdown failed");
});

await app.listen({ host: config.host, port: config.port });
