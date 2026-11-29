import type { Unit } from "@groceries/domain";
import type {
  MinimumStockRefreshResult,
  MinimumStockRule,
  RecurringShoppingSuggestion,
  ShoppingIntent,
} from "../api";

export type ShoppingResolution = Exclude<ShoppingIntent["resolution"], null>;

export interface ShoppingActionsRuntime {
  runBusy(work: () => Promise<void>): Promise<boolean>;
  operationId(prefix: string): string;
  fetchRules(): Promise<MinimumStockRule[]>;
  fetchIntents(): Promise<ShoppingIntent[]>;
  fetchRecurringSuggestions(): Promise<RecurringShoppingSuggestion[]>;
  createIntent(productId: string, request: { operationId: string }): Promise<ShoppingIntent[]>;
  resolveIntent(
    intentId: string,
    request: { operationId: string; resolution: ShoppingResolution },
  ): Promise<ShoppingIntent>;
  saveRule(
    productId: string,
    request: {
      operationId: string;
      minimum: { value: number; unit: Unit };
      target?: { value: number; unit: Unit };
    },
  ): Promise<MinimumStockRule>;
  removeRule(productId: string, request: { operationId: string }): Promise<void>;
  refreshMinimumStock(request: { operationId: string }): Promise<MinimumStockRefreshResult>;
  setRules(rules: MinimumStockRule[]): void;
  setIntents(intents: ShoppingIntent[]): void;
  setRecurringSuggestions(suggestions: RecurringShoppingSuggestion[]): void;
  setMessage(message: string): void;
}

export function createShoppingActions(runtime: ShoppingActionsRuntime) {
  async function publishState(): Promise<void> {
    const [rules, intents, recurringSuggestions] = await Promise.all([
      runtime.fetchRules(),
      runtime.fetchIntents(),
      runtime.fetchRecurringSuggestions(),
    ]);
    runtime.setRules(rules);
    runtime.setIntents(intents);
    runtime.setRecurringSuggestions(recurringSuggestions);
  }

  async function refreshMinimumsAndPublish(message?: string): Promise<void> {
    await runtime.refreshMinimumStock({ operationId: runtime.operationId("minimum-stock-refresh") });
    await publishState();
    if (message) runtime.setMessage(message);
  }

  async function load(): Promise<void> {
    await runtime.runBusy(() => refreshMinimumsAndPublish());
  }

  async function add(productId: string): Promise<void> {
    await runtime.runBusy(async () => {
      await runtime.createIntent(productId, {
        operationId: runtime.operationId("shopping-intent-create"),
      });
      await publishState();
      runtime.setMessage("Added to shopping list");
    });
  }

  async function resolve(intentId: string, resolution: ShoppingResolution): Promise<void> {
    await runtime.runBusy(async () => {
      await runtime.resolveIntent(intentId, {
        operationId: runtime.operationId("shopping-intent-resolve"),
        resolution,
      });
      await publishState();
      runtime.setMessage("Shopping item updated");
    });
  }

  async function save(
    productId: string,
    unit: Unit,
    minimum: number,
    target?: number,
  ): Promise<void> {
    await runtime.runBusy(async () => {
      await runtime.saveRule(productId, {
        operationId: runtime.operationId("minimum-stock-rule"),
        minimum: { value: minimum, unit },
        ...(target === undefined ? {} : { target: { value: target, unit } }),
      });
      await refreshMinimumsAndPublish("Restock minimum saved");
    });
  }

  async function remove(productId: string): Promise<void> {
    await runtime.runBusy(async () => {
      await runtime.removeRule(productId, { operationId: runtime.operationId("minimum-stock-delete") });
      await refreshMinimumsAndPublish("Restock minimum removed");
    });
  }

  async function refresh(): Promise<void> {
    await runtime.runBusy(() => refreshMinimumsAndPublish("Shopping list refreshed"));
  }

  return { load, add, resolve, save, remove, refresh };
}
