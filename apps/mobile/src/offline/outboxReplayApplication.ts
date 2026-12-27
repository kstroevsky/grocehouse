import type { StocktakeSession } from "@groceries/domain";
import type { MinimumStockRule, ShoppingIntent, RecurringShoppingSuggestion, ConfirmDraftResult, PantryItem, PreparedDishSummary, RecoveryPhoto, ReviewDraft } from "../api";
import { confirmationSessionTransition, type ReplayDispatchResult } from "./outbox";
import { appendRecoveryPhotoForDraft, replaceRecoveryPhotosForDraft } from "../receipts/intake/receiptRecoveryState";

export interface ReconciledShoppingState {
  rules: MinimumStockRule[];
  intents: ShoppingIntent[];
  recurringSuggestions: RecurringShoppingSuggestion[];
}

export interface ReplayApplicationSession {
  id: string;
  server_draft_id: string | null;
}

export interface ReplayApplicationUpload {
  operationId: string;
}

export interface OutboxReplayApplicationRuntime<
  Session extends ReplayApplicationSession = ReplayApplicationSession,
  RecoveryUpload extends ReplayApplicationUpload = ReplayApplicationUpload,
> {
  markReceiptForReview(args: { sessionId: string; serverDraftId: string }): Promise<void>;
  receiptSession(sessionId: string): Promise<Session | null>;
  activeReceiptSession(): Promise<Session | null>;
  isActiveReceiptSession(sessionId: string): boolean;
  replacePantryCache(pantry: PantryItem[]): Promise<void>;
  reconcileShopping?(state: ReconciledShoppingState, operationId: string): void;
  reconcilePreparedDishes?(dishes: PreparedDishSummary[], operationId: string): void;
  renewReceiptConfirmationOperation(sessionId: string, expectedOperationId: string): Promise<unknown>;
  completeReceiptSession(sessionId: string): Promise<string | null>;
  releaseReceiptSource(uri: string): void;
  isActiveReceiptDraft(sessionId: string, draftId: string): boolean;
  replaceCachedStocktake(stocktake: StocktakeSession | null): Promise<void>;
  activeDraftId(): string | null;
  persistReceiptReviewDraft(draft: ReviewDraft): Promise<void>;
  setActiveDraft(draft: ReviewDraft | null): void;
  setActiveSession(session: Session | null): void;
  updateActiveDraft(draft: ReviewDraft): void;
  updateRecoveryPhotos(update: (current: RecoveryPhoto[]) => RecoveryPhoto[]): void;
  updateRecoveryUpload(update: (current: RecoveryUpload | null) => RecoveryUpload | null): void;
  setMessage(message: string): void;
  setScreen(screen: "kitchen"): void;
}

export function createOutboxReplayApplication<
  Session extends ReplayApplicationSession,
  RecoveryUpload extends ReplayApplicationUpload,
>(runtime: OutboxReplayApplicationRuntime<Session, RecoveryUpload>) {
  async function apply(
    dispatched: ReplayDispatchResult,
    row: { operation_id: string },
  ): Promise<void | (() => void)> {
    if (dispatched.kind === "shopping_command") {
      const result = dispatched.result as ReconciledShoppingState;
      return () => runtime.reconcileShopping?.(result, row.operation_id);
    }
    if (dispatched.kind === "preparation_command") {
      const result = dispatched.result as { pantry: PantryItem[]; preparedDishes: PreparedDishSummary[] };
      await runtime.replacePantryCache(result.pantry);
      return () => runtime.reconcilePreparedDishes?.(result.preparedDishes, row.operation_id);
    }

    if (dispatched.kind === "receipt_draft_create" || dispatched.kind === "receipt_manual_draft_create" || dispatched.kind === "receipt_manual_intake_recover") {
      const nextDraft = dispatched.result as ReviewDraft;
      const prior = await runtime.receiptSession(dispatched.payload.sessionId);
      await runtime.markReceiptForReview({
        sessionId: dispatched.payload.sessionId,
        serverDraftId: nextDraft.id,
      });
      if (nextDraft.status === "confirmed") {
        const source = await runtime.completeReceiptSession(dispatched.payload.sessionId);
        if (runtime.isActiveReceiptSession(dispatched.payload.sessionId)) {
          runtime.setActiveSession(null);
          runtime.setActiveDraft(null);
          runtime.updateRecoveryPhotos(() => []);
          runtime.updateRecoveryUpload(() => null);
          runtime.setMessage("Purchase already saved to Kitchen");
          runtime.setScreen("kitchen");
        }
        if (source && dispatched.kind !== "receipt_manual_draft_create") {
          return () => runtime.releaseReceiptSource(source);
        }
        return;
      }
      await runtime.persistReceiptReviewDraft(nextDraft);
      const [nextSession, currentSession] = await Promise.all([
        runtime.receiptSession(dispatched.payload.sessionId),
        runtime.activeReceiptSession(),
      ]);
      if (
        runtime.isActiveReceiptSession(dispatched.payload.sessionId)
        && currentSession?.id === dispatched.payload.sessionId
        && nextSession?.server_draft_id === nextDraft.id
      ) {
        if (dispatched.kind === "receipt_draft_create" || !prior?.server_draft_id || runtime.activeDraftId() !== nextDraft.id) {
          runtime.setActiveDraft(nextDraft);
        }
        runtime.setActiveSession(nextSession);
        if (dispatched.kind === "receipt_manual_intake_recover") {
          runtime.setMessage("Receipt review loaded from the server. Its lines may differ from your manual entries. Check them before confirming.");
        }
      }
      return;
    }

    if (dispatched.kind === "confirm_purchase") {
      const result = dispatched.result as ConfirmDraftResult;
      await runtime.replacePantryCache(result.pantry);
      if (confirmationSessionTransition(result) === "renew") {
        await runtime.renewReceiptConfirmationOperation(dispatched.payload.sessionId, row.operation_id);
        return;
      }

      const sourceUri = await runtime.completeReceiptSession(dispatched.payload.sessionId);
      if (sourceUri) runtime.releaseReceiptSource(sourceUri);
      if (runtime.isActiveReceiptDraft(dispatched.payload.sessionId, dispatched.payload.draftId)) {
        runtime.setActiveDraft(null);
        runtime.setActiveSession(null);
        runtime.updateRecoveryPhotos(() => []);
        runtime.updateRecoveryUpload(() => null);
        runtime.setMessage("Purchase saved to Kitchen");
        runtime.setScreen("kitchen");
      }
      return;
    }

    if (dispatched.kind === "stocktake_create") {
      await runtime.replaceCachedStocktake(dispatched.result as StocktakeSession);
      return;
    }

    if (dispatched.kind === "stocktake_apply") {
      const result = dispatched.result as { pantry: PantryItem[] };
      await runtime.replacePantryCache(result.pantry);
      await runtime.replaceCachedStocktake(null);
      return;
    }

    if (dispatched.kind === "stocktake_cancel") {
      await runtime.replaceCachedStocktake(null);
      return;
    }

    if (dispatched.kind === "stocktake_item_update") {
      await runtime.replaceCachedStocktake(dispatched.result as StocktakeSession);
      return;
    }

    if (dispatched.kind === "stock_action" || dispatched.kind === "stock_correction" || dispatched.kind === "lot_relocation") {
      const result = dispatched.result as { pantry: PantryItem[] };
      await runtime.replacePantryCache(result.pantry);
      return;
    }

    if (
      dispatched.kind === "receipt_duplicate_review"
      || dispatched.kind === "receipt_price_check"
      || dispatched.kind === "receipt_line_amount"
      || dispatched.kind === "receipt_printed_total"
      || dispatched.kind === "receipt_purchase_date"
      || dispatched.kind === "receipt_product_resolution"
    ) {
      const nextDraft = dispatched.result as ReviewDraft;
      await runtime.persistReceiptReviewDraft(nextDraft);
      runtime.updateActiveDraft(nextDraft);
      return;
    }

    if (
      dispatched.kind === "receipt_barcode_lookup"
      || dispatched.kind === "receipt_external_product_choose"
    ) {
      const result = dispatched.result as { draft: ReviewDraft };
      await runtime.persistReceiptReviewDraft(result.draft);
      runtime.updateActiveDraft(result.draft);
      return;
    }

    if (
      dispatched.kind === "receipt_line_quantity"
      || dispatched.kind === "receipt_recovery_assignment"
      || dispatched.kind === "receipt_recovery_rejection"
    ) {
      const result = dispatched.result as { draft: ReviewDraft; recoveryPhotos: RecoveryPhoto[] };
      await runtime.persistReceiptReviewDraft(result.draft);
      runtime.updateActiveDraft(result.draft);
      runtime.updateRecoveryPhotos((current) => replaceRecoveryPhotosForDraft(
        runtime.activeDraftId(),
        result.draft.id,
        current,
        result.recoveryPhotos,
      ));
      return;
    }

    if (dispatched.kind === "receipt_recovery_photo_upload") {
      const photo = dispatched.result as RecoveryPhoto;
      runtime.updateRecoveryPhotos((current) => appendRecoveryPhotoForDraft(
        runtime.activeDraftId(),
        dispatched.payload.draftId,
        current,
        photo,
      ));
      runtime.updateRecoveryUpload((current) => current?.operationId === row.operation_id ? null : current);
      return;
    }

    if (dispatched.kind === "receipt_retry_action" || dispatched.kind === "receipt_review_control_press") return;

    await runtime.replacePantryCache(dispatched.result as PantryItem[]);
  }

  return { apply };
}
