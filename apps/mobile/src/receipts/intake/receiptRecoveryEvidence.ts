import type { RecoveryPhoto } from "../../api";

export interface ReceiptRecoveryEvidenceRuntime {
  fetchRecoveryPhotos(draftId: string): Promise<RecoveryPhoto[]>;
  isCurrentDraft(sessionId: string, draftId: string): boolean;
  replaceRecoveryPhotos(draftId: string, photos: RecoveryPhoto[]): void;
  reportError(reason: unknown): void;
}

export function startReceiptRecoveryEvidenceLoad(
  runtime: ReceiptRecoveryEvidenceRuntime,
  args: { sessionId: string; draftId: string },
): () => void {
  let active = true;

  void runtime.fetchRecoveryPhotos(args.draftId)
    .then((photos) => {
      if (active && runtime.isCurrentDraft(args.sessionId, args.draftId)) {
        runtime.replaceRecoveryPhotos(args.draftId, photos);
      }
    })
    .catch((reason: unknown) => {
      if (active && runtime.isCurrentDraft(args.sessionId, args.draftId)) {
        runtime.reportError(reason);
      }
    });

  return () => {
    active = false;
  };
}
