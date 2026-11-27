import type { Database } from "./db/database.js";
import { openHyperdrivePostgresDatabase } from "./db/hyperdrivePostgresDatabase.js";
import { requiredMigrationNames } from "./db/migrationManifest.js";
import type { ReceiptExtractionStrategy } from "./receipts/receiptExtraction.js";
import type {
  ReceiptMediaObjectBody,
  ReceiptMediaObjectStore,
} from "./receipts/receiptObjectMediaStore.js";
import { createWorkerApiApp } from "./workerApiApp.js";
import { createWorkerReceiptExtractionService } from "./workerReceiptRuntime.js";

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
}

export interface CloudflareWorkerDependencies {
  openDatabase?: (connectionString: string) => Promise<Database>;
  receiptStrategies?: ReceiptExtractionStrategy[];
  createProcessingOwner?: () => string;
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

export function createCloudflareWorker(dependencies: CloudflareWorkerDependencies = {}) {
  const openDatabase = dependencies.openDatabase ?? openHyperdrivePostgresDatabase;
  const receiptStrategies = dependencies.receiptStrategies ?? [];
  const createProcessingOwner = dependencies.createProcessingOwner
    ?? (() => `cloudflare-worker:${globalThis.crypto.randomUUID()}`);

  return {
    async fetch(request: Request, env: CloudflareWorkerEnv): Promise<Response> {
      const db = await openDatabase(env.HYPERDRIVE.connectionString);
      try {
        const receiptExtraction = receiptStrategies.length > 0
          ? createWorkerReceiptExtractionService(db, {
              objectStore: createR2ReceiptMediaObjectStore(env.RECEIPT_MEDIA),
              strategies: receiptStrategies,
              processingOwner: createProcessingOwner(),
            })
          : undefined;
        return await createWorkerApiApp(db, {
          requiredMigrationNames,
          receiptExtraction,
        }).fetch(request);
      } finally {
        await db.close();
      }
    },
  };
}

export default createCloudflareWorker();
