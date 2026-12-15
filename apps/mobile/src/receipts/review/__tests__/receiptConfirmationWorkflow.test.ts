import assert from "node:assert/strict";
import test from "node:test";
import { eur, type ReceiptLineCandidate } from "@groceries/domain";
import type { ConfirmDraftResult, PantryItem, ReviewDraft } from "../../../api";
import { ApiRequestError, ApiRequestTimeoutError } from "../../../api/request";
import type { OutboxRecord, ReplayDispatchResult } from "../../../offline/outbox";
import {
  createReceiptConfirmationWorkflow,
  type ReceiptConfirmationSession,
  type ReceiptConfirmationWorkflowRuntime,
} from "../receiptConfirmationWorkflow";

function receiptLine(args: {
  id: string;
  paidMinor: number;
  ready?: boolean;
  confirmed?: boolean;
}): ReceiptLineCandidate {
  return {
    id: args.id,
    sequence: 1,
    rawText: args.id.toUpperCase(),
    role: "stock",
    paidAmount: eur(args.paidMinor),
    ...(args.ready
      ? {
          acquisitionQuantity: { value: 1, unit: "piece" as const },
          priceBasis: { kind: "line" as const, paid: eur(args.paidMinor) },
          productId: `product-${args.id}`,
        }
      : {}),
    ...(args.confirmed ? { confirmationState: "confirmed" as const } : {}),
  };
}

function reviewDraft(
  lines: ReceiptLineCandidate[] = [receiptLine({ id: "ready", paidMinor: 199, ready: true })],
  id = "draft-a",
): ReviewDraft {
  return {
    id,
    storeName: "Test Market",
    purchasedAt: "2026-11-22T12:00:00.000Z",
    currency: "EUR",
    printedTotal: eur(lines.reduce((sum, line) => sum + line.paidAmount.minor, 0)),
    parser: { provider: "test", version: "1" },
    lines,
    status: "review",
    reviewRevision: 4,
    productMatchRevision: 7,
  };
}

function session(overrides: Partial<ReceiptConfirmationSession> = {}): ReceiptConfirmationSession {
  return {
    id: "session-a",
    server_draft_id: "draft-a",
    confirm_operation_id: "confirm:draft-a",
    ...overrides,
  };
}

function outboxRow(operationId = "confirm:draft-a", state: OutboxRecord["state"] = "pending"): OutboxRecord {
  return {
    operation_id: operationId,
    kind: "confirm_purchase",
    payload_json: "{}",
    payload_hash: "hash",
    event_at: "2026-11-22T12:00:00.000Z",
    state,
    attempts: 0,
    last_error: state === "failed" ? "conflict" : null,
  };
}

function pantryItem(): PantryItem {
  return {
    lotId: "lot-a",
    productId: "product-ready",
    displayName: "Ready item",
    remaining: 1,
    acquired: 1,
    unit: "piece",
  };
}

function confirmationResult(args: {
  fullyConfirmed: boolean;
  confirmedLineIds?: string[];
  remainingLineCount?: number;
}): ConfirmDraftResult {
  return {
    confirmation: {
      purchaseId: "purchase-a",
      receiptDraftId: "draft-a",
      lotCount: 1,
      movementCount: 1,
      priceCount: 1,
      fullyConfirmed: args.fullyConfirmed,
      confirmedLineIds: args.confirmedLineIds,
      remainingLineCount: args.remainingLineCount,
    },
    pantry: [pantryItem()],
  };
}

function confirmReplay(result: ConfirmDraftResult): ReplayDispatchResult {
  return {
    kind: "confirm_purchase",
    payload: {
      sessionId: "session-a",
      draftId: "draft-a",
      reviewRevision: 4,
      productMatchRevision: 7,
      lineIds: result.confirmation.confirmedLineIds ?? ["ready"],
    },
    result,
  };
}

function harness() {
  let currentSession = session();
  let currentDraft = reviewDraft();
  let currentSessionActive = true;
  let currentDraftActive = true;
  let storedSession: ReceiptConfirmationSession | null = currentSession;
  let activeStoredSession: ReceiptConfirmationSession | null = currentSession;
  let replayResult: ReplayDispatchResult | null = null;
  let operationReads: Array<OutboxRecord | null> = [null, null];
  let draftFetch: (draftId: string) => Promise<ReviewDraft> = async () => currentDraft;
  let savedDraft: ReviewDraft | null = null;
  let savedDraftReads = 0;
  let cachedReview = false;

  const enqueued: Array<{
    operationId: string;
    kind: "confirm_purchase";
    payload: Record<string, unknown>;
  }> = [];
  const messages: string[] = [];
  const screens: string[] = [];
  const activeSessions: ReceiptConfirmationSession[] = [];
  const activeDrafts: ReviewDraft[] = [];
  const updatedDrafts: ReviewDraft[] = [];
  const pantry: PantryItem[][] = [];
  const events: string[] = [];

  const runtime: ReceiptConfirmationWorkflowRuntime<ReceiptConfirmationSession, OutboxRecord> = {
    currentSession: () => currentSession,
    currentDraft: () => currentDraft,
    isCurrentSession: (sessionId) => currentSessionActive && currentSession.id === sessionId,
    isCurrentDraft: (sessionId, draftId) => (
      currentDraftActive && currentSession.id === sessionId && currentDraft.id === draftId
    ),
    activeReceiptSession: async () => activeStoredSession,
    receiptSession: async () => storedSession,
    fetchDraft: async (draftId) => draftFetch(draftId),
    readSavedDraft: async () => {
      savedDraftReads += 1;
      return savedDraft;
    },
    setCachedReview: (cached) => { cachedReview = cached; },
    isCachedReview: () => cachedReview,
    enqueueOperation: async (operation) => {
      enqueued.push(operation);
      events.push(`enqueue:${operation.operationId}`);
      return outboxRow(operation.operationId);
    },
    replayThrough: async (operationId) => {
      events.push(`replay:${operationId}`);
      return replayResult;
    },
    getOperation: async (operationId) => {
      events.push(`get:${operationId}`);
      return operationReads.shift() ?? null;
    },
    recoverFailedConfirmation: async (sessionId) => {
      events.push(`recover:${sessionId}`);
      return "confirm:replacement";
    },
    refreshLocal: async () => {
      events.push("refreshLocal");
    },
    refreshRemote: async () => {
      events.push("refreshRemote");
    },
    setActiveSession: (next) => {
      currentSession = next;
      activeSessions.push(next);
    },
    setActiveDraft: (next) => {
      currentDraft = next;
      activeDrafts.push(next);
    },
    updateActiveDraft: (next) => {
      currentDraft = next;
      updatedDrafts.push(next);
    },
    setPantry: (next) => pantry.push(next),
    setMessage: (message) => messages.push(message),
    setScreen: (screen) => screens.push(screen),
  };

  return {
    runtime,
    enqueued,
    messages,
    screens,
    activeSessions,
    activeDrafts,
    updatedDrafts,
    pantry,
    events,
    setCurrentSession: (next: ReceiptConfirmationSession) => { currentSession = next; },
    setCurrentDraft: (next: ReviewDraft) => { currentDraft = next; },
    setCurrentSessionActive: (active: boolean) => { currentSessionActive = active; },
    setCurrentDraftActive: (active: boolean) => { currentDraftActive = active; },
    setStoredSession: (next: ReceiptConfirmationSession | null) => { storedSession = next; },
    setActiveStoredSession: (next: ReceiptConfirmationSession | null) => { activeStoredSession = next; },
    setReplayResult: (next: ReplayDispatchResult | null) => { replayResult = next; },
    setOperationReads: (next: Array<OutboxRecord | null>) => { operationReads = [...next]; },
    setDraftFetch: (next: (draftId: string) => Promise<ReviewDraft>) => { draftFetch = next; },
    setSavedDraft: (next: ReviewDraft | null) => { savedDraft = next; },
    isCachedReview: () => cachedReview,
    savedDraftReads: () => savedDraftReads,
  };
}

test("confirmation queues only pending lines whose receipt evidence is ready", async () => {
  const h = harness();
  h.setCurrentDraft(reviewDraft([
    receiptLine({ id: "ready", paidMinor: 199, ready: true }),
    receiptLine({ id: "unresolved", paidMinor: 99 }),
    receiptLine({ id: "confirmed", paidMinor: 50, ready: true, confirmed: true }),
  ]));

  await createReceiptConfirmationWorkflow(h.runtime).confirmPurchase();

  assert.equal(h.enqueued.length, 1);
  assert.deepEqual(h.enqueued[0], {
    operationId: "confirm:draft-a",
    kind: "confirm_purchase",
    payload: {
      sessionId: "session-a",
      draftId: "draft-a",
      reviewRevision: 4,
      productMatchRevision: 7,
      lineIds: ["ready"],
    },
  });
});

test("a failed durable confirmation must be recovered before it can be enqueued again", async () => {
  const h = harness();
  h.setOperationReads([outboxRow("confirm:draft-a", "failed")]);

  await assert.rejects(
    createReceiptConfirmationWorkflow(h.runtime).confirmPurchase(),
    /needs recovery before it can be tried again/,
  );

  assert.deepEqual(h.enqueued, []);
  assert.deepEqual(h.events, ["get:confirm:draft-a"]);
});

test("a confirmation blocked behind earlier household work remains queued with an active-draft message", async () => {
  const h = harness();
  h.setOperationReads([null, outboxRow()]);

  await createReceiptConfirmationWorkflow(h.runtime).confirmPurchase();

  assert.deepEqual(h.messages, ["Receipt confirmation is queued behind earlier household changes."]);
  assert.deepEqual(h.events, [
    "get:confirm:draft-a",
    "enqueue:confirm:draft-a",
    "refreshLocal",
    "replay:confirm:draft-a",
    "refreshLocal",
    "get:confirm:draft-a",
  ]);
});

test("a confirmation that becomes failed during replay reports durable recovery state", async () => {
  const h = harness();
  h.setOperationReads([null, outboxRow("confirm:draft-a", "failed")]);

  await createReceiptConfirmationWorkflow(h.runtime).confirmPurchase();

  assert.deepEqual(h.messages, ["Receipt confirmation needs review before it can be tried again."]);
});

test("partial confirmation reloads the renewed session and draft without losing remaining review state", async () => {
  const h = harness();
  const nextSession = session({ confirm_operation_id: "confirm:next" });
  const nextDraft = reviewDraft([receiptLine({ id: "remaining", paidMinor: 99, ready: true })]);
  h.setStoredSession(nextSession);
  h.setDraftFetch(async () => nextDraft);
  h.setReplayResult(confirmReplay(confirmationResult({
    fullyConfirmed: false,
    confirmedLineIds: ["ready"],
    remainingLineCount: 1,
  })));

  await createReceiptConfirmationWorkflow(h.runtime).confirmPurchase();

  assert.deepEqual(h.pantry, [[pantryItem()]]);
  assert.deepEqual(h.activeSessions, [nextSession]);
  assert.deepEqual(h.activeDrafts, [nextDraft]);
  assert.deepEqual(h.messages, ["Saved 1 lines · 1 remaining"]);
  assert.deepEqual(h.events.slice(-2), ["refreshLocal", "refreshRemote"]);
});

test("a late partial-confirmation reload cannot resurrect a receipt after the active draft changes", async () => {
  const h = harness();
  h.setReplayResult(confirmReplay(confirmationResult({ fullyConfirmed: false, confirmedLineIds: ["ready"] })));
  h.setDraftFetch(async () => {
    h.setCurrentDraftActive(false);
    return reviewDraft([], "draft-a");
  });

  await createReceiptConfirmationWorkflow(h.runtime).confirmPurchase();

  assert.deepEqual(h.activeSessions, []);
  assert.deepEqual(h.activeDrafts, []);
  assert.deepEqual(h.messages, []);
});

test("fully confirmed replay leaves receipt completion ownership with replay application", async () => {
  const h = harness();
  h.setReplayResult(confirmReplay(confirmationResult({ fullyConfirmed: true, confirmedLineIds: ["ready"] })));

  await createReceiptConfirmationWorkflow(h.runtime).confirmPurchase();

  assert.deepEqual(h.pantry, [[pantryItem()]]);
  assert.deepEqual(h.activeSessions, []);
  assert.deepEqual(h.activeDrafts, []);
  assert.deepEqual(h.messages, []);
  assert.deepEqual(h.events.slice(-2), ["refreshLocal", "refreshRemote"]);
});

test("resume review ignores a fetched draft when the active receipt session changed", async () => {
  const h = harness();
  h.setCurrentSessionActive(false);

  await createReceiptConfirmationWorkflow(h.runtime).resumeReview();

  assert.deepEqual(h.activeSessions, []);
  assert.deepEqual(h.activeDrafts, []);
  assert.deepEqual(h.screens, []);
});

test("offline cold-start review restores saved data read-only until a fresh server response", async () => {
  const h = harness();
  const saved = reviewDraft();
  h.setSavedDraft(saved);
  h.setDraftFetch(async () => { throw new ApiRequestTimeoutError(1500); });

  await createReceiptConfirmationWorkflow(h.runtime).resumeReview();

  assert.deepEqual(h.activeDrafts, [saved]);
  assert.deepEqual(h.screens, ["review"]);
  assert.equal(h.isCachedReview(), true);
  assert.equal(h.savedDraftReads(), 1);
  assert.match(h.messages[0], /saved receipt review while offline/i);
  await assert.rejects(createReceiptConfirmationWorkflow(h.runtime).confirmPurchase(), /Refresh this saved receipt review/);
  assert.deepEqual(h.enqueued, []);

  const refreshed = { ...saved, reviewRevision: 5 };
  h.setDraftFetch(async () => refreshed);
  await createReceiptConfirmationWorkflow(h.runtime).resumeReview();
  assert.equal(h.isCachedReview(), false);
  assert.deepEqual(h.activeDrafts.at(-1), refreshed);
  assert.equal(h.savedDraftReads(), 1);
});

test("offline fallback does not mask rejected requests or missing cache entries", async () => {
  const h = harness();
  h.setSavedDraft(reviewDraft());
  h.setDraftFetch(async () => { throw new ApiRequestError("Access denied", 403); });
  await assert.rejects(createReceiptConfirmationWorkflow(h.runtime).resumeReview(), /Access denied/);
  assert.equal(h.savedDraftReads(), 0);
  assert.deepEqual(h.activeDrafts, []);

  h.setSavedDraft(null);
  h.setDraftFetch(async () => { throw new TypeError("Network request failed"); });
  await assert.rejects(createReceiptConfirmationWorkflow(h.runtime).resumeReview(), /Network request failed/);
  assert.equal(h.savedDraftReads(), 1);
  assert.deepEqual(h.activeDrafts, []);
});

test("missing server draft offers receipt recovery only for the still-active session", async () => {
  const h = harness();
  const recovered: string[] = [];
  h.runtime.recoverMissingDraft = async (receipt) => { recovered.push(receipt.id); };
  h.setSavedDraft(reviewDraft());
  h.setDraftFetch(async () => { throw new ApiRequestError("Receipt draft was not found", 404); });

  await createReceiptConfirmationWorkflow(h.runtime).resumeReview();
  assert.deepEqual(recovered, ["session-a"]);
  assert.equal(h.savedDraftReads(), 0);
  assert.deepEqual(h.activeDrafts, []);
  assert.deepEqual(h.screens, []);

  h.setCurrentSessionActive(false);
  await createReceiptConfirmationWorkflow(h.runtime).resumeReview();
  assert.deepEqual(recovered, ["session-a"]);
});

test("a missing server draft without a recovery handler retains the original error", async () => {
  const h = harness();
  h.setDraftFetch(async () => { throw new ApiRequestError("Receipt draft was not found", 404); });
  await assert.rejects(createReceiptConfirmationWorkflow(h.runtime).resumeReview(), /Receipt draft was not found/);
});

test("offline fallback rejects a stale session after asynchronous cache retrieval", async () => {
  const h = harness();
  h.setSavedDraft(reviewDraft());
  h.setDraftFetch(async () => {
    h.setCurrentSessionActive(false);
    throw new TypeError("Network request failed");
  });

  await createReceiptConfirmationWorkflow(h.runtime).resumeReview();

  assert.deepEqual(h.activeDrafts, []);
  assert.deepEqual(h.screens, []);
  assert.equal(h.isCachedReview(), false);
});

test("resume review without a durable server draft returns to receipt intake", async () => {
  const h = harness();
  h.setCurrentSession(session({ server_draft_id: null, confirm_operation_id: null }));

  await createReceiptConfirmationWorkflow(h.runtime).resumeReview();

  assert.deepEqual(h.screens, ["intake"]);
});

test("confirmation recovery refreshes the current draft after replacing the failed operation", async () => {
  const h = harness();
  const refreshedDraft = reviewDraft([receiptLine({ id: "refreshed", paidMinor: 199, ready: true })]);
  h.setDraftFetch(async () => refreshedDraft);

  await createReceiptConfirmationWorkflow(h.runtime).recoverConfirmation();

  assert.deepEqual(h.updatedDrafts, [refreshedDraft]);
  assert.deepEqual(h.messages, ["Receipt refreshed. Review the current lines, then confirm again."]);
  assert.deepEqual(h.events.slice(0, 2), ["recover:session-a", "refreshLocal"]);
});

test("confirmation recovery drops a late fetched draft after the receipt changes", async () => {
  const h = harness();
  h.setDraftFetch(async () => {
    h.setCurrentDraftActive(false);
    return reviewDraft([], "draft-a");
  });

  await createReceiptConfirmationWorkflow(h.runtime).recoverConfirmation();

  assert.deepEqual(h.updatedDrafts, []);
  assert.deepEqual(h.messages, []);
});
