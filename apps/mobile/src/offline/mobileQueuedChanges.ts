import type { SQLiteDatabase } from "expo-sqlite";
import type { AccessContext } from "../household/accessContext";
import {
  discardFailedOperation,
  unresolvedOutbox,
  type OutboxRow,
} from "../localDb";
import { createQueuedChangesActions } from "./queuedChangesActions";
import { createQueuedChangesWorkflow } from "./queuedChangesWorkflow";

export interface MobileQueuedChangesData {
  unresolvedRows(): Promise<OutboxRow[]>;
  discardFailedOperation(operationId: string): Promise<void>;
}

export interface MobileQueuedChangesState {
  runBusy(work: () => Promise<void>): Promise<boolean>;
  replayQueuedOperations(): Promise<{ succeeded: number; failed: number }>;
  refreshLocal(): Promise<void>;
  refreshRemote(): Promise<void>;
  refreshHouseholdPantry(): Promise<void>;
  synchronizeHouseholdState(): Promise<{ succeeded: number; failed: number }>;
  setMessage(message: string): void;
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
    synchronizeHouseholdState: state.synchronizeHouseholdState,
  });

  return createQueuedChangesActions<OutboxRow>({
    runBusy: state.runBusy,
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
    discardFailedOperation: (operationId) => discardFailedOperation(database, access, operationId),
  }, state);
}
