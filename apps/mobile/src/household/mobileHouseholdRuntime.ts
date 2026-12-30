import type { SQLiteDatabase } from "expo-sqlite";
import type { AccessContext } from "./accessContext";
import type { OutboxRow } from "../localDb";
import type { ReplayDispatchResult } from "../offline/outbox";
import {
  createMobileHouseholdSyncWorkflow,
  type MobileHouseholdSyncState,
} from "./mobileHouseholdSync";
import { serializeHouseholdStateMutation } from "./householdSyncWorkflow";
import {
  createMobileOutboxReplayCoordinator,
  type MobileOutboxReplayState,
} from "../offline/mobileOutboxReplay";

export type MobileHouseholdRuntimeState = MobileOutboxReplayState
  & Omit<MobileHouseholdSyncState, "replayQueuedOperations">;

export interface MobileHouseholdReplay {
  replayQueuedOperations(mode?: "retry"): Promise<{ succeeded: number; failed: number }>;
  replayThroughOperation(operationId: string): Promise<ReplayDispatchResult | null>;
}

export interface MobileHouseholdSync {
  refreshLocal(): Promise<void>;
  refreshHouseholdPantry(mode?: "current"): Promise<void>;
  refreshRemote(mode?: "current"): Promise<void>;
  synchronize(mode?: "current"): Promise<{ succeeded: number; failed: number }>;
  refreshAfterFailedOperation(row: OutboxRow | null): Promise<void>;
}

export interface MobileHouseholdRuntimeBindings {
  refreshTail: MobileHouseholdSyncState["refreshTail"];
  replay: MobileHouseholdReplay;
  createSync(
    replayQueuedOperations: MobileHouseholdReplay["replayQueuedOperations"],
  ): MobileHouseholdSync;
}

export function createMobileHouseholdRuntimeFromBindings(
  bindings: MobileHouseholdRuntimeBindings,
) {
  const replayQueuedOperations = bindings.replay.replayQueuedOperations;
  const replayThroughOperation = bindings.replay.replayThroughOperation;
  const sync = bindings.createSync(replayQueuedOperations);

  return {
    replayQueuedOperations,
    replayThroughOperation,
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
  const replay = createMobileOutboxReplayCoordinator(
    database,
    access,
    state,
    (work) => serializeHouseholdStateMutation(state.refreshTail, work),
  );
  return createMobileHouseholdRuntimeFromBindings({
    refreshTail: state.refreshTail,
    replay,
    createSync: (replayQueuedOperations) => createMobileHouseholdSyncWorkflow(database, access, {
      ...state,
      replayQueuedOperations,
    }),
  });
}
