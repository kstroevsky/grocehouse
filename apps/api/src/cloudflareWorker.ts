import type { Database } from "./db/database.js";
import { openHyperdrivePostgresDatabase } from "./db/hyperdrivePostgresDatabase.js";
import { requiredMigrationNames } from "./db/migrationManifest.js";
import type { P1RouteDependencies } from "./p1.js";
import type { ReceiptExtractionStrategy } from "./receipts/receiptExtraction.js";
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

export interface HyperdriveBinding {
  connectionString: string;
}

export interface R2ReceiptMediaBucket {
  put(storageKey: string, bytes: Uint8Array): Promise<unknown>;
  get(storageKey: string): Promise<ReceiptMediaObjectBody | null>;
}

export interface CloudflareWorkerEnv {
  HYPERDRIVE: HyperdriveBinding;
  RECEIPT_MEDIA: R2ReceiptMediaBucket;
  RECEIPT_INFERENCE_ENDPOINT?: string;
  RECEIPT_INFERENCE_TOKEN?: string;
  RECEIPT_INFERENCE_PROVIDER?: string;
  RECEIPT_INFERENCE_MODEL?: string;
  RECEIPT_INFERENCE_PARSER_VERSION?: string;
  RECEIPT_INFERENCE_TIMEOUT_MS?: string;
}

export interface CloudflareWorkerDependencies {
  openDatabase?: (connectionString: string) => Promise<Database>;
  receiptStrategies?: ReceiptExtractionStrategy[];
  receiptInferenceFetcher?: RemoteReceiptExtractionFetcher;
  createProcessingOwner?: () => string;
}

function optionalPositiveInteger(value: string | undefined, name: string): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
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

export function createCloudflareWorker(dependencies: CloudflareWorkerDependencies = {}) {
  const openDatabase = dependencies.openDatabase ?? openHyperdrivePostgresDatabase;
  const createProcessingOwner = dependencies.createProcessingOwner
    ?? (() => `cloudflare-worker:${globalThis.crypto.randomUUID()}`);

  return {
    async fetch(request: Request, env: CloudflareWorkerEnv): Promise<Response> {
      const db = await openDatabase(env.HYPERDRIVE.connectionString);
      try {
        const receiptStrategies = dependencies.receiptStrategies
          ?? receiptStrategiesFromEnv(env, dependencies.receiptInferenceFetcher);
        const [receiptStrategy, ...receiptFallbackExtractors] = receiptStrategies;
        const routeDependencies: P1RouteDependencies = {
          allowLegacyAccess: false,
          requireAuthenticatedSession: true,
          receiptMediaStore: createObjectReceiptMediaStore(createR2ReceiptMediaObjectStore(env.RECEIPT_MEDIA)),
          processingOwner: createProcessingOwner(),
          ...(receiptStrategy
            ? {
                receiptExtractor: receiptStrategy.extractor,
                receiptExtractorIdentity: receiptStrategy.identity,
                receiptFallbackExtractors,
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
  };
}

export default createCloudflareWorker();
