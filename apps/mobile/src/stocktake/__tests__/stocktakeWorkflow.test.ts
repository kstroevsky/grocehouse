import assert from "node:assert/strict";
import test from "node:test";
import type { StocktakeItem, StocktakeSession } from "@groceries/domain";
import { type OutboxRecord, type ReplayDispatchResult } from "../../offline/outbox";
import { createStocktakeWorkflow, type StocktakeWorkflowRuntime } from "../stocktakeWorkflow";

function row(operationId: string, overrides: Partial<OutboxRecord> = {}): OutboxRecord {
  return {
    operation_id: operationId,
    kind: "stocktake_create",
    payload_json: "{}",
    payload_hash: `hash:${operationId}`,
    event_at: "2026-11-22T12:00:00.000Z",
    state: "pending",
    attempts: 0,
    last_error: null,
    ...overrides,
  };
}

function stocktake(id = "stocktake-1"): StocktakeSession {
  return {
    id,
    state: "open",
    createdAt: "2026-11-22T12:00:00.000Z",
    items: [],
  };
}

function item(overrides: Partial<StocktakeItem> = {}): StocktakeItem {
  return {
    id: "item-1",
    lotId: "lot-1",
    productId: "product-1",
    displayName: "Milk",
    expectedRemaining: 2,
    unit: "piece",
    state: "unseen",
    ...overrides,
  };
}

function createResult(sessionId: string, result: StocktakeSession): ReplayDispatchResult {
  return {
    kind: "stocktake_create",
    result,
    payload: { sessionId },
  };
}

function updateResult(): ReplayDispatchResult {
  return {
    kind: "stocktake_item_update",
    result: stocktake(),
    payload: {
      sessionId: "stocktake-1",
      itemId: "item-1",
      action: "count",
      countedRemaining: 1,
      expectedState: "unseen",
    },
  };
}

function applyResult(corrections: unknown[]): ReplayDispatchResult {
  return {
    kind: "stocktake_apply",
    result: { result: { corrections } },
    payload: { sessionId: "stocktake-1" },
  };
}

function makeRuntime() {
  const events: string[] = [];
  const enqueued: Array<{ operationId: string; kind: string; payload: Record<string, unknown> }> = [];
  const ids = new Map<string, number>();
  const runtime: StocktakeWorkflowRuntime = {
    unresolvedRows: async () => [],
    enqueue: async (operation) => {
      events.push(`enqueue:${operation.kind}:${operation.operationId}`);
      enqueued.push(operation);
      return row(operation.operationId, { kind: operation.kind });
    },
    replayThrough: async (operationId) => {
      events.push(`replay:${operationId}`);
      return null;
    },
    getOperation: async (operationId) => {
      events.push(`get:${operationId}`);
      return null;
    },
    refreshLocal: async () => {
      events.push("refreshLocal");
    },
    refreshFailed: async (failed) => {
      events.push(`refreshFailed:${failed.operation_id}`);
    },
    refreshOpenStocktakeCache: async () => {
      events.push("refreshOpenStocktakeCache");
    },
    nextOperationId: (prefix) => {
      const next = (ids.get(prefix) ?? 0) + 1;
      ids.set(prefix, next);
      const operationId = `${prefix}-${next}`;
      events.push(`id:${operationId}`);
      return operationId;
    },
  };
  return { events, enqueued, runtime };
}

test("stocktake start enqueues, replays and reports a newly created session", async () => {
  const { events, enqueued, runtime } = makeRuntime();
  runtime.replayThrough = async (operationId) => {
    events.push(`replay:${operationId}`);
    return createResult("stocktake-1", stocktake("stocktake-1"));
  };

  const result = await createStocktakeWorkflow(runtime).start();

  assert.deepEqual(result, { status: "active", stocktake: stocktake("stocktake-1"), resumed: false });
  assert.deepEqual(enqueued, [{
    operationId: "stocktake-create-1",
    kind: "stocktake_create",
    payload: { sessionId: "stocktake-1" },
  }]);
  assert.deepEqual(events, [
    "id:stocktake-1",
    "id:stocktake-create-1",
    "enqueue:stocktake_create:stocktake-create-1",
    "refreshLocal",
    "replay:stocktake-create-1",
    "refreshLocal",
  ]);
});

test("location-scoped stocktake persists its exact scope in the durable create operation", async () => {
  const { enqueued, runtime } = makeRuntime();
  runtime.replayThrough = async () => createResult("stocktake-1", stocktake());

  const outcome = await createStocktakeWorkflow(runtime).start("Fridge");

  assert.equal(outcome.status, "active");
  assert.deepEqual(enqueued.map((operation) => operation.payload), [
    { sessionId: "stocktake-1", locationScope: "Fridge" },
  ]);
});

test("stocktake start reuses a pending create and distinguishes a resumed server session", async () => {
  const { events, enqueued, runtime } = makeRuntime();
  runtime.unresolvedRows = async () => [row("existing-create", {
    payload_json: JSON.stringify({ sessionId: "original-session", locationScope: "Fridge" }),
  })];
  runtime.replayThrough = async (operationId) => {
    events.push(`replay:${operationId}`);
    return createResult("original-session", stocktake("server-open-session"));
  };

  const result = await createStocktakeWorkflow(runtime).start("freezer");

  assert.deepEqual(result, { status: "active", stocktake: stocktake("server-open-session"), resumed: true });
  assert.deepEqual(enqueued, []);
  assert.deepEqual(events, [
    "id:stocktake-1",
    "refreshLocal",
    "replay:existing-create",
    "refreshLocal",
  ]);
});

test("failed stocktake create remains a recovery barrier", async () => {
  const { events, runtime } = makeRuntime();
  runtime.unresolvedRows = async () => [row("failed-create", { state: "failed", last_error: "conflict" })];

  const result = await createStocktakeWorkflow(runtime).start();

  assert.deepEqual(result, { status: "blocked" });
  assert.deepEqual(events, []);
});

test("failed stocktake start refreshes the open-session cache and reports review", async () => {
  const { events, runtime } = makeRuntime();
  runtime.getOperation = async (operationId) => {
    events.push(`get:${operationId}`);
    return row(operationId, { state: "failed", last_error: "conflict" });
  };

  const result = await createStocktakeWorkflow(runtime).start();

  assert.deepEqual(result, { status: "needs_review" });
  assert.deepEqual(events, [
    "id:stocktake-1",
    "id:stocktake-create-1",
    "enqueue:stocktake_create:stocktake-create-1",
    "refreshLocal",
    "replay:stocktake-create-1",
    "refreshLocal",
    "get:stocktake-create-1",
    "refreshOpenStocktakeCache",
    "refreshLocal",
  ]);
});

test("counted stocktake item preserves optimistic preconditions and refresh order", async () => {
  const { events, enqueued, runtime } = makeRuntime();
  runtime.replayThrough = async (operationId) => {
    events.push(`replay:${operationId}`);
    return updateResult();
  };
  const reviewed = item({ state: "counted", countedRemaining: 2 });

  const result = await createStocktakeWorkflow(runtime).reviewItem({
    stocktakeId: "stocktake-1",
    item: reviewed,
    action: "count",
    countedRemaining: 1,
    afterEnqueue: () => events.push("afterEnqueue"),
  });

  assert.deepEqual(result, { status: "applied" });
  assert.deepEqual(enqueued[0], {
    operationId: "stocktake-item-1",
    kind: "stocktake_item_update",
    payload: {
      sessionId: "stocktake-1",
      itemId: "item-1",
      action: "count",
      countedRemaining: 1,
      expectedState: "counted",
      expectedCountedRemaining: 2,
    },
  });
  assert.deepEqual(events, [
    "id:stocktake-item-1",
    "enqueue:stocktake_item_update:stocktake-item-1",
    "afterEnqueue",
    "refreshLocal",
    "replay:stocktake-item-1",
    "get:stocktake-item-1",
    "refreshLocal",
  ]);
});

test("failed stocktake item update refreshes recovery state before surfacing the error", async () => {
  const { events, runtime } = makeRuntime();
  runtime.getOperation = async (operationId) => {
    events.push(`get:${operationId}`);
    return row(operationId, { kind: "stocktake_item_update", state: "failed", last_error: "stale item" });
  };

  await assert.rejects(
    () => createStocktakeWorkflow(runtime).reviewItem({
      stocktakeId: "stocktake-1",
      item: item(),
      action: "skip",
    }),
    /stale item/,
  );
  assert.deepEqual(events, [
    "id:stocktake-item-1",
    "enqueue:stocktake_item_update:stocktake-item-1",
    "refreshLocal",
    "replay:stocktake-item-1",
    "get:stocktake-item-1",
    "refreshFailed:stocktake-item-1",
    "refreshLocal",
  ]);
});

test("stocktake cancellation keeps its stable operation id and can remain queued", async () => {
  const { events, enqueued, runtime } = makeRuntime();

  const result = await createStocktakeWorkflow(runtime).cancel({
    stocktakeId: "stocktake-1",
    afterEnqueue: () => events.push("afterEnqueue"),
  });

  assert.deepEqual(result, { status: "queued" });
  assert.deepEqual(enqueued[0], {
    operationId: "stocktake-cancel:stocktake-1",
    kind: "stocktake_cancel",
    payload: { sessionId: "stocktake-1" },
  });
  assert.deepEqual(events, [
    "enqueue:stocktake_cancel:stocktake-cancel:stocktake-1",
    "afterEnqueue",
    "refreshLocal",
    "replay:stocktake-cancel:stocktake-1",
    "get:stocktake-cancel:stocktake-1",
    "refreshLocal",
  ]);
});

test("stale stocktake apply conflict is translated after failed-operation recovery", async () => {
  const { events, runtime } = makeRuntime();
  runtime.getOperation = async (operationId) => {
    events.push(`get:${operationId}`);
    return row(operationId, {
      kind: "stocktake_apply",
      state: "failed",
      last_error: "stocktake snapshot is stale",
    });
  };

  await assert.rejects(
    () => createStocktakeWorkflow(runtime).apply("stocktake-1"),
    /Stock changed since this stocktake began/,
  );
  assert.deepEqual(events, [
    "enqueue:stocktake_apply:stocktake-apply:stocktake-1",
    "refreshLocal",
    "replay:stocktake-apply:stocktake-1",
    "get:stocktake-apply:stocktake-1",
    "refreshFailed:stocktake-apply:stocktake-1",
    "refreshLocal",
  ]);
});

test("successful stocktake apply reports correction count after durable local refresh", async () => {
  const { events, runtime } = makeRuntime();
  runtime.replayThrough = async (operationId) => {
    events.push(`replay:${operationId}`);
    return applyResult([{}, {}]);
  };

  const result = await createStocktakeWorkflow(runtime).apply("stocktake-1");

  assert.deepEqual(result, { status: "applied", correctionCount: 2 });
  assert.deepEqual(events, [
    "enqueue:stocktake_apply:stocktake-apply:stocktake-1",
    "refreshLocal",
    "replay:stocktake-apply:stocktake-1",
    "get:stocktake-apply:stocktake-1",
    "refreshLocal",
  ]);
});
