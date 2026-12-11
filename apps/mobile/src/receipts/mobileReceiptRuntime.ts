import type { SQLiteDatabase } from "expo-sqlite";
import type { AccessContext } from "../household/accessContext";
import { fetchRecoveryPhotos } from "../api";
import {
  createMobileReceiptWorkflows,
  type MobileReceiptWorkflowState,
} from "./mobileReceiptWorkflows";
import {
  createReceiptMediaActions,
  type ReceiptMediaActionsRuntime,
} from "./intake/receiptMediaActions";
import {
  createReceiptReviewActions,
  type ReceiptReviewActionsRuntime,
} from "./review/receiptReviewActions";
import { startReceiptRecoveryEvidenceLoad } from "./intake/receiptRecoveryEvidence";
import {
  isActiveReceiptDraft,
  replaceRecoveryPhotosForDraft,
} from "./intake/receiptRecoveryState";
import type { ReplayDispatchResult } from "../offline/outbox";

export interface MobileReceiptHouseholdRuntime {
  replayThroughOperation(operationId: string): Promise<ReplayDispatchResult | null>;
  refreshLocal(): Promise<void>;
  refreshRemote(): Promise<void>;
}

export type MobileReceiptMedia = Pick<
  ReceiptMediaActionsRuntime,
  "requestCameraPermission" | "chooseImage" | "takeImage"
>;

export type MobileReceiptRuntimeState = Omit<
  MobileReceiptWorkflowState,
  "replayThroughOperation" | "refreshLocal" | "refreshRemote"
> & {
  runBusy(work: () => Promise<void>): Promise<boolean>;
  reportError(reason: unknown): void;
};

type MobileReceiptActionWorkflows = {
  intake: ReceiptMediaActionsRuntime["intake"];
  review: ReceiptReviewActionsRuntime["review"];
  confirmation: ReceiptReviewActionsRuntime["confirmation"];
};

export interface MobileReceiptRuntimeBindings {
  workflows: MobileReceiptActionWorkflows | null;
  runBusy(work: () => Promise<void>): Promise<boolean>;
  isCachedReview?(): boolean;
  hasDraft(): boolean;
  media: MobileReceiptMedia;
  fetchRecoveryPhotos: typeof fetchRecoveryPhotos;
  isCurrentDraft(sessionId: string, draftId: string): boolean;
  replaceRecoveryPhotos: Parameters<typeof startReceiptRecoveryEvidenceLoad>[0]["replaceRecoveryPhotos"];
  reportError(reason: unknown): void;
}

interface MobileReceiptRecoveryEvidenceState {
  reviewVisible: boolean;
  sessionId: string | undefined;
  sessionDraftId: string | null | undefined;
  draftId: string | undefined;
}

export function createMobileReceiptRuntimeFromBindings(bindings: MobileReceiptRuntimeBindings) {
  const mediaActions = bindings.workflows ? createReceiptMediaActions({
    runBusy: bindings.runBusy,
    hasDraft: bindings.hasDraft,
    requestCameraPermission: bindings.media.requestCameraPermission,
    chooseImage: bindings.media.chooseImage,
    takeImage: bindings.media.takeImage,
    intake: bindings.workflows.intake,
  }) : null;

  const reviewActions = bindings.workflows ? createReceiptReviewActions({
    runBusy: bindings.runBusy,
    isCachedReview: bindings.isCachedReview,
    review: bindings.workflows.review,
    confirmation: bindings.workflows.confirmation,
  }) : null;

  function loadRecoveryEvidence(state: MobileReceiptRecoveryEvidenceState): (() => void) | undefined {
    if (
      !state.reviewVisible
      || state.sessionId === undefined
      || !state.draftId
      || state.draftId !== state.sessionDraftId
    ) return undefined;

    return startReceiptRecoveryEvidenceLoad({
      fetchRecoveryPhotos: bindings.fetchRecoveryPhotos,
      isCurrentDraft: bindings.isCurrentDraft,
      replaceRecoveryPhotos: bindings.replaceRecoveryPhotos,
      reportError: bindings.reportError,
    }, { sessionId: state.sessionId, draftId: state.draftId });
  }

  return { mediaActions, reviewActions, loadRecoveryEvidence };
}

export function createMobileReceiptRuntime(
  database: SQLiteDatabase | null,
  access: AccessContext,
  household: MobileReceiptHouseholdRuntime | null,
  state: MobileReceiptRuntimeState,
  media: MobileReceiptMedia,
) {
  const workflows = database && household ? createMobileReceiptWorkflows(database, access, {
    ...state,
    replayThroughOperation: household.replayThroughOperation,
    refreshLocal: household.refreshLocal,
    refreshRemote: household.refreshRemote,
  }) : null;

  return createMobileReceiptRuntimeFromBindings({
    workflows,
    runBusy: state.runBusy,
    isCachedReview: state.isCachedReview,
    hasDraft: () => Boolean(state.currentDraft()),
    media,
    fetchRecoveryPhotos,
    isCurrentDraft: (sessionId, draftId) => isActiveReceiptDraft(
      state.activeSessionIdRef.current,
      state.activeDraftIdRef.current,
      sessionId,
      draftId,
    ),
    replaceRecoveryPhotos: (draftId, photos) => state.updateRecoveryPhotos((current) => replaceRecoveryPhotosForDraft(
      state.activeDraftIdRef.current,
      draftId,
      current,
      photos,
    )),
    reportError: state.reportError,
  });
}
