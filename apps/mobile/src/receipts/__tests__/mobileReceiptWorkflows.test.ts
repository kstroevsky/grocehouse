import assert from "node:assert/strict";
import test from "node:test";
import type { ProductDetail, RecoveryPhoto, ReviewDraft } from "../../api";
import { ApiRequestError } from "../../api/request";
import { MISSING_RECEIPT_SOURCE_URI } from "../../localDb/receiptSessionSource";
import type { OutboxRow, ReceiptSessionRow } from "../../localDb";
import {
  createMobileReceiptWorkflowsFromBindings,
  type MobileReceiptWorkflowData,
  type MobileReceiptWorkflowState,
} from "../mobileReceiptWorkflows";

function session(id: string): ReceiptSessionRow {
  return {
    id,
    source_uri: `file:///${id}.jpg`,
    source_name: `${id}.jpg`,
    fixture_id: null,
    server_draft_id: null,
    status: "selected",
    confirm_operation_id: null,
    updated_at: "2026-11-22T12:00:00.000Z",
  };
}

function bindings(createSession: MobileReceiptWorkflowData["createSession"]) {
  const activeSessionIdRef = { current: "previous-session" as string | null };
  const activeDraftIdRef = { current: "previous-draft" as string | null };
  const sessionGenerationRef = { current: 7 };
  const sessionTransitionRef = { current: false };
  let currentSession: ReceiptSessionRow | null = null;
  let currentDraft: ReviewDraft | null = null;
  let recoveryPhotos: RecoveryPhoto[] = [{ id: "photo-1" } as RecoveryPhoto];
  const events: string[] = [];

  const data: MobileReceiptWorkflowData = {
    createManualSession: async () => { throw new Error("Unexpected manual session"); },
    fetchIntakeStatus: async () => { throw new Error("Unexpected intake status lookup"); },
    queueManualRecovery: async () => { throw new Error("Unexpected manual recovery"); },
    createSession,
    replaceSessionSource: async (sessionId, source) => {
      events.push(`replace-source:${sessionId}:${source.uri}`);
      return {
        ...(currentSession ?? session(sessionId)),
        source_uri: source.uri,
        source_name: source.name,
      };
    },
    replaceQueuedReceiptDraftSource: async () => ({}) as OutboxRow,
    retryAcceptedReceiptIntake: async () => null,
    reconcileReceiptDraft: async (sessionId, _operationId, draft) => ({
      ...(currentSession ?? session(sessionId)),
      server_draft_id: draft.id,
      status: "review",
      confirm_operation_id: `confirm:${draft.id}`,
    }),
    enqueueOperation: async () => ({}) as OutboxRow,
    getOperation: async () => null,
    activeReceiptSession: async () => currentSession,
    receiptSession: async () => currentSession,
    recoverFailedConfirmation: async () => "confirm-1",
    fetchDraft: async () => currentDraft as ReviewDraft,
    fetchRecoveryPhotos: async () => recoveryPhotos,
    retryRecoveryPhotoDetection: async () => recoveryPhotos[0]!,
    fetchProductDetail: async () => ({}) as ProductDetail,
    searchExternalProducts: async () => ({ products: [], cacheHit: false }),
    importExternalProduct: async (barcode) => ({ barcode, product: null, cacheHit: false }),
  };

  const state: MobileReceiptWorkflowState = {
    currentSession: () => currentSession,
    currentDraft: () => currentDraft,
    isIntakeCurrent: () => true,
    activeSessionIdRef,
    activeDraftIdRef,
    sessionGenerationRef,
    sessionTransitionRef,
    recoveryPhotoCount: () => recoveryPhotos.length,
    setActiveSession: (next) => {
      currentSession = next;
      activeSessionIdRef.current = next?.id ?? null;
      sessionGenerationRef.current += 1;
      events.push(`session:${next?.id ?? "none"}`);
    },
    setActiveDraft: (next) => {
      currentDraft = next;
      activeDraftIdRef.current = next?.id ?? null;
      events.push(`draft:${next?.id ?? "none"}`);
    },
    setCachedReview: () => undefined,
    isCachedReview: () => false,
    updateActiveDraft: (next) => {
      currentDraft = next;
      activeDraftIdRef.current = next.id;
    },
    updateRecoveryPhotos: (update) => {
      recoveryPhotos = update(recoveryPhotos);
      events.push(`photos:${recoveryPhotos.length}`);
    },
    setRecoveryUpload: (upload) => events.push(`upload:${upload?.operationId ?? "none"}`),
    setProductDetail: () => undefined,
    setMatchingLineId: () => undefined,
    setProductSearch: () => undefined,
    setPantry: () => undefined,
    setMessage: () => undefined,
    setScreen: (screen) => events.push(`screen:${screen}`),
    receiptSourceAvailable: () => true,
    matchesAcceptedReceiptSource: () => false,
    normalizeReceiptImage: async (source) => source,
    releaseNormalizedReceiptImage: () => undefined,
    retainReceiptSource: (source) => source,
    releaseReceiptSource: () => undefined,
    retainRecoveryPhotoSource: (source) => source,
    releaseRecoveryPhotoSource: () => undefined,
    replayThroughOperation: async () => null,
    refreshLocal: async () => {
      events.push("refresh-local");
    },
    refreshRemote: async () => undefined,
    nextOperationId: (prefix) => `${prefix}-1`,
  };

  return { data, state, events, refs: { activeSessionIdRef, activeDraftIdRef, sessionGenerationRef, sessionTransitionRef } };
}

test("mobile receipt workflow owns the successful intake session transition", async () => {
  let transitionDuringCreate: [boolean, string | null, string | null] | null = null;
  const nextSession = session("session-2");
  let h!: ReturnType<typeof bindings>;
  h = bindings(async () => {
    transitionDuringCreate = [
      h.refs.sessionTransitionRef.current,
      h.refs.activeSessionIdRef.current,
      h.refs.activeDraftIdRef.current,
    ];
    return nextSession;
  });

  await createMobileReceiptWorkflowsFromBindings(h.data, h.state).intake.startReceiptSession({
    uri: "file:///new.jpg",
    fileName: "new.jpg",
  });

  assert.deepEqual(transitionDuringCreate, [true, null, null]);
  assert.equal(h.refs.sessionTransitionRef.current, false);
  assert.equal(h.refs.activeSessionIdRef.current, nextSession.id);
  assert.equal(h.refs.activeDraftIdRef.current, null);
  assert.equal(h.refs.sessionGenerationRef.current, 9);
  assert.deepEqual(h.events, [
    "session:session-2",
    "draft:none",
    "photos:0",
    "upload:none",
    "screen:intake",
    "refresh-local",
  ]);
});

test("mobile receipt workflow routes source restoration through the durable session binding", async () => {
  const nextSession = session("session-restore");
  const h = bindings(async () => nextSession);
  const workflows = createMobileReceiptWorkflowsFromBindings(h.data, h.state);
  await workflows.intake.startReceiptSession({ uri: nextSession.source_uri, fileName: nextSession.source_name });
  h.events.length = 0;

  await workflows.intake.restoreReceiptSource({ uri: "file:///replacement.heic", fileName: "replacement.heic" });

  assert.deepEqual(h.events, [
    "replace-source:session-restore:file:///replacement.heic",
    "session:session-restore",
    "refresh-local",
  ]);
  assert.equal(h.refs.activeSessionIdRef.current, "session-restore");
});

test("mobile receipt workflow restores active receipt refs after session creation fails", async () => {
  const h = bindings(async () => {
    throw new Error("session write failed");
  });

  await assert.rejects(
    createMobileReceiptWorkflowsFromBindings(h.data, h.state).intake.startReceiptSession({
      uri: "file:///new.jpg",
      fileName: "new.jpg",
    }),
    /session write failed/,
  );

  assert.equal(h.refs.sessionTransitionRef.current, false);
  assert.equal(h.refs.activeSessionIdRef.current, "previous-session");
  assert.equal(h.refs.activeDraftIdRef.current, "previous-draft");
  assert.equal(h.refs.sessionGenerationRef.current, 9);
  assert.deepEqual(h.events, []);
});

test("missing server review starts a new receipt session while preserving the original", async () => {
  const previous = {
    ...session("session-original"),
    status: "review" as const,
    server_draft_id: "draft:session-original",
    confirm_operation_id: "confirm:draft:session-original",
  };
  const next = session("session-recovered");
  const h = bindings(async (source) => {
    assert.equal(source.name, previous.source_name);
    return { ...next, source_uri: source.uri };
  });
  h.state.setActiveSession(previous);
  h.data.fetchDraft = async () => { throw new ApiRequestError("Receipt draft was not found", 404); };
  h.events.length = 0;

  await createMobileReceiptWorkflowsFromBindings(h.data, h.state).confirmation.resumeReview();

  assert.equal(h.refs.activeSessionIdRef.current, next.id);
  assert.equal(h.refs.activeDraftIdRef.current, null);
  assert.deepEqual(h.events.slice(-4), ["photos:0", "upload:none", "screen:intake", "refresh-local"]);
  assert.equal(previous.status, "review");
  assert.equal(previous.server_draft_id, "draft:session-original");
});

test("missing server review with an expired image opens the restore-image intake", async () => {
  const previous = { ...session("session-original"), status: "review" as const, server_draft_id: "draft:session-original" };
  const next = session("session-recovered");
  const h = bindings(async (source) => {
    assert.equal(source.uri, MISSING_RECEIPT_SOURCE_URI);
    return { ...next, source_uri: source.uri };
  });
  h.state.setActiveSession(previous);
  h.state.receiptSourceAvailable = () => false;
  h.data.fetchDraft = async () => { throw new ApiRequestError("Receipt draft was not found", 404); };
  h.events.length = 0;

  await createMobileReceiptWorkflowsFromBindings(h.data, h.state).confirmation.resumeReview();

  assert.equal(h.refs.activeSessionIdRef.current, next.id);
  assert.ok(h.events.includes("screen:intake"));
});
