import {
  ApiRequestError,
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
  retryReceiptIntake,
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
import type { PreparedReceiptImageUpload } from "../receipts/intake/receiptSource";

interface MobileReplayTransportDependencies {
  prepareReceiptUpload(source: { uri: string; originalName: string }): Promise<PreparedReceiptImageUpload>;
  retryAcceptedReceiptIntake(sessionId: string): Promise<unknown | null>;
  createImageDraft(args: Parameters<typeof createImageDraft>[0]): Promise<unknown>;
  uploadRecoveryPhoto(args: Parameters<typeof uploadRecoveryPhoto>[0]): Promise<unknown>;
}

async function retryAcceptedReceiptIntake(sessionId: string): Promise<unknown | null> {
  try {
    return await retryReceiptIntake(sessionId);
  } catch (reason) {
    if (reason instanceof ApiRequestError && reason.status === 404) return null;
    throw reason;
  }
}

async function prepareReceiptUpload(source: {
  uri: string;
  originalName: string;
}): Promise<PreparedReceiptImageUpload> {
  const receiptSource = await import("../receipts/intake/receiptSource");
  return receiptSource.prepareReceiptImageUpload(source);
}

export function createMobileReplayTransport(
  overrides: Partial<MobileReplayTransportDependencies> = {},
): ReplayTransport {
  const prepareUpload = overrides.prepareReceiptUpload ?? prepareReceiptUpload;
  const retryAcceptedIntake = overrides.retryAcceptedReceiptIntake ?? retryAcceptedReceiptIntake;
  const createReceiptDraft = overrides.createImageDraft ?? createImageDraft;
  const uploadReceiptRecoveryPhoto = overrides.uploadRecoveryPhoto ?? uploadRecoveryPhoto;

  return {
    confirmPurchase: ({ draftId, reviewRevision, productMatchRevision, lineIds, operationId, eventAt }) =>
      confirmDraft({ id: draftId, reviewRevision, productMatchRevision }, operationId, lineIds, eventAt),
    createReceiptDraft: async ({ sessionId, uri, originalName, attempts }) => {
      if (attempts > 0) {
        const acceptedDraft = await retryAcceptedIntake(sessionId);
        if (acceptedDraft) return acceptedDraft;
      }
      const prepared = await prepareUpload({ uri, originalName });
      try {
        return await createReceiptDraft({
          intakeId: sessionId,
          uri: prepared.uri,
          originalName: prepared.originalName,
          contentType: prepared.contentType,
        });
      } finally {
        prepared.release();
      }
    },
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
    uploadRecoveryPhoto: async ({ draftId, photoId, uri, originalName }) => {
      const prepared = await prepareUpload({ uri, originalName });
      try {
        return await uploadReceiptRecoveryPhoto({
          draftId,
          photoId,
          uri: prepared.uri,
          originalName: prepared.originalName,
          contentType: prepared.contentType,
        });
      } finally {
        prepared.release();
      }
    },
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
}

export const mobileReplayTransport: ReplayTransport = createMobileReplayTransport();

export interface OutboxReplayRuntime<Row extends OutboxRecord = OutboxRecord> {
  pendingRows(): Promise<Row[]>;
  claim(operationId: string): Promise<boolean>;
  dispatch(row: Row): Promise<ReplayDispatchResult>;
  serializeLocalMutation?<T>(work: () => Promise<T>): Promise<T>;
  apply(dispatched: ReplayDispatchResult, row: Row): Promise<void>;
  clear(operationId: string): Promise<void>;
  markFailed(operationId: string, error: string): Promise<void>;
  markPending(operationId: string, error: string): Promise<void>;
  releaseRecoveryPhotoSource(uri: string): void;
}

export function createOutboxReplayCoordinator<Row extends OutboxRecord>(runtime: OutboxReplayRuntime<Row>) {
  const serializeLocalMutation = runtime.serializeLocalMutation ?? (async <T>(work: () => Promise<T>) => work());
  let activeQueuedReplay: Promise<{ succeeded: number; failed: number }> | null = null;
  let queuedReplayRequested = false;

  async function sendQueuedOperation(row: Row): Promise<ReplayDispatchResult> {
    const claimed = await runtime.claim(row.operation_id);
    if (!claimed) throw new Error(`Queued operation ${row.operation_id} is no longer pending`);
    try {
      const dispatched = await runtime.dispatch(row);
      await serializeLocalMutation(async () => {
        await runtime.apply(dispatched, row);
        await runtime.clear(row.operation_id);
      });
      if (dispatched.kind === "receipt_recovery_photo_upload") {
        runtime.releaseRecoveryPhotoSource(dispatched.payload.uri);
      }
      return dispatched;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      await serializeLocalMutation(async () => {
        if (replayFailureState(reason) === "failed") {
          await runtime.markFailed(row.operation_id, message);
        } else {
          await runtime.markPending(row.operation_id, message);
        }
      });
      throw reason;
    }
  }

  function replayQueuedOperations(): Promise<{ succeeded: number; failed: number }> {
    queuedReplayRequested = true;
    if (activeQueuedReplay) return activeQueuedReplay;

    let resolveReplay!: (result: { succeeded: number; failed: number }) => void;
    let rejectReplay!: (reason: unknown) => void;
    const replay = new Promise<{ succeeded: number; failed: number }>((resolve, reject) => {
      resolveReplay = resolve;
      rejectReplay = reject;
    });
    activeQueuedReplay = replay;

    void (async () => {
      let succeeded = 0;
      try {
        while (true) {
          queuedReplayRequested = false;
          const result = await replayOutboxRowsInOrder(await runtime.pendingRows(), sendQueuedOperation);
          succeeded += result.succeeded;
          if (result.failed > 0 || !queuedReplayRequested) {
            activeQueuedReplay = null;
            resolveReplay({ succeeded, failed: result.failed });
            return;
          }
        }
      } catch (reason) {
        activeQueuedReplay = null;
        rejectReplay(reason);
      }
    })();

    return replay;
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
