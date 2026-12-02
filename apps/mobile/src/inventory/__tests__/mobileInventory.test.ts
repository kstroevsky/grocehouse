import assert from "node:assert/strict";
import test from "node:test";
import type { PantryItem } from "../../api";
import type { OutboxRow } from "../../localDb";
import {
  createMobileInventoryActionsFromBindings,
  type MobileInventoryData,
  type MobileInventoryState,
} from "../mobileInventory";

function row(operationId: string, overrides: Partial<OutboxRow> = {}): OutboxRow {
  return {
    operation_id: operationId,
    kind: "consume",
    payload_json: "{}",
    payload_hash: `hash:${operationId}`,
    event_at: "2026-11-22T12:00:00.000Z",
    state: "pending",
    attempts: 0,
    last_error: null,
    next_retry_at: null,
    ...overrides,
  };
}

function pantryItem(): PantryItem {
  return {
    lotId: "lot-1",
    productId: "product-1",
    displayName: "Milk",
    remaining: 2,
    acquired: 3,
    unit: "piece",
  };
}

function state(events: string[]): MobileInventoryState {
  return {
    runBusy: async (work) => {
      events.push("busy");
      await work();
      return true;
    },
    replayQueuedOperations: async () => {
      events.push("replay");
      return { succeeded: 1, failed: 0 };
    },
    refreshLocal: async () => {
      events.push("refresh-local");
    },
    refreshUnresolved: async (queued) => {
      events.push(`refresh-unresolved:${queued.operation_id}:${queued.state}`);
    },
    refreshRemote: async () => {
      events.push("refresh-remote");
    },
    nextOperationId: (prefix) => `${prefix}-1`,
    currentUndoableMovement: () => null,
    clearCorrectionInput: () => undefined,
    clearExpiryInput: () => undefined,
    setMessage: (message) => events.push(`message:${message}`),
  };
}

test("mobile inventory mutation preserves durable replay and refresh ordering through the feature boundary", async () => {
  const events: string[] = [];
  const data: MobileInventoryData = {
    enqueueOperation: async (operation) => {
      events.push(`enqueue:${operation.kind}:${operation.operationId}`);
      return row(operation.operationId, { kind: operation.kind });
    },
    getOperation: async (operationId) => {
      events.push(`get:${operationId}`);
      return null;
    },
  };

  await createMobileInventoryActionsFromBindings(data, state(events))
    .applyStockAction(pantryItem(), "consume", 1);

  assert.deepEqual(events, [
    "busy",
    "enqueue:consume:consume-1",
    "refresh-local",
    "replay",
    "refresh-local",
    "get:consume-1",
    "message:Used Milk",
    "refresh-remote",
  ]);
});

test("mobile inventory mutation refreshes failed durable state and keeps the review message", async () => {
  const events: string[] = [];
  const failed = row("consume-1", { state: "failed", last_error: "conflict" });
  const data: MobileInventoryData = {
    enqueueOperation: async (operation) => row(operation.operationId, { kind: operation.kind }),
    getOperation: async () => failed,
  };

  await createMobileInventoryActionsFromBindings(data, state(events))
    .applyStockAction(pantryItem(), "consume", 1);

  assert.deepEqual(events, [
    "busy",
    "refresh-local",
    "replay",
    "refresh-local",
    "refresh-unresolved:consume-1:failed",
    "message:Milk change needs review",
  ]);
});
