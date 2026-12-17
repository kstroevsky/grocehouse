import type { SQLiteDatabase } from "expo-sqlite";
import type { PreparedDishSummary, RecoveryPhoto, ReviewDraft } from "../api";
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
  saveReceiptReviewSnapshot,
  type OutboxRow,
  type ReceiptSessionRow,
} from "../localDb";
import {
  createMobileReplayTransport,
  createOutboxReplayCoordination,
  createOutboxReplayCoordinator,
  dispatchMobileOutboxOperation,
  type OutboxReplayCoordination,
  type OutboxReplayRuntime,
} from "./outboxReplay";
import { InvalidOutboxOperationError } from "./outbox";
import {
  createOutboxReplayApplication,
  type OutboxReplayApplicationRuntime,
  type ReconciledShoppingState,
} from "./outboxReplayApplication";
import { isActiveReceiptDraft, isActiveReceiptSession } from "../receipts/intake/receiptRecoveryState";
import type { PendingRecoveryUpload } from "../receipts/intake/receiptIntakeWorkflow";

export interface MobileOutboxReplayState {
  reconcileShopping?(state: ReconciledShoppingState, operationId: string): void;
  reconcilePreparedDishes?(dishes: PreparedDishSummary[], operationId: string): void;
  activeSessionId(): string | null;
  activeDraftId(): string | null;
  setActiveDraft(draft: ReviewDraft | null): void;
  setActiveSession(session: ReceiptSessionRow | null): void;
  updateActiveDraft(draft: ReviewDraft): void;
  updateRecoveryPhotos(update: (current: RecoveryPhoto[]) => RecoveryPhoto[]): void;
  updateRecoveryUpload(
    update: (current: PendingRecoveryUpload | null) => PendingRecoveryUpload | null,
  ): void;
  receiptSourceAvailable(uri: string): boolean;
  recoveryPhotoSourceAvailable(uri: string): boolean;
  releaseReceiptSource(uri: string): void;
  releaseRecoveryPhotoSource(uri: string): void;
  setMessage(message: string): void;
  setScreen(screen: "kitchen"): void;
}

export interface MobileOutboxReplayBindings {
  application: OutboxReplayApplicationRuntime<ReceiptSessionRow, PendingRecoveryUpload>;
  replay: Omit<OutboxReplayRuntime<OutboxRow>, "apply">;
}

const replayCoordinationByDatabase = new WeakMap<SQLiteDatabase, Map<string, OutboxReplayCoordination>>();

function replayCoordinationFor(database: SQLiteDatabase, access: AccessContext): OutboxReplayCoordination {
  let databaseCoordination = replayCoordinationByDatabase.get(database);
  if (!databaseCoordination) {
    databaseCoordination = new Map<string, OutboxReplayCoordination>();
    replayCoordinationByDatabase.set(database, databaseCoordination);
  }
  const accessKey = JSON.stringify([access.householdId, access.memberId]);
  let coordination = databaseCoordination.get(accessKey);
  if (!coordination) {
    coordination = createOutboxReplayCoordination();
    databaseCoordination.set(accessKey, coordination);
  }
  return coordination;
}

export function createMobileOutboxReplayCoordinatorFromBindings(
  bindings: MobileOutboxReplayBindings,
  coordination?: OutboxReplayCoordination,
) {
  const application = createOutboxReplayApplication(bindings.application);
  return createOutboxReplayCoordinator<OutboxRow>({
    ...bindings.replay,
    apply: application.apply,
  }, coordination);
}

export function createMobileOutboxReplayCoordinator(
  database: SQLiteDatabase,
  access: AccessContext,
  state: MobileOutboxReplayState,
  serializeLocalMutation?: OutboxReplayRuntime<OutboxRow>["serializeLocalMutation"],
) {
  const transport = createMobileReplayTransport({ receiptSourceAvailable: state.receiptSourceAvailable });

  function assertRecoveryPhotoSourceAvailable(row: OutboxRow): void {
    if (row.kind !== "receipt_recovery_photo_upload") return;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!payload || typeof payload !== "object" || typeof payload.uri !== "string") return;
    if (!state.recoveryPhotoSourceAvailable(payload.uri)) {
      throw new InvalidOutboxOperationError(`Retained media for queued operation ${row.operation_id} is no longer available`);
    }
  }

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
      releaseReceiptSource: state.releaseReceiptSource,
      isActiveReceiptDraft: (sessionId, draftId) => isActiveReceiptDraft(
        state.activeSessionId(),
        state.activeDraftId(),
        sessionId,
        draftId,
      ),
      replaceCachedStocktake: (stocktake) => replaceCachedStocktake(database, access, stocktake),
      activeDraftId: state.activeDraftId,
      persistReceiptReviewDraft: (draft) => saveReceiptReviewSnapshot(database, access, draft),
      reconcileShopping: state.reconcileShopping,
      reconcilePreparedDishes: state.reconcilePreparedDishes,
      setActiveDraft: state.setActiveDraft,
      setActiveSession: state.setActiveSession,
      updateActiveDraft: state.updateActiveDraft,
      updateRecoveryPhotos: state.updateRecoveryPhotos,
      updateRecoveryUpload: state.updateRecoveryUpload,
      setMessage: state.setMessage,
      setScreen: state.setScreen,
    },
    replay: {
      pendingRows: (options) => pendingOutbox(database, access, options),
      claim: (operationId) => markOperationSending(database, access, operationId),
      serializeLocalMutation,
      dispatch: (row) => {
        assertRecoveryPhotoSourceAvailable(row);
        return dispatchMobileOutboxOperation(row, transport);
      },
      clear: (operationId) => clearOperation(database, access, operationId),
      markFailed: (operationId, error) => markOperationFailed(database, access, operationId, error),
      markPending: (operationId, error) => markOperationPending(database, access, operationId, error),
      releaseRecoveryPhotoSource: state.releaseRecoveryPhotoSource,
    },
  }, replayCoordinationFor(database, access));
}
