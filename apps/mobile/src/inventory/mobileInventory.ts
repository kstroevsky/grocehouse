import type { SQLiteDatabase } from "expo-sqlite";
import type { AccessContext } from "../household/accessContext";
import type { MovementItem } from "../api";
import {
  enqueueOperation,
  outboxOperation,
  type OutboxRow,
} from "../localDb";
import { createInventoryActions } from "./inventoryActions";
import { createInventoryMutationWorkflow } from "./inventoryMutationWorkflow";

export interface MobileInventoryData {
  enqueueOperation(operation: Parameters<typeof enqueueOperation>[2]): Promise<OutboxRow>;
  getOperation(operationId: string): Promise<OutboxRow | null>;
}

export interface MobileInventoryState {
  runBusy(work: () => Promise<void>): Promise<boolean>;
  replayQueuedOperations(): Promise<{ succeeded: number; failed: number }>;
  refreshLocal(): Promise<void>;
  refreshUnresolved(row: OutboxRow): Promise<void>;
  refreshRemote(): Promise<void>;
  nextOperationId(prefix: string): string;
  currentUndoableMovement(): MovementItem | null;
  clearCorrectionInput(lotId: string): void;
  clearExpiryInput(lotId: string): void;
  setMessage(message: string): void;
}

export function createMobileInventoryActionsFromBindings(
  data: MobileInventoryData,
  state: MobileInventoryState,
) {
  const workflow = createInventoryMutationWorkflow<OutboxRow>({
    enqueue: data.enqueueOperation,
    replayQueuedOperations: state.replayQueuedOperations,
    getOperation: data.getOperation,
    refreshLocal: state.refreshLocal,
    refreshUnresolved: state.refreshUnresolved,
    refreshRemote: state.refreshRemote,
    nextOperationId: state.nextOperationId,
  });

  return createInventoryActions({
    runBusy: state.runBusy,
    workflow,
    currentUndoableMovement: state.currentUndoableMovement,
    clearCorrectionInput: state.clearCorrectionInput,
    clearExpiryInput: state.clearExpiryInput,
    setMessage: state.setMessage,
  });
}

export function createMobileInventoryActions(
  database: SQLiteDatabase,
  access: AccessContext,
  state: MobileInventoryState,
) {
  return createMobileInventoryActionsFromBindings({
    enqueueOperation: (operation) => enqueueOperation(database, access, operation),
    getOperation: (operationId) => outboxOperation(database, access, operationId),
  }, state);
}
