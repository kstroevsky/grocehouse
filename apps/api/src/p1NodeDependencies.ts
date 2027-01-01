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
import {
  createRemoteReceiptExtractionStrategy,
  DEFAULT_REMOTE_RECEIPT_EXTRACTION_TIMEOUT_MS,
  resolveRemoteReceiptExtractionOptions,
  type RemoteReceiptExtractionFetcher,
} from "./receipts/remoteReceiptExtractor.js";

function createNodeStocktakePhotoAnalysisFetcher(timeoutMs = 120_000): VllmStocktakePhotoAnalysisFetcher {
  const dispatcher = new Agent({ headersTimeout: timeoutMs, bodyTimeout: timeoutMs });
  return (input, init) => globalThis.fetch(input, {
    ...init,
    dispatcher,
  } as RequestInit);
}

function createNodeRemoteReceiptExtractionFetcher(
  timeoutMs = DEFAULT_REMOTE_RECEIPT_EXTRACTION_TIMEOUT_MS,
): RemoteReceiptExtractionFetcher {
  const dispatcher = new Agent({ headersTimeout: timeoutMs, bodyTimeout: timeoutMs });
  return (input, init) => globalThis.fetch(input, {
    ...init,
    dispatcher,
  } as RequestInit);
}

export function createNodeP1RouteDependencies(
  overrides: P1RouteDependencyOverrides = {},
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): P1RouteDependencies {
  const hasReceiptExtractorOverride = overrides.receiptExtractor !== undefined
    || overrides.receiptExtractorIdentity !== undefined;
  const remoteReceiptExtractionOptions = hasReceiptExtractorOverride
    ? undefined
    : resolveRemoteReceiptExtractionOptions(env);
  const remoteReceiptExtraction = remoteReceiptExtractionOptions
    ? createRemoteReceiptExtractionStrategy({
        ...remoteReceiptExtractionOptions,
        fetcher: createNodeRemoteReceiptExtractionFetcher(
          remoteReceiptExtractionOptions.timeoutMs ?? DEFAULT_REMOTE_RECEIPT_EXTRACTION_TIMEOUT_MS,
        ),
      })
    : undefined;
  const localReceiptExtraction = platform === "darwin"
    ? { extractor: extractReceiptFromImage, identity: receiptOcrIdentity }
    : undefined;
  const defaultReceiptExtraction = localReceiptExtraction ?? remoteReceiptExtraction;
  const stocktakePhotoAnalysisConfig = overrides.stocktakePhotoAnalyzer
    ? undefined
    : resolveStocktakePhotoAnalysisConfig(env);
  const recoveryPhotoDetectionConfig = overrides.recoveryPhotoDetector
    ? undefined
    : stocktakePhotoAnalysisConfig;
  return {
    ...overrides,
    receiptExtractor: overrides.receiptExtractor ?? defaultReceiptExtraction?.extractor,
    receiptExtractorIdentity: overrides.receiptExtractorIdentity ?? defaultReceiptExtraction?.identity,
    receiptFallbackExtractors: overrides.receiptFallbackExtractors
      ?? (localReceiptExtraction && remoteReceiptExtraction ? [remoteReceiptExtraction] : undefined),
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
