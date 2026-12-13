import assert from "node:assert/strict";
import test from "node:test";
import type { ReceiptLineCandidate } from "@groceries/domain";
import { eur } from "@groceries/domain";
import type { RecoveryPhoto, ReviewDraft } from "../../api";
import type { OutboxRow, ReceiptSessionRow } from "../../localDb";
import type { ReplayDispatchResult } from "../outbox";
import type { PendingRecoveryUpload } from "../../receipts/intake/receiptIntakeWorkflow";
import {
  createMobileOutboxReplayCoordinatorFromBindings,
  type MobileOutboxReplayBindings,
} from "../mobileOutboxReplay";

function line(): ReceiptLineCandidate {
  return {
    id: "line-1",
    sequence: 1,
    rawText: "Milk",
    role: "stock",
    paidAmount: eur(199),
  };
}

function draft(): ReviewDraft {
  return {
    id: "draft-1",
    storeName: "Test Market",
    purchasedAt: "2026-11-22T12:00:00.000Z",
    currency: "EUR",
    printedTotal: eur(199),
    parser: { provider: "test", version: "1" },
    lines: [line()],
    status: "review",
    reviewRevision: 1,
    productMatchRevision: 1,
  };
}

function session(): ReceiptSessionRow {
  return {
    id: "session-1",
    source_uri: "file:///receipt.jpg",
    source_name: "receipt.jpg",
    fixture_id: null,
    server_draft_id: "draft-1",
    status: "review",
    confirm_operation_id: "confirm:draft-1",
    updated_at: "2026-11-22T12:00:00.000Z",
  };
}

function row(): OutboxRow {
  return {
    operation_id: "draft:create:1",
    kind: "receipt_draft_create",
    payload_json: "{}",
    payload_hash: "hash",
    event_at: "2026-11-22T12:00:00.000Z",
    state: "pending",
    attempts: 0,
    last_error: null,
    next_retry_at: null,
  };
}

test("mobile replay bridge applies a receipt draft before clearing its durable operation", async () => {
  const queued = row();
  const reviewed = draft();
  const activeSession = session();
  const events: string[] = [];
  const draftWrites: ReviewDraft[] = [];
  const sessionWrites: ReceiptSessionRow[] = [];
  let recoveryPhotos: RecoveryPhoto[] = [];
  let recoveryUpload: PendingRecoveryUpload | null = null;
  const dispatched: ReplayDispatchResult = {
    kind: "receipt_draft_create",
    payload: {
      sessionId: activeSession.id,
      uri: activeSession.source_uri,
      originalName: activeSession.source_name,
    },
    result: reviewed,
  };

  const bindings: MobileOutboxReplayBindings = {
    application: {
      markReceiptForReview: async ({ sessionId, serverDraftId }) => {
        events.push(`mark-review:${sessionId}:${serverDraftId}`);
      },
      receiptSession: async () => activeSession,
      activeReceiptSession: async () => activeSession,
      isActiveReceiptSession: () => true,
      replacePantryCache: async () => undefined,
      renewReceiptConfirmationOperation: async () => undefined,
      completeReceiptSession: async () => null,
      releaseReceiptSource: () => undefined,
      isActiveReceiptDraft: () => true,
      replaceCachedStocktake: async () => undefined,
      activeDraftId: () => reviewed.id,
      persistReceiptReviewDraft: async (draft) => {
        assert.deepEqual(draft, reviewed);
        events.push(`persist:${draft.id}`);
      },
      setActiveDraft: (next) => {
        if (next) draftWrites.push(next);
        events.push(`active-draft:${next?.id ?? "none"}`);
      },
      setActiveSession: (next) => {
        if (next) sessionWrites.push(next);
        events.push(`active-session:${next?.id ?? "none"}`);
      },
      updateActiveDraft: () => undefined,
      updateRecoveryPhotos: (update) => {
        recoveryPhotos = update(recoveryPhotos);
      },
      updateRecoveryUpload: (update) => {
        recoveryUpload = update(recoveryUpload);
      },
      setMessage: () => undefined,
      setScreen: () => undefined,
    },
    replay: {
      pendingRows: async () => [queued],
      claim: async (operationId) => {
        events.push(`claim:${operationId}`);
        return true;
      },
      dispatch: async (next) => {
        events.push(`dispatch:${next.operation_id}`);
        return dispatched;
      },
      clear: async (operationId) => {
        events.push(`clear:${operationId}`);
      },
      markFailed: async () => undefined,
      markPending: async () => undefined,
      releaseRecoveryPhotoSource: () => undefined,
    },
  };

  const result = await createMobileOutboxReplayCoordinatorFromBindings(bindings)
    .replayThroughOperation(queued.operation_id);

  assert.equal(result, dispatched);
  assert.deepEqual(draftWrites, [reviewed]);
  assert.deepEqual(sessionWrites, [activeSession]);
  assert.deepEqual(events, [
    "claim:draft:create:1",
    "dispatch:draft:create:1",
    "mark-review:session-1:draft-1",
    "persist:draft-1",
    "active-draft:draft-1",
    "active-session:session-1",
    "clear:draft:create:1",
  ]);
  assert.deepEqual(recoveryPhotos, []);
  assert.equal(recoveryUpload, null);
});
