import type { SQLiteDatabase } from "expo-sqlite";
import type { RecoveryPhoto, ReviewDraft } from "../api";
import type { AccessContext } from "../household/accessContext";
import {
  activeReceiptSession,
  clearOperation,
  completeReceiptSession,
  markOperationFailed,
  markOperationPending,
  markOperationSending,
  markReceiptForReview,
  pendingOutbox,
  receiptSession,
  renewReceiptConfirmationOperation,
  replaceCachedStocktake,
  replacePantryCache,
  type OutboxRow,
  type ReceiptSessionRow,
} from "../localDb";
import {
  createOutboxReplayCoordinator,
  dispatchMobileOutboxOperation,
  type OutboxReplayRuntime,
} from "./outboxReplay";
import {
  createOutboxReplayApplication,
  type OutboxReplayApplicationRuntime,
} from "./outboxReplayApplication";
import { isActiveReceiptDraft, isActiveReceiptSession } from "../receipts/intake/receiptRecoveryState";
import type { PendingRecoveryUpload } from "../receipts/intake/receiptIntakeWorkflow";

export interface MobileOutboxReplayState {
  activeSessionId(): string | null;
  activeDraftId(): string | null;
  setActiveDraft(draft: ReviewDraft | null): void;
  setActiveSession(session: ReceiptSessionRow | null): void;
  updateActiveDraft(draft: ReviewDraft): void;
  updateRecoveryPhotos(update: (current: RecoveryPhoto[]) => RecoveryPhoto[]): void;
  updateRecoveryUpload(
    update: (current: PendingRecoveryUpload | null) => PendingRecoveryUpload | null,
  ): void;
  releaseRecoveryPhotoSource(uri: string): void;
  setMessage(message: string): void;
  setScreen(screen: "kitchen"): void;
}

export interface MobileOutboxReplayBindings {
  application: OutboxReplayApplicationRuntime<ReceiptSessionRow, PendingRecoveryUpload>;
  replay: Omit<OutboxReplayRuntime<OutboxRow>, "apply">;
}

export function createMobileOutboxReplayCoordinatorFromBindings(bindings: MobileOutboxReplayBindings) {
  const application = createOutboxReplayApplication(bindings.application);
  return createOutboxReplayCoordinator<OutboxRow>({
    ...bindings.replay,
    apply: application.apply,
  });
}

export function createMobileOutboxReplayCoordinator(
  database: SQLiteDatabase,
  access: AccessContext,
  state: MobileOutboxReplayState,
) {
  return createMobileOutboxReplayCoordinatorFromBindings({
    application: {
      markReceiptForReview: (args) => markReceiptForReview(database, access, args),
      receiptSession: (sessionId) => receiptSession(database, access, sessionId),
      activeReceiptSession: () => activeReceiptSession(database, access),
      isActiveReceiptSession: (sessionId) => isActiveReceiptSession(state.activeSessionId(), sessionId),
      replacePantryCache: (pantry) => replacePantryCache(database, access, pantry),
      renewReceiptConfirmationOperation: (sessionId, expectedOperationId) => renewReceiptConfirmationOperation(
        database,
        access,
        sessionId,
        expectedOperationId,
      ),
      completeReceiptSession: (sessionId) => completeReceiptSession(database, access, sessionId),
      isActiveReceiptDraft: (sessionId, draftId) => isActiveReceiptDraft(
        state.activeSessionId(),
        state.activeDraftId(),
        sessionId,
        draftId,
      ),
      replaceCachedStocktake: (stocktake) => replaceCachedStocktake(database, access, stocktake),
      activeDraftId: state.activeDraftId,
      setActiveDraft: state.setActiveDraft,
      setActiveSession: state.setActiveSession,
      updateActiveDraft: state.updateActiveDraft,
      updateRecoveryPhotos: state.updateRecoveryPhotos,
      updateRecoveryUpload: state.updateRecoveryUpload,
      setMessage: state.setMessage,
      setScreen: state.setScreen,
    },
    replay: {
      pendingRows: () => pendingOutbox(database, access),
      claim: (operationId) => markOperationSending(database, access, operationId),
      dispatch: dispatchMobileOutboxOperation,
      clear: (operationId) => clearOperation(database, access, operationId),
      markFailed: (operationId, error) => markOperationFailed(database, access, operationId, error),
      markPending: (operationId, error) => markOperationPending(database, access, operationId, error),
      releaseRecoveryPhotoSource: state.releaseRecoveryPhotoSource,
    },
  });
}
