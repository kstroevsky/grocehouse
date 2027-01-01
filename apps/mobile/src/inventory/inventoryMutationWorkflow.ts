import type { PrintedLabelCommand } from "@groceries/contracts";
import type { MovementItem, PantryItem } from "../api";
import type { StockActionEvidence } from "@groceries/contracts";
import type { OutboxRecord } from "../offline/outbox";

type InventoryMutationKind =
  | "consume"
  | "discard"
  | "correction"
  | "relocate_lot"
  | "undo_movement"
  | "open_lot"
  | "printed_label"
  | "printed_expiry"
  | "freshness_assessment";

interface EnqueueInventoryMutation {
  operationId: string;
  kind: InventoryMutationKind;
  payload: Record<string, unknown>;
}

export interface InventoryMutationWorkflowRuntime<Row extends OutboxRecord = OutboxRecord> {
  enqueue(operation: EnqueueInventoryMutation): Promise<Row>;
  replayQueuedOperations(): Promise<{ succeeded: number; failed: number }>;
  getOperation(operationId: string): Promise<Row | null>;
  refreshLocal(): Promise<void>;
  refreshUnresolved(row: Row): Promise<void>;
  refreshRemote(): Promise<void>;
  nextOperationId(prefix: string): string;
}

export type InventoryMutationOutcome = {
  status: "applied" | "queued" | "needs_review";
};

export function createInventoryMutationWorkflow<Row extends OutboxRecord>(
  runtime: InventoryMutationWorkflowRuntime<Row>,
) {
  async function runMutation(
    prefix: string,
    kind: InventoryMutationKind,
    payload: Record<string, unknown>,
    onApplied?: () => void,
  ): Promise<InventoryMutationOutcome> {
    const operationId = runtime.nextOperationId(prefix);
    await runtime.enqueue({ operationId, kind, payload });
    await runtime.refreshLocal();
    await runtime.replayQueuedOperations();
    await runtime.refreshLocal();

    const remaining = await runtime.getOperation(operationId);
    if (remaining) {
      await runtime.refreshUnresolved(remaining);
      return { status: remaining.state === "failed" ? "needs_review" : "queued" };
    }

    onApplied?.();
    await runtime.refreshRemote();
    return { status: "applied" };
  }

  function applyStockAction(
    item: PantryItem,
    kind: "consume" | "discard",
    amount: number,
    onApplied?: () => void,
    evidence?: StockActionEvidence,
  ): Promise<InventoryMutationOutcome> {
    return runMutation(kind, kind, {
      lotId: item.lotId,
      kind,
      expectedRemaining: item.remaining,
      quantity: amount,
      unit: item.unit,
      ...(evidence?.reason !== undefined ? { reason: evidence.reason } : {}),
      ...(evidence?.approximate !== undefined ? { approximate: evidence.approximate } : {}),
    }, onApplied);
  }

  function applyStockCorrection(
    item: PantryItem,
    correctedRemaining: number,
    onApplied?: () => void,
  ): Promise<InventoryMutationOutcome> {
    return runMutation("correction", "correction", {
      lotId: item.lotId,
      expectedRemaining: item.remaining,
      correctedRemaining,
      unit: item.unit,
    }, onApplied);
  }

  function relocateLot(
    item: PantryItem,
    location: string | null,
    onApplied?: () => void,
  ): Promise<InventoryMutationOutcome> {
    return runMutation("relocate", "relocate_lot", {
      lotId: item.lotId,
      expectedRemaining: item.remaining,
      expectedLocation: item.location ?? null,
      location,
    }, onApplied);
  }

  function markLotOpened(item: PantryItem, onApplied?: () => void): Promise<InventoryMutationOutcome> {
    return runMutation("open-lot", "open_lot", { lotId: item.lotId }, onApplied);
  }

  function savePrintedExpiry(
    item: PantryItem,
    date: string,
    onApplied?: () => void,
    labelType?: PrintedLabelCommand["labelType"],
  ): Promise<InventoryMutationOutcome> {
    if (labelType) {
      const expected = item.printedExpiry
        ? { date: item.printedExpiry.date, revision: item.printedExpiry.revision ?? 0 } : null;
      return runMutation("printed-label", "printed_label", {
        lotId: item.lotId, date, labelType, expected,
      }, onApplied);
    }
    return runMutation("printed-expiry", "printed_expiry", {
      lotId: item.lotId,
      date,
      source: "manual_entry",
    }, onApplied);
  }

  function assessLotFreshness(
    item: PantryItem,
    assessment: NonNullable<PantryItem["freshnessAssessment"]>["assessment"],
    onApplied?: () => void,
    note?: string,
  ): Promise<InventoryMutationOutcome> {
    return runMutation("freshness", "freshness_assessment", {
      lotId: item.lotId,
      assessment,
      ...(note?.trim() ? { note: note.trim() } : {}),
    }, onApplied);
  }

  function undoMovement(
    movement: MovementItem,
    onApplied?: () => void,
  ): Promise<InventoryMutationOutcome> {
    return runMutation("undo", "undo_movement", { movementId: movement.id }, onApplied);
  }

  return {
    applyStockAction,
    applyStockCorrection,
    relocateLot,
    markLotOpened,
    savePrintedExpiry,
    assessLotFreshness,
    undoMovement,
  };
}
