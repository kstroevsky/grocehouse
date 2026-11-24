import type { SQLiteDatabase } from "expo-sqlite";
import type { AccessContext } from "./accessContext";
import type { OutboxRow } from "../localDb";
import type { ReplayDispatchResult } from "../offline/outbox";
import {
  createMobileHouseholdSyncWorkflow,
  type MobileHouseholdSyncState,
} from "./mobileHouseholdSync";
import { serializeHouseholdStateRefresh } from "./householdSyncWorkflow";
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
  refreshTail: MobileHouseholdSyncState["refreshTail"];
  replay: MobileHouseholdReplay;
  createSync(
    replayQueuedOperations: MobileHouseholdReplay["replayQueuedOperations"],
  ): MobileHouseholdSync;
}

export function createMobileHouseholdRuntimeFromBindings(
  bindings: MobileHouseholdRuntimeBindings,
) {
  const replayQueuedOperations = () => serializeHouseholdStateRefresh(
    bindings.refreshTail,
    bindings.replay.replayQueuedOperations,
  );
  const replayThroughOperation = (operationId: string) => serializeHouseholdStateRefresh(
    bindings.refreshTail,
    () => bindings.replay.replayThroughOperation(operationId),
  );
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
  const replay = createMobileOutboxReplayCoordinator(database, access, state);
  return createMobileHouseholdRuntimeFromBindings({
    refreshTail: state.refreshTail,
    replay,
    createSync: (replayQueuedOperations) => createMobileHouseholdSyncWorkflow(database, access, {
      ...state,
      replayQueuedOperations,
    }),
  });
}
