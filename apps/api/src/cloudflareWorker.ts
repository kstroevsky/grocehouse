import type { Database } from "./db/database.js";
import { openHyperdrivePostgresDatabase } from "./db/hyperdrivePostgresDatabase.js";
import { requiredMigrationNames } from "./db/migrationManifest.js";
import { resolveStocktakePhotoAnalysisConfig } from "./inference/stocktakePhotoAnalysisConfig.js";
import {
  createVllmRecoveryPhotoDetector,
  createVllmRecoveryPhotoDetectorIdentity,
  type VllmRecoveryPhotoDetectionFetcher,
} from "./inference/vllmRecoveryPhotoDetection.js";
import {
  createVllmStocktakePhotoAnalyzer,
  type VllmStocktakePhotoAnalysisFetcher,
} from "./inference/vllmStocktakePhotoAnalysis.js";
import type { P1RouteDependencies } from "./p1.js";
import {
  createR2HouseholdTransferStore,
  type R2HouseholdTransferBucket,
} from "./household/householdTransferR2Store.js";
import {
  RECEIPT_EXTRACTION_MAX_INFERENCE_TIMEOUT_MS,
  RECEIPT_EXTRACTION_STALE_AFTER_MS,
  type ReceiptExtractionStrategy,
} from "./receipts/receiptExtraction.js";
import type {
  ReceiptMediaObjectBody,
  ReceiptMediaObjectStore,
} from "./receipts/receiptObjectMediaStore.js";
import { createObjectReceiptMediaStore } from "./receipts/receiptObjectMediaStore.js";
import {
  createRemoteReceiptExtractionStrategy,
  type RemoteReceiptExtractionFetcher,
} from "./receipts/remoteReceiptExtractor.js";
import { createWorkerApiApp } from "./workerApiApp.js";
import { createWorkerReceiptExtractionService } from "./workerReceiptRuntime.js";

export interface HyperdriveBinding {
  connectionString: string;
}

export interface R2ReceiptMediaBucket {
  put(storageKey: string, bytes: Uint8Array | ReadableStream<Uint8Array>): Promise<unknown>;
  get(storageKey: string): Promise<ReceiptMediaObjectBody | null>;
}

export interface ReceiptExtractionQueueMessage {
  householdId: string;
  memberId: string;
  intakeId: string;
}

export interface ReceiptExtractionQueue {
  send(message: ReceiptExtractionQueueMessage): Promise<void>;
}

export interface ReceiptExtractionQueueBatch {
  queue: string;
  messages: Array<{
    body: unknown;
    ack(): void;
    retry(options?: { delaySeconds?: number }): void;
  }>;
}

export interface CloudflareWorkerEnv {
  HYPERDRIVE: HyperdriveBinding;
  RECEIPT_MEDIA: R2ReceiptMediaBucket;
  HOUSEHOLD_TRANSFER: R2HouseholdTransferBucket;
  RECEIPT_EXTRACTION_QUEUE?: ReceiptExtractionQueue;
  RECEIPT_INFERENCE_ENDPOINT?: string;
  RECEIPT_INFERENCE_TOKEN?: string;
  RECEIPT_INFERENCE_PROVIDER?: string;
  RECEIPT_INFERENCE_MODEL?: string;
  RECEIPT_INFERENCE_PARSER_VERSION?: string;
  RECEIPT_INFERENCE_TIMEOUT_MS?: string;
  RECOVERY_PHOTO_INFERENCE_ENDPOINT?: string;
  RECOVERY_PHOTO_INFERENCE_TOKEN?: string;
  RECOVERY_PHOTO_INFERENCE_MODEL?: string;
  RECOVERY_PHOTO_INFERENCE_TIMEOUT_MS?: string;
  STOCKTAKE_VLLM_CHAT_COMPLETIONS_ENDPOINT?: string;
  STOCKTAKE_VLLM_MODEL?: string;
  STOCKTAKE_VLLM_API_KEY?: string;
  STOCKTAKE_VLLM_REQUEST_TIMEOUT_MS?: string;
}

function householdTransferBucketFromEnv(env: CloudflareWorkerEnv): R2HouseholdTransferBucket {
  const bucket = env.HOUSEHOLD_TRANSFER;
  if (
    !bucket
    || typeof bucket.put !== "function"
    || typeof bucket.get !== "function"
    || typeof bucket.list !== "function"
    || typeof bucket.delete !== "function"
  ) {
    throw new Error("Cloudflare HOUSEHOLD_TRANSFER binding must be an R2 bucket");
  }
  return bucket;
}

function receiptExtractionQueueMessage(body: unknown): ReceiptExtractionQueueMessage {
  if (typeof body !== "object" || body === null) {
    throw new Error("Receipt extraction queue message is invalid");
  }
  const candidate = body as Partial<ReceiptExtractionQueueMessage>;
  if (
    typeof candidate.householdId !== "string" || candidate.householdId.length === 0
    || typeof candidate.memberId !== "string" || candidate.memberId.length === 0
    || typeof candidate.intakeId !== "string" || candidate.intakeId.length < 8 || candidate.intakeId.length > 200
  ) {
    throw new Error("Receipt extraction queue message is invalid");
  }
  return {
    householdId: candidate.householdId,
    memberId: candidate.memberId,
    intakeId: candidate.intakeId,
  };
}

export interface CloudflareWorkerDependencies {
  openDatabase?: (connectionString: string) => Promise<Database>;
  receiptStrategies?: ReceiptExtractionStrategy[];
  receiptInferenceFetcher?: RemoteReceiptExtractionFetcher;
  recoveryPhotoInferenceFetcher?: VllmRecoveryPhotoDetectionFetcher;
  stocktakePhotoInferenceFetcher?: VllmStocktakePhotoAnalysisFetcher;
  createProcessingOwner?: () => string;
}

function optionalPositiveInteger(value: string | undefined, name: string, maximum?: number): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  if (maximum !== undefined && parsed > maximum) {
    throw new Error(`${name} must not exceed ${maximum}`);
  }
  return parsed;
}

export function createR2ReceiptMediaObjectStore(bucket: R2ReceiptMediaBucket): ReceiptMediaObjectStore {
  return {
    put(storageKey, bytes) {
      return bucket.put(storageKey, bytes);
    },
    get(storageKey) {
      return bucket.get(storageKey);
    },
  };
}

function receiptStrategiesFromEnv(
  env: CloudflareWorkerEnv,
  fetcher?: RemoteReceiptExtractionFetcher,
): ReceiptExtractionStrategy[] {
  const configuredValues = [
    env.RECEIPT_INFERENCE_ENDPOINT,
    env.RECEIPT_INFERENCE_TOKEN,
    env.RECEIPT_INFERENCE_PROVIDER,
    env.RECEIPT_INFERENCE_MODEL,
    env.RECEIPT_INFERENCE_PARSER_VERSION,
    env.RECEIPT_INFERENCE_TIMEOUT_MS,
  ];
  if (!configuredValues.some((value) => value !== undefined && value.length > 0)) return [];

  const endpoint = env.RECEIPT_INFERENCE_ENDPOINT?.trim();
  const provider = env.RECEIPT_INFERENCE_PROVIDER?.trim();
  const parserVersion = env.RECEIPT_INFERENCE_PARSER_VERSION?.trim();
  const model = env.RECEIPT_INFERENCE_MODEL?.trim();
  const timeoutMs = optionalPositiveInteger(
    env.RECEIPT_INFERENCE_TIMEOUT_MS,
    "RECEIPT_INFERENCE_TIMEOUT_MS",
    RECEIPT_EXTRACTION_MAX_INFERENCE_TIMEOUT_MS,
  );
  if (!endpoint || !provider || !parserVersion) {
    throw new Error("Cloudflare receipt inference configuration is incomplete");
  }

  return [createRemoteReceiptExtractionStrategy({
    endpoint,
    bearerToken: env.RECEIPT_INFERENCE_TOKEN,
    identity: {
      provider,
      parserVersion,
      ...(model ? { model } : {}),
    },
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    fetcher,
  })];
}

function recoveryPhotoDetectionFromEnv(
  env: CloudflareWorkerEnv,
  fetcher?: VllmRecoveryPhotoDetectionFetcher,
): Pick<P1RouteDependencies, "recoveryPhotoDetector" | "recoveryPhotoDetectorIdentity"> {
  const configuredValues = [
    env.RECOVERY_PHOTO_INFERENCE_ENDPOINT,
    env.RECOVERY_PHOTO_INFERENCE_TOKEN,
    env.RECOVERY_PHOTO_INFERENCE_MODEL,
    env.RECOVERY_PHOTO_INFERENCE_TIMEOUT_MS,
  ];
  if (!configuredValues.some((value) => value !== undefined && value.length > 0)) return {};

  const endpoint = env.RECOVERY_PHOTO_INFERENCE_ENDPOINT?.trim();
  const model = env.RECOVERY_PHOTO_INFERENCE_MODEL?.trim();
  const timeoutMs = optionalPositiveInteger(
    env.RECOVERY_PHOTO_INFERENCE_TIMEOUT_MS,
    "RECOVERY_PHOTO_INFERENCE_TIMEOUT_MS",
  );
  if (!endpoint || !model) {
    throw new Error("Cloudflare recovery photo inference configuration is incomplete");
  }

  return {
    recoveryPhotoDetector: createVllmRecoveryPhotoDetector({
      endpoint,
      model,
      apiKey: env.RECOVERY_PHOTO_INFERENCE_TOKEN,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      fetcher: fetcher ?? ((input, init) => globalThis.fetch(input, init)),
    }),
    recoveryPhotoDetectorIdentity: createVllmRecoveryPhotoDetectorIdentity(model, timeoutMs),
  };
}

function stocktakePhotoAnalysisFromEnv(
  env: CloudflareWorkerEnv,
  fetcher?: VllmStocktakePhotoAnalysisFetcher,
): Pick<P1RouteDependencies, "stocktakePhotoAnalyzer"> {
  const config = resolveStocktakePhotoAnalysisConfig({
    STOCKTAKE_VLLM_CHAT_COMPLETIONS_ENDPOINT: env.STOCKTAKE_VLLM_CHAT_COMPLETIONS_ENDPOINT,
    STOCKTAKE_VLLM_MODEL: env.STOCKTAKE_VLLM_MODEL,
    STOCKTAKE_VLLM_API_KEY: env.STOCKTAKE_VLLM_API_KEY,
    STOCKTAKE_VLLM_REQUEST_TIMEOUT_MS: env.STOCKTAKE_VLLM_REQUEST_TIMEOUT_MS,
  });
  if (!config) return {};
  return {
    stocktakePhotoAnalyzer: createVllmStocktakePhotoAnalyzer({
      ...config,
      fetcher: fetcher ?? ((input, init) => globalThis.fetch(input, init)),
    }),
  };
}

export function createCloudflareWorker(dependencies: CloudflareWorkerDependencies = {}) {
  const openDatabase = dependencies.openDatabase ?? openHyperdrivePostgresDatabase;
  const createProcessingOwner = dependencies.createProcessingOwner
    ?? (() => `cloudflare-worker:${globalThis.crypto.randomUUID()}`);

  return {
    async fetch(request: Request, env: CloudflareWorkerEnv): Promise<Response> {
      const householdTransferBucket = householdTransferBucketFromEnv(env);
      const db = await openDatabase(env.HYPERDRIVE.connectionString);
      try {
        const receiptStrategies = dependencies.receiptStrategies
          ?? receiptStrategiesFromEnv(env, dependencies.receiptInferenceFetcher);
        const recoveryPhotoDetection = recoveryPhotoDetectionFromEnv(
          env,
          dependencies.recoveryPhotoInferenceFetcher,
        );
        const stocktakePhotoAnalysis = stocktakePhotoAnalysisFromEnv(
          env,
          dependencies.stocktakePhotoInferenceFetcher,
        );
        const [receiptStrategy, ...receiptFallbackExtractors] = receiptStrategies;
        if (receiptStrategy && !env.RECEIPT_EXTRACTION_QUEUE) {
          throw new Error("Cloudflare receipt extraction queue is required when receipt extraction is configured");
        }
        const routeDependencies: P1RouteDependencies = {
          allowLegacyAccess: false,
          requireAuthenticatedSession: true,
          receiptMediaStore: createObjectReceiptMediaStore(createR2ReceiptMediaObjectStore(env.RECEIPT_MEDIA)),
          householdTransferStore: createR2HouseholdTransferStore(householdTransferBucket),
          processingOwner: createProcessingOwner(),
          ...recoveryPhotoDetection,
          ...stocktakePhotoAnalysis,
          ...(receiptStrategy
            ? {
                receiptExtractor: receiptStrategy.extractor,
                receiptExtractorIdentity: receiptStrategy.identity,
                receiptFallbackExtractors,
                receiptExtractionDispatcher: async (access, intakeId) => {
                  await env.RECEIPT_EXTRACTION_QUEUE!.send({
                    householdId: access.householdId,
                    memberId: access.memberId,
                    intakeId,
                  });
                },
              }
            : {}),
        };
        return await createWorkerApiApp(db, {
          requiredMigrationNames,
          routeDependencies,
        }).fetch(request);
      } finally {
        await db.close();
      }
    },
    async queue(batch: ReceiptExtractionQueueBatch, env: CloudflareWorkerEnv): Promise<void> {
      const receiptStrategies = dependencies.receiptStrategies
        ?? receiptStrategiesFromEnv(env, dependencies.receiptInferenceFetcher);
      if (receiptStrategies.length === 0) {
        throw new Error("Cloudflare receipt extraction is not configured");
      }
      const db = await openDatabase(env.HYPERDRIVE.connectionString);
      try {
        const receiptExtraction = createWorkerReceiptExtractionService(db, {
          objectStore: createR2ReceiptMediaObjectStore(env.RECEIPT_MEDIA),
          strategies: receiptStrategies,
          processingOwner: createProcessingOwner(),
        });
        for (const message of batch.messages) {
          const queued = receiptExtractionQueueMessage(message.body);
          await receiptExtraction.ensureIntake(queued.householdId, queued.intakeId);
          try {
            await receiptExtraction.extractAcceptedReceipt(
              { householdId: queued.householdId, memberId: queued.memberId },
              queued.intakeId,
            );
          } catch (error) {
            if (error && typeof error === "object" && "statusCode" in error && error.statusCode === 503) {
              message.retry({ delaySeconds: Math.ceil(RECEIPT_EXTRACTION_STALE_AFTER_MS / 1000) + 5 });
              continue;
            }
            throw error;
          }
          message.ack();
        }
      } finally {
        await db.close();
      }
    },
  };
}

export default createCloudflareWorker();
