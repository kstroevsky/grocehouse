import assert from "node:assert/strict";
import test from "node:test";
import type { ReceiptLineCandidate, StocktakeSession } from "@groceries/domain";
import { eur } from "@groceries/domain";
import type { ConfirmDraftResult, PantryItem, RecoveryPhoto, ReviewDraft } from "../../api";
import { createOutboxReplayApplication, type OutboxReplayApplicationRuntime } from "../outboxReplayApplication";

interface Session {
  id: string;
  server_draft_id: string | null;
}

interface RecoveryUpload {
  operationId: string;
}

function line(id = "line-a"): ReceiptLineCandidate {
  return {
    id,
    sequence: 1,
    rawText: id,
    role: "stock",
    paidAmount: eur(199),
  };
}

function draft(id = "draft-a"): ReviewDraft {
  return {
    id,
    storeName: "Test Market",
    purchasedAt: "2026-11-22T12:00:00.000Z",
    currency: "EUR",
    printedTotal: eur(199),
    parser: { provider: "test", version: "1" },
    lines: [line()],
    status: "review",
    reviewRevision: 2,
    productMatchRevision: 3,
  };
}

function pantryItem(id = "lot-a"): PantryItem {
  return {
    lotId: id,
    productId: `product-${id}`,
    displayName: id,
    remaining: 1,
    acquired: 1,
    unit: "piece",
  };
}

function recoveryPhoto(id = "photo-a"): RecoveryPhoto {
  return {
    id,
    clientPhotoId: `client-${id}`,
    originalName: `${id}.jpg`,
    contentType: "image/jpeg",
    sizeBytes: 100,
    sha256: `sha-${id}`,
    createdByMemberId: "member-a",
    createdAt: "2026-11-22T12:00:00.000Z",
    candidates: [],
  };
}

function confirmationResult(fullyConfirmed: boolean): ConfirmDraftResult {
  return {
    confirmation: {
      purchaseId: "purchase-a",
      receiptDraftId: "draft-a",
      lotCount: 1,
      movementCount: 1,
      priceCount: 1,
      fullyConfirmed,
    },
    pantry: [pantryItem()],
  };
}

function harness() {
  let currentSession: Session | null = { id: "session-a", server_draft_id: "draft-a" };
  let storedSession: Session | null = currentSession;
  let activeDraftId: string | null = "draft-a";
  let recoveryPhotos: RecoveryPhoto[] = [];
  let recoveryUpload: RecoveryUpload | null = { operationId: "upload-a" };
  let activeSession = true;
  let activeDraft = true;
  const events: string[] = [];
  const pantryWrites: PantryItem[][] = [];
  const stocktakeWrites: Array<StocktakeSession | null> = [];
  const draftWrites: ReviewDraft[] = [];
  const persistedDrafts: ReviewDraft[] = [];
  const messages: string[] = [];
  const screens: string[] = [];

  const runtime: OutboxReplayApplicationRuntime<Session, RecoveryUpload> = {
    markReceiptForReview: async ({ sessionId, serverDraftId }) => {
      events.push(`mark-review:${sessionId}:${serverDraftId}`);
      storedSession = { id: sessionId, server_draft_id: serverDraftId };
    },
    receiptSession: async () => storedSession,
    activeReceiptSession: async () => currentSession,
    isActiveReceiptSession: () => activeSession,
    replacePantryCache: async (pantry) => {
      pantryWrites.push(pantry);
      events.push("pantry");
    },
    renewReceiptConfirmationOperation: async (sessionId, expectedOperationId) => {
      events.push(`renew:${sessionId}:${expectedOperationId}`);
    },
    completeReceiptSession: async (sessionId) => {
      events.push(`complete:${sessionId}`);
      return "file:///receipt.jpg";
    },
    releaseReceiptSource: (uri) => events.push(`release:${uri}`),
    isActiveReceiptDraft: () => activeDraft,
    replaceCachedStocktake: async (stocktake) => {
      stocktakeWrites.push(stocktake);
    },
    activeDraftId: () => activeDraftId,
    persistReceiptReviewDraft: async (next) => {
      persistedDrafts.push(next);
    },
    setActiveDraft: (next) => {
      activeDraftId = next?.id ?? null;
      if (next) draftWrites.push(next);
      events.push(`active-draft:${next?.id ?? "none"}`);
    },
    setActiveSession: (next) => {
      currentSession = next;
      events.push(`active-session:${next?.id ?? "none"}`);
    },
    updateActiveDraft: (next) => {
      draftWrites.push(next);
    },
    updateRecoveryPhotos: (update) => {
      recoveryPhotos = update(recoveryPhotos);
    },
    updateRecoveryUpload: (update) => {
      recoveryUpload = update(recoveryUpload);
    },
    setMessage: (message) => messages.push(message),
    setScreen: (screen) => screens.push(screen),
  };

  return {
    runtime,
    events,
    pantryWrites,
    stocktakeWrites,
    draftWrites,
    persistedDrafts,
    messages,
    screens,
    recoveryPhotos: () => recoveryPhotos,
    recoveryUpload: () => recoveryUpload,
    setStoredSession: (next: Session | null) => { storedSession = next; },
    setActiveSessionGuard: (next: boolean) => { activeSession = next; },
    setActiveDraftGuard: (next: boolean) => { activeDraft = next; },
    setActiveDraftId: (next: string | null) => { activeDraftId = next; },
    setRecoveryUpload: (next: RecoveryUpload | null) => { recoveryUpload = next; },
  };
}

test("receipt draft replay publishes the reviewed draft only while the durable session is still active", async () => {
  const h = harness();
  const nextDraft = draft();

  await createOutboxReplayApplication(h.runtime).apply({
    kind: "receipt_draft_create",
    payload: { sessionId: "session-a", uri: "file://receipt.jpg", originalName: "receipt.jpg" },
    result: nextDraft,
  }, { operation_id: "receipt-draft:session-a" });

  assert.deepEqual(h.draftWrites, [nextDraft]);
  assert.deepEqual(h.persistedDrafts, [nextDraft]);
  assert.deepEqual(h.events, [
    "mark-review:session-a:draft-a",
    "active-draft:draft-a",
    "active-session:session-a",
  ]);

  const stale = harness();
  stale.setActiveSessionGuard(false);
  await createOutboxReplayApplication(stale.runtime).apply({
    kind: "receipt_draft_create",
    payload: { sessionId: "session-a", uri: "file://receipt.jpg", originalName: "receipt.jpg" },
    result: nextDraft,
  }, { operation_id: "receipt-draft:session-a" });
  assert.deepEqual(stale.draftWrites, []);
  assert.deepEqual(stale.persistedDrafts, [nextDraft]);
});

test("confirmed manual creation replay completes its session without reopening review", async () => {
  const payload = { sessionId: "session-a", evidence: { storeName: "Market", purchasedAt: "2026-12-02T10:00:00.000Z", printedTotalMinor: 199, lines: [{ label: "Apples", quantity: { value: 1, unit: "piece" as const }, paidMinor: 199 }] } };
  const result = { ...draft(), status: "confirmed" as const };
  const active = harness();
  await createOutboxReplayApplication(active.runtime).apply({ kind: "receipt_manual_draft_create", payload, result }, { operation_id: "receipt-manual:session-a" });
  assert.deepEqual(active.events, ["mark-review:session-a:draft-a", "complete:session-a", "active-session:none", "active-draft:none"]);
  assert.deepEqual(active.draftWrites, []);
  assert.deepEqual(active.screens, ["kitchen"]);
  const stale = harness();
  stale.setActiveSessionGuard(false);
  await createOutboxReplayApplication(stale.runtime).apply({ kind: "receipt_manual_draft_create", payload, result }, { operation_id: "receipt-manual:session-a" });
  assert.deepEqual(stale.events, ["mark-review:session-a:draft-a", "complete:session-a"]);
  assert.deepEqual(stale.screens, []);
});

test("partial confirmation writes pantry before rotating the durable confirmation operation", async () => {
  const h = harness();

  await createOutboxReplayApplication(h.runtime).apply({
    kind: "confirm_purchase",
    payload: {
      sessionId: "session-a",
      draftId: "draft-a",
      reviewRevision: 2,
      productMatchRevision: 3,
      lineIds: ["line-a"],
    },
    result: confirmationResult(false),
  }, { operation_id: "confirm-a" });

  assert.equal(h.pantryWrites.length, 1);
  assert.deepEqual(h.events, ["pantry", "renew:session-a:confirm-a"]);
  assert.deepEqual(h.messages, []);
  assert.deepEqual(h.screens, []);
});

test("final confirmation completes the session and clears only the still-active receipt UI", async () => {
  const h = harness();

  await createOutboxReplayApplication(h.runtime).apply({
    kind: "confirm_purchase",
    payload: {
      sessionId: "session-a",
      draftId: "draft-a",
      reviewRevision: 2,
      productMatchRevision: 3,
      lineIds: ["line-a"],
    },
    result: confirmationResult(true),
  }, { operation_id: "confirm-a" });

  assert.deepEqual(h.events, [
    "pantry",
    "complete:session-a",
    "release:file:///receipt.jpg",
    "active-draft:none",
    "active-session:none",
  ]);
  assert.deepEqual(h.messages, ["Purchase saved to Kitchen"]);
  assert.deepEqual(h.screens, ["kitchen"]);
  assert.deepEqual(h.recoveryPhotos(), []);
  assert.equal(h.recoveryUpload(), null);

  const stale = harness();
  stale.setActiveDraftGuard(false);
  await createOutboxReplayApplication(stale.runtime).apply({
    kind: "confirm_purchase",
    payload: {
      sessionId: "session-a",
      draftId: "draft-a",
      reviewRevision: 2,
      productMatchRevision: 3,
      lineIds: ["line-a"],
    },
    result: confirmationResult(true),
  }, { operation_id: "confirm-a" });
  assert.deepEqual(stale.events, [
    "pantry",
    "complete:session-a",
    "release:file:///receipt.jpg",
  ]);
  assert.deepEqual(stale.messages, []);
  assert.deepEqual(stale.screens, []);
});

test("stocktake replay results preserve the local cache transitions", async () => {
  const h = harness();
  const stocktake = { id: "stocktake-a" } as StocktakeSession;

  await createOutboxReplayApplication(h.runtime).apply({
    kind: "stocktake_create",
    payload: { sessionId: "stocktake-a" },
    result: stocktake,
  }, { operation_id: "stocktake-create" });
  await createOutboxReplayApplication(h.runtime).apply({
    kind: "stocktake_item_update",
    payload: {
      sessionId: "stocktake-a",
      itemId: "item-a",
      action: "skip",
      expectedState: "unseen",
    },
    result: stocktake,
  }, { operation_id: "stocktake-update" });
  await createOutboxReplayApplication(h.runtime).apply({
    kind: "stocktake_apply",
    payload: { sessionId: "stocktake-a" },
    result: { pantry: [pantryItem("after-stocktake")] },
  }, { operation_id: "stocktake-apply" });

  assert.deepEqual(h.stocktakeWrites, [stocktake, stocktake, null]);
  assert.deepEqual(h.pantryWrites, [[pantryItem("after-stocktake")]]);
});

test("recovery replay applies photos only to the active draft and clears only the matching upload", async () => {
  const h = harness();
  const photo = recoveryPhoto();

  await createOutboxReplayApplication(h.runtime).apply({
    kind: "receipt_recovery_photo_upload",
    payload: {
      draftId: "draft-a",
      photoId: "photo-a",
      uri: "file://photo.jpg",
      originalName: "photo.jpg",
    },
    result: photo,
  }, { operation_id: "upload-a" });

  assert.deepEqual(h.recoveryPhotos(), [photo]);
  assert.equal(h.recoveryUpload(), null);

  const stale = harness();
  stale.setActiveDraftId("draft-b");
  stale.setRecoveryUpload({ operationId: "other-upload" });
  await createOutboxReplayApplication(stale.runtime).apply({
    kind: "receipt_recovery_photo_upload",
    payload: {
      draftId: "draft-a",
      photoId: "photo-a",
      uri: "file://photo.jpg",
      originalName: "photo.jpg",
    },
    result: photo,
  }, { operation_id: "upload-a" });

  assert.deepEqual(stale.recoveryPhotos(), []);
  assert.deepEqual(stale.recoveryUpload(), { operationId: "other-upload" });
});

test("receipt review replay keeps draft and recovery evidence updates scoped through the active-draft runtime", async () => {
  const h = harness();
  const nextDraft = draft("draft-a");
  const photo = recoveryPhoto();

  await createOutboxReplayApplication(h.runtime).apply({
    kind: "receipt_duplicate_review",
    payload: { draftId: "draft-a", action: "distinct_purchase", reviewRevision: 2 },
    result: nextDraft,
  }, { operation_id: "duplicate-a" });
  await createOutboxReplayApplication(h.runtime).apply({
    kind: "receipt_recovery_rejection",
    payload: {
      draftId: "draft-a",
      photoId: "photo-a",
      candidateId: "candidate-a",
      reviewRevision: 2,
      productMatchRevision: 3,
    },
    result: { draft: nextDraft, recoveryPhotos: [photo] },
  }, { operation_id: "recovery-a" });

  assert.deepEqual(h.draftWrites, [nextDraft, nextDraft]);
  assert.deepEqual(h.persistedDrafts, [nextDraft, nextDraft]);
  assert.deepEqual(h.recoveryPhotos(), [photo]);
});

test("receipt review replay awaits persistence before publishing the server result", async () => {
  const h = harness();
  const nextDraft = { ...draft(), reviewRevision: 4 };
  let releasePersistence: (() => void) | undefined;
  h.runtime.persistReceiptReviewDraft = async (result) => {
    await new Promise<void>((resolve) => { releasePersistence = resolve; });
    h.persistedDrafts.push(result);
  };

  const apply = createOutboxReplayApplication(h.runtime).apply({
    kind: "receipt_line_amount",
    payload: { draftId: nextDraft.id, lineId: "line-a", paidMinor: 199, reviewRevision: 2 },
    result: nextDraft,
  }, { operation_id: "amount-a" });
  assert.deepEqual(h.draftWrites, []);
  assert.deepEqual(h.persistedDrafts, []);
  assert.ok(releasePersistence);
  releasePersistence();
  await apply;
  assert.deepEqual(h.persistedDrafts, [nextDraft]);
  assert.deepEqual(h.draftWrites, [nextDraft]);
});

test("receipt review replay propagates persistence errors without publishing a draft", async () => {
  const h = harness();
  h.runtime.persistReceiptReviewDraft = async () => { throw new Error("SQLite unavailable"); };
  await assert.rejects(createOutboxReplayApplication(h.runtime).apply({
    kind: "receipt_barcode_lookup",
    payload: { draftId: "draft-a", lineId: "line-a", barcode: "12345678", reviewRevision: 2, productMatchRevision: 3 },
    result: { draft: draft() },
  }, { operation_id: "barcode-a" }), /SQLite unavailable/);
  assert.deepEqual(h.draftWrites, []);
  assert.deepEqual(h.persistedDrafts, []);
});


test("confirmed receipt recovery defers retained source cleanup and protects a newer active session", async () => {
  const h = harness();
  h.setActiveSessionGuard(false);
  const result = { ...draft(), status: "confirmed" as const };
  const payload = { sessionId: "session-a", uri: "file:///receipt.jpg", originalName: "receipt.jpg", evidence: { storeName: "Market", purchasedAt: "2026-12-02T10:00:00.000Z", printedTotalMinor: 199, lines: [{ label: "Apples", quantity: { value: 1, unit: "piece" as const }, paidMinor: 199 }] } };
  const cleanup = await createOutboxReplayApplication(h.runtime).apply({ kind: "receipt_manual_intake_recover", payload, result }, { operation_id: "receipt-manual-recovery:session-a" });
  assert.deepEqual(h.events, ["mark-review:session-a:draft-a", "complete:session-a"]);
  assert.deepEqual(h.screens, []);
  assert.equal(typeof cleanup, "function");
  cleanup?.();
  assert.equal(h.events.at(-1), "release:file:///receipt.jpg");
});
