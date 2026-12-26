import type { PrintedLabelCommand } from "@groceries/contracts";
import type { MovementItem, PantryItem } from "../api";
import type { StockActionEvidence } from "@groceries/contracts";
import { quantity } from "../ui/displayFormatting";
import type { InventoryMutationOutcome } from "./inventoryMutationWorkflow";
import { freshnessLabel, isCalendarDate } from "./kitchenScreenModel";

interface InventoryActionWorkflow {
  applyStockAction(
    item: PantryItem,
    kind: "consume" | "discard",
    amount: number,
    onApplied?: () => void,
    evidence?: StockActionEvidence,
  ): Promise<InventoryMutationOutcome>;
  applyStockCorrection(
    item: PantryItem,
    correctedRemaining: number,
    onApplied?: () => void,
  ): Promise<InventoryMutationOutcome>;
  relocateLot(item: PantryItem, location: string | null, onApplied?: () => void): Promise<InventoryMutationOutcome>;
  markLotOpened(item: PantryItem, onApplied?: () => void): Promise<InventoryMutationOutcome>;
  savePrintedExpiry(item: PantryItem, date: string, onApplied?: () => void, labelType?: PrintedLabelCommand["labelType"]): Promise<InventoryMutationOutcome>;
  assessLotFreshness(
    item: PantryItem,
    assessment: NonNullable<PantryItem["freshnessAssessment"]>["assessment"],
    onApplied?: () => void,
    note?: string,
  ): Promise<InventoryMutationOutcome>;
  undoMovement(movement: MovementItem, onApplied?: () => void): Promise<InventoryMutationOutcome>;
}

export interface InventoryActionsRuntime {
  runBusy(work: () => Promise<void>): Promise<boolean>;
  workflow: InventoryActionWorkflow;
  currentUndoableMovement(): MovementItem | null;
  clearCorrectionInput(lotId: string): void;
  clearExpiryInput(lotId: string): void;
  setMessage(message: string): void;
}

export function createInventoryActions(runtime: InventoryActionsRuntime) {
  async function applyStockAction(item: PantryItem, kind: "consume" | "discard", amount: number, evidence?: StockActionEvidence): Promise<void> {
    await runtime.runBusy(async () => {
      const outcome = await runtime.workflow.applyStockAction(item, kind, amount, () => {
        runtime.setMessage(kind === "discard" ? `Discarded ${item.displayName}` : `Used ${item.displayName}`);
      }, evidence);
      if (outcome.status !== "applied") {
        runtime.setMessage(outcome.status === "needs_review"
          ? `${item.displayName} change needs review`
          : `${item.displayName} change queued for retry`);
      }
    });
  }

  async function applyStockCorrection(item: PantryItem, correctedRemaining: number): Promise<void> {
    await runtime.runBusy(async () => {
      const outcome = await runtime.workflow.applyStockCorrection(item, correctedRemaining, () => {
        runtime.clearCorrectionInput(item.lotId);
        runtime.setMessage(`Corrected ${item.displayName} to ${quantity(correctedRemaining, item.unit)}`);
      });
      if (outcome.status !== "applied") {
        runtime.setMessage(outcome.status === "needs_review"
          ? `${item.displayName} correction needs review`
          : `${item.displayName} correction queued for retry`);
      }
    });
  }

  async function relocateLot(item: PantryItem, location: string | null): Promise<void> {
    if (item.remaining <= 0 || item.location === location || (item.location == null && location === null)) return;
    await runtime.runBusy(async () => {
      const outcome = await runtime.workflow.relocateLot(item, location, () => {
        runtime.setMessage(`Moved ${item.displayName} to ${location ?? "unassigned"}`);
      });
      if (outcome.status !== "applied") {
        runtime.setMessage(outcome.status === "needs_review"
          ? `${item.displayName} relocation needs review`
          : `${item.displayName} relocation queued for retry`);
      }
    });
  }

  async function markLotOpened(item: PantryItem): Promise<void> {
    if (item.openedAt) return;
    await runtime.runBusy(async () => {
      const outcome = await runtime.workflow.markLotOpened(item, () => {
        runtime.setMessage(`Opened ${item.displayName}`);
      });
      if (outcome.status !== "applied") {
        runtime.setMessage(outcome.status === "needs_review"
          ? `${item.displayName} open state needs review`
          : `${item.displayName} open state queued for retry`);
      }
    });
  }

  async function savePrintedExpiry(item: PantryItem, date: string, labelType?: PrintedLabelCommand["labelType"]): Promise<void> {
    if (item.pendingLabel || (item.printedExpiry && !labelType) || !isCalendarDate(date)) return;
    await runtime.runBusy(async () => {
      const outcome = await runtime.workflow.savePrintedExpiry(item, date, () => {
        runtime.clearExpiryInput(item.lotId);
        runtime.setMessage(`Saved printed expiry for ${item.displayName}`);
      }, labelType);
      if (outcome.status !== "applied") {
        runtime.setMessage(outcome.status === "needs_review"
          ? `${item.displayName} printed expiry needs review`
          : `${item.displayName} printed expiry queued for retry`);
      }
    });
  }

  async function assessLotFreshness(
    item: PantryItem,
    assessment: NonNullable<PantryItem["freshnessAssessment"]>["assessment"],
    note?: string,
  ): Promise<void> {
    await runtime.runBusy(async () => {
      const outcome = await runtime.workflow.assessLotFreshness(item, assessment, () => {
        runtime.setMessage(`${item.displayName} marked ${freshnessLabel(assessment).toLowerCase()}`);
      }, note);
      if (outcome.status !== "applied") {
        runtime.setMessage(outcome.status === "needs_review"
          ? `${item.displayName} freshness assessment needs review`
          : `${item.displayName} freshness assessment queued for retry`);
      }
    });
  }

  async function undoLast(): Promise<void> {
    const movement = runtime.currentUndoableMovement();
    if (!movement) return;
    await runtime.runBusy(async () => {
      const outcome = await runtime.workflow.undoMovement(movement, () => {
        runtime.setMessage(`Undid ${movement.kind} for ${movement.displayName}`);
      });
      if (outcome.status !== "applied") {
        runtime.setMessage(outcome.status === "needs_review"
          ? `Undo for ${movement.displayName} needs review`
          : `Undo for ${movement.displayName} queued for retry`);
      }
    });
  }

  return {
    applyStockAction,
    applyStockCorrection,
    relocateLot,
    markLotOpened,
    savePrintedExpiry,
    assessLotFreshness,
    undoLast,
  };
}
