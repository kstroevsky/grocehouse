import type { Database } from "./db/database.js";
import { loadDraft, persistExtractedImageDraft } from "./receipts/receiptDraftPersistence.js";
import {
  createReceiptExtractionService,
  type ReceiptExtractionStrategy,
} from "./receipts/receiptExtraction.js";
import {
  createObjectReceiptMediaStore,
  type ReceiptMediaObjectStore,
} from "./receipts/receiptObjectMediaStore.js";

export interface WorkerReceiptRuntimeOptions {
  objectStore: ReceiptMediaObjectStore;
  strategies: ReceiptExtractionStrategy[];
  processingOwner: string;
}

export function createWorkerReceiptExtractionService(
  db: Database,
  options: WorkerReceiptRuntimeOptions,
) {
  return createReceiptExtractionService({
    db,
    mediaStore: createObjectReceiptMediaStore(options.objectStore),
    strategies: options.strategies,
    processingOwner: options.processingOwner,
    loadDraft,
    persistExtractedDraft: persistExtractedImageDraft,
  });
}
