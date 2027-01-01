import assert from "node:assert/strict";
import test from "node:test";
import { createNativeReceiptSubmission, nativeReceiptFingerprint } from "../../receipts/intake/createNativeReceiptSubmission";
import { ApiRequestError } from "../../api/request";
import type { ReceiptIntakeStatus } from "../../api/receipts";
import {
  dispatchOutboxOperation,
  InvalidOutboxOperationError,
  replayFailureState,
  serializeOutboxPayload,
  type OutboxRecord,
  type ReplayDispatchResult,
} from "../outbox";
import {
  createMobileReplayTransport,
  createOutboxReplayCoordination,
  createOutboxReplayCoordinator,
  type OutboxReplayRuntime,
} from "../outboxReplay";

function row(operationId: string): OutboxRecord {
  return {
    operation_id: operationId,
    kind: "receipt_draft_create",
    payload_json: "{}",
    payload_hash: `hash:${operationId}`,
    event_at: "2026-11-22T12:00:00.000Z",
    state: "pending",
    attempts: 0,
    last_error: null,
  };
}

function draftResult(operationId: string): ReplayDispatchResult {
  return {
    kind: "receipt_draft_create",
    result: { id: `draft:${operationId}` },
    payload: {
      sessionId: `session:${operationId}`,
      uri: `file:///receipt-sources/${operationId}.jpg`,
      originalName: `${operationId}.jpg`,
    },
  };
}

function recoveryUploadResult(operationId: string): ReplayDispatchResult {
  return {
    kind: "receipt_recovery_photo_upload",
    result: { id: `photo:${operationId}` },
    payload: {
      draftId: "draft-1",
      photoId: `photo:${operationId}`,
      uri: `file:///recovery-sources/${operationId}.jpg`,
      originalName: `${operationId}.jpg`,
    },
  };
}

function makeRuntime(rows: OutboxRecord[]) {
  const events: string[] = [];
  const runtime: OutboxReplayRuntime = {
    pendingRows: async () => {
      events.push("pendingRows");
      return rows;
    },
    claim: async (operationId) => {
      events.push(`claim:${operationId}`);
      return true;
    },
    dispatch: async (queued) => {
      events.push(`dispatch:${queued.operation_id}`);
      return draftResult(queued.operation_id);
    },
    apply: async (_dispatched, queued) => {
      events.push(`apply:${queued.operation_id}`);
    },
    clear: async (operationId) => {
      events.push(`clear:${operationId}`);
    },
    markFailed: async (operationId, error) => {
      events.push(`failed:${operationId}:${error}`);
    },
    markPending: async (operationId, error) => {
      events.push(`pending:${operationId}:${error}`);
    },
    releaseRecoveryPhotoSource: (uri) => {
      events.push(`release:${uri}`);
    },
  };
  return { events, runtime };
}

test("mobile replay prepares historical receipt and recovery uploads before transport", async () => {
  const preparedSources: Array<{ uri: string; originalName: string }> = [];
  const releasedSources: string[] = [];
  const receiptUploads: unknown[] = [];
  const recoveryUploads: unknown[] = [];
  const transport = createMobileReplayTransport({
    prepareReceiptUpload: async (source) => {
      preparedSources.push(source);
      const isHeic = source.originalName.toLowerCase().endsWith(".heic");
      return {
        uri: isHeic ? "file:///normalized/legacy.jpg" : source.uri,
        originalName: isHeic ? "legacy.jpg" : source.originalName,
        contentType: isHeic ? "image/jpeg" : "image/png",
        release: () => releasedSources.push(source.uri),
      };
    },
    createImageDraft: async (args) => {
      receiptUploads.push(args);
      return { id: "draft-legacy" };
    },
    uploadRecoveryPhoto: async (args) => {
      recoveryUploads.push(args);
      return { id: "photo-legacy" };
    },
  });

  await transport.createReceiptDraft({
    sessionId: "session-legacy",
    uri: "file:///queued/receipt.heic",
    originalName: "Receipt.HEIC",
    operationId: "receipt-draft:session-legacy",
    eventAt: "2026-11-24T10:00:00.000Z",
    attempts: 0,
  });
  await transport.uploadRecoveryPhoto({
    draftId: "draft-legacy",
    photoId: "photo-legacy",
    uri: "file:///queued/fallback.jpg",
    originalName: "fallback.jpg",
    operationId: "recovery-photo-photo-legacy",
    eventAt: "2026-11-24T10:01:00.000Z",
  });

  assert.deepEqual(preparedSources, [
    { uri: "file:///queued/receipt.heic", originalName: "Receipt.HEIC" },
    { uri: "file:///queued/fallback.jpg", originalName: "fallback.jpg" },
  ]);
  assert.deepEqual(receiptUploads, [{
    intakeId: "session-legacy",
    uri: "file:///normalized/legacy.jpg",
    originalName: "legacy.jpg",
    contentType: "image/jpeg",
  }]);
  assert.deepEqual(recoveryUploads, [{
    draftId: "draft-legacy",
    photoId: "photo-legacy",
    uri: "file:///queued/fallback.jpg",
    originalName: "fallback.jpg",
    contentType: "image/png",
  }]);
  assert.deepEqual(releasedSources, ["file:///queued/receipt.heic", "file:///queued/fallback.jpg"]);
});

test("mobile replay maps printed-total edits to the guarded receipt API", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  globalThis.fetch = (async (input, init) => {
    requests.push({ input, init });
    return new Response(JSON.stringify({
      draft: { id: "draft /one", reviewRevision: 5, printedTotal: { currency: "EUR", minor: 500 } },
    }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const result = await createMobileReplayTransport().updateDraftPrintedTotal({
      draftId: "draft /one",
      printedTotalMinor: 500,
      textEntryCharacters: 4,
      reviewRevision: 4,
      operationId: "printed-total-operation-1",
      eventAt: "2026-11-24T10:00:00.000Z",
    });

    assert.deepEqual(result, {
      id: "draft /one",
      reviewRevision: 5,
      printedTotal: { currency: "EUR", minor: 500 },
    });
    assert.equal(new URL(String(requests[0]?.input)).pathname.endsWith("/receipt-drafts/draft%20%2Fone/printed-total"), true);
    assert.equal(requests[0]?.init?.method, "PATCH");
    assert.deepEqual(JSON.parse(String(requests[0]?.init?.body)), {
      printedTotalMinor: 500,
      textEntryCharacters: 4,
      operationId: "printed-total-operation-1",
      reviewRevision: 4,
      eventAt: "2026-11-24T10:00:00.000Z",
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function nativeReplayFixture(sessionId: string) {
  const submission = createNativeReceiptSubmission({
    intakeId: sessionId, purchaseDay: "2026-11-22",
    sourceContentType: "image/png", sourceSizeBytes: 123, sourceSha256: "a".repeat(64),
    native: {
      engine: "mlkit-latin-bundled", imageWidth: 800, imageHeight: 600, rotationDegrees: 0,
      coordinateSystem: "mlkit-image-pixels",
      lines: [{ id: "l1", text: "SUMME", bounds: { left: 10, top: 10, right: 100, bottom: 60 },
        corners: null, confidence: 0.9, elements: [] }],
    },
  });
  const source = { originalName: "receipt.png", sha256: submission.imageSha256, sizeBytes: 123, contentType: "image/png" };
  const intake = { intakeId: sessionId, state: "completed" as const, draftId: "draft-id",
    nativeFingerprint: nativeReceiptFingerprint(submission), source };
  return { submission, source, intake };
}

test("native replay checks the accepted file identity before loading its review", async () => {
  const sessionId = "session-native-replay";
  const { submission, source, intake } = nativeReplayFixture(sessionId);
  let reads = 0;
  const transport = createMobileReplayTransport({
    fetchReceiptIntakeStatus: async () => intake,
    fetchDraft: async () => { reads++; return { id: "draft-id" } as Awaited<ReturnType<typeof import("../../api").fetchDraft>>; },
    createNativeImageDraft: async () => { throw new Error("unexpected resubmission"); },
  });
  const retry = () => transport.createReceiptDraft({
    sessionId, originalName: source.originalName, uri: "file:///saved.png", nativeSubmission: submission,
    operationId: "receipt-draft:" + sessionId, attempts: 1, eventAt: "2026-11-22T12:00:00.000Z",
  });
  for (const change of [{ sizeBytes: 124 }, { contentType: "image/jpeg" }, { sha256: "b".repeat(64) }]) {
    intake.source = { ...source, ...change };
    await assert.rejects(retry(), InvalidOutboxOperationError);
  }
  assert.equal(reads, 0);
  intake.source = source;
  assert.deepEqual(await retry(), { id: "draft-id" });
  assert.equal(reads, 1);
});

test("retry checks both receipt files before reconciling a lost response", async () => {
  const sessionId = "paired-receipt";
  const hash = "b".repeat(64);
  let accepted: string | undefined;
  let retries = 0;
  const transport = createMobileReplayTransport({
    fetchReceiptIntakeStatus: async () => ({ intakeId: sessionId, state: "completed", originalSha256: accepted }),
    retryAcceptedReceiptIntake: async () => { retries++; return { id: "saved" }; },
    receiptSourceAvailable: () => false,
  });
  const retry = () => transport.createReceiptDraft({
    sessionId, originalName: "receipt.jpg", uri: `file:///receipt-sources/receipt-pair.heic-${hash}.jpg`,
    operationId: "receipt-draft:" + sessionId, attempts: 1, eventAt: "2026-11-22T12:00:00.000Z",
  });
  await assert.rejects(retry(), InvalidOutboxOperationError);
  accepted = "a".repeat(64);
  await assert.rejects(retry(), InvalidOutboxOperationError);
  assert.equal(retries, 0);
  accepted = hash;
  assert.deepEqual(await retry(), { id: "saved" });
  assert.equal(retries, 1);
});

test("replayed receipt draft reconciles an accepted intake before preparing historical bytes", async () => {
  const events: string[] = [];
  const acceptedDraft = { id: "draft-existing" };
  const overrides = {
    retryAcceptedReceiptIntake: async (sessionId: string) => {
      events.push(`retry:${sessionId}`);
      return acceptedDraft;
    },
    prepareReceiptUpload: async () => {
      events.push("prepare");
      throw new Error("historical receipt bytes should not be prepared after acceptance");
    },
    createImageDraft: async () => {
      events.push("upload");
      return { id: "draft-duplicate" };
    },
  };
  const transport = createMobileReplayTransport(overrides);
  const payload = {
    sessionId: "session-accepted",
    uri: "file:///queued/receipt.heic",
    originalName: "Receipt.HEIC",
  };
  const serialized = serializeOutboxPayload(payload);

  const dispatched = await dispatchOutboxOperation({
    operation_id: "receipt-draft:session-accepted",
    kind: "receipt_draft_create",
    payload_json: serialized.payloadJson,
    payload_hash: serialized.payloadHash,
    event_at: "2026-11-24T10:00:00.000Z",
    state: "pending",
    attempts: 1,
    last_error: "response lost",
  }, transport);

  assert.equal(dispatched.kind, "receipt_draft_create");
  assert.equal(dispatched.result, acceptedDraft);
  assert.deepEqual(events, ["retry:session-accepted"]);
});

test("replayed receipt draft prepares and uploads when no accepted intake exists", async () => {
  const events: string[] = [];
  const overrides = {
    retryAcceptedReceiptIntake: async (sessionId: string) => {
      events.push(`retry:${sessionId}`);
      return null;
    },
    prepareReceiptUpload: async (source: { uri: string; originalName: string }) => {
      events.push(`prepare:${source.originalName}`);
      return {
        uri: "file:///normalized/receipt.jpg",
        originalName: "receipt.jpg",
        contentType: "image/jpeg" as const,
        release: () => events.push("release"),
      };
    },
    createImageDraft: async (args: { intakeId: string }) => {
      events.push(`upload:${args.intakeId}`);
      return { id: "draft-created" };
    },
  };
  const transport = createMobileReplayTransport(overrides);
  const payload = {
    sessionId: "session-unsent",
    uri: "file:///queued/receipt.heic",
    originalName: "Receipt.HEIC",
  };
  const serialized = serializeOutboxPayload(payload);

  const dispatched = await dispatchOutboxOperation({
    operation_id: "receipt-draft:session-unsent",
    kind: "receipt_draft_create",
    payload_json: serialized.payloadJson,
    payload_hash: serialized.payloadHash,
    event_at: "2026-11-24T10:00:00.000Z",
    state: "pending",
    attempts: 1,
    last_error: "offline",
  }, transport);

  assert.equal(dispatched.kind, "receipt_draft_create");
  assert.deepEqual(events, [
    "retry:session-unsent",
    "prepare:Receipt.HEIC",
    "upload:session-unsent",
    "release",
  ]);
});

test("replayed receipt draft validates retained media after reconciliation finds no accepted intake", async () => {
  const events: string[] = [];
  const transport = createMobileReplayTransport({
    retryAcceptedReceiptIntake: async (sessionId: string) => {
      events.push(`retry:${sessionId}`);
      return null;
    },
    receiptSourceAvailable: (uri: string) => {
      events.push(`available:${uri}`);
      return false;
    },
    prepareReceiptUpload: async () => {
      events.push("prepare");
      throw new Error("missing retained media must fail before preparation");
    },
    createImageDraft: async () => {
      events.push("upload");
      return { id: "draft-duplicate" };
    },
  });
  const payload = {
    sessionId: "session-missing-after-retry",
    uri: "file:///queued/missing-receipt.heic",
    originalName: "missing-receipt.heic",
  };
  const serialized = serializeOutboxPayload(payload);

  await assert.rejects(
    dispatchOutboxOperation({
      operation_id: "receipt-draft:session-missing-after-retry",
      kind: "receipt_draft_create",
      payload_json: serialized.payloadJson,
      payload_hash: serialized.payloadHash,
      event_at: "2026-11-24T10:02:00.000Z",
      state: "pending",
      attempts: 1,
      last_error: "response lost",
    }, transport),
    InvalidOutboxOperationError,
  );

  assert.deepEqual(events, [
    "retry:session-missing-after-retry",
    "available:file:///queued/missing-receipt.heic",
  ]);
});

test("successful replay claims, dispatches, applies, then clears the row", async () => {
  const { events, runtime } = makeRuntime([row("one")]);

  const result = await createOutboxReplayCoordinator(runtime).replayQueuedOperations();

  assert.deepEqual(result, { succeeded: 1, failed: 0 });
  assert.deepEqual(events, [
    "pendingRows",
    "claim:one",
    "dispatch:one",
    "apply:one",
    "clear:one",
  ]);
});

test("overlapping queue replays drain work queued while the first dispatch is in flight", async () => {
  const events: string[] = [];
  const pending = [row("one")];
  let releaseFirst!: () => void;
  const firstDispatch = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let firstDispatchStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    firstDispatchStarted = resolve;
  });
  const runtime: OutboxReplayRuntime = {
    pendingRows: async () => pending.filter((queued) => queued.state === "pending"),
    claim: async (operationId) => {
      const queued = pending.find((item) => item.operation_id === operationId);
      if (!queued || queued.state !== "pending") return false;
      queued.state = "sending";
      return true;
    },
    dispatch: async (queued) => {
      events.push(`dispatch:${queued.operation_id}`);
      if (queued.operation_id === "one") {
        firstDispatchStarted();
        await firstDispatch;
      }
      return draftResult(queued.operation_id);
    },
    apply: async () => undefined,
    clear: async (operationId) => {
      const index = pending.findIndex((item) => item.operation_id === operationId);
      if (index >= 0) pending.splice(index, 1);
    },
    markFailed: async () => undefined,
    markPending: async (operationId) => {
      const queued = pending.find((item) => item.operation_id === operationId);
      if (queued) queued.state = "pending";
    },
    releaseRecoveryPhotoSource: () => undefined,
  };
  const coordinator = createOutboxReplayCoordinator(runtime);

  const firstReplay = coordinator.replayQueuedOperations();
  await firstStarted;
  pending.push(row("two"));
  const overlappingReplay = coordinator.replayQueuedOperations();
  releaseFirst();

  const [firstResult, overlappingResult] = await Promise.all([firstReplay, overlappingReplay]);

  assert.deepEqual(firstResult, { succeeded: 2, failed: 0 });
  assert.deepEqual(overlappingResult, { succeeded: 2, failed: 0 });
  assert.deepEqual(events, ["dispatch:one", "dispatch:two"]);
  assert.deepEqual(pending, []);
});

test("separate coordinators share one drain across bulk and targeted replay", async () => {
  const events: string[] = [];
  const pending = [row("one")];
  let releaseFirst!: () => void;
  const firstDispatch = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let firstDispatchStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    firstDispatchStarted = resolve;
  });
  const runtime: OutboxReplayRuntime = {
    pendingRows: async () => pending.filter((queued) => queued.state === "pending"),
    claim: async (operationId) => {
      const queued = pending.find((item) => item.operation_id === operationId);
      if (!queued || queued.state !== "pending") return false;
      queued.state = "sending";
      return true;
    },
    dispatch: async (queued) => {
      events.push(`dispatch:${queued.operation_id}`);
      if (queued.operation_id === "one") {
        firstDispatchStarted();
        await firstDispatch;
      }
      return draftResult(queued.operation_id);
    },
    apply: async () => undefined,
    clear: async (operationId) => {
      const index = pending.findIndex((item) => item.operation_id === operationId);
      if (index >= 0) pending.splice(index, 1);
    },
    markFailed: async () => undefined,
    markPending: async (operationId) => {
      const queued = pending.find((item) => item.operation_id === operationId);
      if (queued) queued.state = "pending";
    },
    releaseRecoveryPhotoSource: () => undefined,
  };
  const coordination = createOutboxReplayCoordination();
  const bulkCoordinator = createOutboxReplayCoordinator(runtime, coordination);
  const targetedCoordinator = createOutboxReplayCoordinator(runtime, coordination);

  const bulkReplay = bulkCoordinator.replayQueuedOperations();
  await firstStarted;
  pending.push(row("two"));
  const targetedReplay = targetedCoordinator.replayThroughOperation("two");
  releaseFirst();

  const [bulkResult, targetedResult] = await Promise.all([bulkReplay, targetedReplay]);

  assert.deepEqual(bulkResult, { succeeded: 2, failed: 0 });
  assert.equal(targetedResult?.kind, "receipt_draft_create");
  assert.equal(targetedResult?.payload.sessionId, "session:two");
  assert.deepEqual(events, ["dispatch:one", "dispatch:two"]);
  assert.deepEqual(pending, []);
});

test("targeted replay resolves after its row clears while the shared bulk drain continues", async () => {
  const pending = [row("target"), row("later")];
  let laterDispatchStarted!: () => void;
  const laterStarted = new Promise<void>((resolve) => {
    laterDispatchStarted = resolve;
  });
  let releaseLaterDispatch!: () => void;
  const laterDispatch = new Promise<void>((resolve) => {
    releaseLaterDispatch = resolve;
  });
  const runtime: OutboxReplayRuntime = {
    pendingRows: async () => pending.filter((queued) => queued.state === "pending"),
    claim: async (operationId) => {
      const queued = pending.find((item) => item.operation_id === operationId);
      if (!queued || queued.state !== "pending") return false;
      queued.state = "sending";
      return true;
    },
    dispatch: async (queued) => {
      if (queued.operation_id === "later") {
        laterDispatchStarted();
        await laterDispatch;
      }
      return draftResult(queued.operation_id);
    },
    apply: async () => undefined,
    clear: async (operationId) => {
      const index = pending.findIndex((item) => item.operation_id === operationId);
      if (index >= 0) pending.splice(index, 1);
    },
    markFailed: async () => undefined,
    markPending: async (operationId) => {
      const queued = pending.find((item) => item.operation_id === operationId);
      if (queued) queued.state = "pending";
    },
    releaseRecoveryPhotoSource: () => undefined,
  };
  const coordination = createOutboxReplayCoordination();
  const bulkCoordinator = createOutboxReplayCoordinator(runtime, coordination);
  const targetedCoordinator = createOutboxReplayCoordinator(runtime, coordination);

  const bulkReplay = bulkCoordinator.replayQueuedOperations();
  const targetedReplay = targetedCoordinator.replayThroughOperation("target");
  await laterStarted;
  const completion = await Promise.race([
    targetedReplay.then((result) => ({ settled: true as const, result })),
    new Promise<{ settled: false }>((resolve) => setImmediate(() => resolve({ settled: false }))),
  ]);

  releaseLaterDispatch();
  const bulkResult = await bulkReplay;

  assert.equal(completion.settled, true);
  if (completion.settled) {
    assert.equal(completion.result?.kind, "receipt_draft_create");
    assert.equal(completion.result?.payload.sessionId, "session:target");
  }
  assert.deepEqual(bulkResult, { succeeded: 2, failed: 0 });
  assert.deepEqual(pending, []);
});

test("later shared-drain read failure does not reject an already-cleared target", async () => {
  const pending = [row("target")];
  let pendingReads = 0;
  let targetDispatchStarted!: () => void;
  const targetStarted = new Promise<void>((resolve) => {
    targetDispatchStarted = resolve;
  });
  let releaseTargetDispatch!: () => void;
  const targetDispatch = new Promise<void>((resolve) => {
    releaseTargetDispatch = resolve;
  });
  const runtime: OutboxReplayRuntime = {
    pendingRows: async () => {
      pendingReads += 1;
      if (pendingReads > 1) throw new Error("later queue read failed");
      return pending.filter((queued) => queued.state === "pending");
    },
    claim: async (operationId) => {
      const queued = pending.find((item) => item.operation_id === operationId);
      if (!queued || queued.state !== "pending") return false;
      queued.state = "sending";
      return true;
    },
    dispatch: async (queued) => {
      targetDispatchStarted();
      await targetDispatch;
      return draftResult(queued.operation_id);
    },
    apply: async () => undefined,
    clear: async (operationId) => {
      const index = pending.findIndex((item) => item.operation_id === operationId);
      if (index >= 0) pending.splice(index, 1);
    },
    markFailed: async () => undefined,
    markPending: async (operationId) => {
      const queued = pending.find((item) => item.operation_id === operationId);
      if (queued) queued.state = "pending";
    },
    releaseRecoveryPhotoSource: () => undefined,
  };
  const coordination = createOutboxReplayCoordination();
  const bulkCoordinator = createOutboxReplayCoordinator(runtime, coordination);
  const targetedCoordinator = createOutboxReplayCoordinator(runtime, coordination);

  const bulkReplay = bulkCoordinator.replayQueuedOperations();
  const bulkOutcome = bulkReplay.then(
    () => null,
    (reason: unknown) => reason,
  );
  await targetStarted;
  const targetedReplay = targetedCoordinator.replayThroughOperation("target");
  releaseTargetDispatch();

  const targetedResult = await targetedReplay;
  const laterFailure = await bulkOutcome;

  assert.equal(targetedResult?.kind, "receipt_draft_create");
  assert.equal(targetedResult?.payload.sessionId, "session:target");
  assert.deepEqual(pending, []);
  assert.equal(pendingReads, 2);
  assert.match(laterFailure instanceof Error ? laterFailure.message : String(laterFailure), /later queue read failed/);
});

test("replay keeps dispatch outside the local mutation boundary and commits apply with clear", async () => {
  const { events, runtime } = makeRuntime([row("one")]);
  runtime.serializeLocalMutation = async (work) => {
    events.push("mutation-start");
    const result = await work();
    events.push("mutation-end");
    return result;
  };

  const result = await createOutboxReplayCoordinator(runtime).replayQueuedOperations();

  assert.deepEqual(result, { succeeded: 1, failed: 0 });
  assert.deepEqual(events, [
    "pendingRows",
    "claim:one",
    "dispatch:one",
    "mutation-start",
    "apply:one",
    "clear:one",
    "mutation-end",
  ]);
});

test("recovery upload releases retained media only after apply and clear succeed", async () => {
  const { events, runtime } = makeRuntime([row("recovery")]);
  runtime.dispatch = async (queued) => {
    events.push(`dispatch:${queued.operation_id}`);
    return recoveryUploadResult(queued.operation_id);
  };

  const result = await createOutboxReplayCoordinator(runtime).replayQueuedOperations();

  assert.deepEqual(result, { succeeded: 1, failed: 0 });
  assert.deepEqual(events, [
    "pendingRows",
    "claim:recovery",
    "dispatch:recovery",
    "apply:recovery",
    "clear:recovery",
    "release:file:///recovery-sources/recovery.jpg",
  ]);
});

test("retryable replay failures return the claimed row to pending", async () => {
  const { events, runtime } = makeRuntime([row("retry")]);
  runtime.dispatch = async (queued) => {
    events.push(`dispatch:${queued.operation_id}`);
    throw new Error("offline");
  };

  const result = await createOutboxReplayCoordinator(runtime).replayQueuedOperations();

  assert.deepEqual(result, { succeeded: 0, failed: 1 });
  assert.deepEqual(events, [
    "pendingRows",
    "claim:retry",
    "dispatch:retry",
    "pending:retry:offline",
  ]);
});

test("malformed HTTP replay failures mark the row failed", async () => {
  const { events, runtime } = makeRuntime([row("malformed")]);
  runtime.dispatch = async (queued) => {
    events.push(`dispatch:${queued.operation_id}`);
    throw Object.assign(new Error("bad request"), { status: 400 });
  };

  const result = await createOutboxReplayCoordinator(runtime).replayQueuedOperations();

  assert.deepEqual(result, { succeeded: 0, failed: 1 });
  assert.deepEqual(events, [
    "pendingRows",
    "claim:malformed",
    "dispatch:malformed",
    "failed:malformed:bad request",
  ]);
});

test("retryable HTTP replay failures return the claimed row to pending", async () => {
  const { events, runtime } = makeRuntime([row("unavailable")]);
  runtime.dispatch = async (queued) => {
    events.push(`dispatch:${queued.operation_id}`);
    throw Object.assign(new Error("unavailable"), { status: 503 });
  };

  const result = await createOutboxReplayCoordinator(runtime).replayQueuedOperations();

  assert.deepEqual(result, { succeeded: 0, failed: 1 });
  assert.deepEqual(events, [
    "pendingRows",
    "claim:unavailable",
    "dispatch:unavailable",
    "pending:unavailable:unavailable",
  ]);
});

test("invalid durable commands mark the row failed", async () => {
  const { events, runtime } = makeRuntime([row("invalid")]);
  runtime.dispatch = async (queued) => {
    events.push(`dispatch:${queued.operation_id}`);
    throw new InvalidOutboxOperationError("invalid payload");
  };

  const result = await createOutboxReplayCoordinator(runtime).replayQueuedOperations();

  assert.deepEqual(result, { succeeded: 0, failed: 1 });
  assert.deepEqual(events, [
    "pendingRows",
    "claim:invalid",
    "dispatch:invalid",
    "failed:invalid:invalid payload",
  ]);
});

test("retrying one purchase clears its telemetry but counts only the purchase as recovered", async () => {
  const { events, runtime } = makeRuntime([
    { ...row("purchase"), kind: "receipt_manual_draft_create" },
    { ...row("retry"), kind: "receipt_retry_action" },
    { ...row("press"), kind: "receipt_review_control_press" },
  ]);
  const result = await createOutboxReplayCoordinator(runtime).replayQueuedOperations();
  assert.deepEqual(events.filter(event => event.startsWith("clear:")), ["clear:purchase", "clear:retry", "clear:press"]);
  assert.deepEqual(result, { succeeded: 1, failed: 0 });
});

test("queue replay stops after the first failed row", async () => {
  const { events, runtime } = makeRuntime([row("one"), row("two"), row("three")]);
  runtime.dispatch = async (queued) => {
    events.push(`dispatch:${queued.operation_id}`);
    if (queued.operation_id === "two") throw new Error("temporary failure");
    return draftResult(queued.operation_id);
  };

  const result = await createOutboxReplayCoordinator(runtime).replayQueuedOperations();

  assert.deepEqual(result, { succeeded: 1, failed: 1 });
  assert.deepEqual(events, [
    "pendingRows",
    "claim:one",
    "dispatch:one",
    "apply:one",
    "clear:one",
    "claim:two",
    "dispatch:two",
    "pending:two:temporary failure",
  ]);
});

test("replay through target preserves queue order and stops at the target", async () => {
  const { events, runtime } = makeRuntime([row("one"), row("target"), row("after")]);

  const result = await createOutboxReplayCoordinator(runtime).replayThroughOperation("target");

  assert.equal(result?.kind, "receipt_draft_create");
  assert.deepEqual(events, [
    "pendingRows",
    "claim:one",
    "dispatch:one",
    "apply:one",
    "clear:one",
    "claim:target",
    "dispatch:target",
    "apply:target",
    "clear:target",
  ]);
});

test("bulk replay requests scheduled gating while targeted replay can bypass it", async () => {
  const queued = row("scheduled");
  const includeScheduledRequests: boolean[] = [];
  const { runtime } = makeRuntime([queued]);
  runtime.pendingRows = async (options) => {
    includeScheduledRequests.push(options?.includeScheduled ?? true);
    return options?.includeScheduled ? [queued] : [];
  };

  const coordinator = createOutboxReplayCoordinator(runtime);
  assert.deepEqual(await coordinator.replayQueuedOperations(), { succeeded: 0, failed: 0 });
  assert.deepEqual(includeScheduledRequests, [false]);

  const targeted = await coordinator.replayThroughOperation(queued.operation_id);
  assert.equal(targeted?.kind, "receipt_draft_create");
  assert.deepEqual(includeScheduledRequests, [false, true]);
});

test("explicit queue retry includes scheduled work once and keeps automatic backoff after another failure", async () => {
  const { runtime, events } = makeRuntime([]);
  const scheduled = row("scheduled");
  const later = row("later");
  const reads: boolean[] = [];
  runtime.pendingRows = async options => {
    reads.push(Boolean(options?.includeScheduled));
    return options?.includeScheduled ? [scheduled, later] : [];
  };
  runtime.dispatch = async item => {
    events.push("dispatch:" + item.operation_id);
    throw new Error("offline");
  };
  const coordinator = createOutboxReplayCoordinator(runtime);
  assert.deepEqual(await coordinator.replayQueuedOperations(), { succeeded: 0, failed: 0 });
  assert.deepEqual(await coordinator.replayQueuedOperations("retry"), { succeeded: 0, failed: 1 });
  assert.deepEqual(await coordinator.replayQueuedOperations(), { succeeded: 0, failed: 0 });
  assert.deepEqual(reads, [false, true, false]);
  assert.deepEqual(events.filter(event => event.startsWith("dispatch:")), ["dispatch:scheduled"]);
});

test("replay through target returns null when an earlier row fails", async () => {
  const { events, runtime } = makeRuntime([row("blocker"), row("target")]);
  runtime.dispatch = async (queued) => {
    events.push(`dispatch:${queued.operation_id}`);
    throw new Error("blocked");
  };

  const result = await createOutboxReplayCoordinator(runtime).replayThroughOperation("target");

  assert.equal(result, null);
  assert.deepEqual(events, [
    "pendingRows",
    "claim:blocker",
    "dispatch:blocker",
    "pending:blocker:blocked",
  ]);
});

test("failed claim stops replay without changing row failure state", async () => {
  const { events, runtime } = makeRuntime([row("claimed-elsewhere"), row("after")]);
  runtime.claim = async (operationId) => {
    events.push(`claim:${operationId}`);
    return false;
  };

  const result = await createOutboxReplayCoordinator(runtime).replayQueuedOperations();

  assert.deepEqual(result, { succeeded: 0, failed: 1 });
  assert.deepEqual(events, [
    "pendingRows",
    "claim:claimed-elsewhere",
  ]);
});


test("manual purchase replay reloads authoritative review and retains identity if loading fails", async () => {
  const calls: string[] = [];
  const initial = { id: "draft-manual", status: "review", reviewRevision: 1 } as Awaited<ReturnType<typeof import("../../api").fetchDraft>>;
  const latest = { ...initial, status: "confirmed", reviewRevision: 4 };
  let failRead = true;
  const transport = createMobileReplayTransport({
    createManualReceiptDraft: async (request) => { calls.push(request.operationId); return initial; },
    fetchDraft: async (id) => {
      calls.push(id);
      if (failRead) throw Object.assign(new Error("expired session"), { status: 401 });
      return latest;
    },
    prepareReceiptUpload: async () => { throw new Error("manual entry must not upload media"); },
  });
  const operationId = "receipt-manual:session-1";
  const evidence = { storeName: "Market", purchasedAt: "2026-12-02T10:00:00.000Z", printedTotalMinor: 199,
    lines: [{ label: "Apple", quantity: { value: 1, unit: "piece" as const }, paidMinor: 199 }] };
  const queued = { ...row(operationId), kind: "receipt_manual_draft_create", ...(() => {
    const serialized = serializeOutboxPayload({ sessionId: "session-1", evidence });
    return { payload_json: serialized.payloadJson, payload_hash: serialized.payloadHash };
  })() };
  await assert.rejects(dispatchOutboxOperation(queued, transport), (error) => replayFailureState(error) === "pending");
  failRead = false;
  const dispatched = await dispatchOutboxOperation({ ...queued, attempts: 1 }, transport);
  assert.deepEqual(dispatched.result, latest);
  assert.deepEqual(calls, [operationId, initial.id, operationId, initial.id]);
});


test("manual recovery verifies saved Android and HEIC evidence before writing or reopening a completed intake", async () => {
  const sessionId = "session-native-recovery";
  const { submission, intake } = nativeReplayFixture(sessionId);
  const originalSha256 = "b".repeat(64);
  const operationId = `receipt-manual-recovery:${sessionId}`;
  const evidence = { storeName: "Market", purchasedAt: "2026-12-02T10:00:00.000Z", printedTotalMinor: 199,
    lines: [{ label: "Apple", quantity: { value: 1, unit: "piece" }, paidMinor: 199 }] };
  const serialized = serializeOutboxPayload({
    sessionId, originalName: "receipt.png", nativeSubmission: submission, evidence,
    uri: `file:///receipt-sources/receipt-pair.heic-${originalSha256}.jpg`,
  });
  const queued = { ...row(operationId), attempts: 1, kind: "receipt_manual_intake_recover",
    payload_json: serialized.payloadJson, payload_hash: serialized.payloadHash };
  const completed = { ...intake, originalSha256 };
  const failed = { ...completed, state: "failed" as const, draftId: undefined };
  let status: ReceiptIntakeStatus = completed;
  const calls: string[] = [];
  let winner = completed;
  const transport = createMobileReplayTransport({
    fetchReceiptIntakeStatus: async () => { calls.push("status"); return status; },
    recoverFailedReceiptIntake: async (id, body) => {
      calls.push("write");
      assert.equal(id, sessionId);
      assert.deepEqual(body, { ...evidence, operationId });
      status = winner;
      throw new ApiRequestError("completed elsewhere", 409);
    },
    fetchDraft: async id => {
      calls.push("draft");
      assert.equal(id, intake.draftId);
      return { id } as Awaited<ReturnType<typeof import("../../api").fetchDraft>>;
    },
  });
  const retry = () => dispatchOutboxOperation(queued, transport);
  for (const patch of [{ nativeFingerprint: undefined }, { originalSha256: undefined },
    { source: { ...intake.source, sizeBytes: 124 } }]) {
    status = { ...failed, ...patch };
    await assert.rejects(retry(), InvalidOutboxOperationError);
    assert.deepEqual(calls.splice(0), ["status"]);
  }
  const { runtime, events } = makeRuntime([queued]);
  runtime.dispatch = item => dispatchOutboxOperation(item, transport);
  const replay = createOutboxReplayCoordinator(runtime);
  status = { ...failed, state: "processing" };
  await replay.replayQueuedOperations();
  assert.ok(events.some(event => event.startsWith("pending:")));
  status = { ...completed, nativeFingerprint: "d".repeat(64) };
  await replay.replayQueuedOperations();
  assert.ok(events.some(event => event.startsWith("failed:")));
  assert.ok(!events.some(event => event.startsWith("apply:") || event.startsWith("clear:")));
  assert.deepEqual(calls.splice(0), ["status", "status"]);

  status = completed;
  await retry();
  assert.deepEqual(calls.splice(0), ["status", "draft"]);
  status = failed;
  winner = { ...completed, nativeFingerprint: "c".repeat(64) };
  await assert.rejects(retry(), InvalidOutboxOperationError);
  assert.deepEqual(calls.splice(0), ["status", "write", "status"]);
  status = failed;
  winner = completed;
  await retry();
  assert.deepEqual(calls, ["status", "write", "status", "draft"]);
});

test("manual receipt recovery keeps the command through lost responses and reconciles the authoritative completed review", async () => {
  const sessionId = "recovery-session-1";
  const operationId = `receipt-manual-recovery:${sessionId}`;
  const initial = { id: "draft-recovered", status: "review", reviewRevision: 1 } as Awaited<ReturnType<typeof import("../../api").fetchDraft>>;
  const latest = { ...initial, status: "confirmed", reviewRevision: 4 };
  const evidence = { storeName: "Market", purchasedAt: "2026-12-02T10:00:00.000Z", printedTotalMinor: 199,
    lines: [{ label: "Apple", quantity: { value: 1, unit: "piece" as const }, paidMinor: 199 }] };
  const serialized = serializeOutboxPayload({ sessionId, uri: "file:///receipt-sources/recovery.jpg", originalName: "receipt.jpg", evidence });
  const queued = { ...row(operationId), kind: "receipt_manual_intake_recover", payload_json: serialized.payloadJson, payload_hash: serialized.payloadHash };
  const requests: unknown[] = [];
  let response: "lost" | "created" | "conflict" = "lost";
  let intakeIdentity = sessionId;
  let draftIdentity = initial.id;
  let failRead = true;
  const transport = createMobileReplayTransport({
    recoverFailedReceiptIntake: async (id, request) => {
      requests.push({ id, request });
      if (response === "lost") throw new Error("lost recovery response");
      if (response === "conflict") throw new ApiRequestError("completed elsewhere", 409);
      return initial;
    },
    fetchReceiptIntakeStatus: async () => ({ intakeId: intakeIdentity, state: "completed", draftId: initial.id }),
    fetchDraft: async () => {
      if (failRead) throw new Error("lost review response");
      return { ...latest, id: draftIdentity };
    },
    prepareReceiptUpload: async () => { throw new Error("recovery must not upload the image"); },
  });
  const { runtime, events } = makeRuntime([queued]);
  runtime.dispatch = (operation) => dispatchOutboxOperation(operation, transport);
  const replay = createOutboxReplayCoordinator(runtime);
  await replay.replayQueuedOperations();
  response = "created";
  await replay.replayQueuedOperations();
  response = "conflict";
  failRead = false;
  intakeIdentity = "unrelated-intake";
  await replay.replayQueuedOperations();
  intakeIdentity = sessionId;
  draftIdentity = "unrelated-draft";
  await replay.replayQueuedOperations();
  assert.equal(events.filter((event) => event.startsWith("pending:")).length, 4);
  assert.equal(events.some((event) => event.startsWith("clear:")), false);
  assert.equal(events.some((event) => event.startsWith("failed:")), false);
  draftIdentity = initial.id;
  runtime.apply = async (result) => { assert.deepEqual(result.result, latest); };
  assert.deepEqual(await replay.replayQueuedOperations(), { succeeded: 1, failed: 0 });
  assert.equal(events.at(-1), `clear:${operationId}`);
  assert.deepEqual(requests, Array.from({ length: 5 }, () => ({ id: sessionId, request: { operationId, ...evidence } })));
});

test("receipt source cleanup runs only after successful durable outbox clearing", async () => {
  const { events, runtime } = makeRuntime([row("receipt")]);
  runtime.apply = async () => () => { events.push("release-source"); };
  const clear = runtime.clear;
  runtime.clear = async () => { throw new Error("local clear failed"); };
  assert.deepEqual(await createOutboxReplayCoordinator(runtime).replayQueuedOperations(), { succeeded: 0, failed: 1 });
  assert.equal(events.includes("release-source"), false);
  runtime.clear = clear;
  assert.deepEqual(await createOutboxReplayCoordinator(runtime).replayQueuedOperations(), { succeeded: 1, failed: 0 });
  assert.deepEqual(events.slice(-2), ["clear:receipt", "release-source"]);
});

test("quantity replay keeps identity until both authoritative reads succeed", async () => {
  const initial = { id: "draft-quantity", status: "review", reviewRevision: 2 } as Awaited<ReturnType<typeof import("../../api").fetchDraft>>;
  const latest = { ...initial, status: "confirmed", reviewRevision: 4 };
  const requests: unknown[] = [];
  const command = { draftId: initial.id, lineId: "line-a", reviewRevision: 1, acquisitionQuantity: { value: 2, unit: "piece" as const }, packageQuantity: { value: 500, unit: "g" as const } };
  const serialized = serializeOutboxPayload(command);
  const queued = { ...row("quantity-replay-1"), kind: "receipt_line_quantity", payload_json: serialized.payloadJson, payload_hash: serialized.payloadHash };
  let failure: "mutation" | "draft" | "photos" | null = "mutation";
  const transport = createMobileReplayTransport({
    updateDraftLineQuantity: async (request) => {
      requests.push(request);
      if (failure === "mutation") throw new Error("lost mutation response");
      return initial;
    },
    fetchDraft: async () => {
      if (failure === "draft") throw new ApiRequestError("review unavailable", 404);
      return latest;
    },
    fetchRecoveryPhotos: async () => {
      if (failure === "photos") throw new ApiRequestError("photos unavailable", 401);
      return [];
    },
  });
  for (const stage of ["mutation", "draft", "photos"] as const) {
    failure = stage;
    await assert.rejects(dispatchOutboxOperation(queued, transport), error => replayFailureState(error) === "pending");
  }
  failure = null;
  const result = await dispatchOutboxOperation({ ...queued, attempts: 3 }, transport);
  assert.deepEqual(result.result, { draft: latest, recoveryPhotos: [] });
  assert.deepEqual(requests, Array(4).fill({ ...command, operationId: queued.operation_id, eventAt: queued.event_at }));
});

function preparationRow(attempts = 0): OutboxRecord {
  const operationId = "preparation-replay-close";
  const eventAt = "2026-11-22T12:00:00.000Z";
  const payload = serializeOutboxPayload({ action: "close", preparationId: "preparation:test", request: { operationId, eventAt, expectedRemaining: 1 } });
  return { ...row(operationId), kind: "preparation_command", attempts, event_at: eventAt, payload_json: payload.payloadJson, payload_hash: payload.payloadHash };
}

test("preparation dispatch rejects malformed durable envelopes before transport", async () => {
  const valid = preparationRow();
  let calls = 0;
  const transport = createMobileReplayTransport();
  transport.preparationCommand = async () => { calls += 1; return { pantry: [], preparedDishes: [] }; };
  const payload = JSON.parse(valid.payload_json);
  const withPayload = (value: unknown) => {
    const serialized = serializeOutboxPayload(value);
    return { ...valid, payload_json: serialized.payloadJson, payload_hash: serialized.payloadHash };
  };
  for (const invalid of [
    { ...valid, payload_hash: "invalid" },
    { ...valid, event_at: "invalid" },
    withPayload({ ...payload, request: { ...payload.request, operationId: "different-operation" } }),
    withPayload({ ...payload, request: { ...payload.request, unexpected: 1 } }),
    withPayload({ action: "cook", recipeId: "recipe:test", recipeVersion: 1, request: {
      operationId: valid.operation_id, eventAt: valid.event_at, servings: 1,
      inputs: [{ ingredientPath: ["flour"], lotId: "lot:test", linkedMovementId: "movement:test", expectedRemaining: 1, quantity: 1, unit: "piece" }],
      output: { displayName: "Dish", quantity: 1, unit: "piece" },
    } }),
  ]) {
    await assert.rejects(dispatchOutboxOperation(invalid, transport), InvalidOutboxOperationError);
  }
  assert.equal(calls, 0);
  assert.equal((await dispatchOutboxOperation(valid, transport)).kind, "preparation_command");
  assert.equal(calls, 1);
});

test("preparation reconciliation holds the mutation boundary until durable clearance and acknowledgement", async () => {
  for (const failClear of [false, true]) {
    const queued = preparationRow();
    const { events, runtime } = makeRuntime([queued]);
    runtime.serializeLocalMutation = async work => {
      events.push("mutation-start");
      try { return await work(); } finally { events.push("mutation-end"); }
    };
    runtime.dispatch = async () => {
      events.push("write-and-read");
      return { kind: "preparation_command", payload: JSON.parse(queued.payload_json), result: { pantry: [], preparedDishes: [] } };
    };
    runtime.apply = async () => {
      events.push("apply");
      return () => { events.push("acknowledge"); };
    };
    runtime.clear = async () => {
      events.push("clear");
      if (failClear) throw new Error("clear failed");
    };
    const result = await createOutboxReplayCoordinator(runtime).replayQueuedOperations();
    assert.deepEqual(result, { succeeded: failClear ? 0 : 1, failed: failClear ? 1 : 0 });
    assert.deepEqual(events, ["pendingRows", `claim:${queued.operation_id}`, "mutation-start", "write-and-read", "apply", "clear", ...(failClear
      ? ["mutation-end", "mutation-start", `pending:${queued.operation_id}:clear failed`, "mutation-end"]
      : ["acknowledge", "mutation-end"])]);
  }
});

test("preparation access loss after an ambiguous attempt retains the original command", async () => {
  for (const [attempts, status, expected] of [[0, 403, "failed"], [1, 401, "pending"], [1, 403, "pending"], [1, 409, "failed"]] as const) {
    const queued = preparationRow(attempts);
    const { events, runtime } = makeRuntime([queued]);
    runtime.dispatch = async () => { throw new ApiRequestError("access or state changed", status); };
    assert.deepEqual(await createOutboxReplayCoordinator(runtime).replayQueuedOperations(), { succeeded: 0, failed: 1 });
    assert.equal(events.at(-1), `${expected}:${queued.operation_id}:access or state changed`);
  }
});

function shoppingRow(attempts = 0): OutboxRecord {
  const operationId = "shopping-replay-rule";
  const eventAt = "2026-12-03T11:00:00.000Z";
  const payload = serializeOutboxPayload({ action: "save_rule", productId: "milk", request: {
    operationId, eventAt, minimum: { value: 2, unit: "piece" },
  } });
  return { ...row(operationId), kind: "shopping_command", attempts, event_at: eventAt, payload_json: payload.payloadJson, payload_hash: payload.payloadHash };
}

test("shopping dispatch rejects altered evidence before transport", async () => {
  const valid = shoppingRow();
  let calls = 0;
  const transport = createMobileReplayTransport();
  transport.shoppingCommand = async () => { calls += 1; return { rules: [], intents: [], recurringSuggestions: [] }; };
  const payload = JSON.parse(valid.payload_json);
  const withPayload = (value: unknown) => {
    const serialized = serializeOutboxPayload(value);
    return { ...valid, payload_json: serialized.payloadJson, payload_hash: serialized.payloadHash };
  };
  for (const invalid of [
    { ...valid, payload_hash: "invalid" },
    { ...valid, event_at: "2026-12-03T12:00:00.000Z" },
    withPayload({ ...payload, request: { ...payload.request, operationId: "different-operation" } }),
    withPayload({ ...payload, request: { ...payload.request, unexpected: 1 } }),
  ]) {
    await assert.rejects(dispatchOutboxOperation(invalid, transport), InvalidOutboxOperationError);
  }
  assert.equal(calls, 0);
  assert.equal((await dispatchOutboxOperation(valid, transport)).kind, "shopping_command");
  assert.equal(calls, 1);
});

test("shopping acknowledgement follows durable clearance and failed clearance retains the command", async () => {
  for (const failClear of [false, true]) {
    const queued = shoppingRow();
    const { events, runtime } = makeRuntime([queued]);
    runtime.serializeLocalMutation = async work => {
      events.push("mutation-start");
      try { return await work(); } finally { events.push("mutation-end"); }
    };
    runtime.dispatch = async () => {
      events.push("write-and-read");
      return { kind: "shopping_command", payload: JSON.parse(queued.payload_json), result: { rules: [], intents: [], recurringSuggestions: [] } };
    };
    runtime.apply = async () => {
      events.push("apply");
      return () => { events.push("acknowledge"); };
    };
    runtime.clear = async () => {
      events.push("clear");
      if (failClear) throw new Error("clear failed");
    };
    assert.deepEqual(await createOutboxReplayCoordinator(runtime).replayQueuedOperations(), { succeeded: failClear ? 0 : 1, failed: failClear ? 1 : 0 });
    assert.deepEqual(events, ["pendingRows", `claim:${queued.operation_id}`, "mutation-start", "write-and-read", "apply", "clear", ...(failClear
      ? ["mutation-end", "mutation-start", `pending:${queued.operation_id}:clear failed`, "mutation-end"]
      : ["acknowledge", "mutation-end"])]);
  }
});

test("shopping access failures retain previously attempted commands", async () => {
  for (const [attempts, status, expected] of [[0, 403, "failed"], [1, 401, "pending"], [1, 403, "pending"], [1, 409, "failed"]] as const) {
    const queued = shoppingRow(attempts);
    const { events, runtime } = makeRuntime([queued]);
    runtime.dispatch = async () => { throw new ApiRequestError("access or state changed", status); };
    assert.deepEqual(await createOutboxReplayCoordinator(runtime).replayQueuedOperations(), { succeeded: 0, failed: 1 });
    assert.equal(events.at(-1), `${expected}:${queued.operation_id}:access or state changed`);
  }
});

test("shopping partial rule refresh distinguishes permanent conflict from ambiguous access and reads", async () => {
  for (const [stage, status, expected] of [["refresh", 409, "failed"], ["refresh", 403, "pending"], ["refresh", 503, "pending"], ["read", 409, "pending"]] as const) {
    const queued = shoppingRow(1);
    const command = JSON.parse(queued.payload_json);
    const { events, runtime } = makeRuntime([queued]);
    const calls: unknown[] = [];
    const transport = createMobileReplayTransport({
      saveMinimumStockRule: async (productId, request) => {
        calls.push([productId, request]);
        return { productId, minimum: request.minimum } as Awaited<ReturnType<typeof import("../../api/shopping").saveMinimumStockRule>>;
      },
      refreshMinimumStockSuggestions: async request => {
        calls.push(request);
        if (stage === "refresh") throw new ApiRequestError("refresh failed", status);
        return {} as Awaited<ReturnType<typeof import("../../api/shopping").refreshMinimumStockSuggestions>>;
      },
      fetchMinimumStockRules: async () => { throw new ApiRequestError("read failed", status); },
      fetchShoppingIntents: async () => [],
      fetchRecurringShoppingSuggestions: async () => [],
    });
    runtime.dispatch = current => dispatchOutboxOperation(current, transport);
    assert.deepEqual(await createOutboxReplayCoordinator(runtime).replayQueuedOperations(), { succeeded: 0, failed: 1 });
    assert.deepEqual(calls, [[command.productId, command.request], { operationId: `${queued.operation_id}:refresh`, eventAt: queued.event_at }]);
    assert.match(events.at(-1) ?? "", new RegExp(`^${expected}:${queued.operation_id}:.*saved on server`));
    assert.equal(events.some(event => event.startsWith("clear:")), false);
  }
});

test("price replay retains the same intent until the latest review can replace a lost reply", async () => {
  const saved = { id: "draft-prices", reviewRevision: 2 } as Awaited<ReturnType<typeof import("../../api").fetchDraft>>;
  const latest = { ...saved, reviewRevision: 3 };
  const requests: unknown[] = [];
  const command = { draftId: saved.id, reviewRevision: 1, paidMinor: 100, role: "stock", lineIds: ["a", "c"] };
  const serialized = serializeOutboxPayload(command);
  const queued = { ...row("prices-replay-1"), kind: "receipt_price_check", payload_json: serialized.payloadJson, payload_hash: serialized.payloadHash };
  const transport = createMobileReplayTransport({
    verifyReceiptPrices: async (request) => {
      requests.push(request);
      if (requests.length === 1) throw new Error("lost reply");
      return saved;
    },
    fetchDraft: async () => {
      if (requests.length === 2) throw new ApiRequestError("unavailable", 404);
      if (requests.length === 3) return { ...saved, id: "another-draft" };
      if (requests.length === 4) return { ...saved, reviewRevision: 1 };
      return latest;
    },
  });
  for (let attempts = 0; attempts < 4; attempts++) {
    await assert.rejects(dispatchOutboxOperation({ ...queued, attempts }, transport), error => replayFailureState(error) === "pending");
  }
  const result = await dispatchOutboxOperation({ ...queued, attempts: 4 }, transport);
  assert.deepEqual(result.result, latest);
  assert.deepEqual(requests, Array(5).fill({ ...command, operationId: queued.operation_id, eventAt: queued.event_at }));
});
