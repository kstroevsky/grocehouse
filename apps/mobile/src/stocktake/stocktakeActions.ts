import type { StocktakeItem, StocktakeObservationViewType, StocktakeSession } from "@groceries/domain";
import type {
  ApplyStocktakeOutcome,
  CancelStocktakeOutcome,
  StartStocktakeOutcome,
  StocktakeItemOutcome,
} from "./stocktakeWorkflow";

interface StocktakeActionWorkflow {
  start(locationScope?: string): Promise<StartStocktakeOutcome>;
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

interface StocktakeObservationImageAsset {
  uri: string;
  fileName?: string | null;
  width?: number | null;
  height?: number | null;
}

interface StocktakeObservationPickerResult {
  canceled: boolean;
  assets?: StocktakeObservationImageAsset[] | null;
}

export interface StocktakeObservationActionsRuntime {
  runBusy(work: () => Promise<void>): Promise<boolean>;
  currentStocktake(): StocktakeSession | null;
  requestCameraPermission(): Promise<{ granted: boolean }>;
  chooseImage(): Promise<StocktakeObservationPickerResult>;
  takeImage(): Promise<StocktakeObservationPickerResult>;
  prepareObservationImage(source: {
    uri: string;
    originalName: string;
    width?: number | null;
    height?: number | null;
  }): Promise<{
    uri: string;
    originalName: string;
    contentType: "image/jpeg";
    release(): void;
  }>;
  uploadObservation(args: {
    sessionId: string;
    observationId: string;
    viewType: StocktakeObservationViewType;
    uri: string;
    originalName: string;
    contentType?: "image/jpeg" | "image/png";
    capturedAt?: string;
  }): Promise<StocktakeSession>;
  nextObservationId(prefix: string): string;
  setStocktake(stocktake: StocktakeSession): void;
  setMessage(message: string): void;
  reanalyzeStocktakePhotos?(stocktake: StocktakeSession): Promise<void>;
}

function stocktakeObservationName(asset: StocktakeObservationImageAsset, observationId: string): string {
  const fileName = asset.fileName?.trim();
  if (fileName) return fileName;
  return `${observationId}.jpg`;
}

function stocktakeObservationViewLabel(viewType: StocktakeObservationViewType): string {
  return `${viewType.charAt(0).toUpperCase()}${viewType.slice(1)}`;
}

export function createStocktakeObservationActions(runtime: StocktakeObservationActionsRuntime) {
  async function retainObservation(
    result: StocktakeObservationPickerResult,
    viewType: StocktakeObservationViewType,
    reanalyze: boolean,
    capturedAt?: string,
  ): Promise<void> {
    if (result.canceled || !result.assets?.length) return;
    const stocktake = runtime.currentStocktake();
    if (!stocktake) return;
    let latest: StocktakeSession | null = null;
    let retained = 0;
    let uploadError: unknown = null;
    try {
      for (const asset of result.assets) {
        const observationId = runtime.nextObservationId("stocktake-observation");
        const prepared = await runtime.prepareObservationImage({
          uri: asset.uri,
          originalName: stocktakeObservationName(asset, observationId),
          width: asset.width,
          height: asset.height,
        });
        try {
          latest = await runtime.uploadObservation({
            sessionId: stocktake.id,
            observationId,
            viewType,
            uri: prepared.uri,
            originalName: prepared.originalName,
            contentType: prepared.contentType,
            ...(capturedAt ? { capturedAt } : {}),
          });
          runtime.setStocktake(latest);
          retained += 1;
        } finally {
          prepared.release();
        }
      }
    } catch (error) {
      uploadError = error;
    }
    if (latest) {
      const label = stocktakeObservationViewLabel(viewType);
      runtime.setMessage(uploadError
        ? `${retained} of ${result.assets.length} ${label.toLowerCase()} stocktake photos retained. Check retained photos before retrying.`
        : `${label} stocktake photo${retained === 1 ? "" : "s"} retained`);
      if (reanalyze) {
        try {
          await runtime.reanalyzeStocktakePhotos?.(latest);
        } catch (error) {
          if (!uploadError) uploadError = error;
        }
      }
    }
    if (uploadError) throw uploadError;
  }

  async function chooseObservation(
    viewType: StocktakeObservationViewType,
    reanalyze = false,
  ): Promise<boolean> {
    if (!runtime.currentStocktake()) return false;
    return runtime.runBusy(async () => retainObservation(await runtime.chooseImage(), viewType, reanalyze));
  }

  async function takeObservation(
    viewType: StocktakeObservationViewType,
    reanalyze = false,
  ): Promise<boolean> {
    if (!runtime.currentStocktake()) return false;
    return runtime.runBusy(async () => {
      const permission = await runtime.requestCameraPermission();
      if (!permission.granted) throw new Error("Camera permission is required to take a stocktake photo.");
      const result = await runtime.takeImage();
      await retainObservation(result, viewType, reanalyze, new Date().toISOString());
    });
  }

  return { chooseObservation, takeObservation };
}

export function createStocktakeActions(runtime: StocktakeActionsRuntime) {
  async function start(locationScope?: string): Promise<void> {
    await runtime.runBusy(async () => {
      const outcome = await runtime.workflow.start(locationScope);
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

  async function reviewItem(
    item: StocktakeItem,
    action: "count" | "skip",
    countedRemaining?: number,
  ): Promise<void> {
    const stocktake = runtime.currentStocktake();
    if (!stocktake) return;
    const parsedCount = countedRemaining ?? runtime.parseCount(runtime.stocktakeInput());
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
