import { receiptLineApprovalState, type ReceiptLineCandidate } from "@groceries/domain";
import type { ConfirmDraftResult, ReviewDraft } from "../../api";
import { ApiRequestError, ApiRequestTimeoutError } from "../../api/request";
import type { OutboxRecord, ReplayDispatchResult } from "../../offline/outbox";

export interface ReceiptConfirmationSession {
  id: string;
  server_draft_id: string | null;
  confirm_operation_id: string | null;
}

interface EnqueueConfirmationOperation {
  operationId: string;
  kind: "confirm_purchase";
  payload: {
    sessionId: string;
    draftId: string;
    reviewRevision: number;
    productMatchRevision: number;
    lineIds: string[];
  };
}

export interface ReceiptConfirmationWorkflowRuntime<
  Session extends ReceiptConfirmationSession = ReceiptConfirmationSession,
  Row extends OutboxRecord = OutboxRecord,
> {
  currentSession(): Session | null;
  currentDraft(): ReviewDraft | null;
  isCurrentSession(sessionId: string): boolean;
  isCurrentDraft(sessionId: string, draftId: string): boolean;
  activeReceiptSession(): Promise<Session | null>;
  receiptSession(sessionId: string): Promise<Session | null>;
  fetchDraft(draftId: string): Promise<ReviewDraft>;
  recoverMissingDraft?(session: Session): Promise<void>;
  readSavedDraft?(draftId: string): Promise<ReviewDraft | null>;
  setCachedReview?(cached: boolean): void;
  isCachedReview?(): boolean;
  enqueueOperation(operation: EnqueueConfirmationOperation): Promise<Row>;
  replayThrough(operationId: string): Promise<ReplayDispatchResult | null>;
  getOperation(operationId: string): Promise<Row | null>;
  recoverFailedConfirmation(sessionId: string): Promise<string>;
  refreshLocal(): Promise<void>;
  refreshRemote(): Promise<void>;
  setActiveSession(session: Session): void;
  setActiveDraft(draft: ReviewDraft): void;
  updateActiveDraft(draft: ReviewDraft): void;
  setPantry(pantry: ConfirmDraftResult["pantry"]): void;
  setMessage(message: string): void;
  setScreen(screen: "intake" | "review"): void;
}

export function isPendingReceiptLine(line: ReceiptLineCandidate): boolean {
  return line.confirmationState !== "confirmed";
}

function confirmationContext<Session extends ReceiptConfirmationSession>(
  runtime: ReceiptConfirmationWorkflowRuntime<Session>,
) {
  const draft = runtime.currentDraft();
  const session = runtime.currentSession();
  if (
    !draft
    || !session
    || !session.server_draft_id
    || !session.confirm_operation_id
    || draft.id !== session.server_draft_id
    || !runtime.isCurrentDraft(session.id, draft.id)
  ) return null;

  const lineIds = draft.lines
    .filter((line) => isPendingReceiptLine(line) && receiptLineApprovalState(draft, line) === "ready")
    .map((line) => line.id);
  if (lineIds.length === 0) return null;

  return {
    session,
    draft,
    sessionId: session.id,
    draftId: draft.id,
    confirmationOperationId: session.confirm_operation_id,
    lineIds,
  };
}

export function createReceiptConfirmationWorkflow<
  Session extends ReceiptConfirmationSession,
  Row extends OutboxRecord,
>(runtime: ReceiptConfirmationWorkflowRuntime<Session, Row>) {
  async function resumeReview(): Promise<void> {
    const session = runtime.currentSession();
    if (!session?.server_draft_id) {
      runtime.setScreen("intake");
      return;
    }

    const sessionId = session.id;
    const draftId = session.server_draft_id;
    const [result, currentSession] = await Promise.all([
      runtime.fetchDraft(draftId).then(
        (draft) => ({ draft, cached: false } as const),
        async (reason: unknown) => {
          if (reason instanceof ApiRequestError && reason.status === 404 && runtime.recoverMissingDraft) {
            return { missing: true } as const;
          }
          const unavailable = reason instanceof ApiRequestTimeoutError
            || (reason instanceof ApiRequestError && reason.status >= 500)
            || reason instanceof TypeError;
          if (!unavailable || !runtime.readSavedDraft) throw reason;
          const draft = await runtime.readSavedDraft(draftId);
          if (!draft) throw reason;
          return { draft, cached: true };
        },
      ),
      runtime.activeReceiptSession(),
    ]);
    if (
      !runtime.isCurrentSession(sessionId)
      || currentSession?.id !== sessionId
      || currentSession.server_draft_id !== draftId
    ) return;

    if ("missing" in result) {
      await runtime.recoverMissingDraft?.(currentSession);
      return;
    }

    runtime.setActiveSession(currentSession);
    runtime.setActiveDraft(result.draft);
    runtime.setCachedReview?.(result.cached);
    if (result.cached) {
      runtime.setMessage("Showing a saved receipt review while offline. Refresh from the server to edit or confirm.");
    }
    runtime.setScreen("review");
  }

  async function confirmPurchase(): Promise<void> {
    if (runtime.isCachedReview?.()) {
      throw new Error("Refresh this saved receipt review from the server before confirming.");
    }
    const context = confirmationContext(runtime);
    if (!context) return;

    const prior = await runtime.getOperation(context.confirmationOperationId);
    if (prior?.state === "failed") {
      throw new Error("This confirmation needs recovery before it can be tried again.");
    }

    const queued = await runtime.enqueueOperation({
      operationId: context.confirmationOperationId,
      kind: "confirm_purchase",
      payload: {
        sessionId: context.sessionId,
        draftId: context.draftId,
        reviewRevision: context.draft.reviewRevision,
        productMatchRevision: context.draft.productMatchRevision,
        lineIds: context.lineIds,
      },
    });
    await runtime.refreshLocal();

    let dispatched: ReplayDispatchResult | null;
    try {
      dispatched = await runtime.replayThrough(queued.operation_id);
    } finally {
      await runtime.refreshLocal();
    }

    if (!dispatched) {
      const remaining = await runtime.getOperation(context.confirmationOperationId);
      if (runtime.isCurrentDraft(context.sessionId, context.draftId)) {
        runtime.setMessage(
          remaining?.state === "failed"
            ? "Receipt confirmation needs review before it can be tried again."
            : "Receipt confirmation is queued behind earlier household changes.",
        );
      }
      return;
    }

    const result = dispatched.result as ConfirmDraftResult;
    runtime.setPantry(result.pantry);

    if (result.confirmation.fullyConfirmed === false) {
      const [nextSession, nextDraft] = await Promise.all([
        runtime.receiptSession(context.sessionId),
        runtime.fetchDraft(context.draftId),
      ]);
      if (nextSession && runtime.isCurrentDraft(context.sessionId, context.draftId)) {
        runtime.setActiveSession(nextSession);
        runtime.setActiveDraft(nextDraft);
        runtime.setMessage(
          `Saved ${result.confirmation.confirmedLineIds?.length ?? context.lineIds.length} lines · ${result.confirmation.remainingLineCount ?? 0} remaining`,
        );
      }
      await runtime.refreshLocal();
      await runtime.refreshRemote();
      return;
    }

    await runtime.refreshLocal();
    await runtime.refreshRemote();
  }

  async function recoverConfirmation(): Promise<void> {
    const session = runtime.currentSession();
    if (!session?.server_draft_id) return;

    const sessionId = session.id;
    const draftId = session.server_draft_id;
    await runtime.recoverFailedConfirmation(sessionId);
    await runtime.refreshLocal();
    if (!runtime.isCurrentDraft(sessionId, draftId)) return;

    const latestDraft = await runtime.fetchDraft(draftId);
    if (!runtime.isCurrentDraft(sessionId, draftId)) return;
    runtime.updateActiveDraft(latestDraft);
    runtime.setMessage("Receipt refreshed. Review the current lines, then confirm again.");
  }

  return { resumeReview, confirmPurchase, recoverConfirmation };
}
