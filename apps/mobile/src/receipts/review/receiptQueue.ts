import type { ProductDetail, RecoveryPhoto, ReviewDraft } from "../../api";
import type {
  OutboxRecord,
  ReceiptReviewControlPressPayload,
  ReceiptRetryActionPayload,
  ReplayDispatchResult,
} from "../../offline/outbox";

export type ReceiptReviewOperationKind =
  | "receipt_duplicate_review"
  | "receipt_price_check"
  | "receipt_line_amount"
  | "receipt_line_quantity"
  | "receipt_printed_total"
  | "receipt_purchase_date"
  | "receipt_product_resolution";

export type ReceiptProductLookupOperationKind =
  | "receipt_barcode_lookup"
  | "receipt_external_product_choose";

export type ReceiptRecoveryOperationKind =
  | "receipt_recovery_assignment"
  | "receipt_recovery_rejection";

export interface ReceiptProductLookupResult {
  draft: ReviewDraft;
  product?: ProductDetail;
  cacheHit: boolean;
}

interface EnqueueReceiptOperation {
  operationId: string;
  kind:
    | ReceiptReviewOperationKind
    | ReceiptProductLookupOperationKind
    | ReceiptRecoveryOperationKind
    | "receipt_retry_action"
    | "receipt_review_control_press";
  payload: Record<string, unknown>;
}

export interface ReceiptQueueRuntime<Row extends OutboxRecord = OutboxRecord> {
  enqueue(operation: EnqueueReceiptOperation): Promise<Row>;
  replayThrough(operationId: string): Promise<ReplayDispatchResult | null>;
  getOperation(operationId: string): Promise<Row | null>;
  refreshLocal(): Promise<void>;
  activeDraftId(): string | null;
  fetchDraft(draftId: string): Promise<ReviewDraft>;
  fetchRecoveryPhotos(draftId: string): Promise<RecoveryPhoto[]>;
  updateActiveDraft(draft: ReviewDraft): void;
  replaceRecoveryPhotos(draftId: string, photos: RecoveryPhoto[]): void;
  setMessage(message: string): void;
  nextOperationId(prefix: string): string;
  queuedChangeLabel(kind: string): string;
}

export function createReceiptQueue<Row extends OutboxRecord>(runtime: ReceiptQueueRuntime<Row>) {
  async function recordReviewControlPress(payload: ReceiptReviewControlPressPayload): Promise<void> {
    try {
      const queued = await runtime.enqueue({
        operationId: runtime.nextOperationId("receipt-review-control"),
        kind: "receipt_review_control_press",
        payload: { ...payload },
      });
      void runtime.replayThrough(queued.operation_id).catch(() => undefined);
    } catch {
      // Telemetry must not prevent the user's receipt-review action.
    }
  }

  async function recordRetryAction(payload: ReceiptRetryActionPayload): Promise<void> {
    try {
      const queued = await runtime.enqueue({
        operationId: runtime.nextOperationId("receipt-retry"),
        kind: "receipt_retry_action",
        payload,
      });
      await runtime.replayThrough(queued.operation_id);
    } catch {
      // Telemetry must not prevent the user's package-detection retry.
    }
  }

  async function queueReviewEdit(
    kind: ReceiptReviewOperationKind,
    payload: { draftId: string } & Record<string, unknown>,
  ): Promise<ReviewDraft | null> {
    const draftId = payload.draftId;
    const queued = await runtime.enqueue({
      operationId: runtime.nextOperationId(kind),
      kind,
      payload,
    });
    const dispatched = await runtime.replayThrough(queued.operation_id);
    if (dispatched) return dispatched.kind === "receipt_line_quantity"
      ? (dispatched.result as { draft: ReviewDraft }).draft
      : dispatched.result as ReviewDraft;

    const remaining = await runtime.getOperation(queued.operation_id);
    if (runtime.activeDraftId() !== draftId) {
      await runtime.refreshLocal().catch(() => undefined);
      return null;
    }
    if (remaining?.state === "failed") {
      try {
        runtime.updateActiveDraft(await runtime.fetchDraft(draftId));
      } catch {
        // The durable failed row remains visible even if the conflict refresh is unavailable.
      }
      runtime.setMessage(`${runtime.queuedChangeLabel(kind)} needs review`);
    } else {
      runtime.setMessage(`${runtime.queuedChangeLabel(kind)} queued for retry`);
    }
    // A failed display refresh cannot undo an operation already durably queued.
    await runtime.refreshLocal().catch(() => undefined);
    return null;
  }

  async function queueProductLookup(
    kind: ReceiptProductLookupOperationKind,
    payload: {
      draftId: string;
      lineId: string;
      barcode: string;
      barcodeType?: "upc_e";
      reviewRevision: number;
      productMatchRevision: number;
    },
  ): Promise<ReceiptProductLookupResult | null> {
    const queued = await runtime.enqueue({
      operationId: runtime.nextOperationId(kind),
      kind,
      payload,
    });
    const dispatched = await runtime.replayThrough(queued.operation_id);
    if (dispatched) return dispatched.result as ReceiptProductLookupResult;

    const remaining = await runtime.getOperation(queued.operation_id);
    if (runtime.activeDraftId() !== payload.draftId) return null;
    if (remaining?.state === "failed") {
      try {
        runtime.updateActiveDraft(await runtime.fetchDraft(payload.draftId));
      } catch {
        // The durable failed row remains visible even if the conflict refresh is unavailable.
      }
      runtime.setMessage(`${runtime.queuedChangeLabel(kind)} needs review`);
    } else {
      runtime.setMessage(`${runtime.queuedChangeLabel(kind)} queued for retry`);
    }
    return null;
  }

  async function queueRecoveryEvidenceMutation(
    kind: ReceiptRecoveryOperationKind,
    payload: { draftId: string } & Record<string, unknown>,
  ): Promise<boolean> {
    const queued = await runtime.enqueue({
      operationId: runtime.nextOperationId(kind),
      kind,
      payload,
    });
    const dispatched = await runtime.replayThrough(queued.operation_id);
    if (dispatched) return true;

    const remaining = await runtime.getOperation(queued.operation_id);
    if (runtime.activeDraftId() !== payload.draftId) return false;
    if (remaining?.state === "failed") {
      try {
        const [updatedDraft, updatedRecoveryPhotos] = await Promise.all([
          runtime.fetchDraft(payload.draftId),
          runtime.fetchRecoveryPhotos(payload.draftId),
        ]);
        if (runtime.activeDraftId() !== payload.draftId) return false;
        runtime.updateActiveDraft(updatedDraft);
        runtime.replaceRecoveryPhotos(payload.draftId, updatedRecoveryPhotos);
      } catch {
        // The durable failed row remains visible even if the conflict refresh is unavailable.
      }
      runtime.setMessage(`${runtime.queuedChangeLabel(kind)} needs review`);
    } else {
      runtime.setMessage(`${runtime.queuedChangeLabel(kind)} queued for retry`);
    }
    return false;
  }

  return {
    recordReviewControlPress,
    recordRetryAction,
    queueReviewEdit,
    queueProductLookup,
    queueRecoveryEvidenceMutation,
  };
}
