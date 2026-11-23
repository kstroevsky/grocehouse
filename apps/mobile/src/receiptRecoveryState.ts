export interface RecoveryPhotoIdentity {
  clientPhotoId: string;
}

export function isActiveReceiptSession(
  activeSessionId: string | null,
  resultSessionId: string,
): boolean {
  return activeSessionId === resultSessionId;
}

export function isActiveReceiptDraft(
  activeSessionId: string | null,
  activeDraftId: string | null,
  resultSessionId: string,
  resultDraftId: string,
): boolean {
  return isActiveReceiptSession(activeSessionId, resultSessionId)
    && activeDraftId === resultDraftId;
}

export function replaceDraftForActiveDraft<T extends { id: string }>(
  activeDraftId: string | null,
  currentDraft: T | null,
  resultDraft: T,
): T | null {
  return activeDraftId === resultDraft.id && currentDraft?.id === resultDraft.id
    ? resultDraft
    : currentDraft;
}

export function replaceRecoveryPhotosForDraft<T>(
  activeDraftId: string | null,
  resultDraftId: string,
  currentPhotos: T[],
  resultPhotos: T[],
): T[] {
  return activeDraftId === resultDraftId ? resultPhotos : currentPhotos;
}

export function appendRecoveryPhotoForDraft<T extends RecoveryPhotoIdentity>(
  activeDraftId: string | null,
  resultDraftId: string,
  currentPhotos: T[],
  photo: T,
): T[] {
  if (activeDraftId !== resultDraftId) return currentPhotos;
  return [...currentPhotos.filter((current) => current.clientPhotoId !== photo.clientPhotoId), photo];
}
