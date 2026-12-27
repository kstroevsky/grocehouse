import type { StocktakeSession } from "@groceries/domain";
import type {
  HouseholdPantrySync,
  HouseholdSnapshot,
  HouseholdSnapshotSync,
  MatchingMetrics,
  MovementItem,
  PantryItem,
  PriceHistoryItem,
  ProductOption,
  PurchaseItem,
} from "../api";
import type { HouseholdReadSnapshot } from "../localDb";
import {
  projectPendingStocktakeMutations,
  recoveryPhotoUploadPayload,
  type OutboxRecord,
} from "../offline/outbox";
import { projectPendingPantryMutations } from "../inventory/pantryCache";
import type { PendingRecoveryUpload } from "../receipts/intake/receiptIntakeWorkflow";

export interface HouseholdSyncSession {
  id: string;
  server_draft_id: string | null;
  confirm_operation_id: string | null;
}

export interface HouseholdStateRefreshTail {
  current: Promise<void>;
  mutationGeneration?: number;
}

export function serializeHouseholdStateRefresh<T>(
  tail: HouseholdStateRefreshTail,
  work: () => Promise<T>,
): Promise<T> {
  const refresh = tail.current.catch(() => undefined).then(work);
  tail.current = refresh.then(
    () => undefined,
    () => undefined,
  );
  return refresh;
}

export function householdStateMutationGeneration(tail: HouseholdStateRefreshTail): number {
  return tail.mutationGeneration ?? 0;
}

export function serializeHouseholdStateMutation<T>(
  tail: HouseholdStateRefreshTail,
  work: () => Promise<T>,
): Promise<T> {
  return serializeHouseholdStateRefresh(tail, async () => {
    tail.mutationGeneration = householdStateMutationGeneration(tail) + 1;
    return work();
  });
}

export interface HouseholdSyncWorkflowRuntime<
  Session extends HouseholdSyncSession = HouseholdSyncSession,
  Row extends OutboxRecord = OutboxRecord,
> {
  refreshTail: HouseholdStateRefreshTail;
  sessionGeneration(): number;
  sessionTransitioning(): boolean;
  schemaVersion(): Promise<string>;
  unresolvedOutbox(): Promise<Row[]>;
  readPantryCache(): Promise<PantryItem[]>;
  readHouseholdReadCache(): Promise<HouseholdReadSnapshot | null>;
  activeReceiptSession(): Promise<Session | null>;
  householdSyncRevision(): Promise<string | undefined>;
  fetchHouseholdPantrySync(revision?: string): Promise<HouseholdPantrySync>;
  replacePantryCacheFromSync(pantry: PantryItem[], revision: string): Promise<void>;
  householdSnapshotRevision(): Promise<string | undefined>;
  fetchHouseholdSnapshot(revision?: string): Promise<HouseholdSnapshotSync>;
  replaceHouseholdSnapshotFromSync(snapshot: HouseholdSnapshot, revision: string): Promise<void>;
  replayQueuedOperations(): Promise<{ succeeded: number; failed: number }>;
  replaceCachedStocktake(stocktake: StocktakeSession | null): Promise<void>;
  fetchOpenStocktake(): Promise<StocktakeSession | null>;
  setSchema(version: string): void;
  setPending(count: number): void;
  setFailedQueued(count: number): void;
  setFailedOperations(rows: Row[]): void;
  setPantry(pantry: PantryItem[]): void;
  setStocktake(stocktake: StocktakeSession | null): void;
  setMovements(movements: MovementItem[]): void;
  setPurchases(purchases: PurchaseItem[]): void;
  setPrices(prices: PriceHistoryItem[]): void;
  setProducts(products: ProductOption[]): void;
  setMatchingMetrics(metrics: MatchingMetrics | null): void;
  setActiveSession(session: Session | null): void;
  setRecoveryUpload(upload: PendingRecoveryUpload | null): void;
  setConfirmationNeedsRecovery(needsRecovery: boolean): void;
}

export function createHouseholdSyncWorkflow<
  Session extends HouseholdSyncSession,
  Row extends OutboxRecord,
>(runtime: HouseholdSyncWorkflowRuntime<Session, Row>) {
  function serialize(work: () => Promise<void>): Promise<void> {
    return serializeHouseholdStateRefresh(runtime.refreshTail, work);
  }

  function mutationGeneration(): number {
    return householdStateMutationGeneration(runtime.refreshTail);
  }

  // Background reads yield to newer writes. A skipped read cannot authorize
  // a discard or confirm a user-requested sync.
  function superseded(generation: number, mode?: "current") {
    if (generation === mutationGeneration()) return false;
    if (mode === "current") throw new Error("Household data changed during refresh. Please try again.");
    return true;
  }

  async function requestRevision(
    readRevision: () => Promise<string | undefined>,
  ): Promise<{ generation: number; revision: string | undefined }> {
    let request!: { generation: number; revision: string | undefined };
    await serialize(async () => {
      request = {
        generation: mutationGeneration(),
        revision: await readRevision(),
      };
    });
    return request;
  }

  function beginMutation(): void {
    runtime.refreshTail.mutationGeneration = mutationGeneration() + 1;
  }

  async function refreshLocal(): Promise<void> {
    await serialize(async () => {
      const sessionGeneration = runtime.sessionGeneration();
      runtime.setSchema(await runtime.schemaVersion());
      const queued = await runtime.unresolvedOutbox();
      const failed = queued.filter((item) => item.state === "failed");
      runtime.setPending(queued.length - failed.length);
      runtime.setFailedQueued(failed.length);
      runtime.setFailedOperations(failed);
      runtime.setPantry(projectPendingPantryMutations(await runtime.readPantryCache(), queued));
      const cachedHousehold = await runtime.readHouseholdReadCache();
      if (cachedHousehold) {
        runtime.setStocktake(projectPendingStocktakeMutations(cachedHousehold.stocktake, queued));
        runtime.setMovements(cachedHousehold.movements);
        runtime.setPurchases(cachedHousehold.purchases);
        runtime.setPrices(cachedHousehold.prices);
        runtime.setProducts(cachedHousehold.products);
        runtime.setMatchingMetrics(cachedHousehold.matchingMetrics);
      }

      const currentSession = await runtime.activeReceiptSession();
      if (sessionGeneration !== runtime.sessionGeneration() || runtime.sessionTransitioning()) return;

      runtime.setActiveSession(currentSession);
      const recoveryRow = queued.find((item) => {
        if (item.kind !== "receipt_recovery_photo_upload") return false;
        try {
          return recoveryPhotoUploadPayload(item).draftId === currentSession?.server_draft_id;
        } catch {
          return false;
        }
      });
      if (recoveryRow) {
        const payload = recoveryPhotoUploadPayload(recoveryRow);
        runtime.setRecoveryUpload({
          operationId: recoveryRow.operation_id,
          ...payload,
          state: recoveryRow.state === "failed" ? "failed" : "pending",
        });
      } else {
        runtime.setRecoveryUpload(null);
      }

      if (!currentSession?.confirm_operation_id) {
        runtime.setConfirmationNeedsRecovery(false);
        return;
      }
      const confirmationOperation = queued.find((item) => item.operation_id === currentSession.confirm_operation_id);
      runtime.setConfirmationNeedsRecovery(confirmationOperation?.state === "failed");
    });
  }

  async function refreshHouseholdPantry(mode?: "current"): Promise<void> {
    const request = await requestRevision(runtime.householdSyncRevision);
    const pantrySync = await runtime.fetchHouseholdPantrySync(request.revision);
    await serialize(async () => {
      if (superseded(request.generation, mode)) return;
      if (pantrySync.changed) {
        if (!pantrySync.pantry) throw new Error("Household sync response omitted changed pantry data");
        beginMutation();
        await runtime.replacePantryCacheFromSync(pantrySync.pantry, pantrySync.revision);
      }
      const cachedPantry = pantrySync.changed ? pantrySync.pantry! : await runtime.readPantryCache();
      runtime.setPantry(projectPendingPantryMutations(cachedPantry, await runtime.unresolvedOutbox()));
    });
  }

  async function refreshRemote(mode?: "current"): Promise<void> {
    const request = await requestRevision(runtime.householdSnapshotRevision);
    const synced = await runtime.fetchHouseholdSnapshot(request.revision);
    await serialize(async () => {
      if (superseded(request.generation, mode)) return;
      let snapshot = synced.snapshot;
      if (synced.changed) {
        if (!snapshot) throw new Error("Household snapshot response omitted changed data");
        beginMutation();
        await runtime.replaceHouseholdSnapshotFromSync(snapshot, synced.revision);
      } else {
        const [pantry, cached] = await Promise.all([
          runtime.readPantryCache(),
          runtime.readHouseholdReadCache(),
        ]);
        if (!cached?.matchingMetrics) throw new Error("Household snapshot cache is incomplete for an unchanged revision");
        snapshot = { pantry, ...cached, matchingMetrics: cached.matchingMetrics };
      }

      const queued = await runtime.unresolvedOutbox();
      runtime.setPantry(projectPendingPantryMutations(snapshot.pantry, queued));
      runtime.setStocktake(projectPendingStocktakeMutations(snapshot.stocktake, queued));
      runtime.setMovements(snapshot.movements);
      runtime.setPurchases(snapshot.purchases);
      runtime.setPrices(snapshot.prices);
      runtime.setProducts(snapshot.products);
      runtime.setMatchingMetrics(snapshot.matchingMetrics);
    });
  }

  async function synchronize(mode?: "current"): Promise<{ succeeded: number; failed: number }> {
    const replay = await runtime.replayQueuedOperations();
    await refreshLocal();
    await refreshRemote(mode);
    return replay;
  }

  async function refreshAfterFailedOperation(row: Row | null): Promise<void> {
    if (row?.state !== "failed") return;
    if (row.kind === "stocktake_item_update" || row.kind === "stocktake_cancel") {
      try {
        let requestGeneration = 0;
        await serialize(async () => {
          requestGeneration = mutationGeneration();
        });
        const stocktake = await runtime.fetchOpenStocktake();
        await serialize(async () => {
          if (requestGeneration !== mutationGeneration()) return;
          beginMutation();
          await runtime.replaceCachedStocktake(stocktake);
        });
        if (row.kind === "stocktake_cancel") await refreshHouseholdPantry();
      } catch {
        // The failed outbox row remains the durable recovery signal if refresh also fails.
      }
      return;
    }
    try {
      await refreshHouseholdPantry();
    } catch {
      // The failed outbox row remains the durable recovery signal if refresh also fails.
    }
  }

  return {
    refreshLocal,
    refreshHouseholdPantry,
    refreshRemote,
    synchronize,
    refreshAfterFailedOperation,
  };
}
