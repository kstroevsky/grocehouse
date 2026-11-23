import type { SQLiteDatabase } from "expo-sqlite";
import type { AccessContext } from "./accessContext";
import {
  fetchHouseholdPantrySync,
  fetchHouseholdSnapshot,
  fetchOpenStocktake,
} from "../api";
import {
  createHouseholdSyncWorkflow,
  type HouseholdSyncWorkflowRuntime,
} from "./householdSyncWorkflow";
import {
  activeReceiptSession,
  householdSnapshotRevision,
  householdSyncRevision,
  readHouseholdReadCache,
  readPantryCache,
  replaceCachedStocktake,
  replaceHouseholdSnapshotFromSync,
  replacePantryCacheFromSync,
  schemaVersion,
  unresolvedOutbox,
  type OutboxRow,
  type ReceiptSessionRow,
} from "../localDb";

type MobileHouseholdSyncRuntime = HouseholdSyncWorkflowRuntime<ReceiptSessionRow, OutboxRow>;

export type MobileHouseholdSyncData = Pick<
  MobileHouseholdSyncRuntime,
  | "schemaVersion"
  | "unresolvedOutbox"
  | "readPantryCache"
  | "readHouseholdReadCache"
  | "activeReceiptSession"
  | "householdSyncRevision"
  | "fetchHouseholdPantrySync"
  | "replacePantryCacheFromSync"
  | "householdSnapshotRevision"
  | "fetchHouseholdSnapshot"
  | "replaceHouseholdSnapshotFromSync"
  | "replaceCachedStocktake"
  | "fetchOpenStocktake"
>;

export type MobileHouseholdSyncState = Pick<
  MobileHouseholdSyncRuntime,
  | "refreshTail"
  | "sessionGeneration"
  | "sessionTransitioning"
  | "replayQueuedOperations"
  | "setSchema"
  | "setPending"
  | "setFailedQueued"
  | "setFailedOperations"
  | "setPantry"
  | "setStocktake"
  | "setMovements"
  | "setPurchases"
  | "setPrices"
  | "setProducts"
  | "setMatchingMetrics"
  | "setActiveSession"
  | "setRecoveryUpload"
  | "setConfirmationNeedsRecovery"
>;

export function createMobileHouseholdSyncWorkflowFromBindings(
  data: MobileHouseholdSyncData,
  state: MobileHouseholdSyncState,
) {
  return createHouseholdSyncWorkflow<ReceiptSessionRow, OutboxRow>({
    ...data,
    ...state,
  });
}

export function createMobileHouseholdSyncWorkflow(
  database: SQLiteDatabase,
  access: AccessContext,
  state: MobileHouseholdSyncState,
) {
  const data: MobileHouseholdSyncData = {
    schemaVersion: () => schemaVersion(database),
    unresolvedOutbox: () => unresolvedOutbox(database, access),
    readPantryCache: () => readPantryCache(database, access),
    readHouseholdReadCache: () => readHouseholdReadCache(database, access),
    activeReceiptSession: () => activeReceiptSession(database, access),
    householdSyncRevision: () => householdSyncRevision(database, access),
    fetchHouseholdPantrySync,
    replacePantryCacheFromSync: (pantry, revision) => replacePantryCacheFromSync(database, access, pantry, revision),
    householdSnapshotRevision: () => householdSnapshotRevision(database, access),
    fetchHouseholdSnapshot,
    replaceHouseholdSnapshotFromSync: (snapshot, revision) => replaceHouseholdSnapshotFromSync(
      database,
      access,
      snapshot.pantry,
      {
        stocktake: snapshot.stocktake,
        movements: snapshot.movements,
        purchases: snapshot.purchases,
        prices: snapshot.prices,
        products: snapshot.products,
        matchingMetrics: snapshot.matchingMetrics,
      },
      revision,
    ),
    replaceCachedStocktake: (stocktake) => replaceCachedStocktake(database, access, stocktake),
    fetchOpenStocktake,
  };

  return createMobileHouseholdSyncWorkflowFromBindings(data, state);
}
