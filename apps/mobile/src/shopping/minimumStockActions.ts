import type { Unit } from "@groceries/domain";
import type {
  MinimumStockRefreshResult,
  MinimumStockRule,
  ShoppingIntent,
} from "../api";

export interface MinimumStockActionsRuntime {
  runBusy(work: () => Promise<void>): Promise<boolean>;
  operationId(prefix: string): string;
  fetchRules(): Promise<MinimumStockRule[]>;
  saveRule(
    productId: string,
    request: {
      operationId: string;
      minimum: { value: number; unit: Unit };
      target?: { value: number; unit: Unit };
    },
  ): Promise<MinimumStockRule>;
  removeRule(productId: string, request: { operationId: string }): Promise<void>;
  refresh(request: { operationId: string }): Promise<MinimumStockRefreshResult>;
  setRules(rules: MinimumStockRule[]): void;
  setIntents(intents: ShoppingIntent[]): void;
  setMessage(message: string): void;
}

export function createMinimumStockActions(runtime: MinimumStockActionsRuntime) {
  async function reload(message?: string): Promise<void> {
    const [rules, result] = await Promise.all([
      runtime.fetchRules(),
      runtime.refresh({ operationId: runtime.operationId("minimum-stock-refresh") }),
    ]);
    runtime.setRules(rules);
    runtime.setIntents(result.intents);
    if (message) runtime.setMessage(message);
  }

  async function load(): Promise<void> {
    await runtime.runBusy(() => reload());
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
      await reload("Restock minimum saved");
    });
  }

  async function remove(productId: string): Promise<void> {
    await runtime.runBusy(async () => {
      await runtime.removeRule(productId, { operationId: runtime.operationId("minimum-stock-delete") });
      await reload("Restock minimum removed");
    });
  }

  async function refresh(): Promise<void> {
    await runtime.runBusy(() => reload("Restock suggestions refreshed"));
  }

  return { load, save, remove, refresh };
}
