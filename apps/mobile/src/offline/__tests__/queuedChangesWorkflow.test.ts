import assert from "node:assert/strict";
import test from "node:test";
import type { OutboxRecord } from "../outbox";
import {
  createQueuedChangesWorkflow,
  queuedChangeLabel,
  type QueuedChangesWorkflowRuntime,
} from "../queuedChangesWorkflow";

function row(
  operationId: string,
  state: OutboxRecord["state"] = "pending",
  kind = "consume",
): OutboxRecord {
  return {
    operation_id: operationId,
    kind,
    payload_json: "{}",
    payload_hash: `hash:${operationId}`,
    event_at: "2026-11-22T12:00:00.000Z",
    state,
    attempts: 0,
    last_error: state === "failed" ? "conflict" : null,
  };
}

function makeRuntime() {
  const events: string[] = [];
  let unresolved: OutboxRecord[] = [];
  const runtime: QueuedChangesWorkflowRuntime = {
    replayQueuedOperations: async mode => {
      events.push(mode === "retry" ? "retry-now" : "replay");
      return { succeeded: 2, failed: 0 };
    },
    refreshLocal: async () => {
      events.push("refreshLocal");
    },
    unresolvedRows: async () => {
      events.push("unresolved");
      return unresolved;
    },
    refreshRemote: async () => {
      events.push("refreshRemote");
    },
    refreshHouseholdPantry: async () => {
      events.push("refreshHouseholdPantry");
    },
    discardFailedOperation: async (operationId) => {
      events.push(`discard:${operationId}`);
    },
    cleanupDiscardedOperation: async (queued) => {
      events.push(`cleanup:${queued.operation_id}`);
    },
    synchronizeHouseholdState: async () => {
      events.push("synchronize");
      return { succeeded: 0, failed: 0 };
    },
  };
  return {
    events,
    runtime,
    setUnresolved(rows: OutboxRecord[]) {
      unresolved = rows;
    },
  };
}

test("queued change labels preserve user-facing operation names", () => {
  assert.equal(queuedChangeLabel("receipt_draft_create"), "receipt analysis");
  assert.equal(queuedChangeLabel("confirm_purchase"), "receipt confirmation");
  assert.equal(queuedChangeLabel("stocktake_apply"), "stocktake apply");
  assert.equal(queuedChangeLabel("freshness_assessment"), "freshness assessment");
  assert.equal(queuedChangeLabel("custom_operation"), "custom operation");
});

test("retry replays first, refreshes local state, counts durable failures and tolerates remote refresh failure", async () => {
  const { events, runtime, setUnresolved } = makeRuntime();
  setUnresolved([row("failed-1", "failed"), row("pending-1", "pending")]);
  runtime.refreshRemote = async () => {
    events.push("refreshRemote");
    throw new Error("offline");
  };

  const result = await createQueuedChangesWorkflow(runtime).retryQueuedChanges();

  assert.deepEqual(result, { recovered: 2, failed: 1, pending: 1, refreshed: false });
  assert.deepEqual(events, ["retry-now", "refreshLocal", "refreshRemote", "unresolved"]);
});

test("receipt confirmation failures remain protected from generic discard", async () => {
  const { events, runtime } = makeRuntime();

  const result = await createQueuedChangesWorkflow(runtime).discardFailedQueuedChange(
    row("confirm-1", "failed", "confirm_purchase"),
  );

  assert.deepEqual(result, { status: "protected" });
  assert.deepEqual(events, []);
});

test("discard refreshes authoritative pantry before removal and can recover following queued work", async () => {
  const { events, runtime } = makeRuntime();
  runtime.refreshRemote = async () => {
    events.push("refreshRemote");
    throw new Error("offline");
  };

  const result = await createQueuedChangesWorkflow(runtime).discardFailedQueuedChange(
    row("consume-1", "failed", "consume"),
  );

  assert.deepEqual(result, { status: "discarded", recovered: 2, failed: 0, pending: 0, refreshed: false });
  assert.deepEqual(events, [
    "refreshHouseholdPantry",
    "discard:consume-1",
    "cleanup:consume-1",
    "replay",
    "refreshLocal",
    "refreshRemote",
    "unresolved",
  ]);
});

test("manual sync reports durable failed and pending counts after synchronization", async () => {
  const { events, runtime, setUnresolved } = makeRuntime();
  setUnresolved([
    row("failed-1", "failed"),
    row("failed-2", "failed"),
    row("pending-1", "pending"),
  ]);

  const result = await createQueuedChangesWorkflow(runtime).syncHouseholdNow();

  assert.deepEqual(result, { failed: 2, pending: 1 });
  assert.deepEqual(events, ["synchronize", "unresolved"]);
});

test("failed or superseded pantry refresh prevents discard and all follow-up work", async () => {
  const { events, runtime } = makeRuntime();
  runtime.refreshHouseholdPantry = async mode => {
    assert.equal(mode, "current");
    events.push("refresh");
    throw new Error("superseded");
  };
  await assert.rejects(createQueuedChangesWorkflow(runtime).discardFailedQueuedChange(row("discard", "failed")), /superseded/);
  assert.deepEqual(events, ["refresh"]);
});
