import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { ReceiptIntakePendingError, type ReviewDraft } from "../../../api";
import { canonicalPayloadJson, type OutboxRecord, type ReplayDispatchResult } from "../../../offline/outbox";
import type { ReceiptSessionRow } from "../../../localDb";
import type { NativeReceiptOcrResult } from "../../../../modules/receipt-ocr/src/ReceiptOcr.types";
import {
  createReceiptIntakeWorkflow,
  type PendingRecoveryUpload,
  type ReceiptIntakeWorkflowRuntime,
} from "../receiptIntakeWorkflow";
import { createNativeReceiptSubmission } from "../createNativeReceiptSubmission";

function receiptSession(
  id = "session-a",
  sourceUri = "file://receipt.jpg",
  sourceName = "receipt.jpg",
): ReceiptSessionRow {
  return {
    id,
    source_uri: sourceUri,
    source_name: sourceName,
    fixture_id: null,
    server_draft_id: null,
    status: "selected",
    confirm_operation_id: null,
    updated_at: "2026-11-22T12:00:00.000Z",
  };
}

function reviewDraft(id = "draft-a"): ReviewDraft {
  return { id } as ReviewDraft;
}

function nativeReceiptResult(): NativeReceiptOcrResult {
  return {
    engine: "mlkit-latin-bundled",
    imageWidth: 1000,
    imageHeight: 2000,
    rotationDegrees: 0,
    coordinateSystem: "mlkit-image-pixels",
    lines: [{
      id: "line-1",
      text: "SUMME",
      bounds: { left: 100, top: 1700, right: 400, bottom: 1800 },
      corners: null,
      confidence: 0.9,
      elements: [],
    }],
  };
}

function outboxRow(
  operationId: string,
  kind: string,
  state: OutboxRecord["state"] = "pending",
  payloadJson = "{}",
): OutboxRecord {
  return {
    operation_id: operationId,
    kind,
    payload_json: payloadJson,
    payload_hash: "hash",
    event_at: "2026-11-22T12:00:00.000Z",
    state,
    attempts: 0,
    last_error: null,
  };
}

function harness() {
  let currentSession = receiptSession();
  let currentDraft: ReviewDraft | null = reviewDraft();
  let activeSessionId: string | null = currentSession.id;
  let activeDraftId: string | null = null;
  let intakeCurrent = true;
  let operation: OutboxRecord | null = null;
  let replayResult: ReplayDispatchResult | null = null;
  const calls = {
    normalizedReceiptSources: [] as Array<{ uri: string; originalName: string }>,
    releasedNormalizedReceiptSources: [] as string[],
    retainedReceiptSources: [] as Array<{ uri: string; name: string }>,
    releasedReceiptSources: [] as string[],
    retainedRecoverySources: [] as Array<{ uri: string; originalName: string; photoId: string }>,
    releasedRecoverySources: [] as string[],
    enqueued: [] as Array<{ operationId: string; kind: string; payload: unknown }>,
    replayed: [] as string[],
    lookedUp: [] as string[],
    refreshed: 0,
    transitions: [] as string[],
    recoveryUploads: [] as Array<PendingRecoveryUpload | null>,
    messages: [] as string[],
    screens: [] as Array<"intake" | "review">,
    replacedSessionSources: [] as Array<{ sessionId: string; source: { uri: string; name: string } }>,
    replacedQueuedSources: [] as Array<{ operationId: string; payload: unknown }>,
    retriedIntakes: [] as string[],
    reconciledDrafts: [] as Array<{ sessionId: string; operationId: string; draftId: string }>,
  };

  const runtime = {
    currentSession: () => currentSession,
    currentDraft: () => currentDraft,
    activeSessionId: () => activeSessionId,
    activeDraftId: () => activeDraftId,
    isIntakeCurrent: () => intakeCurrent,
    beginSessionTransition: () => {
      const previous = { sessionId: activeSessionId, draftId: activeDraftId };
      activeSessionId = null;
      activeDraftId = null;
      calls.transitions.push("begin");
      return previous;
    },
    restoreSessionTransition: (previous) => {
      activeSessionId = previous.sessionId;
      activeDraftId = previous.draftId;
      calls.transitions.push("restore");
    },
    activateSession: (next) => {
      currentSession = next;
      currentDraft = null;
      activeSessionId = next.id;
      activeDraftId = null;
      calls.transitions.push("activate");
      calls.recoveryUploads.push(null);
      calls.screens.push("intake");
    },
    setActiveSession: (next) => {
      currentSession = next;
      activeSessionId = next.id;
    },
    setActiveDraft: (next) => {
      currentDraft = next;
      activeDraftId = next.id;
    },
    createManualSession: async () => { throw new Error("Unexpected manual session"); },
    fetchIntakeStatus: async () => { throw new Error("Unexpected intake status lookup"); },
    receiptSourceAvailable: () => true,
    matchesAcceptedReceiptSource: () => false,
    fetchDraft: async () => { throw new Error("Unexpected receipt review lookup"); },
    clearConfirmedReceipt: () => { throw new Error("Unexpected confirmed receipt"); },
    refreshRemote: async () => undefined,
    queueManualRecovery: async () => { throw new Error("Unexpected manual recovery"); },
    createSession: async (source) => receiptSession("session-new", source.uri, source.name),
    replaceSessionSource: async (sessionId, source) => {
      calls.replacedSessionSources.push({ sessionId, source });
      currentSession = { ...currentSession, source_uri: source.uri, source_name: source.name };
      return currentSession;
    },
    normalizeReceiptImage: async (source) => {
      calls.normalizedReceiptSources.push(source);
      return source;
    },
    releaseNormalizedReceiptImage: (uri) => calls.releasedNormalizedReceiptSources.push(uri),
    retainReceiptSource: (source) => {
      calls.retainedReceiptSources.push(source);
      return { uri: "file://retained/receipt.jpg", name: source.name };
    },
    releaseReceiptSource: (uri) => calls.releasedReceiptSources.push(uri),
    retainRecoveryPhotoSource: (source, photoId) => {
      calls.retainedRecoverySources.push({ ...source, photoId });
      return { uri: `file://retained/${photoId}.jpg`, originalName: source.originalName };
    },
    releaseRecoveryPhotoSource: (uri) => calls.releasedRecoverySources.push(uri),
    nextClientId: () => "photo-123",
    now: () => 123,
    enqueueOperation: async (queued) => {
      calls.enqueued.push(queued);
      return outboxRow(queued.operationId, queued.kind);
    },
    replaceQueuedReceiptDraftSource: async (operationId, payload) => {
      calls.replacedQueuedSources.push({ operationId, payload });
      return outboxRow(operationId, "receipt_draft_create");
    },
    retryAcceptedReceiptIntake: async (sessionId) => {
      calls.retriedIntakes.push(sessionId);
      return null;
    },
    reconcileReceiptDraft: async (sessionId, operationId, draft) => {
      calls.reconciledDrafts.push({ sessionId, operationId, draftId: draft.id });
      const next = {
        ...currentSession,
        server_draft_id: draft.id,
        status: draft.status === "confirmed" ? "confirmed" as const : "review" as const,
        confirm_operation_id: `confirm:${draft.id}`,
      };
      currentSession = next;
      return next;
    },
    replayThroughOperation: async (operationId) => {
      calls.replayed.push(operationId);
      return replayResult;
    },
    outboxOperation: async (operationId) => {
      calls.lookedUp.push(operationId);
      return operation?.operation_id === operationId ? operation : null;
    },
    refreshLocal: async () => {
      calls.refreshed += 1;
    },
    setRecoveryUpload: (upload) => calls.recoveryUploads.push(upload),
    setMessage: (message) => calls.messages.push(message),
    setScreen: (screen) => calls.screens.push(screen),
  } as ReceiptIntakeWorkflowRuntime & { isIntakeCurrent(): boolean };

  return {
    runtime,
    calls,
    setCurrentSession: (next: ReceiptSessionRow) => { currentSession = next; },
    setCurrentDraft: (next: ReviewDraft | null) => { currentDraft = next; },
    setActiveSessionId: (next: string | null) => { activeSessionId = next; },
    setActiveDraftId: (next: string | null) => { activeDraftId = next; },
    setIntakeCurrent: (next: boolean) => { intakeCurrent = next; },
    setOperation: (next: OutboxRecord | null) => { operation = next; },
    setReplayResult: (next: ReplayDispatchResult | null) => { replayResult = next; },
  };
}

test("starting a receipt retains its source, switches the active session, and refreshes local state", async () => {
  const h = harness();

  await createReceiptIntakeWorkflow(h.runtime).startReceiptSession({ uri: "picker://receipt" });

  assert.deepEqual(h.calls.retainedReceiptSources, [{ uri: "picker://receipt", name: "receipt-123.jpg" }]);
  assert.deepEqual(h.calls.transitions, ["begin", "activate"]);
  assert.equal(h.runtime.currentSession()?.id, "session-new");
  assert.equal(h.runtime.activeSessionId(), "session-new");
  assert.equal(h.runtime.activeDraftId(), null);
  assert.deepEqual(h.calls.recoveryUploads, [null]);
  assert.deepEqual(h.calls.screens, ["intake"]);
  assert.equal(h.calls.refreshed, 1);
});

test("a missing server draft reuses the saved upload without another JPEG conversion", async () => {
  const h = harness();
  const old = receiptSession("session-old", "file:///saved.png", "receipt.png");
  h.runtime.normalizeReceiptImage = async (source, preserve) => {
    assert.equal(preserve, true);
    return source;
  };
  await createReceiptIntakeWorkflow(h.runtime).recoverMissingDraft(old);
  assert.deepEqual(h.calls.retainedReceiptSources, [{ uri: old.source_uri, name: old.source_name }]);
  assert.deepEqual(h.calls.releasedNormalizedReceiptSources, []);
  assert.deepEqual(h.calls.releasedReceiptSources, []);
  assert.equal(h.runtime.currentSession()?.id, "session-new");
});

for (const missing of ["JPEG", "HEIC"] as const) {
  test(`missing server review and missing ${missing} preserve the surviving file through replacement`, async () => {
    const h = harness();
    const jpeg = "file:///receipt-sources/receipt-pair.heic-" + "c".repeat(64) + ".jpg";
    const original = jpeg + ".heic";
    const old = { ...receiptSession("session-old", jpeg), status: "review" as const, server_draft_id: "lost" };
    h.setCurrentSession(old);
    h.runtime.receiptSourceAvailable = uri => uri === (missing === "JPEG" ? original : jpeg);
    const workflow = createReceiptIntakeWorkflow(h.runtime);
    await workflow.recoverMissingDraft(old);
    assert.deepEqual(h.calls.normalizedReceiptSources, []);
    assert.deepEqual(h.calls.retainedReceiptSources, []);
    const next = h.runtime.currentSession()!;
    assert.notEqual(next.source_uri, jpeg);
    assert.notEqual(next.source_uri, original);
    assert.equal(next.status, "selected");
    await assert.rejects(workflow.analyzeReceipt(), /Restore/);
    await assert.rejects(workflow.checkManualRecovery(), /Restore/);
    assert.deepEqual(h.calls.enqueued, []);
    await workflow.restoreReceiptSource({ uri: "picker://replacement", fileName: "replacement.jpg" });
    assert.equal(h.runtime.currentSession()?.source_uri, "file://retained/receipt.jpg");
    assert.deepEqual(h.calls.releasedReceiptSources, []);
  });
}

test("recovery rolls back only the new copy if a replacement session cannot be saved", async () => {
  const h = harness();
  const old = h.runtime.currentSession()!;
  h.runtime.createSession = async () => { throw new Error("storage full"); };
  await assert.rejects(createReceiptIntakeWorkflow(h.runtime).recoverMissingDraft(old), /storage full/);
  assert.equal(h.runtime.currentSession(), old);
  assert.deepEqual(h.calls.releasedReceiptSources, ["file://retained/receipt.jpg"]);
  assert.deepEqual(h.calls.transitions, ["begin", "restore"]);
});

test("converted intake identifies the JPEG copy and leaves the selected file alone", async () => {
  const h = harness();
  h.runtime.normalizeReceiptImage = async () => ({ uri: "file://temporary.jpg", originalName: "receipt.jpg" });
  await createReceiptIntakeWorkflow(h.runtime).startReceiptSession({ uri: "picker://receipt.heic" });
  assert.deepEqual(h.calls.messages, ["Using a converted JPEG. Keep the original file separately."]);
  assert.deepEqual(h.calls.releasedNormalizedReceiptSources, ["file://temporary.jpg"]);
  assert.deepEqual(h.calls.releasedReceiptSources, []);
});

test("a failed receipt-session write restores the previous active session and draft", async () => {
  const h = harness();
  const previous = h.runtime.currentSession();
  h.setActiveDraftId("draft-a");
  h.runtime.createSession = async () => {
    throw new Error("local write failed");
  };

  await assert.rejects(
    createReceiptIntakeWorkflow(h.runtime).startReceiptSession({ uri: "picker://receipt" }),
    /local write failed/,
  );

  assert.strictEqual(h.runtime.currentSession(), previous);
  assert.equal(h.runtime.activeSessionId(), "session-a");
  assert.equal(h.runtime.activeDraftId(), "draft-a");
  assert.deepEqual(h.calls.transitions, ["begin", "restore"]);
  assert.deepEqual(h.calls.releasedReceiptSources, ["file://retained/receipt.jpg"]);
  assert.equal(h.calls.refreshed, 0);
});

test("restoring a missing selected receipt source updates the durable session and releases the stranded URI", async () => {
  const h = harness();
  h.runtime.normalizeReceiptImage = async (source) => {
    h.calls.normalizedReceiptSources.push(source);
    return { uri: "file://normalized/replacement.jpg", originalName: "replacement.jpg" };
  };

  await createReceiptIntakeWorkflow(h.runtime).restoreReceiptSource({
    uri: "picker://replacement",
    fileName: "replacement.heic",
  });

  assert.deepEqual(h.calls.normalizedReceiptSources, [{ uri: "picker://replacement", originalName: "replacement.heic" }]);
  assert.deepEqual(h.calls.retainedReceiptSources, [{ uri: "file://normalized/replacement.jpg", name: "replacement.jpg" }]);
  assert.deepEqual(h.calls.releasedNormalizedReceiptSources, ["file://normalized/replacement.jpg"]);
  assert.deepEqual(h.calls.replacedSessionSources, [{
    sessionId: "session-a",
    source: { uri: "file://retained/receipt.jpg", name: "replacement.jpg" },
  }]);
  assert.equal(h.runtime.currentSession()?.source_uri, "file://retained/receipt.jpg");
  assert.equal(h.runtime.currentSession()?.source_name, "replacement.jpg");
  assert.deepEqual(h.calls.releasedReceiptSources, ["file://receipt.jpg"]);
  assert.equal(h.calls.refreshed, 1);
  assert.deepEqual(h.calls.messages, ["Receipt image restored. Using a converted JPEG. Keep the original file separately."]);
});

test("restoring a review-session source preserves its server draft", async () => {
  const h = harness();
  h.setCurrentSession({
    ...receiptSession(),
    server_draft_id: "draft-a",
    status: "review",
    confirm_operation_id: "confirm:draft-a",
  });

  await createReceiptIntakeWorkflow(h.runtime).restoreReceiptSource({ uri: "picker://replacement" });

  assert.equal(h.runtime.currentSession()?.server_draft_id, "draft-a");
  assert.equal(h.runtime.currentSession()?.status, "review");
  assert.equal(h.runtime.currentSession()?.confirm_operation_id, "confirm:draft-a");
  assert.deepEqual(h.calls.releasedReceiptSources, ["file://receipt.jpg"]);
});

test("recovery photo upload is retained, queued, replayed, and attached to the active draft", async () => {
  const h = harness();
  h.setActiveDraftId("draft-a");
  h.runtime.normalizeReceiptImage = async (source) => {
    h.calls.normalizedReceiptSources.push(source);
    return { uri: "file://normalized/packages.jpg", originalName: "packages-123.jpg" };
  };
  h.setReplayResult({
    kind: "receipt_recovery_photo_upload",
    payload: {
      draftId: "draft-a",
      photoId: "photo-123",
      uri: "file://retained/photo-123.jpg",
      originalName: "packages-123.jpg",
    },
    result: { clientPhotoId: "photo-123" },
  });

  await createReceiptIntakeWorkflow(h.runtime).enqueueRecoveryUpload({ uri: "picker://packages" });

  assert.deepEqual(h.calls.normalizedReceiptSources, [{ uri: "picker://packages", originalName: "packages-123.jpg" }]);
  assert.deepEqual(h.calls.retainedRecoverySources, [{
    uri: "file://normalized/packages.jpg",
    originalName: "packages-123.jpg",
    photoId: "photo-123",
  }]);
  assert.deepEqual(h.calls.releasedNormalizedReceiptSources, ["file://normalized/packages.jpg"]);
  assert.deepEqual(h.calls.enqueued, [{
    operationId: "recovery-photo-photo-123",
    kind: "receipt_recovery_photo_upload",
    payload: {
      draftId: "draft-a",
      photoId: "photo-123",
      uri: "file://retained/photo-123.jpg",
      originalName: "packages-123.jpg",
    },
  }]);
  assert.deepEqual(h.calls.recoveryUploads, [{
    operationId: "recovery-photo-photo-123",
    draftId: "draft-a",
    photoId: "photo-123",
    uri: "file://retained/photo-123.jpg",
    originalName: "packages-123.jpg",
    state: "pending",
  }]);
  assert.deepEqual(h.calls.replayed, ["recovery-photo-photo-123"]);
  assert.deepEqual(h.calls.messages, ["Grouped package photo retained for recovery review"]);
  assert.equal(h.calls.refreshed, 2);
});

test("a failed recovery enqueue releases the retained local photo", async () => {
  const h = harness();
  h.setActiveDraftId("draft-a");
  h.runtime.enqueueOperation = async () => {
    throw new Error("outbox write failed");
  };

  await assert.rejects(
    createReceiptIntakeWorkflow(h.runtime).enqueueRecoveryUpload({ uri: "picker://packages" }),
    /outbox write failed/,
  );

  assert.deepEqual(h.calls.releasedRecoverySources, ["file://retained/photo-123.jpg"]);
  assert.deepEqual(h.calls.replayed, []);
  assert.equal(h.calls.refreshed, 0);
});

test("a recovery upload that remains pending is reported as queued for retry", async () => {
  const h = harness();
  h.setActiveDraftId("draft-a");
  h.setOperation(outboxRow("recovery-photo-photo-123", "receipt_recovery_photo_upload", "pending"));

  await createReceiptIntakeWorkflow(h.runtime).enqueueRecoveryUpload({ uri: "picker://packages" });

  assert.deepEqual(h.calls.messages, ["Recovery photo retained locally and queued for retry"]);
  assert.deepEqual(h.calls.lookedUp, ["recovery-photo-photo-123"]);
});

test("a failed recovery upload is surfaced for review", async () => {
  const h = harness();
  h.setActiveDraftId("draft-a");
  h.setOperation(outboxRow("recovery-photo-photo-123", "receipt_recovery_photo_upload", "failed"));

  await createReceiptIntakeWorkflow(h.runtime).enqueueRecoveryUpload({ uri: "picker://packages" });

  assert.deepEqual(h.calls.messages, ["Recovery photo upload needs review"]);
});

test("a recovery upload result is ignored after switching to another draft", async () => {
  const h = harness();
  h.setActiveDraftId("draft-a");
  h.runtime.replayThroughOperation = async (operationId) => {
    h.calls.replayed.push(operationId);
    h.setActiveDraftId("draft-b");
    return {
      kind: "receipt_recovery_photo_upload",
      payload: {
        draftId: "draft-a",
        photoId: "photo-123",
        uri: "file://retained/photo-123.jpg",
        originalName: "packages-123.jpg",
      },
      result: { clientPhotoId: "photo-123" },
    };
  };

  await createReceiptIntakeWorkflow(h.runtime).enqueueRecoveryUpload({ uri: "picker://packages" });

  assert.deepEqual(h.calls.messages, []);
  assert.deepEqual(h.calls.lookedUp, []);
});

test("a rejected retained recovery upload is not replayed", async () => {
  const h = harness();
  const upload: PendingRecoveryUpload = {
    operationId: "recovery-photo-photo-123",
    draftId: "draft-a",
    photoId: "photo-123",
    uri: "file://retained/photo-123.jpg",
    originalName: "packages.jpg",
    state: "failed",
  };

  await createReceiptIntakeWorkflow(h.runtime).submitRecoveryUpload(upload);

  assert.deepEqual(h.calls.messages, [
    "This retained upload was rejected. Discard the failed change before choosing the photo again.",
  ]);
  assert.deepEqual(h.calls.replayed, []);
});

test("restored receipt analysis rewrites a stale pending or failed local upload only after server reconciliation returns 404", async (context) => {
  for (const state of ["pending", "failed"] as const) {
    await context.test(`${state} operation`, async () => {
      const h = harness();
      const operationId = "receipt-draft:session-a";
      h.setOperation(outboxRow(
        operationId,
        "receipt_draft_create",
        state,
        canonicalPayloadJson({
          sessionId: "session-a",
          uri: "file://retained/old-receipt.jpg",
          originalName: "old-receipt.jpg",
        }),
      ));

      await createReceiptIntakeWorkflow(h.runtime).analyzeReceipt();

      assert.deepEqual(h.calls.retriedIntakes, ["session-a"]);
      assert.deepEqual(h.calls.replacedQueuedSources, [{
        operationId,
        payload: {
          sessionId: "session-a",
          uri: "file://receipt.jpg",
          originalName: "receipt.jpg",
        },
      }]);
      assert.equal(h.calls.enqueued.length, 1);
      assert.deepEqual(h.calls.replayed, [operationId]);
    });
  }
});

test("restored receipt analysis leaves a stale sending upload untouched", async () => {
  const h = harness();
  const operationId = "receipt-draft:session-a";
  h.setOperation(outboxRow(
    operationId,
    "receipt_draft_create",
    "sending",
    canonicalPayloadJson({
      sessionId: "session-a",
      uri: "file://retained/old-receipt.jpg",
      originalName: "old-receipt.jpg",
    }),
  ));

  await createReceiptIntakeWorkflow(h.runtime).analyzeReceipt();

  assert.deepEqual(h.calls.messages, ["Receipt analysis is already in progress."]);
  assert.deepEqual(h.calls.retriedIntakes, []);
  assert.deepEqual(h.calls.replacedQueuedSources, []);
  assert.deepEqual(h.calls.enqueued, []);
  assert.deepEqual(h.calls.replayed, []);
});

test("restored receipt analysis reconciles a server-accepted intake without uploading replacement bytes", async () => {
  const h = harness();
  const operationId = "receipt-draft:session-a";
  const acceptedDraft = reviewDraft("draft-accepted");
  h.setOperation(outboxRow(
    operationId,
    "receipt_draft_create",
    "pending",
    canonicalPayloadJson({
      sessionId: "session-a",
      uri: "file://retained/old-receipt.jpg",
      originalName: "old-receipt.jpg",
    }),
  ));
  h.runtime.retryAcceptedReceiptIntake = async (sessionId) => {
    h.calls.retriedIntakes.push(sessionId);
    return acceptedDraft;
  };

  await createReceiptIntakeWorkflow(h.runtime).analyzeReceipt();

  assert.deepEqual(h.calls.reconciledDrafts, [{
    sessionId: "session-a",
    operationId,
    draftId: "draft-accepted",
  }]);
  assert.equal(h.runtime.currentSession()?.server_draft_id, "draft-accepted");
  assert.equal(h.runtime.currentDraft()?.id, "draft-accepted");
  assert.deepEqual(h.calls.replacedQueuedSources, []);
  assert.deepEqual(h.calls.enqueued, []);
  assert.deepEqual(h.calls.replayed, []);
  assert.deepEqual(h.calls.screens, ["review"]);
  assert.equal(h.calls.refreshed, 1);
});

test("restored receipt analysis does not rewrite a stale upload when intake reconciliation fails ambiguously", async () => {
  const h = harness();
  const operationId = "receipt-draft:session-a";
  h.setOperation(outboxRow(
    operationId,
    "receipt_draft_create",
    "failed",
    canonicalPayloadJson({
      sessionId: "session-a",
      uri: "file://retained/old-receipt.jpg",
      originalName: "old-receipt.jpg",
    }),
  ));
  h.runtime.retryAcceptedReceiptIntake = async (sessionId) => {
    h.calls.retriedIntakes.push(sessionId);
    throw new Error("network unavailable");
  };

  await assert.rejects(createReceiptIntakeWorkflow(h.runtime).analyzeReceipt(), /network unavailable/);

  assert.deepEqual(h.calls.retriedIntakes, ["session-a"]);
  assert.deepEqual(h.calls.replacedQueuedSources, []);
  assert.deepEqual(h.calls.enqueued, []);
  assert.deepEqual(h.calls.replayed, []);
});

test("restored receipt analysis keeps the accepted upload when retry is still processing", async () => {
  const h = harness();
  const operationId = "receipt-draft:session-a";
  h.setOperation(outboxRow(
    operationId,
    "receipt_draft_create",
    "failed",
    canonicalPayloadJson({
      sessionId: "session-a",
      uri: "file://retained/old-receipt.jpg",
      originalName: "old-receipt.jpg",
    }),
  ));
  h.runtime.retryAcceptedReceiptIntake = async (sessionId) => {
    h.calls.retriedIntakes.push(sessionId);
    throw new ReceiptIntakePendingError({
      intakeId: sessionId,
      state: "processing",
      source: { originalName: "old-receipt.jpg", sha256: "accepted-image-sha256" },
    });
  };

  await createReceiptIntakeWorkflow(h.runtime).analyzeReceipt();

  assert.deepEqual(h.calls.retriedIntakes, ["session-a"]);
  assert.deepEqual(h.calls.messages, ["Receipt analysis is processing and will resume automatically."]);
  assert.deepEqual(h.calls.replacedQueuedSources, []);
  assert.deepEqual(h.calls.enqueued, []);
  assert.deepEqual(h.calls.replayed, []);
  assert.deepEqual(h.calls.reconciledDrafts, []);
  assert.equal(h.calls.refreshed, 0);
});

test("restored receipt analysis reports a failed accepted intake for review", async () => {
  const h = harness();
  const operationId = "receipt-draft:session-a";
  h.setOperation(outboxRow(
    operationId,
    "receipt_draft_create",
    "failed",
    canonicalPayloadJson({
      sessionId: "session-a",
      uri: "file://retained/old-receipt.jpg",
      originalName: "old-receipt.jpg",
    }),
  ));
  h.runtime.retryAcceptedReceiptIntake = async (sessionId) => {
    h.calls.retriedIntakes.push(sessionId);
    throw new ReceiptIntakePendingError({
      intakeId: sessionId,
      state: "failed",
      source: { originalName: "old-receipt.jpg", sha256: "accepted-image-sha256" },
    });
  };

  await createReceiptIntakeWorkflow(h.runtime).analyzeReceipt();

  assert.deepEqual(h.calls.messages, ["Receipt analysis needs review before it can be tried again."]);
  assert.deepEqual(h.calls.replacedQueuedSources, []);
  assert.deepEqual(h.calls.enqueued, []);
  assert.deepEqual(h.calls.replayed, []);
});

test("receipt analysis queues the retained source and opens review only for its active draft", async () => {
  const h = harness();
  const nextDraft = reviewDraft("draft-new");
  h.runtime.replayThroughOperation = async (operationId) => {
    h.calls.replayed.push(operationId);
    h.setActiveDraftId(nextDraft.id);
    return {
      kind: "receipt_draft_create",
      payload: {
        sessionId: "session-a",
        uri: "file://receipt.jpg",
        originalName: "receipt.jpg",
      },
      result: nextDraft,
    };
  };

  await createReceiptIntakeWorkflow(h.runtime).analyzeReceipt();

  assert.deepEqual(h.calls.enqueued, [{
    operationId: "receipt-draft:session-a",
    kind: "receipt_draft_create",
    payload: {
      sessionId: "session-a",
      uri: "file://receipt.jpg",
      originalName: "receipt.jpg",
    },
  }]);
  assert.deepEqual(h.calls.replayed, ["receipt-draft:session-a"]);
  assert.deepEqual(h.calls.screens, ["review"]);
  assert.equal(h.calls.refreshed, 2);
});

test("receipt analysis keeps accepted asynchronous extraction queued without surfacing an error", async () => {
  const h = harness();
  h.runtime.replayThroughOperation = async (operationId) => {
    h.calls.replayed.push(operationId);
    throw new ReceiptIntakePendingError({
      intakeId: "session-a",
      state: "pending",
    });
  };

  await createReceiptIntakeWorkflow(h.runtime).analyzeReceipt();

  assert.deepEqual(h.calls.replayed, ["receipt-draft:session-a"]);
  assert.deepEqual(h.calls.messages, ["Receipt analysis is processing and will resume automatically."]);
  assert.deepEqual(h.calls.screens, []);
  assert.equal(h.calls.refreshed, 2);
});

test("queued receipt analysis distinguishes retryable and failed durable operations", async (context) => {
  for (const state of ["pending", "failed"] as const) {
    await context.test(`${state} operation`, async () => {
      const h = harness();
      h.setOperation(outboxRow(
        "receipt-draft:session-a",
        "receipt_draft_create",
        state,
        canonicalPayloadJson({
          sessionId: "session-a",
          uri: "file://receipt.jpg",
          originalName: "receipt.jpg",
        }),
      ));

      await createReceiptIntakeWorkflow(h.runtime).analyzeReceipt();

      assert.deepEqual(h.calls.messages, [
        state === "failed"
          ? "Receipt analysis needs review before it can be tried again."
          : "Receipt image retained locally and analysis queued for retry.",
      ]);
      assert.deepEqual(h.calls.lookedUp, ["receipt-manual-recovery:session-a", "receipt-draft:session-a", "receipt-draft:session-a"]);
      assert.deepEqual(h.calls.screens, []);
      assert.equal(h.calls.refreshed, 2);
    });
  }
});

test("receipt analysis completion is ignored after the active session changes", async () => {
  const h = harness();
  h.runtime.replayThroughOperation = async (operationId) => {
    h.calls.replayed.push(operationId);
    h.setActiveSessionId("session-b");
    return null;
  };

  await createReceiptIntakeWorkflow(h.runtime).analyzeReceipt();

  assert.deepEqual(h.calls.messages, []);
  assert.deepEqual(h.calls.screens, []);
});

test("receipt analysis completion keeps durable state but does not reopen review after leaving intake", async () => {
  const h = harness();
  const nextDraft = reviewDraft("draft-late");
  let markReplayStarted!: () => void;
  let releaseReplay!: () => void;
  const replayStarted = new Promise<void>((resolve) => { markReplayStarted = resolve; });
  const replayGate = new Promise<void>((resolve) => { releaseReplay = resolve; });
  h.runtime.replayThroughOperation = async (operationId) => {
    h.calls.replayed.push(operationId);
    markReplayStarted();
    await replayGate;
    h.setActiveDraftId(nextDraft.id);
    return {
      kind: "receipt_draft_create",
      payload: {
        sessionId: "session-a",
        uri: "file://receipt.jpg",
        originalName: "receipt.jpg",
      },
      result: nextDraft,
    };
  };

  const analysis = createReceiptIntakeWorkflow(h.runtime).analyzeReceipt();
  await replayStarted;
  h.setIntakeCurrent(false);
  releaseReplay();
  await analysis;

  assert.equal(h.runtime.activeDraftId(), nextDraft.id);
  assert.deepEqual(h.calls.replayed, ["receipt-draft:session-a"]);
  assert.deepEqual(h.calls.screens, []);
});

test("a missing paired original stops new OCR before any command is queued", async () => {
  const h = harness();
  const uri = "file:///receipt-sources/receipt-pair.heic-" + "c".repeat(64) + ".jpg";
  h.setCurrentSession(receiptSession("session-a", uri, "receipt.jpg"));
  h.runtime.receiptSourceAvailable = path => path === uri;
  h.runtime.recognizeReceiptImage = async () => assert.fail("must not recognize an incomplete pair");
  h.runtime.digestReceiptSource = () => assert.fail("must not hash an incomplete pair");
  await assert.rejects(createReceiptIntakeWorkflow(h.runtime).analyzeReceipt("2026-11-22"), /missing HEIC original/);
  assert.deepEqual(h.calls.enqueued, []);
});

test("Android receipt analysis persists native evidence before replaying the immutable outbox operation", async () => {
  const h = harness();
  const order: string[] = [];
  h.runtime.recognizeReceiptImage = async (uri) => {
    order.push("recognize");
    assert.equal(uri, "file://receipt.jpg");
    return nativeReceiptResult();
  };
  h.runtime.digestReceiptSource = (uri) => {
    order.push("digest");
    assert.equal(uri, "file://receipt.jpg");
    return { sha256: "b".repeat(64), sizeBytes: 123, contentType: "image/jpeg" };
  };
  h.runtime.enqueueOperation = async (queued) => {
    order.push("enqueue");
    h.calls.enqueued.push(queued);
    const row = outboxRow(queued.operationId, queued.kind, "pending", canonicalPayloadJson(queued.payload));
    h.setOperation(row);
    return row;
  };
  h.runtime.replayThroughOperation = async (operationId) => {
    order.push("replay");
    h.calls.replayed.push(operationId);
    return null;
  };

  await createReceiptIntakeWorkflow(h.runtime).analyzeReceipt("2026-11-22");

  assert.deepEqual(order, ["recognize", "digest", "enqueue", "replay"]);
  assert.equal(h.calls.enqueued.length, 1);
  const queued = h.calls.enqueued[0]?.payload as { nativeSubmission?: { purchasedAt: string; imageSha256: string } };
  assert.equal(queued.nativeSubmission?.purchasedAt, "2026-11-22T12:00:00.000Z");
  assert.equal(queued.nativeSubmission?.imageSha256, "b".repeat(64));
  assert.equal(h.calls.enqueued[0]?.operationId, "receipt-draft:session-a");
  assert.deepEqual(h.calls.replayed, ["receipt-draft:session-a"]);
});

test("retry reuses saved native observations and date without running recognition again", async () => {
  const h = harness();
  const nativeSubmission = createNativeReceiptSubmission({
    intakeId: "session-a",
    purchaseDay: "2026-11-22",
    sourceSha256: "b".repeat(64),
    sourceContentType: "image/jpeg",
    sourceSizeBytes: 123,
    native: nativeReceiptResult(),
  });
  const payload = {
    sessionId: "session-a",
    uri: "file://receipt.jpg",
    originalName: "receipt.jpg",
    nativeSubmission,
  };
  h.setOperation(outboxRow("receipt-draft:session-a", "receipt_native_create", "failed", canonicalPayloadJson(payload)));
  h.runtime.recognizeReceiptImage = async () => {
    throw new Error("Saved evidence must be replayed without recognition");
  };
  h.runtime.digestReceiptSource = () => ({ sha256: "b".repeat(64), sizeBytes: 123, contentType: "image/jpeg" });
  h.runtime.enqueueOperation = async (queued) => {
    h.calls.enqueued.push(queued);
    return outboxRow(queued.operationId, queued.kind, "pending", canonicalPayloadJson(queued.payload));
  };
  h.runtime.replayThroughOperation = async (operationId) => {
    h.calls.replayed.push(operationId);
    return null;
  };

  await createReceiptIntakeWorkflow(h.runtime).analyzeReceipt("2026-12-01");

  assert.equal(h.calls.enqueued.length, 1);
  assert.deepEqual(h.calls.enqueued[0]?.payload, payload);
  assert.deepEqual(h.calls.replayed, ["receipt-draft:session-a"]);
  assert.ok(h.calls.messages.some((message) => message.includes("original purchase date, 2026-11-22")));
});

test("invalid purchase dates are rejected before native recognition", async () => {
  const h = harness();
  let recognized = false;
  h.runtime.recognizeReceiptImage = async () => {
    recognized = true;
    return nativeReceiptResult();
  };
  h.runtime.digestReceiptSource = () => ({ sha256: "b".repeat(64), sizeBytes: 123, contentType: "image/jpeg" });

  await assert.rejects(
    createReceiptIntakeWorkflow(h.runtime).analyzeReceipt("2026-02-30"),
    /valid calendar purchase day/,
  );
  assert.equal(recognized, false);
  assert.deepEqual(h.calls.enqueued, []);
});


test("manual recovery requires authoritative failure and keeps the selected intake identity", async () => {
  const h = harness();
  const workflow = createReceiptIntakeWorkflow(h.runtime);
  for (const state of ["pending", "processing", "completed"] as const) {
    h.runtime.fetchIntakeStatus = async () => ({ intakeId: "session-a", state });
    await assert.rejects(workflow.checkManualRecovery(), /only after/);
  }
  h.runtime.fetchIntakeStatus = async () => ({ intakeId: "another-session", state: "failed" });
  await assert.rejects(workflow.checkManualRecovery(), /only after/);
  const source = { originalName: "receipt.jpg", sha256: "a".repeat(64), sizeBytes: 123 };
  h.runtime.fetchIntakeStatus = async () => ({ intakeId: "session-a", state: "failed", source });
  await assert.rejects(workflow.checkManualRecovery(), /analysis must finish/);
  h.setOperation(outboxRow("receipt-draft:session-a", "receipt_draft_create", "failed", canonicalPayloadJson({ sessionId: "session-a", uri: "file://receipt.jpg", originalName: "receipt.jpg" })));
  await assert.rejects(workflow.checkManualRecovery(), /could not be verified/);
  h.runtime.receiptSourceAvailable = () => false;
  assert.deepEqual(await workflow.checkManualRecovery(), { rows: [] });
  h.runtime.receiptSourceAvailable = () => true;
  await assert.rejects(workflow.checkManualRecovery(), /could not be verified/);
  h.runtime.matchesAcceptedReceiptSource = (uri, accepted) => uri === "file://receipt.jpg" && accepted === source;
  assert.deepEqual(await workflow.checkManualRecovery(), { rows: [] });
  const evidence = { storeName: "Market", purchasedAt: "2026-12-02T10:00:00.000Z", printedTotalMinor: 199,
    lines: [{ label: "Apple", quantity: { value: 1, unit: "piece" as const }, paidMinor: 199 }] };
  h.runtime.queueManualRecovery = async (sessionId, submitted, expectedSource) => {
    assert.deepEqual(expectedSource, { uri: "file://receipt.jpg", name: "receipt.jpg" });
    assert.equal(sessionId, "session-a");
    assert.deepEqual(submitted, evidence);
    h.setOperation(outboxRow("receipt-manual-recovery:session-a", "receipt_manual_intake_recover"));
    return { ...receiptSession(), pending_manual_recovery: 1 };
  };
  await workflow.submitManualPurchase(evidence);
  assert.deepEqual(h.calls.replayed, ["receipt-manual-recovery:session-a"]);
  assert.equal(h.runtime.currentSession()?.pending_manual_recovery, 1);
  assert.deepEqual(h.calls.enqueued, []);
  await assert.rejects(workflow.checkManualRecovery(), /already has a queued/);
  await workflow.analyzeReceipt();
  assert.deepEqual(h.calls.replayed, ["receipt-manual-recovery:session-a", "receipt-manual-recovery:session-a"]);
});


test("manual recovery reconciles completed OCR without replacing the image command", async () => {
  const h = harness();
  const workflow = createReceiptIntakeWorkflow(h.runtime);
  h.setOperation(outboxRow("receipt-draft:session-a", "receipt_draft_create", "failed"));
  const draft = reviewDraft("authoritative");
  h.runtime.fetchIntakeStatus = async () => ({ intakeId: "session-a", state: "completed", draftId: draft.id });
  h.runtime.fetchDraft = async (id) => { assert.equal(id, draft.id); return draft; };
  assert.equal(await workflow.checkManualRecovery(), null);
  assert.deepEqual(h.calls.reconciledDrafts, [{ sessionId: "session-a", operationId: "receipt-draft:session-a", draftId: draft.id }]);
  assert.equal(h.runtime.currentDraft(), draft);
  assert.deepEqual(h.calls.screens, ["review"]);
  assert.deepEqual(h.calls.enqueued, []);
});

test("manual recovery submission reconciles an already confirmed intake and releases its source afterward", async () => {
  const h = harness();
  const workflow = createReceiptIntakeWorkflow(h.runtime);
  const payload = canonicalPayloadJson({ sessionId: "session-a", uri: "file://receipt.jpg", originalName: "receipt.jpg" });
  h.setOperation(outboxRow("receipt-draft:session-a", "receipt_draft_create", "failed", payload));
  h.runtime.fetchIntakeStatus = async () => ({ intakeId: "session-a", state: "failed" });
  h.runtime.matchesAcceptedReceiptSource = () => true;
  assert.deepEqual(await workflow.checkManualRecovery(), { rows: [] });
  h.runtime.fetchIntakeStatus = async () => ({ intakeId: "session-a", state: "completed", draftId: "confirmed" });
  h.runtime.fetchDraft = async () => ({ ...reviewDraft("confirmed"), status: "confirmed" });
  let cleared = 0;
  let refreshed = 0;
  h.runtime.clearConfirmedReceipt = () => { cleared += 1; };
  h.runtime.refreshRemote = async () => { refreshed += 1; };
  const release = h.runtime.releaseReceiptSource;
  h.runtime.releaseReceiptSource = (uri) => { assert.equal(h.calls.reconciledDrafts.length, 1); release(uri); };
  await workflow.submitManualPurchase({ storeName: "Market", purchasedAt: "2026-12-02T10:00:00.000Z", printedTotalMinor: 199,
    lines: [{ label: "Apple", quantity: { value: 1, unit: "piece" }, paidMinor: 199 }] });
  assert.equal(h.runtime.currentSession()?.status, "confirmed");
  assert.deepEqual(h.calls.releasedReceiptSources, ["file://receipt.jpg"]);
  assert.equal(cleared, 1);
  assert.equal(refreshed, 1);
  assert.deepEqual(h.calls.screens, []);
  assert.deepEqual(h.calls.enqueued, []);
});

test("manual recovery rejects a mismatched authoritative draft identity", async () => {
  const h = harness();
  h.setOperation(outboxRow("receipt-draft:session-a", "receipt_draft_create", "failed"));
  h.runtime.fetchIntakeStatus = async () => ({ intakeId: "session-a", state: "completed", draftId: "expected" });
  h.runtime.fetchDraft = async () => reviewDraft("wrong");
  await assert.rejects(createReceiptIntakeWorkflow(h.runtime).checkManualRecovery(), /identity changed/);
  assert.deepEqual(h.calls.reconciledDrafts, []);
  assert.deepEqual(h.calls.releasedReceiptSources, []);
});

test("manual recovery rejects a changed source or active session during authoritative lookups", async () => {
  for (const stage of ["status", "draft"] as const) {
    const h = harness();
    h.setOperation(outboxRow("receipt-draft:session-a", "receipt_draft_create", "failed"));
    const replaceSource = () => h.setCurrentSession({ ...receiptSession(), source_uri: "file://replacement.jpg" });
    h.runtime.fetchIntakeStatus = async () => {
      if (stage === "status") replaceSource();
      return { intakeId: "session-a", state: "completed", draftId: "expected" };
    };
    h.runtime.fetchDraft = async () => {
      if (stage === "draft") h.setActiveSessionId("session-b");
      return reviewDraft("expected");
    };
    await assert.rejects(createReceiptIntakeWorkflow(h.runtime).checkManualRecovery(), /selected receipt changed/);
    assert.deepEqual(h.calls.reconciledDrafts, []);
    assert.deepEqual(h.calls.releasedReceiptSources, []);
  }
});

test("manual recovery cannot replace a sending or missing image command after checking server status", async () => {
  for (const state of ["sending", null] as const) {
    const h = harness();
    h.setOperation(outboxRow("receipt-draft:session-a", "receipt_draft_create", "failed"));
    h.runtime.fetchIntakeStatus = async () => {
      h.setOperation(state === null ? null : outboxRow("receipt-draft:session-a", "receipt_draft_create", state));
      return { intakeId: "session-a", state: "failed" };
    };
    await assert.rejects(createReceiptIntakeWorkflow(h.runtime).checkManualRecovery(), /analysis must finish/);
    assert.deepEqual(h.calls.reconciledDrafts, []);
    assert.deepEqual(h.calls.enqueued, []);
  }
});

test("native intake copies the selected file without releasing the picker URI", async () => {
  const h = harness();
  h.runtime.recognizeReceiptImage = async () => nativeReceiptResult();
  h.runtime.normalizeReceiptImage = async (source, preserveSupportedBytes) => {
    assert.equal(preserveSupportedBytes, true);
    return source;
  };
  await createReceiptIntakeWorkflow(h.runtime).startReceiptSession({ uri: "file:///picked.png", fileName: "picked.png" });
  assert.deepEqual(h.calls.messages, []);
  assert.deepEqual(h.calls.retainedReceiptSources, [{ uri: "file:///picked.png", name: "picked.png" }]);
  assert.deepEqual(h.calls.releasedNormalizedReceiptSources, []);
});

test("failed native recovery exposes only verified names and image regions from the saved attempt",
  () => checkSavedRecovery(false));
test("missing totals preserve source checks and expose only photo hints",
  () => checkSavedRecovery(true));

test("manual recovery warns on foreign price evidence without treating product text as currency", async () => {
  for (const [text, marker] of [
    ["SEK", "SEK"], ["SUMA PLN 64,46", "PLN"], ["1,124 kg x 149,90 DKK/kg", "DKK"],
    ["Purchase: $ 131.09", "$"], ["-£0.25", "£"], ["GBP", "GBP"], ["117,57 PLN", "PLN"],
    ["SUB TOTAL $", "$"], ["VALOR A PAGAR R$", "R$"], ["VAT £", "£"], ["PRE$ SADIA", undefined],
    ["590211 BIO PLN Hülsenfr.", undefined], ["$PAR ROSMARIN", undefined], ["2,99 EUR", undefined],
  ] as const) await checkSavedRecovery(false, text, marker);
});

test("manual weight checks expose the printed formula region only for an unambiguous EUR charge", async () => {
  for (const kind of ["match", "wrong rate", "intervening row", "foreign"] as const) {
    await checkSavedRecovery(false, undefined, undefined, kind);
  }
});

function savedRecovery(native: NativeReceiptOcrResult) {
  const h = harness();
  const workflow = createReceiptIntakeWorkflow(h.runtime);
  const saved = createNativeReceiptSubmission({
    native, intakeId: "session-a", purchaseDay: "2026-11-12", sourceContentType: "image/jpeg",
    sourceSizeBytes: 123, sourceSha256: "a".repeat(64),
  });
  const fingerprint = createHash("sha256").update(JSON.stringify(saved)).digest("hex");
  const source = { originalName: "receipt.jpg", sha256: saved.imageSha256, sizeBytes: saved.imageSizeBytes };
  const intake = { intakeId: "session-a", state: "failed" as const, nativeFingerprint: fingerprint, source };
  h.runtime.fetchIntakeStatus = async () => intake;
  h.runtime.matchesAcceptedReceiptSource = () => true;
  h.runtime.recognizeReceiptImage = async () => { throw new Error("Must not re-recognize the image"); };
  const payload = { sessionId: intake.intakeId, originalName: source.originalName, uri: "file://receipt.jpg", nativeSubmission: saved };
  const queued = outboxRow("receipt-draft:session-a", "receipt_native_create", "failed", canonicalPayloadJson(payload));
  h.setOperation(queued);
  return { h, workflow, saved, intake, source, payload, queued };
}

test("completed Android recovery checks the queued evidence before fetching or clearing a draft", async () => {
  const { h, workflow, intake, source, payload, queued } = savedRecovery(nativeReceiptResult());
  const completed = { ...intake, state: "completed" as const, draftId: "accepted" };
  h.runtime.fetchDraft = async () => assert.fail("must not fetch an unverified draft");
  for (const patch of [
    { nativeFingerprint: undefined },
    { nativeFingerprint: "b".repeat(64) },
    { source: { ...source, sha256: "c".repeat(64) } },
    { source: { ...source, sizeBytes: 124 } },
    { source: { ...source, contentType: "image/png" as const } },
  ]) {
    h.runtime.fetchIntakeStatus = async () => ({ ...completed, ...patch });
    await assert.rejects(workflow.checkManualRecovery(), /queued Android receipt/);
  }
  h.runtime.fetchIntakeStatus = async () => completed;
  h.runtime.matchesAcceptedReceiptSource = () => false;
  await assert.rejects(workflow.checkManualRecovery(), /retained image differs/);
  h.runtime.matchesAcceptedReceiptSource = () => true;
  for (const row of [
    { ...queued, kind: "receipt_draft_create" },
    { ...queued, payload_json: "{" },
    { ...queued, payload_json: canonicalPayloadJson({ ...payload, uri: "file://unrelated.jpg" }) },
  ]) {
    h.setOperation(row);
    await assert.rejects(workflow.checkManualRecovery(), /queued Android receipt/);
  }
  assert.deepEqual(h.calls.reconciledDrafts, []);
  assert.deepEqual(h.calls.releasedReceiptSources, []);
  assert.deepEqual(h.calls.enqueued, []);
});

test("matching completed Android recovery reopens the server draft without a local image", async () => {
  const { h, workflow, intake } = savedRecovery(nativeReceiptResult());
  h.runtime.fetchIntakeStatus = async () => ({ ...intake, state: "completed", draftId: "accepted" });
  h.runtime.receiptSourceAvailable = () => false;
  h.runtime.matchesAcceptedReceiptSource = () => assert.fail("no local bytes to compare");
  h.runtime.fetchDraft = async id => reviewDraft(id);
  assert.equal(await workflow.checkManualRecovery(), null);
  assert.deepEqual(h.calls.reconciledDrafts, [
    { sessionId: "session-a", operationId: "receipt-draft:session-a", draftId: "accepted" },
  ]);
  assert.deepEqual(h.calls.screens, ["review"]);
  assert.deepEqual(h.calls.enqueued, []);
});

test("tax-tagged recovery keeps the currency warning and exposes no numeric purchase fields", async () => {
  const native = nativeReceiptResult();
  native.lines = [
    ["GBP", 750, 300],
    ["Milk", 100, 400], ["1.65 A", 750, 400],
    ["Tea", 100, 470], ["2.50 B", 750, 470],
    ["Rice", 100, 540], ["1.65 A", 750, 540],
    ["Subtotal", 100, 620], ["5.80", 750, 620],
    ["Card", 100, 700], ["5.80", 750, 700],
  ].map(([label, x, y], i) => {
    const text = String(label), left = Number(x), top = Number(y);
    const token = { id: String(i), text, corners: null, confidence: 1,
      bounds: { left, top, right: left + 150, bottom: top + 50 } };
    const elements = text.split(" ").map((word, j) => ({ ...token, text: word, id: i + "-" + j,
      bounds: { ...token.bounds, left: left + 75 * j, right: left + 75 * j + 70 } }));
    return { ...token, elements };
  });
  const { h, workflow } = savedRecovery(native);
  const check = await workflow.checkManualRecovery();
  assert.equal(check?.nonEuroMarker, "GBP");
  assert.equal(check?.missingTotal, true);
  assert.deepEqual(check?.rows.map(r => r.rawText), ["Milk", "Tea", "Rice"]);
  for (const row of check!.rows) {
    assert.deepEqual(Object.keys(row).sort(), ["rawText", "sequence", "sourceRegion", "unclearPrice"]);
  }
  assert.deepEqual(h.calls.enqueued, []);
  assert.deepEqual(h.calls.replayed, []);
});

async function checkSavedRecovery(missingTotal: boolean, text?: string, marker?: string,
  weight?: "match" | "wrong rate" | "intervening row" | "foreign") {
  const native = nativeReceiptResult();
  native.lines = [
    ...(text ? [[text, 750, 200]] : []),
    ["Milk", 100, 400], ["1,88 A", 750, 400], ["Tea", 100, 460], ["2,49 A", 750, 460],
    ...(missingTotal ? [["EUR", 750, 300], ["Rice", 100, 520], ["2,49 A", 750, 520]] : [
      ["SUMME", 100, 1000], ["9,99", 750, 1000]]),
  ].map(([text, left, top], i) => ({
    id: String(i), text: String(text), confidence: 0.6, corners: null, elements: [],
    bounds: { left: Number(left), top: Number(top), right: Number(left) + 150, bottom: Number(top) + 50 },
  }));
  if (weight) {
    const formula = ["0,500", "kg", "x", weight === "wrong rate" ? "5,00" : "4,98", weight === "foreign" ? "SEK/kg" : "EUR/kg"];
    const elements = formula.map((text, i) => ({
      id: "part-" + i, text, confidence: 1, corners: null,
      bounds: { left: 140 + i * 90, right: 220 + i * 90, top: 520, bottom: 570 },
    }));
    native.lines.push({ id: "formula", text: formula.join(" "), elements, confidence: 1, corners: null,
      bounds: { left: 140, right: 580, top: 520, bottom: 570 } });
    if (weight === "intervening row") native.lines.push({ ...native.lines[0]!, id: "extra", text: "Other",
      bounds: { left: 80, right: 135, top: 520, bottom: 565 } });
    native.lines.push({ ...native.lines[0]!, id: "footer", text: "Card", bounds: null });
    if (weight === "foreign") marker = "SEK";
  }
  const { h, workflow, saved, intake, source, payload, queued } = savedRecovery(native);
  const result = await workflow.checkManualRecovery();
  assert.equal(result?.purchaseDay, "2026-11-12");
  assert.equal(result?.rows.length, missingTotal ? 3 : 2);
  assert.equal(result?.missingTotal, missingTotal || undefined);
  assert.deepEqual(result?.rows[1]?.weightRegion, weight === "match"
    ? { page: 0, x: 0.14, y: 0.26, width: 0.44, height: 0.025 } : undefined);
  assert.equal(result?.nonEuroMarker, marker, text);
  assert.deepEqual(result?.rows[0], {
    sequence: 1, rawText: "Milk", unclearPrice: false,
    sourceRegion: { page: 0, x: 0.1, y: 0.2, width: 0.15, height: 0.025,
      price: { page: 0, x: 0.75, y: 0.2, width: 0.15, height: 0.025 } },
  });
  for (const patch of [{ nativeFingerprint: undefined }, { nativeFingerprint: "b".repeat(64) },
    { source: { ...source, sha256: "c".repeat(64) } }, { source: { ...source, sizeBytes: 122 } }]) {
    h.runtime.fetchIntakeStatus = async () => ({ ...intake, ...patch });
    assert.deepEqual(await workflow.checkManualRecovery(), { rows: [] });
  }
  h.runtime.fetchIntakeStatus = async () => intake;
  for (const patch of [{ uri: "file://other" }, { sessionId: "session-b" }, { originalName: "other.jpg" },
    { nativeSubmission: { ...saved, attemptId: "native:other" } }, { nativeSubmission: null }]) {
    h.setOperation({ ...queued, payload_json: canonicalPayloadJson({ ...payload, ...patch }) });
    assert.deepEqual(await workflow.checkManualRecovery(), { rows: [] });
  }
  h.setOperation({ ...queued, payload_json: "{" });
  assert.deepEqual(await workflow.checkManualRecovery(), { rows: [] });
  h.setOperation(queued);
  h.runtime.receiptSourceAvailable = () => false;
  assert.deepEqual(await workflow.checkManualRecovery(), { rows: [] });
  assert.deepEqual(h.calls.enqueued, []);
  assert.deepEqual(h.calls.replayed, []);
}

test("payment evidence exposes only original photo regions after a matching failed intake", async () => {
  const native = nativeReceiptResult();
  native.lines = ["Total CHF", "44.80", "Visa", "44,80", "Total en EUR", "49.78"].map((text, i) => {
    const left = i % 2 ? 750 : 100, top = 1200 + Math.floor(i / 2) * 90;
    return { id: String(i), text, confidence: 1, corners: null, elements: [],
      bounds: { left, top, right: left + 150, bottom: top + 50 } };
  });
  const { workflow, intake } = savedRecovery(native);
  const result = await workflow.checkManualRecovery();
  assert.equal(result?.nonEuroMarker, "CHF");
  assert.deepEqual(result?.rows, []);
  assert.deepEqual(result?.payment?.map(strip => strip.rawText), ["Total CHF", "Visa"]);
  for (const strip of result?.payment ?? []) {
    assert.deepEqual(Object.keys(strip).sort(), ["rawText", "sequence", "sourceRegion"]);
    assert.equal(strip.sourceRegion?.price?.x, 0.75);
  }
  intake.nativeFingerprint = "b".repeat(64);
  assert.equal((await workflow.checkManualRecovery())?.payment, undefined);
});

test("bilingual total recovery exposes one original strip without an editable amount", async () => {
  const native = nativeReceiptResult();
  native.lines = ["TOTA(A)L", "69,10"].map((text, i) => {
    const left = i ? 760 : 100;
    return { id: String(i), text, confidence: 1, corners: null, elements: [],
      bounds: { left, top: 1350, right: left + 150, bottom: 1400 } };
  });
  const { workflow, intake } = savedRecovery(native);
  const check = await workflow.checkManualRecovery();
  assert.deepEqual(check?.rows, []);
  assert.equal(check?.payment?.length, 1);
  assert.equal(check?.payment?.[0]?.rawText, "TOTA(A)L");
  assert.equal(check?.payment?.[0]?.sourceRegion?.price?.x, 0.76);
  assert.equal(JSON.stringify(check).includes("69,10"), false);
  intake.nativeFingerprint = "b".repeat(64);
  assert.equal((await workflow.checkManualRecovery())?.payment, undefined);
});
