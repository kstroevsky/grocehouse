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

export function replaceDraftForActiveDraft<T extends { id: string; reviewRevision?: number; productMatchRevision?: number; status?: string }>(
  activeDraftId: string | null,
  currentDraft: T | null,
  resultDraft: T,
): T | null {
  if (activeDraftId !== resultDraft.id || currentDraft?.id !== resultDraft.id) return currentDraft;
  if ((currentDraft.reviewRevision ?? 0) > (resultDraft.reviewRevision ?? 0)
    || (currentDraft.productMatchRevision ?? 0) > (resultDraft.productMatchRevision ?? 0)
    || (currentDraft.status === "confirmed" && resultDraft.status !== "confirmed")) return currentDraft;
  return resultDraft;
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
