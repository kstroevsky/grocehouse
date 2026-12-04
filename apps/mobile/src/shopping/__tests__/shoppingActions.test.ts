import assert from "node:assert/strict";
import test from "node:test";
import type {
  MinimumStockRule,
  RecurringShoppingSuggestion,
  ShoppingIntent,
} from "../../api";
import { createShoppingActions, type ShoppingActionsRuntime } from "../shoppingActions";

function rule(): MinimumStockRule {
  return {
    productId: "product-milk",
    productName: "Whole milk",
    minimum: { value: 2, unit: "piece" },
    target: { value: 4, unit: "piece" },
    createdByMemberId: "member-1",
    updatedByMemberId: "member-1",
    createdAt: "2026-11-29T00:00:00.000Z",
    updatedAt: "2026-11-29T00:00:00.000Z",
  };
}

function intent(): ShoppingIntent {
  return {
    id: "shopping-minimum-milk",
    productId: "product-milk",
    productName: "Whole milk",
    sourceMovementId: null,
    origin: { kind: "minimum_stock" },
    quantity: { value: 3, unit: "piece" },
    unit: "piece",
    quantityStatus: "exact",
    state: "active",
    resolution: null,
    createdByMemberId: "member-1",
    resolvedByMemberId: null,
    createdAt: "2026-11-29T00:00:00.000Z",
    updatedAt: "2026-11-29T00:00:00.000Z",
    resolvedAt: null,
  };
}

function recurringSuggestion(): RecurringShoppingSuggestion {
  return {
    productId: "product-yogurt",
    productName: "Yogurt",
    activeShoppingIntentIds: [],
    evidence: {
      method: "confirmed_purchase_history_v1",
      purchaseLineCount: 3,
      shoppingSessionCount: 3,
      totalShoppingSessionCount: 5,
      support: 0.6,
      purchases: [],
      intervalDays: [7, 8],
      typicalIntervalDays: 7.5,
      lastPurchasedAt: "2026-11-22T12:00:00.000Z",
      nextExpectedAt: "2026-11-30T00:00:00.000Z",
      asOf: "2026-11-29T12:00:00.000Z",
      daysSinceLastPurchase: 7,
      elapsedToTypicalIntervalRatio: 0.933333,
      timingStatus: "upcoming",
      coPurchases: [],
    },
  };
}

function runtime() {
  const calls: string[] = [];
  let sequence = 0;
  const base: ShoppingActionsRuntime = {
    async runBusy(work) {
      calls.push("busy");
      await work();
      return true;
    },
    operationId(prefix) {
      sequence += 1;
      return `${prefix}-${sequence}`;
    },
    async fetchRules() {
      calls.push("fetch-rules");
      return [rule()];
    },
    async fetchIntents() {
      calls.push("fetch-intents");
      return [intent()];
    },
    async fetchRecurringSuggestions() {
      calls.push("fetch-recurring");
      return [recurringSuggestion()];
    },
    async createIntent(productId, request) {
      calls.push(`create:${productId}:${request.operationId}`);
      return [intent()];
    },
    async resolveIntent(intentId, request) {
      calls.push(`resolve:${intentId}:${request.resolution}:${request.operationId}`);
      return { ...intent(), id: intentId, state: "resolved", resolution: request.resolution };
    },
    async saveRule(productId, request) {
      calls.push(`save:${productId}:${request.minimum.value}:${request.target?.value ?? "none"}`);
      return rule();
    },
    async removeRule(productId) {
      calls.push(`remove:${productId}`);
    },
    async refreshMinimumStock(request) {
      calls.push(`refresh:${request.operationId}`);
      return { intents: [intent()], resolvedIntentIds: [] };
    },
    setRules(rules) {
      calls.push(`rules:${rules.length}`);
    },
    setIntents(intents) {
      calls.push(`intents:${intents.length}`);
    },
    setRecurringSuggestions(suggestions) {
      calls.push(`recurring:${suggestions.length}`);
    },
    setMessage(message) {
      calls.push(`message:${message}`);
    },
  };
  return { calls, runtime: base };
}

test("shopping load refreshes minimums before publishing the authoritative list and recurring evidence", async () => {
  const state = runtime();
  await createShoppingActions(state.runtime).load();
  assert.deepEqual(state.calls, [
    "busy",
    "refresh:minimum-stock-refresh-1",
    "fetch-rules",
    "fetch-intents",
    "fetch-recurring",
    "rules:1",
    "intents:1",
    "recurring:1",
  ]);
});

test("explicit additions and resolutions reload the shared shopping resources", async () => {
  const addState = runtime();
  await createShoppingActions(addState.runtime).add("product-yogurt");
  assert.deepEqual(addState.calls, [
    "busy",
    "create:product-yogurt:shopping-intent-create-1",
    "fetch-rules",
    "fetch-intents",
    "fetch-recurring",
    "rules:1",
    "intents:1",
    "recurring:1",
    "message:Added to shopping list",
  ]);

  const resolveState = runtime();
  await createShoppingActions(resolveState.runtime).resolve("intent-milk", "completed");
  assert.deepEqual(resolveState.calls, [
    "busy",
    "resolve:intent-milk:completed:shopping-intent-resolve-1",
    "fetch-rules",
    "fetch-intents",
    "fetch-recurring",
    "rules:1",
    "intents:1",
    "recurring:1",
    "message:Shopping item updated",
  ]);
});

test("saving and removing a minimum recompute minimum-stock intents before publishing all shopping data", async () => {
  const state = runtime();
  const actions = createShoppingActions(state.runtime);

  await actions.save("product-milk", "piece", 2, 4);
  assert.deepEqual(state.calls, [
    "busy",
    "save:product-milk:2:4",
    "refresh:minimum-stock-refresh-2",
    "fetch-rules",
    "fetch-intents",
    "fetch-recurring",
    "rules:1",
    "intents:1",
    "recurring:1",
    "message:Restock minimum saved",
  ]);

  state.calls.length = 0;
  await actions.remove("product-milk");
  assert.deepEqual(state.calls, [
    "busy",
    "remove:product-milk",
    "refresh:minimum-stock-refresh-4",
    "fetch-rules",
    "fetch-intents",
    "fetch-recurring",
    "rules:1",
    "intents:1",
    "recurring:1",
    "message:Restock minimum removed",
  ]);
});
