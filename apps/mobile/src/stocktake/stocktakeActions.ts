import type { StocktakeItem, StocktakeSession } from "@groceries/domain";
import type {
  ApplyStocktakeOutcome,
  CancelStocktakeOutcome,
  StartStocktakeOutcome,
  StocktakeItemOutcome,
} from "./stocktakeWorkflow";

interface StocktakeActionWorkflow {
  start(): Promise<StartStocktakeOutcome>;
  reviewItem(args: {
    stocktakeId: string;
    item: StocktakeItem;
    action: "count" | "skip";
    countedRemaining?: number;
    afterEnqueue?: () => void;
  }): Promise<StocktakeItemOutcome>;
  cancel(args: {
    stocktakeId: string;
    afterEnqueue?: () => void;
  }): Promise<CancelStocktakeOutcome>;
  apply(stocktakeId: string): Promise<ApplyStocktakeOutcome>;
}

export interface StocktakeActionsRuntime {
  runBusy(work: () => Promise<void>): Promise<boolean>;
  currentStocktake(): StocktakeSession | null;
  stocktakeInput(): string;
  parseCount(value: string): number;
  workflow: StocktakeActionWorkflow;
  refreshRemote(): Promise<void>;
  setStocktake(stocktake: StocktakeSession): void;
  setStocktakeInput(value: string): void;
  setScreen(screen: "kitchen" | "stocktake"): void;
  setMessage(message: string): void;
  setError(error: string): void;
}

export function createStocktakeActions(runtime: StocktakeActionsRuntime) {
  async function start(): Promise<void> {
    await runtime.runBusy(async () => {
      const outcome = await runtime.workflow.start();
      if (outcome.status === "blocked") {
        runtime.setMessage("Stocktake start needs recovery before it can be tried again.");
        return;
      }
      if (outcome.status === "needs_review") {
        runtime.setMessage("Stocktake start needs review before it can be tried again.");
        return;
      }
      if (outcome.status === "queued") {
        runtime.setMessage("Stocktake start queued and will retry automatically when household changes can sync.");
        return;
      }
      runtime.setStocktake(outcome.stocktake);
      runtime.setStocktakeInput("");
      runtime.setScreen("stocktake");
      runtime.setMessage(outcome.resumed ? "Open stocktake resumed" : "Stocktake started");
    });
  }

  async function reviewItem(item: StocktakeItem, action: "count" | "skip"): Promise<void> {
    const stocktake = runtime.currentStocktake();
    if (!stocktake) return;
    const parsedCount = runtime.parseCount(runtime.stocktakeInput());
    if (action === "count" && (!Number.isFinite(parsedCount) || parsedCount < 0)) {
      runtime.setError("Enter a valid quantity of zero or more.");
      return;
    }
    await runtime.runBusy(async () => {
      const outcome = await runtime.workflow.reviewItem({
        stocktakeId: stocktake.id,
        item,
        action,
        ...(action === "count" ? { countedRemaining: parsedCount } : {}),
        afterEnqueue: () => runtime.setStocktakeInput(""),
      });
      if (outcome.status === "queued") {
        runtime.setMessage(`${item.displayName} stocktake update queued for retry`);
      }
    });
  }

  async function cancel(): Promise<void> {
    const stocktake = runtime.currentStocktake();
    if (!stocktake) return;
    await runtime.runBusy(async () => {
      const outcome = await runtime.workflow.cancel({
        stocktakeId: stocktake.id,
        afterEnqueue: () => {
          runtime.setStocktakeInput("");
          runtime.setScreen("kitchen");
        },
      });
      runtime.setMessage(
        outcome.status === "cancelled"
          ? "Stocktake cancelled. Pantry was unchanged."
          : "Stocktake cancellation queued and will retry automatically when earlier household changes can sync.",
      );
    });
  }

  async function apply(): Promise<void> {
    const stocktake = runtime.currentStocktake();
    if (!stocktake) return;
    await runtime.runBusy(async () => {
      const outcome = await runtime.workflow.apply(stocktake.id);
      if (outcome.status === "queued") {
        runtime.setScreen("kitchen");
        runtime.setMessage("Stocktake apply is queued and will retry automatically when household changes can sync.");
        return;
      }
      runtime.setStocktakeInput("");
      runtime.setScreen("kitchen");
      runtime.setMessage(
        outcome.correctionCount === 0
          ? "Stocktake applied. No quantity changes were needed."
          : `Stocktake applied with ${outcome.correctionCount} correction${outcome.correctionCount === 1 ? "" : "s"}.`,
      );
      try {
        await runtime.refreshRemote();
      } catch {
        // The committed stocktake and pantry cache are already durable locally.
      }
    });
  }

  return { start, reviewItem, cancel, apply };
}
