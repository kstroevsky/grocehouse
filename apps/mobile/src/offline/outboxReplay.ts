import {
  applyStocktake,
  assignRecoveryCandidate,
  cancelStocktake,
  confirmDraft,
  chooseDraftLineSearchProduct,
  correctStock,
  createImageDraft,
  createStocktake,
  lookupDraftLineBarcode,
  openLot,
  recordFreshnessAssessment,
  recordPrintedExpiry,
  rejectRecoveryCandidate,
  resolveDraftLineProduct,
  resolveDuplicateReview,
  stockAction,
  undoMovement,
  updateDraftLineAmount,
  updateStocktakeItem,
  uploadRecoveryPhoto,
} from "../api";
import {
  dispatchOutboxOperation,
  replayFailureState,
  replayOutboxRowsInOrder,
  type OutboxRecord,
  type ReplayDispatchResult,
  type ReplayTransport,
} from "./outbox";

export const mobileReplayTransport: ReplayTransport = {
  confirmPurchase: ({ draftId, reviewRevision, productMatchRevision, lineIds, operationId, eventAt }) =>
    confirmDraft({ id: draftId, reviewRevision, productMatchRevision }, operationId, lineIds, eventAt),
  createReceiptDraft: ({ sessionId, uri, originalName }) => createImageDraft({
    intakeId: sessionId,
    uri,
    originalName,
  }),
  resolveDuplicateReview: ({ draftId, action, reviewRevision, operationId, eventAt }) =>
    resolveDuplicateReview({ id: draftId, reviewRevision }, action, operationId, eventAt),
  updateDraftLineAmount: ({ draftId, lineId, paidMinor, reviewRevision, operationId, eventAt }) =>
    updateDraftLineAmount({ id: draftId, reviewRevision }, lineId, paidMinor, operationId, eventAt),
  resolveDraftLineProduct: ({
    draftId,
    lineId,
    action,
    productId,
    reviewRevision,
    productMatchRevision,
    operationId,
    eventAt,
  }) => resolveDraftLineProduct(
    { id: draftId, reviewRevision, productMatchRevision },
    lineId,
    action === "match" ? { action, productId: productId! } : { action },
    operationId,
    eventAt,
  ),
  lookupDraftLineBarcode: ({
    draftId,
    lineId,
    barcode,
    barcodeType,
    reviewRevision,
    productMatchRevision,
    operationId,
    eventAt,
  }) => lookupDraftLineBarcode(
    draftId,
    lineId,
    barcode,
    barcodeType,
    { operationId, eventAt, reviewRevision, productMatchRevision },
  ),
  chooseDraftLineSearchProduct: ({
    draftId,
    lineId,
    barcode,
    reviewRevision,
    productMatchRevision,
    operationId,
    eventAt,
  }) => chooseDraftLineSearchProduct(
    draftId,
    lineId,
    barcode,
    { operationId, eventAt, reviewRevision, productMatchRevision },
  ),
  uploadRecoveryPhoto: ({ draftId, photoId, uri, originalName }) => uploadRecoveryPhoto({
    draftId,
    photoId,
    uri,
    originalName,
  }),
  assignRecoveryCandidate: ({
    draftId,
    photoId,
    candidateId,
    assignmentId,
    lineId,
    productId,
    reviewRevision,
    productMatchRevision,
    operationId,
    eventAt,
  }) => assignRecoveryCandidate({
    draftId,
    photoId,
    candidateId,
    assignmentId,
    lineId,
    productId,
    reviewRevision,
    productMatchRevision,
    operationId,
    eventAt,
  }),
  rejectRecoveryCandidate: ({
    draftId,
    photoId,
    candidateId,
    reviewRevision,
    productMatchRevision,
    operationId,
    eventAt,
  }) => rejectRecoveryCandidate({
    draftId,
    photoId,
    candidateId,
    reviewRevision,
    productMatchRevision,
    operationId,
    eventAt,
  }),
  createStocktake: ({ sessionId, locationScope }) => createStocktake({ sessionId, locationScope }),
  applyStocktake: (args) => applyStocktake(args),
  cancelStocktake: ({ sessionId }) => cancelStocktake(sessionId),
  updateStocktakeItem: (args) => updateStocktakeItem(args),
  stockAction: (args) => stockAction(args),
  correctStock: (args) => correctStock(args),
  undoMovement: ({ movementId, operationId, eventAt }) => undoMovement(movementId, operationId, eventAt),
  openLot: (args) => openLot(args),
  recordPrintedExpiry: (args) => recordPrintedExpiry(args),
  recordFreshnessAssessment: (args) => recordFreshnessAssessment(args),
};

export interface OutboxReplayRuntime<Row extends OutboxRecord = OutboxRecord> {
  pendingRows(): Promise<Row[]>;
  claim(operationId: string): Promise<boolean>;
  dispatch(row: Row): Promise<ReplayDispatchResult>;
  apply(dispatched: ReplayDispatchResult, row: Row): Promise<void>;
  clear(operationId: string): Promise<void>;
  markFailed(operationId: string, error: string): Promise<void>;
  markPending(operationId: string, error: string): Promise<void>;
  releaseReceiptSource(uri: string): void;
  releaseRecoveryPhotoSource(uri: string): void;
}

export function createOutboxReplayCoordinator<Row extends OutboxRecord>(runtime: OutboxReplayRuntime<Row>) {
  async function sendQueuedOperation(row: Row): Promise<ReplayDispatchResult> {
    const claimed = await runtime.claim(row.operation_id);
    if (!claimed) throw new Error(`Queued operation ${row.operation_id} is no longer pending`);
    try {
      const dispatched = await runtime.dispatch(row);
      await runtime.apply(dispatched, row);
      await runtime.clear(row.operation_id);
      if (dispatched.kind === "receipt_draft_create") {
        runtime.releaseReceiptSource(dispatched.payload.uri);
      } else if (dispatched.kind === "receipt_recovery_photo_upload") {
        runtime.releaseRecoveryPhotoSource(dispatched.payload.uri);
      }
      return dispatched;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      if (replayFailureState(reason) === "failed") {
        await runtime.markFailed(row.operation_id, message);
      } else {
        await runtime.markPending(row.operation_id, message);
      }
      throw reason;
    }
  }

  async function replayQueuedOperations(): Promise<{ succeeded: number; failed: number }> {
    return replayOutboxRowsInOrder(await runtime.pendingRows(), sendQueuedOperation);
  }

  async function replayThroughOperation(operationId: string): Promise<ReplayDispatchResult | null> {
    const rows = await runtime.pendingRows();
    for (const row of rows) {
      try {
        const dispatched = await sendQueuedOperation(row);
        if (row.operation_id === operationId) return dispatched;
      } catch {
        return null;
      }
    }
    return null;
  }

  return { replayQueuedOperations, replayThroughOperation };
}

export function dispatchMobileOutboxOperation(row: OutboxRecord): Promise<ReplayDispatchResult> {
  return dispatchOutboxOperation(row, mobileReplayTransport);
}
