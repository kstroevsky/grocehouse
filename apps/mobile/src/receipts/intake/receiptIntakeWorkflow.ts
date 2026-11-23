import type { ReviewDraft } from "../../api";
import type {
  OutboxRecord,
  ReceiptDraftCreatePayload,
  ReceiptRecoveryPhotoUploadPayload,
  ReplayDispatchResult,
} from "../../offline/outbox";
import type { ReceiptSessionRow } from "../../localDb";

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
  beginSessionTransition(): ReceiptSessionTransition;
  restoreSessionTransition(previous: ReceiptSessionTransition): void;
  activateSession(session: ReceiptSessionRow): void;
  createSession(source: { uri: string; name: string }): Promise<ReceiptSessionRow>;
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
  replayThroughOperation(operationId: string): Promise<ReplayDispatchResult | null>;
  outboxOperation(operationId: string): Promise<OutboxRecord | null>;
  refreshLocal(): Promise<void>;
  setRecoveryUpload(upload: PendingRecoveryUpload | null): void;
  setMessage(message: string): void;
  setScreen(screen: "intake" | "review"): void;
}

export function createReceiptIntakeWorkflow(runtime: ReceiptIntakeWorkflowRuntime) {
  async function startReceiptSession(asset: ReceiptImageAsset): Promise<void> {
    const retained = runtime.retainReceiptSource({
      uri: asset.uri,
      name: asset.fileName ?? `receipt-${runtime.now()}.jpg`,
    });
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

  function recoveryUploadForAsset(asset: ReceiptImageAsset, draftId: string): PendingRecoveryUpload {
    const photoId = runtime.nextClientId("photo");
    const originalName = asset.fileName ?? `packages-${runtime.now()}.jpg`;
    const retained = runtime.retainRecoveryPhotoSource({ uri: asset.uri, originalName }, photoId);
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
    const upload = recoveryUploadForAsset(asset, draft.id);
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

  async function analyzeReceipt(): Promise<void> {
    const session = runtime.currentSession();
    if (!session) return;
    const sessionId = session.id;
    const operationId = `receipt-draft:${sessionId}`;
    const queued = await runtime.enqueueOperation({
      operationId,
      kind: "receipt_draft_create",
      payload: {
        sessionId,
        uri: session.source_uri,
        originalName: session.source_name,
      },
    });
    await runtime.refreshLocal();
    let dispatched: ReplayDispatchResult | null;
    try {
      dispatched = await runtime.replayThroughOperation(queued.operation_id);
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
    if (runtime.activeSessionId() === sessionId && runtime.activeDraftId() === nextDraft.id) {
      runtime.setScreen("review");
    }
  }

  return {
    startReceiptSession,
    enqueueRecoveryUpload,
    submitRecoveryUpload,
    analyzeReceipt,
  };
}
