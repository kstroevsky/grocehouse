import type { SQLiteDatabase } from "expo-sqlite";
import type { AccessContext } from "../household/accessContext";
import {
  ApiRequestError,
  fetchDraft,
  fetchReceiptIntakeStatus,
  fetchProductDetail,
  fetchRecoveryPhotos,
  importOpenFoodFactsProduct,
  retryRecoveryPhotoDetection,
  retryReceiptIntake,
  searchDraftLineProducts,
  type PantryItem,
  type ProductDetail,
  type RecoveryPhoto,
  type ReviewDraft,
} from "../api";
import {
  activeReceiptSession,
  createReceiptSession,
  createManualReceiptSession,
  queueManualReceiptRecovery,
  enqueueOperation,
  outboxOperation,
  reconcileReceiptDraftSession,
  replaceReceiptDraftCreatePayload,
  replaceReceiptSessionSource,
  receiptSession,
  recoverFailedReceiptConfirmation,
  readReceiptReviewSnapshot,
  saveReceiptReviewSnapshot,
  type OutboxRow,
  type ReceiptSessionRow,
} from "../localDb";
import type { ReplayDispatchResult } from "../offline/outbox";
import type { NativeReceiptOcrResult } from "../../modules/receipt-ocr/src/ReceiptOcr.types";
import { queuedChangeLabel } from "../offline/queuedChangesWorkflow";
import { createReceiptConfirmationWorkflow } from "./review/receiptConfirmationWorkflow";
import {
  createReceiptIntakeWorkflow,
  type PendingRecoveryUpload,
} from "./intake/receiptIntakeWorkflow";
import { createReceiptQueue } from "./review/receiptQueue";
import { createReceiptReviewWorkflow } from "./review/receiptReviewWorkflow";
import {
  isActiveReceiptDraft,
  isActiveReceiptSession,
  replaceRecoveryPhotosForDraft,
} from "./intake/receiptRecoveryState";

interface CurrentRef<T> {
  current: T;
}

export interface MobileReceiptWorkflowData {
  fetchIntakeStatus: typeof fetchReceiptIntakeStatus;
  queueManualRecovery(sessionId: string, evidence: Parameters<typeof queueManualReceiptRecovery>[3], expectedSource: Parameters<typeof queueManualReceiptRecovery>[4]): Promise<ReceiptSessionRow>;
  createManualSession(evidence: Parameters<typeof createManualReceiptSession>[2]): Promise<ReceiptSessionRow>;
  createSession(source: Parameters<typeof createReceiptSession>[2]): Promise<ReceiptSessionRow>;
  replaceSessionSource(
    sessionId: string,
    source: Parameters<typeof createReceiptSession>[2],
  ): Promise<ReceiptSessionRow>;
  replaceQueuedReceiptDraftSource(
    operationId: string,
    payload: { sessionId: string; uri: string; originalName: string },
  ): Promise<OutboxRow>;
  retryAcceptedReceiptIntake(sessionId: string): Promise<ReviewDraft | null>;
  reconcileReceiptDraft(
    sessionId: string,
    operationId: string,
    draft: ReviewDraft,
    expected: Parameters<typeof reconcileReceiptDraftSession>[2]["expected"],
  ): Promise<ReceiptSessionRow>;
  enqueueOperation(operation: Parameters<typeof enqueueOperation>[2]): Promise<OutboxRow>;
  getOperation(operationId: string): Promise<OutboxRow | null>;
  activeReceiptSession(): Promise<ReceiptSessionRow | null>;
  receiptSession(sessionId: string): Promise<ReceiptSessionRow | null>;
  recoverFailedConfirmation(sessionId: string): Promise<string>;
  fetchDraft(draftId: string): Promise<ReviewDraft>;
  readSavedDraft?(draftId: string): Promise<ReviewDraft | null>;
  fetchRecoveryPhotos: typeof fetchRecoveryPhotos;
  retryRecoveryPhotoDetection(draftId: string, photoId: string): Promise<RecoveryPhoto>;
  fetchProductDetail(productId: string): Promise<ProductDetail>;
  searchExternalProducts: typeof searchDraftLineProducts;
  importExternalProduct: typeof importOpenFoodFactsProduct;
}

export interface MobileReceiptWorkflowState {
  currentSession(): ReceiptSessionRow | null;
  currentDraft(): ReviewDraft | null;
  isIntakeCurrent(): boolean;
  activeSessionIdRef: CurrentRef<string | null>;
  activeDraftIdRef: CurrentRef<string | null>;
  sessionGenerationRef: CurrentRef<number>;
  sessionTransitionRef: CurrentRef<boolean>;
  recoveryPhotoCount(): number;
  setActiveSession(session: ReceiptSessionRow | null): void;
  setActiveDraft(draft: ReviewDraft | null): void;
  setCachedReview(cached: boolean): void;
  isCachedReview(): boolean;
  updateActiveDraft(draft: ReviewDraft): void;
  updateRecoveryPhotos(update: (current: RecoveryPhoto[]) => RecoveryPhoto[]): void;
  setRecoveryUpload(upload: PendingRecoveryUpload | null): void;
  setProductDetail(detail: ProductDetail | null): void;
  setMatchingLineId(lineId: string | null): void;
  setProductSearch(query: string): void;
  setPantry(pantry: PantryItem[]): void;
  setMessage(message: string): void;
  setScreen(screen: "intake" | "review" | "kitchen"): void;
  receiptSourceAvailable: import("./intake/receiptIntakeWorkflow").ReceiptIntakeWorkflowRuntime["receiptSourceAvailable"];
  matchesAcceptedReceiptSource: import("./intake/receiptIntakeWorkflow").ReceiptIntakeWorkflowRuntime["matchesAcceptedReceiptSource"];
  normalizeReceiptImage: typeof import("./intake/receiptSource").normalizeReceiptImageSource;
  recognizeReceiptImage?(uri: string): Promise<NativeReceiptOcrResult>;
  digestReceiptSource?(uri: string): { sha256: string; sizeBytes: number; contentType: "image/png" | "image/jpeg" };
  releaseNormalizedReceiptImage(uri: string): void;
  retainReceiptSource: typeof import("./intake/receiptSource").retainReceiptSource;
  releaseReceiptSource(uri: string): void;
  retainRecoveryPhotoSource(
    source: { uri: string; originalName: string },
    photoId: string,
  ): { uri: string; originalName: string };
  releaseRecoveryPhotoSource(uri: string): void;
  replayThroughOperation(operationId: string): Promise<ReplayDispatchResult | null>;
  refreshLocal(): Promise<void>;
  refreshRemote(): Promise<void>;
  nextOperationId(prefix: string): string;
}

function recoveryClientId(prefix: "photo" | "assignment"): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function createMobileReceiptWorkflowsFromBindings(
  data: MobileReceiptWorkflowData,
  state: MobileReceiptWorkflowState,
) {
  function isCurrentDraft(sessionId: string, draftId: string): boolean {
    return isActiveReceiptDraft(
      state.activeSessionIdRef.current,
      state.activeDraftIdRef.current,
      sessionId,
      draftId,
    );
  }

  const intake = createReceiptIntakeWorkflow({
    currentSession: state.currentSession,
    currentDraft: state.currentDraft,
    activeSessionId: () => state.activeSessionIdRef.current,
    activeDraftId: () => state.activeDraftIdRef.current,
    isIntakeCurrent: state.isIntakeCurrent,
    beginSessionTransition: () => {
      const previous = {
        sessionId: state.activeSessionIdRef.current,
        draftId: state.activeDraftIdRef.current,
      };
      state.sessionTransitionRef.current = true;
      state.sessionGenerationRef.current += 1;
      state.activeSessionIdRef.current = null;
      state.activeDraftIdRef.current = null;
      return previous;
    },
    restoreSessionTransition: (previous) => {
      state.sessionTransitionRef.current = false;
      state.sessionGenerationRef.current += 1;
      state.activeSessionIdRef.current = previous.sessionId;
      state.activeDraftIdRef.current = previous.draftId;
    },
    activateSession: (next) => {
      state.sessionTransitionRef.current = false;
      state.setActiveSession(next);
      state.setActiveDraft(null);
      state.updateRecoveryPhotos(() => []);
      state.setRecoveryUpload(null);
      state.setScreen("intake");
    },
    setActiveSession: state.setActiveSession,
    setActiveDraft: state.setActiveDraft,
    createSession: data.createSession,
    createManualSession: data.createManualSession,
    fetchIntakeStatus: data.fetchIntakeStatus,
    fetchDraft: data.fetchDraft,
    clearConfirmedReceipt: () => {
      state.setActiveSession(null);
      state.setActiveDraft(null);
      state.updateRecoveryPhotos(() => []);
      state.setRecoveryUpload(null);
      state.setMessage("Purchase already saved to Kitchen");
      state.setScreen("kitchen");
    },
    refreshRemote: state.refreshRemote,
    receiptSourceAvailable: state.receiptSourceAvailable,
    matchesAcceptedReceiptSource: state.matchesAcceptedReceiptSource,
    queueManualRecovery: data.queueManualRecovery,
    replaceSessionSource: data.replaceSessionSource,
    normalizeReceiptImage: state.normalizeReceiptImage,
    recognizeReceiptImage: state.recognizeReceiptImage,
    digestReceiptSource: state.digestReceiptSource,
    releaseNormalizedReceiptImage: state.releaseNormalizedReceiptImage,
    retainReceiptSource: state.retainReceiptSource,
    releaseReceiptSource: state.releaseReceiptSource,
    retainRecoveryPhotoSource: state.retainRecoveryPhotoSource,
    releaseRecoveryPhotoSource: state.releaseRecoveryPhotoSource,
    nextClientId: recoveryClientId,
    now: Date.now,
    enqueueOperation: data.enqueueOperation,
    replaceQueuedReceiptDraftSource: data.replaceQueuedReceiptDraftSource,
    retryAcceptedReceiptIntake: data.retryAcceptedReceiptIntake,
    reconcileReceiptDraft: data.reconcileReceiptDraft,
    replayThroughOperation: state.replayThroughOperation,
    outboxOperation: data.getOperation,
    refreshLocal: state.refreshLocal,
    setRecoveryUpload: state.setRecoveryUpload,
    setMessage: state.setMessage,
    setScreen: state.setScreen,
  });

  const queue = createReceiptQueue<OutboxRow>({
    enqueue: data.enqueueOperation,
    replayThrough: state.replayThroughOperation,
    getOperation: data.getOperation,
    refreshLocal: state.refreshLocal,
    activeDraftId: () => state.activeDraftIdRef.current,
    fetchDraft: data.fetchDraft,
    fetchRecoveryPhotos: data.fetchRecoveryPhotos,
    updateActiveDraft: state.updateActiveDraft,
    replaceRecoveryPhotos: (draftId, photos) => state.updateRecoveryPhotos((current) => replaceRecoveryPhotosForDraft(
      state.activeDraftIdRef.current,
      draftId,
      current,
      photos,
    )),
    setMessage: state.setMessage,
    nextOperationId: state.nextOperationId,
    queuedChangeLabel,
  });

  const review = createReceiptReviewWorkflow({
    currentSession: state.currentSession,
    currentDraft: state.currentDraft,
    isCurrentDraft,
    queue,
    fetchProductDetail: data.fetchProductDetail,
    searchExternalProducts: data.searchExternalProducts,
    importExternalProduct: data.importExternalProduct,
    fetchRecoveryPhotos: data.fetchRecoveryPhotos,
    retryRecoveryPhotoDetection: data.retryRecoveryPhotoDetection,
    hasRecoveryPhotos: () => state.recoveryPhotoCount() > 0,
    updateActiveDraft: state.updateActiveDraft,
    replaceRecoveryPhotos: (draftId, photos) => state.updateRecoveryPhotos((current) => replaceRecoveryPhotosForDraft(
      state.activeDraftIdRef.current,
      draftId,
      current,
      photos,
    )),
    setProductDetail: state.setProductDetail,
    setMatchingLineId: state.setMatchingLineId,
    setProductSearch: state.setProductSearch,
    setMessage: state.setMessage,
    nextClientId: recoveryClientId,
  });

  const confirmation = createReceiptConfirmationWorkflow<ReceiptSessionRow, OutboxRow>({
    currentSession: state.currentSession,
    currentDraft: state.currentDraft,
    isCurrentSession: (sessionId) => isActiveReceiptSession(state.activeSessionIdRef.current, sessionId),
    isCurrentDraft,
    activeReceiptSession: data.activeReceiptSession,
    receiptSession: data.receiptSession,
    fetchDraft: data.fetchDraft,
    readSavedDraft: data.readSavedDraft,
    recoverMissingDraft: (session) => intake.recoverMissingDraft(session),
    setCachedReview: state.setCachedReview,
    isCachedReview: state.isCachedReview,
    enqueueOperation: data.enqueueOperation,
    replayThrough: state.replayThroughOperation,
    getOperation: data.getOperation,
    recoverFailedConfirmation: data.recoverFailedConfirmation,
    refreshLocal: state.refreshLocal,
    refreshRemote: state.refreshRemote,
    setActiveSession: state.setActiveSession,
    setActiveDraft: state.setActiveDraft,
    updateActiveDraft: state.updateActiveDraft,
    setPantry: state.setPantry,
    setMessage: state.setMessage,
    setScreen: state.setScreen,
  });

  return { intake, review, confirmation };
}

export function createMobileReceiptWorkflows(
  database: SQLiteDatabase,
  access: AccessContext,
  state: MobileReceiptWorkflowState,
) {
  const data: MobileReceiptWorkflowData = {
    createSession: (source) => createReceiptSession(database, access, source),
    createManualSession: (evidence) => createManualReceiptSession(database, access, evidence),
    fetchIntakeStatus: fetchReceiptIntakeStatus,
    queueManualRecovery: (sessionId, evidence, expectedSource) => queueManualReceiptRecovery(database, access, sessionId, evidence, expectedSource),
    replaceSessionSource: async (sessionId, source) => {
      // Hash outside the SQLite write transaction, only for a saved native attempt.
      const queued = await outboxOperation(database, access, `receipt-draft:${sessionId}`);
      const digest = queued?.kind === "receipt_native_create" ? state.digestReceiptSource?.(source.uri) : undefined;
      return replaceReceiptSessionSource(database, access, sessionId, { ...source, digest });
    },
    replaceQueuedReceiptDraftSource: (operationId, payload) => replaceReceiptDraftCreatePayload(
      database,
      access,
      { operationId, ...payload },
    ),
    retryAcceptedReceiptIntake: async (sessionId) => {
      try {
        const draft = await retryReceiptIntake(sessionId);
        if (draft) await saveReceiptReviewSnapshot(database, access, draft);
        return draft;
      } catch (reason) {
        if (reason instanceof ApiRequestError && reason.status === 404) return null;
        throw reason;
      }
    },
    reconcileReceiptDraft: (sessionId, operationId, draft, expected) => reconcileReceiptDraftSession(
      database,
      access,
      { sessionId, operationId, serverDraftId: draft.id, confirmed: draft.status === "confirmed", expected },
    ),
    enqueueOperation: (operation) => enqueueOperation(database, access, operation),
    getOperation: (operationId) => outboxOperation(database, access, operationId),
    activeReceiptSession: () => activeReceiptSession(database, access),
    receiptSession: (sessionId) => receiptSession(database, access, sessionId),
    recoverFailedConfirmation: (sessionId) => recoverFailedReceiptConfirmation(database, access, sessionId),
    fetchDraft: async (draftId) => {
      const draft = await fetchDraft(draftId);
      await saveReceiptReviewSnapshot(database, access, draft);
      return draft;
    },
    readSavedDraft: (draftId) => readReceiptReviewSnapshot(database, access, draftId),
    fetchRecoveryPhotos,
    retryRecoveryPhotoDetection,
    fetchProductDetail,
    searchExternalProducts: searchDraftLineProducts,
    importExternalProduct: importOpenFoodFactsProduct,
  };
  return createMobileReceiptWorkflowsFromBindings(data, state);
}
