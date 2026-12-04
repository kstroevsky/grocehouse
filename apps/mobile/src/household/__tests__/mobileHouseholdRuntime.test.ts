import assert from "node:assert/strict";
import test from "node:test";
import type { OutboxRow } from "../../localDb";
import {
  createMobileHouseholdRuntimeFromBindings,
  type MobileHouseholdReplay,
} from "../mobileHouseholdRuntime";
import { serializeHouseholdStateRefresh } from "../householdSyncWorkflow";

function failedRow(): OutboxRow {
  return {
    operation_id: "consume-1",
    kind: "consume",
    payload_json: "{}",
    payload_hash: "hash:consume-1",
    event_at: "2026-11-22T12:00:00.000Z",
    state: "failed",
    attempts: 1,
    last_error: "conflict",
    next_retry_at: null,
  };
}

test("mobile household runtime gives synchronization the same replay owner used by direct replay", async () => {
  const events: string[] = [];
  const replay: MobileHouseholdReplay = {
    replayQueuedOperations: async () => {
      events.push("replay");
      return { succeeded: 2, failed: 0 };
    },
    replayThroughOperation: async (operationId) => {
      events.push(`replay-through:${operationId}`);
      return null;
    },
  };
  let synchronizationReplay: MobileHouseholdReplay["replayQueuedOperations"] | null = null;

  const runtime = createMobileHouseholdRuntimeFromBindings({
    refreshTail: { current: Promise.resolve() },
    replay,
    createSync: (replayQueuedOperations) => {
      synchronizationReplay = replayQueuedOperations;
      return {
        refreshLocal: async () => {
          events.push("refresh-local");
        },
        refreshHouseholdPantry: async () => {
          events.push("refresh-pantry");
        },
        refreshRemote: async () => {
          events.push("refresh-remote");
        },
        synchronize: async () => {
          events.push("synchronize");
          return replayQueuedOperations();
        },
        refreshAfterFailedOperation: async (row) => {
          events.push(`refresh-failed:${row?.operation_id ?? "none"}`);
        },
      };
    },
  });

  assert.equal(synchronizationReplay, replay.replayQueuedOperations);
  assert.deepEqual(await runtime.synchronizeHouseholdState(), { succeeded: 2, failed: 0 });
  assert.equal(await runtime.replayThroughOperation("receipt-1"), null);
  assert.deepEqual(events, [
    "synchronize",
    "replay",
    "replay-through:receipt-1",
  ]);
});

test("mobile household runtime delegates refresh and failed-operation recovery to the sync owner", async () => {
  const events: string[] = [];
  const runtime = createMobileHouseholdRuntimeFromBindings({
    refreshTail: { current: Promise.resolve() },
    replay: {
      replayQueuedOperations: async () => ({ succeeded: 0, failed: 0 }),
      replayThroughOperation: async () => null,
    },
    createSync: () => ({
      refreshLocal: async () => {
        events.push("refresh-local");
      },
      refreshHouseholdPantry: async () => {
        events.push("refresh-pantry");
      },
      refreshRemote: async () => {
        events.push("refresh-remote");
      },
      synchronize: async () => ({ succeeded: 0, failed: 0 }),
      refreshAfterFailedOperation: async (row) => {
        events.push(`refresh-failed:${row?.operation_id ?? "none"}`);
      },
    }),
  });

  await runtime.refreshLocal();
  await runtime.refreshHouseholdPantry();
  await runtime.refreshRemote();
  await runtime.refreshAfterFailedOperation(failedRow());

  assert.deepEqual(events, [
    "refresh-local",
    "refresh-pantry",
    "refresh-remote",
    "refresh-failed:consume-1",
  ]);
});

test("mobile household runtime does not hold replay network work behind the local-state tail", async () => {
  const events: string[] = [];
  const refreshTail = { current: Promise.resolve() };
  let releaseRefresh!: () => void;
  let markRefreshStarted!: () => void;
  const refreshReleased = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  const refreshStarted = new Promise<void>((resolve) => {
    markRefreshStarted = resolve;
  });

  const runtime = createMobileHouseholdRuntimeFromBindings({
    refreshTail,
    replay: {
      replayQueuedOperations: async () => {
        events.push("replay-all");
        return { succeeded: 1, failed: 0 };
      },
      replayThroughOperation: async (operationId) => {
        events.push(`replay-through:${operationId}`);
        return null;
      },
    },
    createSync: () => ({
      refreshLocal: async () => undefined,
      refreshHouseholdPantry: async () => undefined,
      refreshRemote: () => serializeHouseholdStateRefresh(refreshTail, async () => {
        events.push("refresh-start");
        markRefreshStarted();
        await refreshReleased;
        events.push("refresh-end");
      }),
      synchronize: async () => ({ succeeded: 0, failed: 0 }),
      refreshAfterFailedOperation: async () => undefined,
    }),
  });

  const refresh = runtime.refreshRemote();
  await refreshStarted;
  const replay = runtime.replayThroughOperation("consume-1");
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(events, ["refresh-start", "replay-through:consume-1"]);
  } finally {
    releaseRefresh();
    await Promise.all([refresh, replay]);
  }
  assert.deepEqual(events, ["refresh-start", "replay-through:consume-1", "refresh-end"]);
});
