import { randomUUID } from "node:crypto";
import { Agent } from "undici";
import { createLocalHouseholdTransferStore } from "./household/householdTransferStore.js";
import { resolveStocktakePhotoAnalysisConfig } from "./inference/stocktakePhotoAnalysisConfig.js";
import {
  createVllmRecoveryPhotoDetector,
  createVllmRecoveryPhotoDetectorIdentity,
} from "./inference/vllmRecoveryPhotoDetection.js";
import {
  createVllmStocktakePhotoAnalyzer,
  type VllmStocktakePhotoAnalysisFetcher,
} from "./inference/vllmStocktakePhotoAnalysis.js";
import { extractReceiptFromImage, receiptOcrIdentity } from "./ocr/receiptOcr.js";
import type { P1RouteDependencies, P1RouteDependencyOverrides } from "./p1.js";
import { createLocalReceiptMediaStore } from "./receipts/receiptMediaStore.js";

function createNodeStocktakePhotoAnalysisFetcher(timeoutMs = 120_000): VllmStocktakePhotoAnalysisFetcher {
  const dispatcher = new Agent({ headersTimeout: timeoutMs, bodyTimeout: timeoutMs });
  return (input, init) => globalThis.fetch(input, {
    ...init,
    dispatcher,
  } as RequestInit);
}

export function createNodeP1RouteDependencies(
  overrides: P1RouteDependencyOverrides = {},
  env: Readonly<Record<string, string | undefined>> = process.env,
): P1RouteDependencies {
  const stocktakePhotoAnalysisConfig = overrides.stocktakePhotoAnalyzer
    ? undefined
    : resolveStocktakePhotoAnalysisConfig(env);
  const recoveryPhotoDetectionConfig = overrides.recoveryPhotoDetector
    ? undefined
    : stocktakePhotoAnalysisConfig;
  return {
    ...overrides,
    receiptExtractor: overrides.receiptExtractor ?? extractReceiptFromImage,
    receiptExtractorIdentity: overrides.receiptExtractorIdentity ?? receiptOcrIdentity,
    receiptMediaStore: overrides.receiptMediaStore ?? createLocalReceiptMediaStore(),
    householdTransferStore: overrides.householdTransferStore ?? createLocalHouseholdTransferStore(),
    stocktakePhotoAnalyzer: overrides.stocktakePhotoAnalyzer
      ?? (stocktakePhotoAnalysisConfig
        ? createVllmStocktakePhotoAnalyzer({
            ...stocktakePhotoAnalysisConfig,
            fetcher: createNodeStocktakePhotoAnalysisFetcher(stocktakePhotoAnalysisConfig.timeoutMs),
          })
        : undefined),
    recoveryPhotoDetector: overrides.recoveryPhotoDetector
      ?? (recoveryPhotoDetectionConfig
        ? createVllmRecoveryPhotoDetector(recoveryPhotoDetectionConfig)
        : undefined),
    recoveryPhotoDetectorIdentity: overrides.recoveryPhotoDetectorIdentity
      ?? (recoveryPhotoDetectionConfig
        ? createVllmRecoveryPhotoDetectorIdentity(
            recoveryPhotoDetectionConfig.model,
            recoveryPhotoDetectionConfig.timeoutMs,
          )
        : undefined),
    processingOwner: overrides.processingOwner ?? randomUUID(),
  };
}
