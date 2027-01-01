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
  replayQueuedOperations(mode?: "retry"): Promise<{ succeeded: number; failed: number }>;
  refreshLocal(): Promise<void>;
  unresolvedRows(): Promise<Row[]>;
  refreshRemote(mode?: "current"): Promise<void>;
  refreshHouseholdPantry(mode?: "current"): Promise<void>;
  discardFailedOperation(operationId: string, expected: Row): Promise<void>;
  cleanupDiscardedOperation(row: Row): Promise<void>;
  synchronizeHouseholdState(mode?: "current"): Promise<{ succeeded: number; failed: number }>;
}

export function createQueuedChangesWorkflow<Row extends OutboxRecord>(
  runtime: QueuedChangesWorkflowRuntime<Row>,
) {
  async function remainingChanges() {
    const rows = await runtime.unresolvedRows();
    const failed = rows.filter(row => row.state === "failed").length;
    return { failed, pending: rows.length - failed };
  }

  async function replayChanges(mode?: "retry") {
    const replay = await runtime.replayQueuedOperations(mode);
    await runtime.refreshLocal();
    let refreshed = true;
    try {
      await runtime.refreshRemote("current");
    } catch {
      // An acknowledged write stays acknowledged even when the subsequent read fails.
      refreshed = false;
    }
    return { recovered: replay.succeeded, refreshed, ...await remainingChanges() };
  }

  async function discardFailedQueuedChange(row: Row) {
    if (row.kind === "confirm_purchase") return { status: "protected" as const };
    await runtime.refreshHouseholdPantry("current");
    await runtime.discardFailedOperation(row.operation_id, row);
    await runtime.cleanupDiscardedOperation(row);
    return { status: "discarded" as const, ...await replayChanges() };
  }

  async function syncHouseholdNow() {
    await runtime.synchronizeHouseholdState("current");
    return remainingChanges();
  }

  return { retryQueuedChanges: () => replayChanges("retry"), discardFailedQueuedChange, syncHouseholdNow };
}
