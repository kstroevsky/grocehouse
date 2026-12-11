import type { ShoppingCommand } from "@groceries/contracts";
import type { Unit } from "@groceries/domain";
import type { ShoppingIntent } from "../api";

export type ShoppingResolution = Exclude<ShoppingIntent["resolution"], null>;

export interface ShoppingActionsRuntime {
  runBusy(work: () => Promise<void>): Promise<boolean>;
  operationId(prefix: string): string;
  submit(command: ShoppingCommand): Promise<boolean>;
  checkRecovery(): Promise<boolean>;
  setMessage(message: string): void;
}

export function createShoppingActions(runtime: ShoppingActionsRuntime) {
  function requestIdentity(prefix: string) {
    return { operationId: runtime.operationId(prefix), eventAt: new Date().toISOString() };
  }

  async function submit(command: ShoppingCommand, message?: string): Promise<void> {
    if (await runtime.submit(command) && message) runtime.setMessage(message);
  }

  async function load(): Promise<void> {
    await runtime.runBusy(async () => {
      if (await runtime.checkRecovery()) return;
      await submit({ action: "refresh", request: requestIdentity("minimum-stock-refresh") });
    });
  }

  async function add(productId: string, quantity?: { value: number; unit: Unit }, note?: string): Promise<void> {
    const trimmedNote = note?.trim();
    await runtime.runBusy(() => submit({
      action: "create",
      request: {
        ...requestIdentity("shopping-intent-create"), productId,
        ...(quantity ? { quantity } : {}),
        ...(trimmedNote ? { note: trimmedNote } : {}),
      },
    }, "Added to shopping list"));
  }

  async function resolve(intentId: string, resolution: ShoppingResolution): Promise<void> {
    await runtime.runBusy(() => submit({
      action: "resolve", intentId,
      request: { ...requestIdentity("shopping-intent-resolve"), resolution },
    }, "Shopping item updated"));
  }

  async function save(productId: string, unit: Unit, minimum: number, target?: number): Promise<void> {
    await runtime.runBusy(() => submit({
      action: "save_rule", productId,
      request: {
        ...requestIdentity("minimum-stock-rule"),
        minimum: { value: minimum, unit },
        ...(target === undefined ? {} : { target: { value: target, unit } }),
      },
    }, "Restock minimum saved"));
  }

  async function remove(productId: string): Promise<void> {
    await runtime.runBusy(() => submit({
      action: "remove_rule", productId,
      request: requestIdentity("minimum-stock-delete"),
    }, "Restock minimum removed"));
  }

  async function refresh(): Promise<void> {
    await runtime.runBusy(() => submit({
      action: "refresh", request: requestIdentity("minimum-stock-refresh"),
    }, "Shopping list refreshed"));
  }

  return { load, add, resolve, save, remove, refresh };
}
