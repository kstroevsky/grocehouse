import assert from "node:assert/strict";
import test from "node:test";
import type { OutboxRecord } from "../outbox";
import { createQueuedChangesActions, type QueuedChangesActionsRuntime } from "../queuedChangesActions";

function row(kind = "consume"): OutboxRecord {
  return {
    operation_id: "operation-1",
    kind,
    payload_json: "{}",
    payload_hash: "hash:operation-1",
    event_at: "2026-11-22T12:00:00.000Z",
    state: "failed",
    attempts: 1,
    last_error: "conflict",
  };
}

function runtime(overrides: Partial<QueuedChangesActionsRuntime> = {}) {
  const calls: string[] = [];
  const base: QueuedChangesActionsRuntime = {
    runBusy: async (work) => {
      calls.push("busy");
      await work();
      return true;
    },
    workflow: {
      retryQueuedChanges: async () => {
        calls.push("retry");
        return { recovered: 1, failed: 0, pending: 0, refreshed: true };
      },
      discardFailedQueuedChange: async () => {
        calls.push("discard");
        return { status: "discarded", recovered: 0, failed: 0, pending: 0, refreshed: true };
      },
      syncHouseholdNow: async () => {
        calls.push("sync");
        return { failed: 0, pending: 0 };
      },
    },
    setMessage: (message) => calls.push(`message:${message}`),
  };
  return {
    calls,
    runtime: { ...base, ...overrides },
  };
}

test("retry preserves recovered and failed queued-change messages", async () => {
  const recovered = runtime();
  await createQueuedChangesActions(recovered.runtime).retryQueuedChanges();
  assert.deepEqual(recovered.calls, ["busy", "retry", "message:Recovered 1 queued change"]);

  const failed = runtime();
  failed.runtime.workflow = {
    ...failed.runtime.workflow,
    retryQueuedChanges: async () => ({ recovered: 2, failed: 3, pending: 0, refreshed: true }),
  };
  await createQueuedChangesActions(failed.runtime).retryQueuedChanges();
  assert.deepEqual(failed.calls, ["busy", "message:Recovered 2 queued changes · 3 failed changes still need review"]);
});

test("discard preserves protected failures and recovery wording", async () => {
  const protectedFailure = runtime();
  protectedFailure.runtime.workflow = {
    ...protectedFailure.runtime.workflow,
    discardFailedQueuedChange: async () => ({ status: "protected" }),
  };
  await createQueuedChangesActions(protectedFailure.runtime).discardFailedQueuedChange(row("confirm_purchase"));
  assert.deepEqual(protectedFailure.calls, ["busy"]);

  const discarded = runtime();
  await createQueuedChangesActions(discarded.runtime).discardFailedQueuedChange(row("consume"));
  assert.deepEqual(discarded.calls, ["busy", "discard", "message:Discarded failed stock use"]);

  const manualRecovery = runtime();
  await createQueuedChangesActions(manualRecovery.runtime).discardFailedQueuedChange(row("receipt_manual_intake_recover"));
  assert.deepEqual(manualRecovery.calls, ["busy", "discard", "message:Discarded failed manual receipt recovery · restored receipt analysis"]);

  const recovered = runtime();
  recovered.runtime.workflow = {
    ...recovered.runtime.workflow,
    discardFailedQueuedChange: async () => ({ status: "discarded", recovered: 2, failed: 0, pending: 0, refreshed: true }),
  };
  await createQueuedChangesActions(recovered.runtime).discardFailedQueuedChange(row("freshness_assessment"));
  assert.deepEqual(recovered.calls, [
    "busy",
    "message:Discarded failed freshness assessment · recovered 2 queued changes",
  ]);
});

test("manual sync preserves failed, pending, and fully-synced messages", async () => {
  const failed = runtime();
  failed.runtime.workflow = {
    ...failed.runtime.workflow,
    syncHouseholdNow: async () => ({ failed: 1, pending: 4 }),
  };
  await createQueuedChangesActions(failed.runtime).syncHouseholdNow();
  assert.deepEqual(failed.calls, ["busy", "message:Household refreshed · 1 failed change still needs review · 4 changes still queued"]);

  const pending = runtime();
  pending.runtime.workflow = {
    ...pending.runtime.workflow,
    syncHouseholdNow: async () => ({ failed: 0, pending: 2 }),
  };
  await createQueuedChangesActions(pending.runtime).syncHouseholdNow();
  assert.deepEqual(pending.calls, ["busy", "message:Household refreshed · 2 changes still queued"]);

  const synced = runtime();
  await createQueuedChangesActions(synced.runtime).syncHouseholdNow();
  assert.deepEqual(synced.calls, ["busy", "sync", "message:Household data synced"]);
});
