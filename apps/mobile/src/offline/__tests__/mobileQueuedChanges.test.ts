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
    next_retry_at: null,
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
    releaseReceiptSource: (uri) => {
      events.push(`release-receipt:${uri}`);
    },
    releaseRecoveryPhotoSource: (uri) => {
      events.push(`release-recovery:${uri}`);
    },
    synchronizeHouseholdState: async () => {
      events.push("synchronize");
      return { succeeded: 1, failed: 0 };
    },
    nextOperationId: (prefix) => `${prefix}:test`,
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
    enqueueOperation: async (operation) => row(operation.operationId, { kind: operation.kind }),
    discardFailedOperation: async () => undefined,
    receiptSourceOwned: async () => false,
  };

  await createMobileQueuedChangesActionsFromBindings(data, state(events)).retryQueuedChanges();

  assert.deepEqual(events, [
    "busy",
    "unresolved",
    "replay",
    "refresh-local",
    "refresh-remote",
    "unresolved",
    "message:Recovered 1 queued change",
  ]);
});

test("mobile queued changes discard refreshes authoritative pantry before removing a failed intent", async () => {
  const events: string[] = [];
  const failed = row("consume-1", { state: "failed", last_error: "conflict" });
  const data: MobileQueuedChangesData = {
    unresolvedRows: async () => [],
    enqueueOperation: async (operation) => row(operation.operationId, { kind: operation.kind }),
    discardFailedOperation: async (operationId) => {
      events.push(`discard:${operationId}`);
    },
    receiptSourceOwned: async () => false,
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

test("discard preserves receipt media while an active session still owns it", async () => {
  const events: string[] = [];
  const uri = "file:///receipt-sources/receipt-a.jpg";
  const failed = row("failed-receipt", {
    kind: "receipt_draft_create",
    state: "failed",
    last_error: "rejected",
    payload_json: JSON.stringify({ uri }),
  });
  const data: MobileQueuedChangesData = {
    unresolvedRows: async () => [],
    enqueueOperation: async (operation) => row(operation.operationId, { kind: operation.kind }),
    discardFailedOperation: async (operationId) => {
      events.push(`discard:${operationId}`);
    },
    receiptSourceOwned: async (candidate) => candidate === uri,
  };

  await createMobileQueuedChangesActionsFromBindings(data, state(events)).discardFailedQueuedChange(failed);

  assert.ok(events.includes("discard:failed-receipt"));
  assert.equal(events.some((event) => event.startsWith("release-receipt:")), false);
});

test("discard releases unowned receipt and recovery media only after the failed row is removed", async () => {
  const cases = [
    {
      kind: "receipt_draft_create",
      uri: "file:///receipt-sources/receipt-a.jpg",
      releaseEvent: "release-receipt:file:///receipt-sources/receipt-a.jpg",
    },
    {
      kind: "receipt_recovery_photo_upload",
      uri: "file:///receipt-recovery-media/photo-a.jpg",
      releaseEvent: "release-recovery:file:///receipt-recovery-media/photo-a.jpg",
    },
  ];

  for (const media of cases) {
    const events: string[] = [];
    const failed = row(`failed-${media.kind}`, {
      kind: media.kind,
      state: "failed",
      last_error: "rejected",
      payload_json: JSON.stringify({ uri: media.uri }),
    });
    const data: MobileQueuedChangesData = {
      unresolvedRows: async () => [],
      enqueueOperation: async (operation) => row(operation.operationId, { kind: operation.kind }),
      discardFailedOperation: async (operationId) => {
        events.push(`discard:${operationId}`);
      },
      receiptSourceOwned: async () => false,
    };

    await createMobileQueuedChangesActionsFromBindings(data, state(events)).discardFailedQueuedChange(failed);

    const discardIndex = events.indexOf(`discard:${failed.operation_id}`);
    const releaseIndex = events.indexOf(media.releaseEvent);
    assert.ok(discardIndex >= 0);
    assert.ok(releaseIndex > discardIndex);
  }
});

test("discarding manual recovery preserves the retained image for restored receipt analysis", async () => {
  const events: string[] = [];
  const failed = row("receipt-manual-recovery:session-1", {
    kind: "receipt_manual_intake_recover",
    state: "failed",
    payload_json: JSON.stringify({ uri: "file:///receipt-sources/receipt-a.jpg" }),
  });
  const data: MobileQueuedChangesData = {
    unresolvedRows: async () => [],
    enqueueOperation: async (operation) => row(operation.operationId, { kind: operation.kind }),
    discardFailedOperation: async (operationId) => { events.push(`discard:${operationId}`); },
    receiptSourceOwned: async () => false,
  };
  await createMobileQueuedChangesActionsFromBindings(data, state(events)).discardFailedQueuedChange(failed);
  assert.ok(events.includes(`discard:${failed.operation_id}`));
  assert.ok(events.includes("replay"));
  assert.equal(events.some((event) => event.startsWith("release-")), false);
});

test("mobile queued changes manual sync reports unresolved state after the shared household synchronizer", async () => {
  const events: string[] = [];
  const data: MobileQueuedChangesData = {
    unresolvedRows: async () => {
      events.push("unresolved");
      return [row("pending-1"), row("failed-1", { state: "failed", last_error: "conflict" })];
    },
    enqueueOperation: async (operation) => row(operation.operationId, { kind: operation.kind }),
    discardFailedOperation: async () => undefined,
    receiptSourceOwned: async () => false,
  };

  await createMobileQueuedChangesActionsFromBindings(data, state(events)).syncHouseholdNow();

  assert.deepEqual(events, [
    "busy",
    "synchronize",
    "unresolved",
    "message:Household refreshed · 1 failed change still needs review · 1 change still queued",
  ]);
});

test("manual queued-change retry records one receipt retry action per user press", async () => {
  const cases = [
    {
      name: "several receipt rows",
      rows: [
        row("receipt-1", { kind: "receipt_line_amount" }),
        row("receipt-2", { kind: "receipt_product_resolution" }),
      ],
      expected: 1,
    },
    {
      name: "non-receipt rows only",
      rows: [row("consume-1"), row("stocktake-1", { kind: "stocktake_create" })],
      expected: 0,
    },
    {
      name: "mixed queue",
      rows: [row("consume-1"), row("receipt-1", { kind: "receipt_draft_create" })],
      expected: 1,
    },
    {
      name: "telemetry row only",
      rows: [row("receipt-retry-1", { kind: "receipt_retry_action" })],
      expected: 0,
    },
  ];

  for (const scenario of cases) {
    let unresolvedReads = 0;
    const recorded: Array<{ kind: string; payload: unknown }> = [];
    const data: MobileQueuedChangesData = {
      unresolvedRows: async () => {
        unresolvedReads += 1;
        return unresolvedReads === 1 ? scenario.rows : [];
      },
      enqueueOperation: async (operation) => {
        recorded.push({ kind: operation.kind, payload: operation.payload });
        return row(operation.operationId, { kind: operation.kind });
      },
      discardFailedOperation: async () => undefined,
      receiptSourceOwned: async () => false,
    };

    await createMobileQueuedChangesActionsFromBindings(data, state([])).retryQueuedChanges();

    assert.equal(recorded.length, scenario.expected, scenario.name);
    if (scenario.expected === 1) {
      assert.deepEqual(recorded[0], { kind: "receipt_retry_action", payload: { action: "queued_changes" } }, scenario.name);
    }
  }
});

test("queued-change telemetry failure does not block the user's retry", async () => {
  const events: string[] = [];
  let unresolvedReads = 0;
  const data: MobileQueuedChangesData = {
    unresolvedRows: async () => {
      unresolvedReads += 1;
      return unresolvedReads === 1 ? [row("receipt-1", { kind: "receipt_line_amount" })] : [];
    },
    enqueueOperation: async () => {
      throw new Error("telemetry storage unavailable");
    },
    discardFailedOperation: async () => undefined,
    receiptSourceOwned: async () => false,
  };

  await createMobileQueuedChangesActionsFromBindings(data, state(events)).retryQueuedChanges();

  assert.ok(events.includes("replay"));
  assert.ok(events.includes("message:Recovered 1 queued change"));
});

test("retry distinguishes durable recovery, blocked changes, in-flight work and an offline refresh", async () => {
  const events: string[] = [];
  const data: MobileQueuedChangesData = {
    unresolvedRows: async () => [row("waiting"), row("in-flight", { state: "sending" }), row("blocked", { state: "failed" })],
    enqueueOperation: async operation => row(operation.operationId),
    discardFailedOperation: async () => undefined,
    receiptSourceOwned: async () => false,
  };
  const bindings = state(events);
  bindings.refreshRemote = async () => { throw new Error("offline"); };
  await createMobileQueuedChangesActionsFromBindings(data, bindings).retryQueuedChanges();
  assert.equal(events.at(-1), "message:Recovered 1 queued change · 1 failed change still needs review · 2 changes still queued · Household refresh incomplete. Sync again.");
});

test("sending alone cannot produce a fully synced message", async () => {
  const events: string[] = [];
  const data: MobileQueuedChangesData = {
    unresolvedRows: async () => [row("flight", { state: "sending" })],
    enqueueOperation: async operation => row(operation.operationId),
    discardFailedOperation: async () => undefined,
    receiptSourceOwned: async () => false,
  };
  await createMobileQueuedChangesActionsFromBindings(data, state(events)).syncHouseholdNow();
  assert.equal(events.at(-1), "message:Household refreshed · 1 change still queued");
});
