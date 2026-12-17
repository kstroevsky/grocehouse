import assert from "node:assert/strict";
import test from "node:test";
import { eur } from "@groceries/domain";
import type { RecoveryPhoto, ReviewDraft } from "../../../api";
import type { OutboxRecord, ReplayDispatchResult } from "../../../offline/outbox";
import { createReceiptQueue, type ReceiptQueueRuntime } from "../receiptQueue";

function row(operationId: string, state: OutboxRecord["state"] = "pending"): OutboxRecord {
  return {
    operation_id: operationId,
    kind: "receipt_line_amount",
    payload_json: "{}",
    payload_hash: "hash",
    event_at: "2026-11-22T12:00:00.000Z",
    state,
    attempts: 0,
    last_error: null,
  };
}

function draft(id: string, reviewRevision = 1): ReviewDraft {
  return {
    id,
    storeName: "Test Market",
    purchasedAt: "2026-11-22T12:00:00.000Z",
    currency: "EUR",
    printedTotal: eur(0),
    parser: { provider: "test", version: "1" },
    status: "review",
    reviewRevision,
    productMatchRevision: 1,
    lines: [],
  };
}

function runtime(overrides: Partial<ReceiptQueueRuntime<OutboxRecord>> = {}) {
  const messages: string[] = [];
  const localRefreshes: string[] = [];
  const updatedDrafts: ReviewDraft[] = [];
  const replacedPhotos: Array<{ draftId: string; photos: RecoveryPhoto[] }> = [];
  const base: ReceiptQueueRuntime<OutboxRecord> = {
    enqueue: async ({ operationId }) => row(operationId),
    replayThrough: async () => null,
    getOperation: async (operationId) => row(operationId),
    refreshLocal: async () => { localRefreshes.push("refresh"); },
    activeDraftId: () => "draft-a",
    fetchDraft: async (draftId) => draft(draftId, 2),
    fetchRecoveryPhotos: async () => [],
    updateActiveDraft: (value) => updatedDrafts.push(value),
    replaceRecoveryPhotos: (draftId, photos) => replacedPhotos.push({ draftId, photos }),
    setMessage: (message) => messages.push(message),
    nextOperationId: (prefix) => `${prefix}:operation`,
    queuedChangeLabel: (kind) => kind,
    ...overrides,
  };
  return { base, messages, localRefreshes, updatedDrafts, replacedPhotos };
}

test("offline purchase-date edit refreshes the durable queue count immediately", async () => {
  const harness = runtime({ queuedChangeLabel: () => "purchase date edit" });

  const result = await createReceiptQueue(harness.base).queueReviewEdit("receipt_purchase_date", {
    draftId: "draft-a",
    purchasedAt: "2026-10-19T06:15:00.000Z",
    reviewRevision: 5,
  });

  assert.equal(result, null);
  assert.deepEqual(harness.messages, ["purchase date edit queued for retry"]);
  assert.deepEqual(harness.localRefreshes, ["refresh"]);
});

test("failed local refresh preserves the queued purchase-date result and retry message", async () => {
  const harness = runtime({
    queuedChangeLabel: () => "purchase date edit",
    refreshLocal: async () => { throw new Error("local display refresh unavailable"); },
  });

  const result = await createReceiptQueue(harness.base).queueReviewEdit("receipt_purchase_date", {
    draftId: "draft-a",
    purchasedAt: "2026-10-19T06:15:00.000Z",
    reviewRevision: 5,
  });

  assert.equal(result, null);
  assert.deepEqual(harness.messages, ["purchase date edit queued for retry"]);
});

test("review control telemetry is queued durably and starts replay without blocking the user action", async () => {
  const enqueued: Array<{ operationId: string; kind: string; payload: Record<string, unknown> }> = [];
  const replayed: string[] = [];
  const harness = runtime({
    enqueue: async (operation) => {
      enqueued.push(operation);
      return row(operation.operationId);
    },
    replayThrough: async (operationId) => {
      replayed.push(operationId);
      return new Promise<ReplayDispatchResult | null>(() => {});
    },
  });

  await createReceiptQueue(harness.base).recordReviewControlPress({
    draftId: "draft-a",
    action: "save_reviewed_amount",
  });

  assert.deepEqual(enqueued, [{
    operationId: "receipt-review-control:operation",
    kind: "receipt_review_control_press",
    payload: { draftId: "draft-a", action: "save_reviewed_amount" },
  }]);
  assert.deepEqual(replayed, ["receipt-review-control:operation"]);
});

test("receipt retry telemetry is queued once and replayed through its durable operation id", async () => {
  const enqueued: Array<{ operationId: string; kind: string; payload: Record<string, unknown> }> = [];
  const replayed: string[] = [];
  const harness = runtime({
    enqueue: async (operation) => {
      enqueued.push(operation);
      return row(operation.operationId);
    },
    replayThrough: async (operationId) => {
      replayed.push(operationId);
      return null;
    },
  });

  await createReceiptQueue(harness.base).recordRetryAction({
    action: "recovery_photo_detection",
    draftId: "draft-a",
    photoId: "photo-a",
  });

  assert.deepEqual(enqueued, [{
    operationId: "receipt-retry:operation",
    kind: "receipt_retry_action",
    payload: { action: "recovery_photo_detection", draftId: "draft-a", photoId: "photo-a" },
  }]);
  assert.deepEqual(replayed, ["receipt-retry:operation"]);
});

test("receipt retry telemetry failure does not block the user action", async () => {
  const harness = runtime({
    enqueue: async () => {
      throw new Error("telemetry storage unavailable");
    },
  });

  await createReceiptQueue(harness.base).recordRetryAction({
    action: "recovery_photo_detection",
    draftId: "draft-a",
    photoId: "photo-a",
  });
});

test("review edits return the replayed draft without recovery side effects", async () => {
  const nextDraft = draft("draft-a", 3);
  const harness = runtime({
    replayThrough: async () => ({
      kind: "receipt_line_amount",
      payload: { draftId: "draft-a", lineId: "line-a", paidMinor: 250, reviewRevision: 1 },
      result: nextDraft,
    } satisfies ReplayDispatchResult),
  });

  const result = await createReceiptQueue(harness.base).queueReviewEdit("receipt_line_amount", {
    draftId: "draft-a",
    lineId: "line-a",
    paidMinor: 250,
  });

  assert.strictEqual(result, nextDraft);
  assert.deepEqual(harness.updatedDrafts, []);
  assert.deepEqual(harness.messages, []);
});

test("failed review edits refresh the active draft and surface the durable recovery state", async () => {
  const refreshed = draft("draft-a", 4);
  const harness = runtime({
    getOperation: async (operationId) => row(operationId, "failed"),
    fetchDraft: async () => refreshed,
    queuedChangeLabel: () => "receipt amount edit",
  });

  const result = await createReceiptQueue(harness.base).queueReviewEdit("receipt_line_amount", {
    draftId: "draft-a",
  });

  assert.equal(result, null);
  assert.deepEqual(harness.updatedDrafts, [refreshed]);
  assert.deepEqual(harness.messages, ["receipt amount edit needs review"]);
});

test("queued product lookup keeps the active draft unchanged and reports retry", async () => {
  const harness = runtime({ queuedChangeLabel: () => "barcode product match" });

  const result = await createReceiptQueue(harness.base).queueProductLookup("receipt_barcode_lookup", {
    draftId: "draft-a",
    lineId: "line-a",
    barcode: "12345678",
    reviewRevision: 1,
    productMatchRevision: 1,
  });

  assert.equal(result, null);
  assert.deepEqual(harness.updatedDrafts, []);
  assert.deepEqual(harness.messages, ["barcode product match queued for retry"]);
});

test("stale queue results refresh the queue without changing or messaging another draft", async () => {
  const harness = runtime({
    activeDraftId: () => "draft-b",
    getOperation: async (operationId) => row(operationId, "failed"),
  });

  await createReceiptQueue(harness.base).queueReviewEdit("receipt_product_resolution", { draftId: "draft-a" });

  assert.deepEqual(harness.updatedDrafts, []);
  assert.deepEqual(harness.messages, []);
  assert.deepEqual(harness.localRefreshes, ["refresh"]);
});

test("failed recovery mutation refreshes both draft and recovery evidence while still active", async () => {
  const refreshed = draft("draft-a", 5);
  const photos = [{ clientPhotoId: "photo-a" }] as RecoveryPhoto[];
  const harness = runtime({
    getOperation: async (operationId) => row(operationId, "failed"),
    fetchDraft: async () => refreshed,
    fetchRecoveryPhotos: async () => photos,
    queuedChangeLabel: () => "recovery evidence assignment",
  });

  const applied = await createReceiptQueue(harness.base).queueRecoveryEvidenceMutation(
    "receipt_recovery_assignment",
    { draftId: "draft-a", photoId: "photo-a" },
  );

  assert.equal(applied, false);
  assert.deepEqual(harness.updatedDrafts, [refreshed]);
  assert.deepEqual(harness.replacedPhotos, [{ draftId: "draft-a", photos }]);
  assert.deepEqual(harness.messages, ["recovery evidence assignment needs review"]);
});

test("recovery refresh is discarded when the active draft changes while requests are in flight", async () => {
  let activeDraftId = "draft-a";
  const refreshed = draft("draft-a", 6);
  const harness = runtime({
    activeDraftId: () => activeDraftId,
    getOperation: async (operationId) => row(operationId, "failed"),
    fetchDraft: async () => {
      activeDraftId = "draft-b";
      return refreshed;
    },
    fetchRecoveryPhotos: async () => [] as RecoveryPhoto[],
  });

  const applied = await createReceiptQueue(harness.base).queueRecoveryEvidenceMutation(
    "receipt_recovery_rejection",
    { draftId: "draft-a", photoId: "photo-a" },
  );

  assert.equal(applied, false);
  assert.deepEqual(harness.updatedDrafts, []);
  assert.deepEqual(harness.replacedPhotos, []);
  assert.deepEqual(harness.messages, []);
});
