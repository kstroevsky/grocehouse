import assert from "node:assert/strict";
import test from "node:test";
import type { OutboxRow } from "../../localDb";
import {
  createMobileQueuedChangesActionsFromBindings,
  type MobileQueuedChangesData,
  type MobileQueuedChangesState,
} from "../mobileQueuedChanges";

function row(
  operationId: string,
  overrides: Partial<OutboxRow> = {},
): OutboxRow {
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

function state(events: string[]): MobileQueuedChangesState {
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
    refreshRemote: async () => {
      events.push("refresh-remote");
    },
    refreshHouseholdPantry: async () => {
      events.push("refresh-pantry");
    },
    synchronizeHouseholdState: async () => {
      events.push("synchronize");
      return { succeeded: 1, failed: 0 };
    },
    setMessage: (message) => events.push(`message:${message}`),
  };
}

test("mobile queued changes retry preserves replay and refresh ordering through the feature boundary", async () => {
  const events: string[] = [];
  const data: MobileQueuedChangesData = {
    unresolvedRows: async () => {
      events.push("unresolved");
      return [];
    },
    discardFailedOperation: async () => undefined,
  };

  await createMobileQueuedChangesActionsFromBindings(data, state(events)).retryQueuedChanges();

  assert.deepEqual(events, [
    "busy",
    "replay",
    "refresh-local",
    "unresolved",
    "refresh-remote",
    "message:Recovered 1 queued change",
  ]);
});

test("mobile queued changes discard refreshes authoritative pantry before removing a failed intent", async () => {
  const events: string[] = [];
  const failed = row("consume-1", { state: "failed", last_error: "conflict" });
  const data: MobileQueuedChangesData = {
    unresolvedRows: async () => [],
    discardFailedOperation: async (operationId) => {
      events.push(`discard:${operationId}`);
    },
  };

  await createMobileQueuedChangesActionsFromBindings(data, state(events)).discardFailedQueuedChange(failed);

  assert.deepEqual(events, [
    "busy",
    "refresh-pantry",
    "discard:consume-1",
    "replay",
    "refresh-local",
    "refresh-remote",
    "message:Discarded failed stock use · recovered 1 queued change",
  ]);
});

test("mobile queued changes manual sync reports unresolved state after the shared household synchronizer", async () => {
  const events: string[] = [];
  const data: MobileQueuedChangesData = {
    unresolvedRows: async () => {
      events.push("unresolved");
      return [row("pending-1"), row("failed-1", { state: "failed", last_error: "conflict" })];
    },
    discardFailedOperation: async () => undefined,
  };

  await createMobileQueuedChangesActionsFromBindings(data, state(events)).syncHouseholdNow();

  assert.deepEqual(events, [
    "busy",
    "synchronize",
    "unresolved",
    "message:Household refreshed · 1 failed change still need review",
  ]);
});
