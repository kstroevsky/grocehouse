import assert from "node:assert/strict";
import test from "node:test";
import { ReceiptIntakePendingError, type ReviewDraft } from "../../../api";
import { canonicalPayloadJson, type OutboxRecord, type ReplayDispatchResult } from "../../../offline/outbox";
import type { ReceiptSessionRow } from "../../../localDb";
import {
  createReceiptIntakeWorkflow,
  type PendingRecoveryUpload,
  type ReceiptIntakeWorkflowRuntime,
} from "../receiptIntakeWorkflow";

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
        status: "review" as const,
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
      return operation;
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
  assert.deepEqual(h.calls.messages, ["Receipt image restored"]);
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
      assert.deepEqual(h.calls.lookedUp, ["receipt-draft:session-a", "receipt-draft:session-a"]);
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
