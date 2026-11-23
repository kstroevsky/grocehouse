import type { SQLiteDatabase } from "expo-sqlite";
import type { AccessContext } from "./accessContext";
import type { OutboxRow } from "../localDb";
import type { ReplayDispatchResult } from "../offline/outbox";
import {
  createMobileHouseholdSyncWorkflow,
  type MobileHouseholdSyncState,
} from "./mobileHouseholdSync";
import {
  createMobileOutboxReplayCoordinator,
  type MobileOutboxReplayState,
} from "../offline/mobileOutboxReplay";

export type MobileHouseholdRuntimeState = MobileOutboxReplayState
  & Omit<MobileHouseholdSyncState, "replayQueuedOperations">;

export interface MobileHouseholdReplay {
  replayQueuedOperations(): Promise<{ succeeded: number; failed: number }>;
  replayThroughOperation(operationId: string): Promise<ReplayDispatchResult | null>;
}

export interface MobileHouseholdSync {
  refreshLocal(): Promise<void>;
  refreshHouseholdPantry(): Promise<void>;
  refreshRemote(): Promise<void>;
  synchronize(): Promise<{ succeeded: number; failed: number }>;
  refreshAfterFailedOperation(row: OutboxRow | null): Promise<void>;
}

export interface MobileHouseholdRuntimeBindings {
  replay: MobileHouseholdReplay;
  createSync(
    replayQueuedOperations: MobileHouseholdReplay["replayQueuedOperations"],
  ): MobileHouseholdSync;
}

export function createMobileHouseholdRuntimeFromBindings(
  bindings: MobileHouseholdRuntimeBindings,
) {
  const sync = bindings.createSync(bindings.replay.replayQueuedOperations);

  return {
    replayQueuedOperations: bindings.replay.replayQueuedOperations,
    replayThroughOperation: bindings.replay.replayThroughOperation,
    refreshLocal: sync.refreshLocal,
    refreshHouseholdPantry: sync.refreshHouseholdPantry,
    refreshRemote: sync.refreshRemote,
    synchronizeHouseholdState: sync.synchronize,
    refreshAfterFailedOperation: sync.refreshAfterFailedOperation,
  };
}

export function createMobileHouseholdRuntime(
  database: SQLiteDatabase,
  access: AccessContext,
  state: MobileHouseholdRuntimeState,
) {
  const replay = createMobileOutboxReplayCoordinator(database, access, state);
  return createMobileHouseholdRuntimeFromBindings({
    replay,
    createSync: (replayQueuedOperations) => createMobileHouseholdSyncWorkflow(database, access, {
      ...state,
      replayQueuedOperations,
    }),
  });
}
