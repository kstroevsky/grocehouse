import { ReceiptIntakePendingError, type ReviewDraft } from "../../api";
import type {
  ManualReceiptEvidence,
  OutboxRecord,
  ReceiptDraftCreatePayload,
  ReceiptRecoveryPhotoUploadPayload,
  ReplayDispatchResult,
} from "../../offline/outbox";
import { canonicalPayloadJson } from "../../offline/outbox";
import type { ReceiptSessionRow } from "../../localDb";
import { isManualReceiptSource, manualReceiptOperationId } from "../../localDb/receiptSessionSource";

export interface ReceiptImageAsset {
  uri: string;
  fileName?: string | null;
}

export interface PendingRecoveryUpload {
  operationId: string;
  draftId: string;
  photoId: string;
  uri: string;
  originalName: string;
  state: "pending" | "failed";
}

export interface ReceiptSessionTransition {
  sessionId: string | null;
  draftId: string | null;
}

type ReceiptIntakeOperation =
  | {
      operationId: string;
      kind: "receipt_draft_create";
      payload: ReceiptDraftCreatePayload;
    }
  | {
      operationId: string;
      kind: "receipt_recovery_photo_upload";
      payload: ReceiptRecoveryPhotoUploadPayload;
    };

export interface ReceiptIntakeWorkflowRuntime {
  currentSession(): ReceiptSessionRow | null;
  currentDraft(): ReviewDraft | null;
  activeSessionId(): string | null;
  activeDraftId(): string | null;
  isIntakeCurrent(): boolean;
  beginSessionTransition(): ReceiptSessionTransition;
  restoreSessionTransition(previous: ReceiptSessionTransition): void;
  activateSession(session: ReceiptSessionRow): void;
  setActiveSession(session: ReceiptSessionRow): void;
  setActiveDraft(draft: ReviewDraft): void;
  createManualSession(evidence: ManualReceiptEvidence): Promise<ReceiptSessionRow>;
  createSession(source: { uri: string; name: string }): Promise<ReceiptSessionRow>;
  replaceSessionSource(sessionId: string, source: { uri: string; name: string }): Promise<ReceiptSessionRow>;
  normalizeReceiptImage(source: { uri: string; originalName: string }): Promise<{ uri: string; originalName: string }>;
  releaseNormalizedReceiptImage(uri: string): void;
  retainReceiptSource(source: { uri: string; name: string }): { uri: string; name: string };
  releaseReceiptSource(uri: string): void;
  retainRecoveryPhotoSource(
    source: { uri: string; originalName: string },
    photoId: string,
  ): { uri: string; originalName: string };
  releaseRecoveryPhotoSource(uri: string): void;
  nextClientId(prefix: "photo"): string;
  now(): number;
  enqueueOperation(operation: ReceiptIntakeOperation): Promise<OutboxRecord>;
  replaceQueuedReceiptDraftSource(
    operationId: string,
    payload: ReceiptDraftCreatePayload,
  ): Promise<OutboxRecord>;
  retryAcceptedReceiptIntake(sessionId: string): Promise<ReviewDraft | null>;
  reconcileReceiptDraft(
    sessionId: string,
    operationId: string,
    draft: ReviewDraft,
  ): Promise<ReceiptSessionRow>;
  replayThroughOperation(operationId: string): Promise<ReplayDispatchResult | null>;
  outboxOperation(operationId: string): Promise<OutboxRecord | null>;
  refreshLocal(): Promise<void>;
  setRecoveryUpload(upload: PendingRecoveryUpload | null): void;
  setMessage(message: string): void;
  setScreen(screen: "intake" | "review"): void;
}

export function createReceiptIntakeWorkflow(runtime: ReceiptIntakeWorkflowRuntime) {
  async function normalizedReceiptSource(
    asset: ReceiptImageAsset,
    fallbackName: string,
  ): Promise<{ uri: string; name: string }> {
    const normalized = await runtime.normalizeReceiptImage({
      uri: asset.uri,
      originalName: asset.fileName ?? fallbackName,
    });
    try {
      return runtime.retainReceiptSource({ uri: normalized.uri, name: normalized.originalName });
    } finally {
      runtime.releaseNormalizedReceiptImage(normalized.uri);
    }
  }

  async function startReceiptSession(asset: ReceiptImageAsset): Promise<void> {
    const session = runtime.currentSession();
    if (session && isManualReceiptSource(session.source_uri)) {
      throw new Error("Finish the active manual purchase first.");
    }
    const retained = await normalizedReceiptSource(asset, `receipt-${runtime.now()}.jpg`);
    const previous = runtime.beginSessionTransition();
    let next: ReceiptSessionRow;
    try {
      next = await runtime.createSession(retained);
    } catch (reason) {
      runtime.releaseReceiptSource(retained.uri);
      runtime.restoreSessionTransition(previous);
      throw reason;
    }
    runtime.activateSession(next);
    await runtime.refreshLocal();
  }

  async function restoreReceiptSource(asset: ReceiptImageAsset): Promise<void> {
    const session = runtime.currentSession();
    if (!session || isManualReceiptSource(session.source_uri)) return;
    const retained = await normalizedReceiptSource(asset, `receipt-${runtime.now()}.jpg`);
    let next: ReceiptSessionRow;
    try {
      next = await runtime.replaceSessionSource(session.id, retained);
    } catch (reason) {
      runtime.releaseReceiptSource(retained.uri);
      throw reason;
    }
    if (runtime.activeSessionId() === session.id) runtime.setActiveSession(next);
    runtime.releaseReceiptSource(session.source_uri);
    await runtime.refreshLocal();
    runtime.setMessage("Receipt image restored");
  }

  async function recoveryUploadForAsset(asset: ReceiptImageAsset, draftId: string): Promise<PendingRecoveryUpload> {
    const photoId = runtime.nextClientId("photo");
    const originalName = asset.fileName ?? `packages-${runtime.now()}.jpg`;
    const normalized = await runtime.normalizeReceiptImage({ uri: asset.uri, originalName });
    let retained: { uri: string; originalName: string };
    try {
      retained = runtime.retainRecoveryPhotoSource(normalized, photoId);
    } finally {
      runtime.releaseNormalizedReceiptImage(normalized.uri);
    }
    return {
      operationId: `recovery-photo-${photoId}`,
      draftId,
      photoId,
      uri: retained.uri,
      originalName: retained.originalName,
      state: "pending",
    };
  }

  async function replayRecoveryUpload(upload: PendingRecoveryUpload): Promise<void> {
    const dispatched = await runtime.replayThroughOperation(upload.operationId);
    await runtime.refreshLocal();
    if (dispatched?.kind === "receipt_recovery_photo_upload") {
      if (runtime.activeDraftId() === upload.draftId) {
        runtime.setMessage("Grouped package photo retained for recovery review");
      }
      return;
    }
    if (runtime.activeDraftId() !== upload.draftId) return;
    const remaining = await runtime.outboxOperation(upload.operationId);
    runtime.setMessage(
      remaining?.state === "failed"
        ? "Recovery photo upload needs review"
        : "Recovery photo retained locally and queued for retry",
    );
  }

  async function enqueueRecoveryUpload(asset: ReceiptImageAsset): Promise<void> {
    const draft = runtime.currentDraft();
    if (!draft) return;
    const upload = await recoveryUploadForAsset(asset, draft.id);
    try {
      await runtime.enqueueOperation({
        operationId: upload.operationId,
        kind: "receipt_recovery_photo_upload",
        payload: {
          draftId: upload.draftId,
          photoId: upload.photoId,
          uri: upload.uri,
          originalName: upload.originalName,
        },
      });
    } catch (reason) {
      runtime.releaseRecoveryPhotoSource(upload.uri);
      throw reason;
    }
    if (runtime.activeDraftId() === upload.draftId) runtime.setRecoveryUpload(upload);
    await runtime.refreshLocal();
    await replayRecoveryUpload(upload);
  }

  async function submitRecoveryUpload(upload: PendingRecoveryUpload): Promise<void> {
    if (upload.state === "failed") {
      runtime.setMessage("This retained upload was rejected. Discard the failed change before choosing the photo again.");
      return;
    }
    await replayRecoveryUpload(upload);
  }

  async function replayManualPurchase(session: ReceiptSessionRow | null): Promise<void> {
    if (!session || !isManualReceiptSource(session.source_uri) || session.status !== "selected") return;
    const operationId = manualReceiptOperationId(session.id);
    const queued = await runtime.outboxOperation(operationId);
    if (!queued || queued.kind !== "receipt_manual_draft_create") {
      runtime.setMessage("The saved purchase needs recovery before it can be submitted.");
      return;
    }
    if (queued.state === "failed") {
      runtime.setMessage("Review the rejected manual purchase in Kitchen before starting again.");
      return;
    }
    const dispatched = await runtime.replayThroughOperation(operationId);
    await runtime.refreshLocal();
    if (runtime.activeSessionId() !== session.id) return;
    if (dispatched?.kind === "receipt_manual_draft_create") {
      const draft = dispatched.result as ReviewDraft;
      if (runtime.activeDraftId() === draft.id && runtime.isIntakeCurrent()) runtime.setScreen("review");
      return;
    }
    const remaining = await runtime.outboxOperation(operationId);
    runtime.setMessage(remaining?.state === "failed"
      ? "Review the rejected manual purchase in Kitchen."
      : "Manual purchase saved locally and queued for retry.");
  }

  async function retryManualPurchase(): Promise<void> {
    await replayManualPurchase(runtime.currentSession());
  }

  async function submitManualPurchase(evidence: ManualReceiptEvidence): Promise<void> {
    if (runtime.currentSession()) throw new Error("Finish the active receipt first.");
    const previous = runtime.beginSessionTransition();
    let next: ReceiptSessionRow;
    try {
      next = await runtime.createManualSession(evidence);
    } catch (reason) {
      runtime.restoreSessionTransition(previous);
      throw reason;
    }
    runtime.activateSession(next);
    await runtime.refreshLocal();
    await replayManualPurchase(next);
  }

  async function analyzeReceipt(): Promise<void> {
    const session = runtime.currentSession();
    if (!session || isManualReceiptSource(session.source_uri)) return;
    const sessionId = session.id;
    const operationId = `receipt-draft:${sessionId}`;
    const payload: ReceiptDraftCreatePayload = {
      sessionId,
      uri: session.source_uri,
      originalName: session.source_name,
    };
    const existing = await runtime.outboxOperation(operationId);
    if (
      existing?.kind === "receipt_draft_create"
      && existing.payload_json !== canonicalPayloadJson(payload)
    ) {
      if (existing.state === "sending") {
        runtime.setMessage("Receipt analysis is already in progress.");
        return;
      }
      const acceptedDraft = await runtime.retryAcceptedReceiptIntake(sessionId);
      if (acceptedDraft) {
        const nextSession = await runtime.reconcileReceiptDraft(sessionId, operationId, acceptedDraft);
        await runtime.refreshLocal();
        if (runtime.activeSessionId() === sessionId) {
          runtime.setActiveSession(nextSession);
          runtime.setActiveDraft(acceptedDraft);
          if (runtime.isIntakeCurrent()) runtime.setScreen("review");
        }
        return;
      }
      await runtime.replaceQueuedReceiptDraftSource(operationId, payload);
    }

    const queued = await runtime.enqueueOperation({
      operationId,
      kind: "receipt_draft_create",
      payload,
    });
    await runtime.refreshLocal();
    let dispatched: ReplayDispatchResult | null;
    try {
      dispatched = await runtime.replayThroughOperation(queued.operation_id);
    } catch (reason) {
      if (reason instanceof ReceiptIntakePendingError) {
        if (runtime.activeSessionId() === sessionId) {
          runtime.setMessage("Receipt analysis is processing and will resume automatically.");
        }
        return;
      }
      throw reason;
    } finally {
      await runtime.refreshLocal();
    }
    if (!dispatched) {
      const remaining = await runtime.outboxOperation(operationId);
      if (runtime.activeSessionId() !== sessionId) return;
      runtime.setMessage(
        remaining?.state === "failed"
          ? "Receipt analysis needs review before it can be tried again."
          : "Receipt image retained locally and analysis queued for retry.",
      );
      return;
    }
    if (dispatched.kind !== "receipt_draft_create") throw new Error("Unexpected receipt analysis replay result");
    const nextDraft = dispatched.result as ReviewDraft;
    if (
      runtime.activeSessionId() === sessionId
      && runtime.activeDraftId() === nextDraft.id
      && runtime.isIntakeCurrent()
    ) {
      runtime.setScreen("review");
    }
  }

  return {
    startReceiptSession,
    submitManualPurchase,
    retryManualPurchase,
    restoreReceiptSource,
    enqueueRecoveryUpload,
    submitRecoveryUpload,
    analyzeReceipt,
  };
}
