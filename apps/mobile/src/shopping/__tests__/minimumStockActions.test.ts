import assert from "node:assert/strict";
import test from "node:test";
import type { MinimumStockRule, ShoppingIntent } from "../../api";
import { createMinimumStockActions, type MinimumStockActionsRuntime } from "../minimumStockActions";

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

function runtime() {
  const calls: string[] = [];
  let sequence = 0;
  const base: MinimumStockActionsRuntime = {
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
    async saveRule(productId, request) {
      calls.push(`save:${productId}:${request.minimum.value}:${request.target?.value ?? "none"}`);
      return rule();
    },
    async removeRule(productId) {
      calls.push(`remove:${productId}`);
    },
    async refresh(request) {
      calls.push(`refresh:${request.operationId}`);
      return { intents: [intent()], resolvedIntentIds: [] };
    },
    setRules(rules) {
      calls.push(`rules:${rules.length}`);
    },
    setIntents(intents) {
      calls.push(`intents:${intents.length}`);
    },
    setMessage(message) {
      calls.push(`message:${message}`);
    },
  };
  return { calls, runtime: base };
}

test("minimum-stock load refreshes server-derived suggestions and publishes persisted rules", async () => {
  const state = runtime();
  await createMinimumStockActions(state.runtime).load();
  assert.deepEqual(state.calls, [
    "busy",
    "fetch-rules",
    "refresh:minimum-stock-refresh-1",
    "rules:1",
    "intents:1",
  ]);
});

test("saving and removing a minimum recompute suggestions through the same backend engine", async () => {
  const state = runtime();
  const actions = createMinimumStockActions(state.runtime);

  await actions.save("product-milk", "piece", 2, 4);
  assert.deepEqual(state.calls, [
    "busy",
    "save:product-milk:2:4",
    "fetch-rules",
    "refresh:minimum-stock-refresh-2",
    "rules:1",
    "intents:1",
    "message:Restock minimum saved",
  ]);

  state.calls.length = 0;
  await actions.remove("product-milk");
  assert.deepEqual(state.calls, [
    "busy",
    "remove:product-milk",
    "fetch-rules",
    "refresh:minimum-stock-refresh-4",
    "rules:1",
    "intents:1",
    "message:Restock minimum removed",
  ]);
});
