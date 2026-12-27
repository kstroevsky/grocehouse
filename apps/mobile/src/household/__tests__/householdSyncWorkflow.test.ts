import assert from "node:assert/strict";
import test from "node:test";
import type { StocktakeItem, StocktakeSession } from "@groceries/domain";
import type {
  HouseholdPantrySync,
  HouseholdSnapshot,
  HouseholdSnapshotSync,
  MatchingMetrics,
  PantryItem,
} from "../../api";
import type { HouseholdReadSnapshot } from "../../localDb";
import { serializeOutboxPayload, type OutboxRecord } from "../../offline/outbox";
import {
  createHouseholdSyncWorkflow,
  type HouseholdSyncSession,
  type HouseholdSyncWorkflowRuntime,
} from "../householdSyncWorkflow";

function pantryItem(overrides: Partial<PantryItem> = {}): PantryItem {
  return {
    lotId: "lot-1",
    productId: "product-1",
    displayName: "Milk",
    remaining: 3,
    acquired: 3,
    unit: "piece",
    ...overrides,
  };
}

function stocktakeItem(overrides: Partial<StocktakeItem> = {}): StocktakeItem {
  return {
    id: "stocktake-item-1",
    lotId: "lot-1",
    productId: "product-1",
    displayName: "Milk",
    expectedRemaining: 3,
    unit: "piece",
    state: "unseen",
    ...overrides,
  };
}

function stocktake(id = "stocktake-1"): StocktakeSession {
  return {
    id,
    state: "open",
    createdAt: "2026-11-22T12:00:00.000Z",
    items: [stocktakeItem()],
  };
}

function metrics(): MatchingMetrics {
  return {
    sessions: 1,
    eligibleStockLines: 2,
    repeatAliasEligible: 1,
    repeatAliasHits: 1,
    repeatAliasHitRate: 1,
    automaticPreselections: 1,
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

function cachedHousehold(overrides: Partial<HouseholdReadSnapshot> = {}): HouseholdReadSnapshot {
  return {
    stocktake: null,
    movements: [],
    purchases: [],
    prices: [],
    products: [],
    matchingMetrics: metrics(),
    ...overrides,
  };
}

function snapshot(overrides: Partial<HouseholdSnapshot> = {}): HouseholdSnapshot {
  return {
    pantry: [pantryItem()],
    ...cachedHousehold(),
    matchingMetrics: metrics(),
    ...overrides,
  };
}

function row(
  operationId: string,
  kind: string,
  payload: unknown = {},
  state: OutboxRecord["state"] = "pending",
): OutboxRecord {
  const serialized = serializeOutboxPayload(payload);
  return {
    operation_id: operationId,
    kind,
    payload_json: serialized.payloadJson,
    payload_hash: serialized.payloadHash,
    event_at: "2026-11-22T12:00:00.000Z",
    state,
    attempts: state === "failed" ? 1 : 0,
    last_error: state === "failed" ? "failed" : null,
  };
}

function session(overrides: Partial<HouseholdSyncSession> = {}): HouseholdSyncSession {
  return {
    id: "session-1",
    server_draft_id: "draft-1",
    confirm_operation_id: null,
    ...overrides,
  };
}

function changedSnapshotResponse(next: HouseholdSnapshot): HouseholdSnapshotSync {
  return {
    kind: "groceries.household.read-snapshot",
    formatVersion: 1,
    revision: "snapshot-revision-2",
    changed: true,
    snapshot: next,
  };
}

function unchangedSnapshotResponse(): HouseholdSnapshotSync {
  return {
    kind: "groceries.household.read-snapshot",
    formatVersion: 1,
    revision: "snapshot-revision-1",
    changed: false,
  };
}

function unchangedPantryResponse(): HouseholdPantrySync {
  return {
    kind: "groceries.household.pantry-sync",
    formatVersion: 1,
    revision: "pantry-revision-1",
    changed: false,
  };
}

function harness() {
  let generation = 1;
  let transitioning = false;
  let queued: OutboxRecord[] = [];
  let pantryCache: PantryItem[] = [pantryItem()];
  let householdCache: HouseholdReadSnapshot | null = cachedHousehold();
  let receiptSession: HouseholdSyncSession | null = session();
  let pantrySync: HouseholdPantrySync = unchangedPantryResponse();
  let snapshotSync: HouseholdSnapshotSync = unchangedSnapshotResponse();
  let openStocktake: StocktakeSession | null = stocktake();
  const events: string[] = [];
  const pantryWrites: PantryItem[][] = [];
  const stocktakeWrites: Array<StocktakeSession | null> = [];
  const activeSessionWrites: Array<HouseholdSyncSession | null> = [];
  const recoveryUploads: unknown[] = [];
  const confirmationRecoveryWrites: boolean[] = [];
  const snapshotCacheWrites: Array<{ snapshot: HouseholdSnapshot; revision: string }> = [];
  const pantryCacheWrites: Array<{ pantry: PantryItem[]; revision: string }> = [];
  const replacedStocktakes: Array<StocktakeSession | null> = [];
  let pantryRevisionArgument: string | undefined;
  let snapshotRevisionArgument: string | undefined;

  const runtime: HouseholdSyncWorkflowRuntime<HouseholdSyncSession, OutboxRecord> = {
    refreshTail: { current: Promise.resolve() },
    sessionGeneration: () => generation,
    sessionTransitioning: () => transitioning,
    schemaVersion: async () => "7",
    unresolvedOutbox: async () => queued,
    readPantryCache: async () => pantryCache,
    readHouseholdReadCache: async () => householdCache,
    activeReceiptSession: async () => receiptSession,
    householdSyncRevision: async () => "pantry-revision-1",
    fetchHouseholdPantrySync: async (revision) => {
      pantryRevisionArgument = revision;
      return pantrySync;
    },
    replacePantryCacheFromSync: async (pantry, revision) => {
      pantryCacheWrites.push({ pantry, revision });
      pantryCache = pantry;
    },
    householdSnapshotRevision: async () => "snapshot-revision-1",
    fetchHouseholdSnapshot: async (revision) => {
      snapshotRevisionArgument = revision;
      return snapshotSync;
    },
    replaceHouseholdSnapshotFromSync: async (next, revision) => {
      snapshotCacheWrites.push({ snapshot: next, revision });
      pantryCache = next.pantry;
      householdCache = {
        stocktake: next.stocktake,
        movements: next.movements,
        purchases: next.purchases,
        prices: next.prices,
        products: next.products,
        matchingMetrics: next.matchingMetrics,
      };
    },
    replayQueuedOperations: async () => {
      events.push("replay");
      return { succeeded: 2, failed: 1 };
    },
    replaceCachedStocktake: async (next) => {
      events.push("replace-stocktake");
      replacedStocktakes.push(next);
      householdCache = { ...(householdCache ?? cachedHousehold()), stocktake: next };
    },
    fetchOpenStocktake: async () => {
      events.push("fetch-open-stocktake");
      return openStocktake;
    },
    setSchema: () => undefined,
    setPending: () => undefined,
    setFailedQueued: () => undefined,
    setFailedOperations: () => undefined,
    setPantry: (next) => pantryWrites.push(next),
    setStocktake: (next) => stocktakeWrites.push(next),
    setMovements: () => undefined,
    setPurchases: () => undefined,
    setPrices: () => undefined,
    setProducts: () => undefined,
    setMatchingMetrics: () => undefined,
    setActiveSession: (next) => activeSessionWrites.push(next),
    setRecoveryUpload: (next) => recoveryUploads.push(next),
    setConfirmationNeedsRecovery: (next) => confirmationRecoveryWrites.push(next),
  };

  return {
    runtime,
    events,
    pantryWrites,
    stocktakeWrites,
    activeSessionWrites,
    recoveryUploads,
    confirmationRecoveryWrites,
    snapshotCacheWrites,
    pantryCacheWrites,
    replacedStocktakes,
    pantryRevisionArgument: () => pantryRevisionArgument,
    snapshotRevisionArgument: () => snapshotRevisionArgument,
    queued: () => queued,
    setGeneration: (next: number) => { generation = next; },
    setTransitioning: (next: boolean) => { transitioning = next; },
    setQueued: (next: OutboxRecord[]) => { queued = next; },
    setPantryCache: (next: PantryItem[]) => { pantryCache = next; },
    setHouseholdCache: (next: HouseholdReadSnapshot | null) => { householdCache = next; },
    setReceiptSession: (next: HouseholdSyncSession | null) => { receiptSession = next; },
    setPantrySync: (next: HouseholdPantrySync) => { pantrySync = next; },
    setSnapshotSync: (next: HouseholdSnapshotSync) => { snapshotSync = next; },
    setOpenStocktake: (next: StocktakeSession | null) => { openStocktake = next; },
  };
}

test("remote refresh stores and publishes a changed household snapshot", async () => {
  const h = harness();
  const next = snapshot({ pantry: [pantryItem({ lotId: "lot-2", remaining: 5 })] });
  h.setSnapshotSync(changedSnapshotResponse(next));

  await createHouseholdSyncWorkflow(h.runtime).refreshRemote();

  assert.equal(h.snapshotRevisionArgument(), "snapshot-revision-1");
  assert.deepEqual(h.snapshotCacheWrites, [{ snapshot: next, revision: "snapshot-revision-2" }]);
  assert.deepEqual(h.pantryWrites.at(-1), next.pantry);
  assert.deepEqual(h.stocktakeWrites.at(-1), next.stocktake);
});

test("remote refresh publishes a complete cache for an unchanged snapshot revision", async () => {
  const h = harness();
  const cachedPantry = [pantryItem({ remaining: 4 })];
  const cached = cachedHousehold({ stocktake: stocktake("cached-stocktake") });
  h.setPantryCache(cachedPantry);
  h.setHouseholdCache(cached);

  await createHouseholdSyncWorkflow(h.runtime).refreshRemote();

  assert.equal(h.snapshotCacheWrites.length, 0);
  assert.deepEqual(h.pantryWrites.at(-1), cachedPantry);
  assert.equal(h.stocktakeWrites.at(-1)?.id, "cached-stocktake");
});

test("remote refresh rejects a changed response without changed data", async () => {
  const h = harness();
  h.setSnapshotSync({
    kind: "groceries.household.read-snapshot",
    formatVersion: 1,
    revision: "snapshot-revision-2",
    changed: true,
  });

  await assert.rejects(
    createHouseholdSyncWorkflow(h.runtime).refreshRemote(),
    /Household snapshot response omitted changed data/,
  );
});

test("remote refresh rejects an unchanged snapshot when the local cache is incomplete", async () => {
  const h = harness();
  h.setHouseholdCache(cachedHousehold({ matchingMetrics: null }));

  await assert.rejects(
    createHouseholdSyncWorkflow(h.runtime).refreshRemote(),
    /Household snapshot cache is incomplete for an unchanged revision/,
  );
});

test("pantry refresh projects pending pantry mutations over authoritative cached state", async () => {
  const h = harness();
  h.setQueued([row("consume-1", "consume", {
    lotId: "lot-1",
    quantity: 1,
    unit: "piece",
    expectedRemaining: 3,
  })]);

  await createHouseholdSyncWorkflow(h.runtime).refreshHouseholdPantry();

  assert.equal(h.pantryRevisionArgument(), "pantry-revision-1");
  assert.equal(h.pantryWrites.at(-1)?.[0]?.remaining, 2);
});

test("remote refresh projects pending stocktake updates over cached state", async () => {
  const h = harness();
  h.setHouseholdCache(cachedHousehold({ stocktake: stocktake() }));
  h.setQueued([row("stocktake-item-1", "stocktake_item_update", {
    sessionId: "stocktake-1",
    itemId: "stocktake-item-1",
    action: "count",
    countedRemaining: 2,
    expectedState: "unseen",
  })]);

  await createHouseholdSyncWorkflow(h.runtime).refreshRemote();

  assert.equal(h.stocktakeWrites.at(-1)?.items[0]?.state, "counted");
  assert.equal(h.stocktakeWrites.at(-1)?.items[0]?.countedRemaining, 2);
});

test("remote refresh publishes one authoritative snapshot plus the exact pending pantry and stocktake projection", async () => {
  const h = harness();
  const authoritative = snapshot({
    pantry: [pantryItem({ remaining: 5, acquired: 5 })],
    stocktake: stocktake(),
  });
  h.setSnapshotSync(changedSnapshotResponse(authoritative));
  h.setQueued([
    row("consume-1", "consume", {
      lotId: "lot-1",
      quantity: 1,
      unit: "piece",
      expectedRemaining: 5,
    }),
    row("stocktake-item-1", "stocktake_item_update", {
      sessionId: "stocktake-1",
      itemId: "stocktake-item-1",
      action: "count",
      countedRemaining: 2,
      expectedState: "unseen",
    }),
  ]);

  await createHouseholdSyncWorkflow(h.runtime).refreshRemote();

  assert.deepEqual(h.snapshotCacheWrites, [{ snapshot: authoritative, revision: "snapshot-revision-2" }]);
  assert.equal(h.pantryWrites.at(-1)?.[0]?.remaining, 4);
  assert.equal(h.stocktakeWrites.at(-1)?.items[0]?.state, "counted");
  assert.equal(h.stocktakeWrites.at(-1)?.items[0]?.countedRemaining, 2);
});

test("local refresh ignores a receipt session result after generation or transition changes", async () => {
  const generationGuard = harness();
  generationGuard.runtime.activeReceiptSession = async () => {
    generationGuard.setGeneration(2);
    return session({ id: "stale-generation" });
  };

  await createHouseholdSyncWorkflow(generationGuard.runtime).refreshLocal();
  assert.deepEqual(generationGuard.activeSessionWrites, []);

  const transitionGuard = harness();
  transitionGuard.runtime.activeReceiptSession = async () => {
    transitionGuard.setTransitioning(true);
    return session({ id: "stale-transition" });
  };

  await createHouseholdSyncWorkflow(transitionGuard.runtime).refreshLocal();
  assert.deepEqual(transitionGuard.activeSessionWrites, []);
});

test("local refresh reconstructs the active receipt recovery upload from durable outbox state", async () => {
  const h = harness();
  h.setQueued([row("recovery-photo-1", "receipt_recovery_photo_upload", {
    draftId: "draft-1",
    photoId: "photo-1",
    uri: "file:///recovery.jpg",
    originalName: "recovery.jpg",
  }, "failed")]);

  await createHouseholdSyncWorkflow(h.runtime).refreshLocal();

  assert.deepEqual(h.recoveryUploads.at(-1), {
    operationId: "recovery-photo-1",
    draftId: "draft-1",
    photoId: "photo-1",
    uri: "file:///recovery.jpg",
    originalName: "recovery.jpg",
    state: "failed",
  });
});

test("local refresh reconstructs failed confirmation recovery state", async () => {
  const h = harness();
  h.setReceiptSession(session({ confirm_operation_id: "confirm-1" }));
  h.setQueued([row("confirm-1", "confirm_purchase", {}, "failed")]);

  await createHouseholdSyncWorkflow(h.runtime).refreshLocal();

  assert.equal(h.confirmationRecoveryWrites.at(-1), true);
});

test("household refreshes serialize through one shared tail", async () => {
  const h = harness();
  let releaseLocal!: () => void;
  const localGate = new Promise<void>((resolve) => { releaseLocal = resolve; });
  h.runtime.schemaVersion = async () => {
    h.events.push("local-start");
    await localGate;
    h.events.push("local-end");
    return "7";
  };
  h.runtime.householdSyncRevision = async () => {
    h.events.push("pantry-start");
    return "pantry-revision-1";
  };

  const workflow = createHouseholdSyncWorkflow(h.runtime);
  const local = workflow.refreshLocal();
  const pantry = workflow.refreshHouseholdPantry();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(h.events, ["local-start"]);

  releaseLocal();
  await Promise.all([local, pantry]);
  assert.deepEqual(h.events.slice(0, 3), ["local-start", "local-end", "pantry-start"]);
});

test("remote fetch does not occupy the shared local-state tail while awaiting the network", async () => {
  const h = harness();
  let markRemoteStarted!: () => void;
  let releaseRemote!: () => void;
  const remoteStarted = new Promise<void>((resolve) => {
    markRemoteStarted = resolve;
  });
  const remoteGate = new Promise<void>((resolve) => {
    releaseRemote = resolve;
  });
  h.runtime.fetchHouseholdSnapshot = async () => {
    h.events.push("remote-start");
    markRemoteStarted();
    await remoteGate;
    h.events.push("remote-end");
    return unchangedSnapshotResponse();
  };
  h.runtime.schemaVersion = async () => {
    h.events.push("local");
    return "7";
  };

  const workflow = createHouseholdSyncWorkflow(h.runtime);
  const remote = workflow.refreshRemote();
  await remoteStarted;
  const local = workflow.refreshLocal();

  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(h.events, ["remote-start", "local"]);
  } finally {
    releaseRemote();
    await Promise.all([remote, local]);
  }
});

test("synchronize replays first, then refreshes local state, then remote state", async () => {
  const h = harness();
  h.runtime.schemaVersion = async () => {
    h.events.push("local");
    return "7";
  };
  h.runtime.householdSnapshotRevision = async () => {
    h.events.push("remote");
    return "snapshot-revision-1";
  };

  const result = await createHouseholdSyncWorkflow(h.runtime).synchronize();

  assert.deepEqual(result, { succeeded: 2, failed: 1 });
  assert.deepEqual(h.events.slice(0, 3), ["replay", "local", "remote"]);
});

test("failed stocktake updates refresh the open stocktake and cancel also refreshes pantry", async () => {
  const update = harness();
  await createHouseholdSyncWorkflow(update.runtime).refreshAfterFailedOperation(
    row("stocktake-update-1", "stocktake_item_update", {}, "failed"),
  );
  assert.deepEqual(update.events, ["fetch-open-stocktake", "replace-stocktake"]);
  assert.equal(update.replacedStocktakes.at(-1)?.id, "stocktake-1");

  const cancel = harness();
  cancel.runtime.householdSyncRevision = async () => {
    cancel.events.push("pantry-refresh");
    return "pantry-revision-1";
  };
  await createHouseholdSyncWorkflow(cancel.runtime).refreshAfterFailedOperation(
    row("stocktake-cancel-1", "stocktake_cancel", {}, "failed"),
  );
  assert.deepEqual(cancel.events.slice(0, 3), ["fetch-open-stocktake", "replace-stocktake", "pantry-refresh"]);
});

test("an older failed-stocktake recovery response cannot overwrite a later household snapshot", async () => {
  const h = harness();
  let markStocktakeStarted!: () => void;
  let resolveStocktake!: (value: StocktakeSession | null) => void;
  const stocktakeStarted = new Promise<void>((resolve) => {
    markStocktakeStarted = resolve;
  });
  const stocktakeResponse = new Promise<StocktakeSession | null>((resolve) => {
    resolveStocktake = resolve;
  });
  h.runtime.fetchOpenStocktake = () => {
    markStocktakeStarted();
    return stocktakeResponse;
  };
  const newer = snapshot({ stocktake: stocktake("newer-stocktake") });
  h.setSnapshotSync(changedSnapshotResponse(newer));
  const workflow = createHouseholdSyncWorkflow(h.runtime);

  const recovery = workflow.refreshAfterFailedOperation(
    row("stocktake-update-1", "stocktake_item_update", {}, "failed"),
  );
  await stocktakeStarted;
  await workflow.refreshRemote();
  resolveStocktake(stocktake("older-stocktake"));
  await recovery;

  assert.deepEqual(h.replacedStocktakes, []);
  assert.equal(h.stocktakeWrites.at(-1)?.id, "newer-stocktake");
});

test("a later failed-stocktake recovery prevents an older household snapshot from overwriting it", async () => {
  const h = harness();
  let markSnapshotStarted!: () => void;
  let resolveSnapshot!: (value: HouseholdSnapshotSync) => void;
  const snapshotStarted = new Promise<void>((resolve) => {
    markSnapshotStarted = resolve;
  });
  const snapshotResponse = new Promise<HouseholdSnapshotSync>((resolve) => {
    resolveSnapshot = resolve;
  });
  h.runtime.fetchHouseholdSnapshot = () => {
    markSnapshotStarted();
    return snapshotResponse;
  };
  h.setOpenStocktake(stocktake("newer-stocktake"));
  const workflow = createHouseholdSyncWorkflow(h.runtime);

  const remote = workflow.refreshRemote();
  await snapshotStarted;
  await workflow.refreshAfterFailedOperation(
    row("stocktake-update-1", "stocktake_item_update", {}, "failed"),
  );
  resolveSnapshot(changedSnapshotResponse(snapshot({ stocktake: stocktake("older-stocktake") })));
  await remote;

  assert.equal(h.replacedStocktakes.at(-1)?.id, "newer-stocktake");
  assert.deepEqual(h.snapshotCacheWrites, []);
});

test("failed non-stocktake operations recover through authoritative pantry refresh", async () => {
  const h = harness();
  h.runtime.householdSyncRevision = async () => {
    h.events.push("pantry-refresh");
    return "pantry-revision-1";
  };

  await createHouseholdSyncWorkflow(h.runtime).refreshAfterFailedOperation(
    row("consume-1", "consume", {}, "failed"),
  );

  assert.deepEqual(h.events, ["pantry-refresh"]);
});

test("failed-operation recovery swallows refresh failure without mutating the durable failed row", async () => {
  const h = harness();
  const failed = row("consume-1", "consume", {}, "failed");
  h.setQueued([failed]);
  h.runtime.fetchHouseholdPantrySync = async () => {
    throw new Error("offline");
  };

  await assert.doesNotReject(
    createHouseholdSyncWorkflow(h.runtime).refreshAfterFailedOperation(failed),
  );
  assert.deepEqual(h.queued(), [failed]);
});

test("explicit recovery cannot mistake a superseded pantry or snapshot response for success", async () => {
  const h = harness();
  const workflow = createHouseholdSyncWorkflow(h.runtime);
  const fetchPantry = h.runtime.fetchHouseholdPantrySync;
  const fetchSnapshot = h.runtime.fetchHouseholdSnapshot;
  h.runtime.fetchHouseholdPantrySync = async revision => {
    h.runtime.refreshTail.mutationGeneration = 1;
    return fetchPantry(revision);
  };
  await assert.rejects(workflow.refreshHouseholdPantry("current"), /changed during refresh/i);
  h.runtime.fetchHouseholdSnapshot = async revision => {
    h.runtime.refreshTail.mutationGeneration = 2;
    return fetchSnapshot(revision);
  };
  await assert.rejects(workflow.synchronize("current"), /changed during refresh/i);
  assert.deepEqual(h.snapshotCacheWrites, []);
});

test("the local queue indicator includes in-flight work and separates failed rows", async () => {
  const h = harness();
  h.setQueued([row("waiting", "sample"), row("flight", "sample", {}, "sending"), row("blocked", "sample", {}, "failed")]);
  let pending = -1;
  let failed = -1;
  h.runtime.setPending = count => { pending = count; };
  h.runtime.setFailedQueued = count => { failed = count; };
  await createHouseholdSyncWorkflow(h.runtime).refreshLocal();
  assert.deepEqual({ pending, failed }, { pending: 2, failed: 1 });
});
