import assert from "node:assert/strict";
import test from "node:test";
import type { HouseholdSnapshot, MatchingMetrics, PantryItem } from "../../api";
import {
  createMobileHouseholdSyncWorkflowFromBindings,
  type MobileHouseholdSyncData,
  type MobileHouseholdSyncState,
} from "../mobileHouseholdSync";

function metrics(): MatchingMetrics {
  return {
    sessions: 1,
    eligibleStockLines: 1,
    repeatAliasEligible: 0,
    repeatAliasHits: 0,
    repeatAliasHitRate: 0,
    automaticPreselections: 0,
    wrongPreselections: 0,
    falsePreselectionRate: 0,
    corrections: 0,
    barcodeScans: 0,
    externalSearches: 0,
    manualQueryCharacters: 0,
    completedReviews: 1,
    averageReviewDurationMs: 1000,
  };
}

function pantry(): PantryItem[] {
  return [{
    lotId: "lot-1",
    productId: "product-1",
    displayName: "Milk",
    remaining: 2,
    acquired: 2,
    unit: "piece",
  }];
}

test("mobile household sync bridge replays durable work before publishing a changed remote snapshot", async () => {
  const remotePantry = pantry();
  const remoteSnapshot: HouseholdSnapshot = {
    pantry: remotePantry,
    stocktake: null,
    movements: [],
    purchases: [],
    prices: [],
    products: [],
    matchingMetrics: metrics(),
  };
  const events: string[] = [];
  const pantryWrites: PantryItem[][] = [];
  const stocktakeWrites: Array<HouseholdSnapshot["stocktake"]> = [];
  const movementWrites: Array<HouseholdSnapshot["movements"]> = [];
  const purchaseWrites: Array<HouseholdSnapshot["purchases"]> = [];
  const priceWrites: Array<HouseholdSnapshot["prices"]> = [];
  const productWrites: Array<HouseholdSnapshot["products"]> = [];
  const matchingMetricWrites: Array<HouseholdSnapshot["matchingMetrics"] | null> = [];
  const schemaWrites: string[] = [];
  const pendingWrites: number[] = [];
  const failedQueuedWrites: number[] = [];
  const failedOperationWrites: unknown[][] = [];

  const data: MobileHouseholdSyncData = {
    schemaVersion: async () => "1",
    unresolvedOutbox: async () => [],
    readPantryCache: async () => [],
    readHouseholdReadCache: async () => null,
    activeReceiptSession: async () => null,
    householdSyncRevision: async () => undefined,
    fetchHouseholdPantrySync: async () => ({
      kind: "groceries.household.pantry-sync",
      formatVersion: 1,
      revision: "pantry-1",
      changed: false,
    }),
    replacePantryCacheFromSync: async () => undefined,
    householdSnapshotRevision: async () => undefined,
    fetchHouseholdSnapshot: async () => {
      events.push("fetch-remote");
      return {
        kind: "groceries.household.read-snapshot",
        formatVersion: 1,
        revision: "snapshot-1",
        changed: true,
        snapshot: remoteSnapshot,
      };
    },
    replaceHouseholdSnapshotFromSync: async (snapshot, revision) => {
      events.push(`write-remote:${revision}:${snapshot.pantry.length}`);
    },
    replaceCachedStocktake: async () => undefined,
    fetchOpenStocktake: async () => null,
  };

  const state: MobileHouseholdSyncState = {
    refreshTail: { current: Promise.resolve() },
    sessionGeneration: () => 1,
    sessionTransitioning: () => false,
    replayQueuedOperations: async () => {
      events.push("replay");
      return { succeeded: 1, failed: 0 };
    },
    setSchema: (next) => { schemaWrites.push(next); },
    setPending: (next) => { pendingWrites.push(next); },
    setFailedQueued: (next) => { failedQueuedWrites.push(next); },
    setFailedOperations: (next) => { failedOperationWrites.push(next); },
    setPantry: (next) => {
      pantryWrites.push(next);
      events.push(`publish:${next.length}`);
    },
    setStocktake: (next) => { stocktakeWrites.push(next); },
    setMovements: (next) => { movementWrites.push(next); },
    setPurchases: (next) => { purchaseWrites.push(next); },
    setPrices: (next) => { priceWrites.push(next); },
    setProducts: (next) => { productWrites.push(next); },
    setMatchingMetrics: (next) => { matchingMetricWrites.push(next); },
    setActiveSession: () => undefined,
    setRecoveryUpload: () => undefined,
    setConfirmationNeedsRecovery: () => undefined,
  };

  const result = await createMobileHouseholdSyncWorkflowFromBindings(data, state).synchronize();

  assert.deepEqual(result, { succeeded: 1, failed: 0 });
  assert.deepEqual(events, [
    "replay",
    "publish:0",
    "fetch-remote",
    "write-remote:snapshot-1:1",
    "publish:1",
  ]);
  assert.deepEqual(pantryWrites.at(-1), remotePantry);
  assert.equal(stocktakeWrites.at(-1), remoteSnapshot.stocktake);
  assert.equal(movementWrites.at(-1), remoteSnapshot.movements);
  assert.equal(purchaseWrites.at(-1), remoteSnapshot.purchases);
  assert.equal(priceWrites.at(-1), remoteSnapshot.prices);
  assert.equal(productWrites.at(-1), remoteSnapshot.products);
  assert.equal(matchingMetricWrites.at(-1), remoteSnapshot.matchingMetrics);
  assert.equal(schemaWrites.at(-1), "1");
  assert.equal(pendingWrites.at(-1), 0);
  assert.equal(failedQueuedWrites.at(-1), 0);
  assert.deepEqual(failedOperationWrites.at(-1), []);
});
