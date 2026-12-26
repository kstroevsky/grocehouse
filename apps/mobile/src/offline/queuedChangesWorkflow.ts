import type { OutboxRecord } from "./outbox";

export function queuedChangeLabel(kind: string): string {
  if (kind === "receipt_draft_create" || kind === "receipt_native_create") return "receipt analysis";
  if (kind === "receipt_manual_intake_recover") return "manual receipt recovery";
  if (kind === "receipt_manual_draft_create") return "manual purchase entry";
  if (kind === "shopping_command") return "shopping change";
  if (kind === "preparation_command") return "cooking or prepared-dish change";
  if (kind === "confirm_purchase") return "receipt confirmation";
  if (kind === "receipt_duplicate_review") return "duplicate decision";
  if (kind === "receipt_price_check") return "receipt price checks";
  if (kind === "receipt_line_amount") return "receipt amount edit";
  if (kind === "receipt_line_quantity") return "receipt quantity correction";
  if (kind === "receipt_printed_total") return "printed total edit";
  if (kind === "receipt_purchase_date") return "purchase date edit";
  if (kind === "receipt_product_resolution") return "product match edit";
  if (kind === "receipt_barcode_lookup") return "barcode product match";
  if (kind === "receipt_external_product_choose") return "catalogue product match";
  if (kind === "receipt_recovery_photo_upload") return "recovery photo upload";
  if (kind === "receipt_recovery_assignment") return "recovery evidence assignment";
  if (kind === "receipt_recovery_rejection") return "recovery evidence rejection";
  if (kind === "stocktake_create") return "stocktake start";
  if (kind === "stocktake_apply") return "stocktake apply";
  if (kind === "stocktake_cancel") return "stocktake cancellation";
  if (kind === "stocktake_item_update") return "stocktake item update";
  if (kind === "consume") return "stock use";
  if (kind === "discard") return "stock discard";
  if (kind === "correction") return "stock correction";
  if (kind === "undo_movement") return "movement undo";
  if (kind === "open_lot") return "opened-state change";
  if (kind === "printed_label") return "printed label review";
  if (kind === "printed_expiry") return "printed-expiry change";
  if (kind === "freshness_assessment") return "freshness assessment";
  return kind.replaceAll("_", " ");
}

export interface QueuedChangesWorkflowRuntime<Row extends OutboxRecord = OutboxRecord> {
  replayQueuedOperations(): Promise<{ succeeded: number; failed: number }>;
  refreshLocal(): Promise<void>;
  unresolvedRows(): Promise<Row[]>;
  refreshRemote(): Promise<void>;
  refreshHouseholdPantry(): Promise<void>;
  discardFailedOperation(operationId: string): Promise<void>;
  cleanupDiscardedOperation(row: Row): Promise<void>;
  synchronizeHouseholdState(): Promise<{ succeeded: number; failed: number }>;
}

export function createQueuedChangesWorkflow<Row extends OutboxRecord>(
  runtime: QueuedChangesWorkflowRuntime<Row>,
) {
  async function retryQueuedChanges(): Promise<{ recovered: number; failed: number }> {
    const replay = await runtime.replayQueuedOperations();
    await runtime.refreshLocal();
    const unresolved = await runtime.unresolvedRows();
    const failed = unresolved.filter((item) => item.state === "failed").length;
    try {
      await runtime.refreshRemote();
    } catch {
      // The queued operation state already records retry failures.
    }
    return { recovered: replay.succeeded, failed };
  }

  async function discardFailedQueuedChange(
    row: Row,
  ): Promise<{ status: "protected" } | { status: "discarded"; recovered: number }> {
    if (row.kind === "confirm_purchase") return { status: "protected" };

    await runtime.refreshHouseholdPantry();
    await runtime.discardFailedOperation(row.operation_id);
    await runtime.cleanupDiscardedOperation(row);
    const replay = await runtime.replayQueuedOperations();
    await runtime.refreshLocal();
    try {
      await runtime.refreshRemote();
    } catch {
      // Authoritative pantry refresh completed before the failed local intent was removed.
    }
    return { status: "discarded", recovered: replay.succeeded };
  }

  async function syncHouseholdNow(): Promise<{ failed: number; pending: number }> {
    await runtime.synchronizeHouseholdState();
    const unresolved = await runtime.unresolvedRows();
    return {
      failed: unresolved.filter((item) => item.state === "failed").length,
      pending: unresolved.filter((item) => item.state === "pending").length,
    };
  }

  return {
    retryQueuedChanges,
    discardFailedQueuedChange,
    syncHouseholdNow,
  };
}
