import type { StocktakeSession } from "@groceries/domain";
import type { SQLiteDatabase } from "expo-sqlite";
import type { AccessContext } from "../household/accessContext";
import { fetchOpenStocktake } from "../api";
import {
  enqueueOperation,
  outboxOperation,
  replaceCachedStocktake,
  unresolvedOutbox,
  type OutboxRow,
} from "../localDb";
import type { ReplayDispatchResult } from "../offline/outbox";
import { createStocktakeActions } from "./stocktakeActions";
import { parseStocktakeCount } from "./stocktakeScreenModel";
import { createStocktakeWorkflow } from "./stocktakeWorkflow";

export interface MobileStocktakeData {
  unresolvedRows(): Promise<OutboxRow[]>;
  enqueueOperation(operation: Parameters<typeof enqueueOperation>[2]): Promise<OutboxRow>;
  getOperation(operationId: string): Promise<OutboxRow | null>;
  refreshOpenStocktakeCache(): Promise<void>;
}

export interface MobileStocktakeState {
  runBusy(work: () => Promise<void>): Promise<boolean>;
  currentStocktake(): StocktakeSession | null;
  stocktakeInput(): string;
  replayThroughOperation(operationId: string): Promise<ReplayDispatchResult | null>;
  refreshLocal(): Promise<void>;
  refreshFailed(row: OutboxRow): Promise<void>;
  refreshRemote(): Promise<void>;
  setStocktake(stocktake: StocktakeSession): void;
  setStocktakeInput(value: string): void;
  setScreen(screen: "kitchen" | "stocktake"): void;
  setMessage(message: string): void;
  setError(error: string): void;
  nextOperationId(prefix: string): string;
}

export function createMobileStocktakeActionsFromBindings(
  data: MobileStocktakeData,
  state: MobileStocktakeState,
) {
  const workflow = createStocktakeWorkflow<OutboxRow>({
    unresolvedRows: data.unresolvedRows,
    enqueue: data.enqueueOperation,
    replayThrough: state.replayThroughOperation,
    getOperation: data.getOperation,
    refreshLocal: state.refreshLocal,
    refreshFailed: state.refreshFailed,
    refreshOpenStocktakeCache: data.refreshOpenStocktakeCache,
    nextOperationId: state.nextOperationId,
  });

  return createStocktakeActions({
    runBusy: state.runBusy,
    currentStocktake: state.currentStocktake,
    stocktakeInput: state.stocktakeInput,
    parseCount: parseStocktakeCount,
    workflow,
    refreshRemote: state.refreshRemote,
    setStocktake: state.setStocktake,
    setStocktakeInput: state.setStocktakeInput,
    setScreen: state.setScreen,
    setMessage: state.setMessage,
    setError: state.setError,
  });
}

export function createMobileStocktakeActions(
  database: SQLiteDatabase,
  access: AccessContext,
  state: MobileStocktakeState,
) {
  return createMobileStocktakeActionsFromBindings({
    unresolvedRows: () => unresolvedOutbox(database, access),
    enqueueOperation: (operation) => enqueueOperation(database, access, operation),
    getOperation: (operationId) => outboxOperation(database, access, operationId),
    refreshOpenStocktakeCache: async () => {
      await replaceCachedStocktake(database, access, await fetchOpenStocktake());
    },
  }, state);
}
