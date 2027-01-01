import type { SQLiteDatabase } from "expo-sqlite";
import type { AccessContext } from "../household/accessContext";
import {
  discardFailedOperation,
  enqueueOperation,
  receiptSourceOwned,
  unresolvedOutbox,
  type OutboxRow,
} from "../localDb";
import { createQueuedChangesActions } from "./queuedChangesActions";
import { isReceiptWorkOutboxKind } from "./outbox";
import { createQueuedChangesWorkflow } from "./queuedChangesWorkflow";

export interface MobileQueuedChangesData {
  unresolvedRows(): Promise<OutboxRow[]>;
  enqueueOperation(operation: Parameters<typeof enqueueOperation>[2]): Promise<OutboxRow>;
  discardFailedOperation(operationId: string, expected: OutboxRow): Promise<void>;
  receiptSourceOwned(uri: string): Promise<boolean>;
}

export interface MobileQueuedChangesState {
  runBusy(work: () => Promise<void>): Promise<boolean>;
  replayQueuedOperations(mode?: "retry"): Promise<{ succeeded: number; failed: number }>;
  refreshLocal(): Promise<void>;
  refreshRemote(mode?: "current"): Promise<void>;
  refreshHouseholdPantry(mode?: "current"): Promise<void>;
  releaseReceiptSource(uri: string): void;
  releaseRecoveryPhotoSource(uri: string): void;
  synchronizeHouseholdState(mode?: "current"): Promise<{ succeeded: number; failed: number }>;
  nextOperationId(prefix: string): string;
  setMessage(message: string): void;
}

function retainedMediaUri(row: OutboxRow): string | null {
  if ((row.kind !== "receipt_draft_create" && row.kind !== "receipt_native_create") && row.kind !== "receipt_recovery_photo_upload") return null;
  try {
    const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    return typeof payload.uri === "string" ? payload.uri : null;
  } catch {
    return null;
  }
}

export function createMobileQueuedChangesActionsFromBindings(
  data: MobileQueuedChangesData,
  state: MobileQueuedChangesState,
) {
  const workflow = createQueuedChangesWorkflow<OutboxRow>({
    replayQueuedOperations: state.replayQueuedOperations,
    refreshLocal: state.refreshLocal,
    unresolvedRows: data.unresolvedRows,
    refreshRemote: state.refreshRemote,
    refreshHouseholdPantry: state.refreshHouseholdPantry,
    discardFailedOperation: data.discardFailedOperation,
    cleanupDiscardedOperation: async (row) => {
      const uri = retainedMediaUri(row);
      if (!uri) return;
      if (row.kind === "receipt_draft_create" || row.kind === "receipt_native_create") {
        if (!(await data.receiptSourceOwned(uri))) state.releaseReceiptSource(uri);
      } else {
        state.releaseRecoveryPhotoSource(uri);
      }
    },
    synchronizeHouseholdState: state.synchronizeHouseholdState,
  });

  return createQueuedChangesActions<OutboxRow>({
    runBusy: state.runBusy,
    beforeRetryQueuedChanges: async () => {
      try {
        const unresolved = await data.unresolvedRows();
        if (!unresolved.some((row) => isReceiptWorkOutboxKind(row.kind))) return;
        await data.enqueueOperation({
          operationId: state.nextOperationId("receipt-retry"),
          kind: "receipt_retry_action",
          payload: { action: "queued_changes" },
        });
      } catch {
        // Telemetry must not prevent the user's queued-change recovery action.
      }
    },
    workflow,
    setMessage: state.setMessage,
  });
}

export function createMobileQueuedChangesActions(
  database: SQLiteDatabase,
  access: AccessContext,
  state: MobileQueuedChangesState,
) {
  return createMobileQueuedChangesActionsFromBindings({
    unresolvedRows: () => unresolvedOutbox(database, access),
    enqueueOperation: (operation) => enqueueOperation(database, access, operation),
    discardFailedOperation: (operationId, expected) => discardFailedOperation(database, access, operationId, expected),
    receiptSourceOwned: (uri) => receiptSourceOwned(database, access, uri),
  }, state);
}
