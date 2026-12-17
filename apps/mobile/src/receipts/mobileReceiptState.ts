import { useRef, useState } from "react";
import type { RecoveryPhoto, ReviewDraft } from "../api";
import type { ReceiptSessionRow } from "../localDb";
import type { PendingRecoveryUpload } from "./intake/receiptIntakeWorkflow";
import { replaceDraftForActiveDraft } from "./intake/receiptRecoveryState";

interface CurrentRef<T> {
  current: T;
}

type StateUpdate<T> = T | ((current: T) => T);
type StateSetter<T> = (update: StateUpdate<T>) => void;

interface MobileReceiptStateActionBindings {
  activeSessionIdRef: CurrentRef<string | null>;
  sessionGenerationRef: CurrentRef<number>;
  activeDraftIdRef: CurrentRef<string | null>;
  setSession: StateSetter<ReceiptSessionRow | null>;
  setDraft: StateSetter<ReviewDraft | null>;
}

export function createMobileReceiptStateActions(bindings: MobileReceiptStateActionBindings) {
  function setActiveSession(nextSession: ReceiptSessionRow | null) {
    bindings.sessionGenerationRef.current += 1;
    bindings.activeSessionIdRef.current = nextSession?.id ?? null;
    bindings.setSession(nextSession);
  }

  function setActiveDraft(nextDraft: ReviewDraft | null) {
    bindings.activeDraftIdRef.current = nextDraft?.id ?? null;
    bindings.setDraft(nextDraft);
  }

  function updateActiveDraft(nextDraft: ReviewDraft) {
    bindings.setDraft((current) => replaceDraftForActiveDraft(
      bindings.activeDraftIdRef.current,
      current,
      nextDraft,
    ));
  }

  return { setActiveSession, setActiveDraft, updateActiveDraft };
}

export function useMobileReceiptState() {
  const [session, setSession] = useState<ReceiptSessionRow | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  const sessionGenerationRef = useRef(0);
  const sessionTransitionRef = useRef(false);
  const [draft, setDraft] = useState<ReviewDraft | null>(null);
  const activeDraftIdRef = useRef<string | null>(null);
  const [cachedReview, setCachedReviewState] = useState(false);
  const cachedReviewRef = useRef(false);
  function setCachedReview(cached: boolean) {
    cachedReviewRef.current = cached;
    setCachedReviewState(cached);
  }
  const [confirmationNeedsRecovery, setConfirmationNeedsRecovery] = useState(false);
  const [recoveryPhotos, setRecoveryPhotos] = useState<RecoveryPhoto[]>([]);
  const [recoveryUpload, setRecoveryUpload] = useState<PendingRecoveryUpload | null>(null);
  const actions = createMobileReceiptStateActions({
    activeSessionIdRef,
    sessionGenerationRef,
    activeDraftIdRef,
    setSession,
    setDraft,
  });

  function setActiveSession(next: ReceiptSessionRow | null) {
    if (activeSessionIdRef.current !== next?.id) setCachedReview(false);
    actions.setActiveSession(next);
  }

  function setActiveDraft(next: ReviewDraft | null) {
    if (activeDraftIdRef.current !== next?.id) setCachedReview(false);
    actions.setActiveDraft(next);
  }

  return {
    session,
    draft,
    cachedReview,
    setCachedReview,
    isCachedReview: () => cachedReviewRef.current,
    confirmationNeedsRecovery,
    recoveryPhotos,
    recoveryUpload,
    activeSessionIdRef,
    sessionGenerationRef,
    sessionTransitionRef,
    activeDraftIdRef,
    ...actions,
    setActiveSession,
    setActiveDraft,
    setConfirmationNeedsRecovery,
    updateRecoveryPhotos: setRecoveryPhotos,
    setRecoveryUpload,
    updateRecoveryUpload: setRecoveryUpload,
  };
}
