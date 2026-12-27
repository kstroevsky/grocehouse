import assert from "node:assert/strict";
import test from "node:test";
import type { MovementItem, PantryItem } from "../../api";
import type { OutboxRecord } from "../../offline/outbox";
import {
  createInventoryMutationWorkflow,
  type InventoryMutationWorkflowRuntime,
} from "../inventoryMutationWorkflow";

function row(operationId: string, overrides: Partial<OutboxRecord> = {}): OutboxRecord {
  return {
    operation_id: operationId,
    kind: "consume",
    payload_json: "{}",
    payload_hash: `hash:${operationId}`,
    event_at: "2026-11-22T12:00:00.000Z",
    state: "pending",
    attempts: 0,
    last_error: null,
    ...overrides,
  };
}

function pantryItem(overrides: Partial<PantryItem> = {}): PantryItem {
  return {
    lotId: "lot-1",
    productId: "product-1",
    displayName: "Milk",
    remaining: 2,
    acquired: 3,
    unit: "piece",
    ...overrides,
  };
}

function movement(overrides: Partial<MovementItem> = {}): MovementItem {
  return {
    id: "movement-1",
    kind: "consume",
    operationId: "consume-original",
    lotId: "lot-1",
    productId: "product-1",
    displayName: "Milk",
    quantity: 1,
    unit: "piece",
    occurredAt: "2026-11-22T12:00:00.000Z",
    ...overrides,
  };
}

function makeRuntime() {
  const events: string[] = [];
  const enqueued: Array<{ operationId: string; kind: string; payload: Record<string, unknown> }> = [];
  const ids = new Map<string, number>();
  const runtime: InventoryMutationWorkflowRuntime = {
    enqueue: async (operation) => {
      events.push(`enqueue:${operation.kind}:${operation.operationId}`);
      enqueued.push(operation);
      return row(operation.operationId, { kind: operation.kind });
    },
    replayQueuedOperations: async () => {
      events.push("replay");
      return { succeeded: 1, failed: 0 };
    },
    getOperation: async (operationId) => {
      events.push(`get:${operationId}`);
      return null;
    },
    refreshLocal: async () => {
      events.push("refreshLocal");
    },
    refreshUnresolved: async (remaining) => {
      events.push(`refreshUnresolved:${remaining.operation_id}`);
    },
    refreshRemote: async () => {
      events.push("refreshRemote");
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

test("stock action preserves optimistic preconditions and publishes success before remote refresh", async () => {
  const { events, enqueued, runtime } = makeRuntime();

  const result = await createInventoryMutationWorkflow(runtime).applyStockAction(
    pantryItem(),
    "consume",
    1,
    () => events.push("applied"),
  );

  assert.deepEqual(result, { status: "applied" });
  assert.deepEqual(enqueued, [{
    operationId: "consume-1",
    kind: "consume",
    payload: {
      lotId: "lot-1",
      kind: "consume",
      expectedRemaining: 2,
      quantity: 1,
      unit: "piece",
    },
  }]);
  assert.deepEqual(events, [
    "id:consume-1",
    "enqueue:consume:consume-1",
    "refreshLocal",
    "replay",
    "refreshLocal",
    "get:consume-1",
    "applied",
    "refreshRemote",
  ]);
});

test("stock movement reason and approximation are retained in the durable operation", async () => {
  const { enqueued, runtime } = makeRuntime();
  await createInventoryMutationWorkflow(runtime).applyStockAction(
    pantryItem(), "consume", 0.5, undefined, { reason: "cooking", approximate: true },
  );
  assert.deepEqual(enqueued[0]?.payload, {
    lotId: "lot-1", kind: "consume", expectedRemaining: 2, quantity: 0.5, unit: "piece",
    reason: "cooking", approximate: true,
  });
});

test("inventory mutation methods build the exact durable operation payloads", async () => {
  const { enqueued, runtime } = makeRuntime();
  const workflow = createInventoryMutationWorkflow(runtime);
  const item = pantryItem();

  await workflow.applyStockAction(item, "discard", 0.5);
  await workflow.applyStockCorrection(item, 1.5);
  await workflow.markLotOpened(item);
  await workflow.savePrintedExpiry(item, "2026-12-01");
  await workflow.assessLotFreshness(item, "use_soon");
  await workflow.undoMovement(movement());

  assert.deepEqual(enqueued, [
    {
      operationId: "discard-1",
      kind: "discard",
      payload: { lotId: "lot-1", kind: "discard", expectedRemaining: 2, quantity: 0.5, unit: "piece" },
    },
    {
      operationId: "correction-1",
      kind: "correction",
      payload: { lotId: "lot-1", expectedRemaining: 2, correctedRemaining: 1.5, unit: "piece" },
    },
    { operationId: "open-lot-1", kind: "open_lot", payload: { lotId: "lot-1" } },
    {
      operationId: "printed-expiry-1",
      kind: "printed_expiry",
      payload: { lotId: "lot-1", date: "2026-12-01", source: "manual_entry" },
    },
    {
      operationId: "freshness-1",
      kind: "freshness_assessment",
      payload: { lotId: "lot-1", assessment: "use_soon" },
    },
    { operationId: "undo-1", kind: "undo_movement", payload: { movementId: "movement-1" } },
  ]);
});

test("pending durable mutation reports queued and refreshes authoritative recovery state", async () => {
  const { events, runtime } = makeRuntime();
  runtime.getOperation = async (operationId) => {
    events.push(`get:${operationId}`);
    return row(operationId, { state: "pending" });
  };

  const result = await createInventoryMutationWorkflow(runtime).markLotOpened(
    pantryItem(),
    () => events.push("applied"),
  );

  assert.deepEqual(result, { status: "queued" });
  assert.deepEqual(events, [
    "id:open-lot-1",
    "enqueue:open_lot:open-lot-1",
    "refreshLocal",
    "replay",
    "refreshLocal",
    "get:open-lot-1",
    "refreshUnresolved:open-lot-1",
  ]);
});

test("failed durable mutation reports review and refreshes authoritative recovery state", async () => {
  const { events, runtime } = makeRuntime();
  runtime.getOperation = async (operationId) => {
    events.push(`get:${operationId}`);
    return row(operationId, { state: "failed", last_error: "conflict" });
  };

  const result = await createInventoryMutationWorkflow(runtime).applyStockCorrection(
    pantryItem(),
    1,
    () => events.push("applied"),
  );

  assert.deepEqual(result, { status: "needs_review" });
  assert.deepEqual(events.at(-1), "refreshUnresolved:correction-1");
  assert.equal(events.includes("applied"), false);
  assert.equal(events.includes("refreshRemote"), false);
});

test("remote refresh failure occurs after the applied callback", async () => {
  const { events, runtime } = makeRuntime();
  runtime.refreshRemote = async () => {
    events.push("refreshRemote");
    throw new Error("offline");
  };

  await assert.rejects(
    createInventoryMutationWorkflow(runtime).savePrintedExpiry(
      pantryItem(),
      "2026-12-01",
      () => events.push("applied"),
    ),
    /offline/,
  );

  assert.deepEqual(events.slice(-2), ["applied", "refreshRemote"]);
});

test("freshness notes are trimmed into the durable operation and blank notes omitted", async () => {
  const { enqueued, runtime } = makeRuntime();
  const workflow = createInventoryMutationWorkflow(runtime);
  await workflow.assessLotFreshness(pantryItem(), "use_soon", undefined, "  Opened package smells off  ");
  await workflow.assessLotFreshness(pantryItem(), "fresh", undefined, "  ");
  assert.deepEqual(enqueued.map((row) => row.payload), [
    { lotId: "lot-1", assessment: "use_soon", note: "Opened package smells off" },
    { lotId: "lot-1", assessment: "fresh" },
  ]);
});

test("whole-lot relocation queues its location and quantity preconditions for replay", async () => {
  const { enqueued, runtime } = makeRuntime();
  const outcome = await createInventoryMutationWorkflow(runtime).relocateLot(
    pantryItem({ location: "fridge" }), "freezer",
  );
  assert.deepEqual(outcome, { status: "applied" });
  assert.deepEqual(enqueued.map((entry) => ({ kind: entry.kind, payload: entry.payload })), [{
    kind: "relocate_lot",
    payload: { lotId: "lot-1", expectedRemaining: 2, expectedLocation: "fridge", location: "freezer" },
  }]);
});

test("printed label review binds the original untyped date and revision", async () => {
  const { enqueued, runtime } = makeRuntime();
  await createInventoryMutationWorkflow(runtime).savePrintedExpiry({
    ...pantryItem(), printedExpiry: { date: "2026-02-01", source: "manual_entry", observedAt: "2026-01-20T08:00Z" },
  }, "2026-02-02", undefined, "use_by");
  assert.deepEqual(enqueued[0], { operationId: "printed-label-1", kind: "printed_label", payload: {
    lotId: "lot-1", date: "2026-02-02", labelType: "use_by", expected: { date: "2026-02-01", revision: 0 },
  } });
});
