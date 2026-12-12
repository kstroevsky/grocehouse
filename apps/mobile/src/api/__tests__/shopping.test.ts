import assert from "node:assert/strict";
import test from "node:test";
import {
  createRecipeShoppingIntents,
  createShoppingIntent,
  fetchMinimumStockRules,
  fetchRecurringShoppingSuggestions,
  fetchShoppingIntents,
  refreshMinimumStockSuggestions,
  removeMinimumStockRule,
  resolveShoppingIntent,
  updateShoppingIntent,
  saveMinimumStockRule,
} from "../../api";

interface CapturedRequest {
  input: RequestInfo | URL;
  init?: RequestInit;
}

function response(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

test("minimum-stock transport uses the existing rule and refresh routes", async () => {
  const originalFetch = globalThis.fetch;
  const requests: CapturedRequest[] = [];
  const rule = {
    productId: "product/milk",
    productName: "Whole milk",
    minimum: { value: 2, unit: "piece" as const },
    target: { value: 4, unit: "piece" as const },
    createdByMemberId: "member-1",
    updatedByMemberId: "member-1",
    createdAt: "2026-11-29T00:00:00.000Z",
    updatedAt: "2026-11-29T00:00:00.000Z",
  };

  globalThis.fetch = (async (input, init) => {
    const request = { input, init };
    requests.push(request);
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/shopping/minimum-stock-rules")) return response({ rules: [rule] });
    if (path.endsWith("/shopping/minimum-stock/refresh")) return response({ result: { intents: [], resolvedIntentIds: [] } });
    if (init?.method === "PUT") return response({ result: { rule } });
    return response({ result: { deleted: true, resolvedIntentIds: [] } });
  }) as typeof fetch;

  try {
    assert.deepEqual(await fetchMinimumStockRules(), [rule]);
    assert.deepEqual(await saveMinimumStockRule("product/milk", {
      operationId: "minimum-rule-0001",
      minimum: { value: 2, unit: "piece" },
      target: { value: 4, unit: "piece" },
    }), rule);
    await removeMinimumStockRule("product/milk", { operationId: "minimum-delete-0001" });
    assert.deepEqual(await refreshMinimumStockSuggestions({ operationId: "minimum-refresh-0001" }), {
      intents: [],
      resolvedIntentIds: [],
    });

    assert.equal(new URL(String(requests[0].input)).pathname.endsWith("/shopping/minimum-stock-rules"), true);
    assert.equal(requests[1].init?.method, "PUT");
    assert.equal(new URL(String(requests[1].input)).pathname.endsWith("/products/product%2Fmilk/minimum-stock"), true);
    assert.deepEqual(JSON.parse(String(requests[1].init?.body)), {
      operationId: "minimum-rule-0001",
      minimum: { value: 2, unit: "piece" },
      target: { value: 4, unit: "piece" },
    });
    assert.equal(requests[2].init?.method, "DELETE");
    assert.deepEqual(JSON.parse(String(requests[2].init?.body)), { operationId: "minimum-delete-0001" });
    assert.equal(requests[3].init?.method, "POST");
    assert.deepEqual(JSON.parse(String(requests[3].init?.body)), { operationId: "minimum-refresh-0001" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("shopping-list transport uses active-intent, explicit-create, resolve, and recurring routes", async () => {
  const originalFetch = globalThis.fetch;
  const requests: CapturedRequest[] = [];
  const intent = {
    id: "intent/milk",
    productId: "product/milk",
    productName: "Whole milk",
    sourceMovementId: null,
    origin: { kind: "explicit_user" as const },
    quantity: null,
    unit: null,
    quantityStatus: "incomplete" as const,
    state: "active" as const,
    resolution: null,
    createdByMemberId: "member-1",
    resolvedByMemberId: null,
    createdAt: "2026-11-29T00:00:00.000Z",
    updatedAt: "2026-11-29T00:00:00.000Z",
    resolvedAt: null,
  };
  const suggestion = {
    productId: "product/yogurt",
    productName: "Yogurt",
    activeShoppingIntentIds: [],
    evidence: {
      method: "confirmed_purchase_history_v1" as const,
      purchaseLineCount: 2,
      shoppingSessionCount: 2,
      totalShoppingSessionCount: 3,
      support: 0.666667,
      purchases: [],
      intervalDays: [7],
      typicalIntervalDays: 7,
      lastPurchasedAt: "2026-11-22T00:00:00.000Z",
      nextExpectedAt: "2026-11-29T00:00:00.000Z",
      asOf: "2026-11-29T12:00:00.000Z",
      daysSinceLastPurchase: 7.5,
      elapsedToTypicalIntervalRatio: 1.071429,
      timingStatus: "due" as const,
      coPurchases: [],
    },
  };

  globalThis.fetch = (async (input, init) => {
    requests.push({ input, init });
    const path = new URL(String(input)).pathname;
    if (init?.method === "POST" && path.endsWith("/shopping/intents")) {
      return response({ result: { intents: [intent] } });
    }
    if (init?.method === "POST" && path.endsWith("/shopping/intents/intent%2Fmilk/resolve")) {
      return response({ result: { intent: { ...intent, state: "resolved", resolution: "completed" } } });
    }
    if (path.endsWith("/shopping/recurring-suggestions")) return response({ suggestions: [suggestion] });
    return response({ intents: [intent] });
  }) as typeof fetch;

  try {
    assert.deepEqual(await fetchShoppingIntents(), [intent]);
    assert.deepEqual(await fetchShoppingIntents(true), [intent]);
    assert.deepEqual(await createShoppingIntent({
      operationId: "shopping-create-0001",
      productId: "product/milk",
    }), [intent]);
    assert.deepEqual(await resolveShoppingIntent("intent/milk", {
      operationId: "shopping-resolve-0001",
      resolution: "completed",
    }), { ...intent, state: "resolved", resolution: "completed" });
    assert.deepEqual(await fetchRecurringShoppingSuggestions(), [suggestion]);

    assert.equal(new URL(String(requests[0].input)).pathname.endsWith("/shopping/intents"), true);
    assert.equal(new URL(String(requests[1].input)).searchParams.get("includeResolved"), "true");
    assert.equal(requests[2].init?.method, "POST");
    assert.deepEqual(JSON.parse(String(requests[2].init?.body)), {
      operationId: "shopping-create-0001",
      productId: "product/milk",
    });
    assert.equal(requests[3].init?.method, "POST");
    assert.equal(new URL(String(requests[3].input)).pathname.endsWith("/shopping/intents/intent%2Fmilk/resolve"), true);
    assert.deepEqual(JSON.parse(String(requests[3].init?.body)), {
      operationId: "shopping-resolve-0001",
      resolution: "completed",
    });
    assert.equal(new URL(String(requests[4].input)).pathname.endsWith("/shopping/recurring-suggestions"), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Shopping edit transport uses the versioned item PATCH route", async () => {
  const originalFetch = globalThis.fetch;
  const requests: CapturedRequest[] = [];
  globalThis.fetch = (async (input, init) => {
    requests.push({ input, init });
    return response({ result: { intent: { id: "intent/milk", quantity: null } } });
  }) as typeof fetch;

  try {
    const request = {
      operationId: "shopping-edit-0001",
      expectedUpdatedAt: "2026-12-11T12:00:00.000Z",
      quantity: null,
      note: null,
    };
    assert.deepEqual(await updateShoppingIntent("intent/milk", request), { id: "intent/milk", quantity: null });
    assert.equal(requests[0]?.init?.method, "PATCH");
    assert.equal(new URL(String(requests[0]?.input)).pathname.endsWith("/shopping/intents/intent%2Fmilk"), true);
    assert.deepEqual(JSON.parse(String(requests[0]?.init?.body)), request);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("recipe shopping transport sends the reviewed servings and overrides", async () => {
  const originalFetch = globalThis.fetch;
  const requests: CapturedRequest[] = [];

  globalThis.fetch = (async (input, init) => {
    requests.push({ input, init });
    return response({ result: { intents: [] } });
  }) as typeof fetch;

  try {
    assert.deepEqual(await createRecipeShoppingIntents("recipe/one", 3, {
      operationId: "recipe-shopping-0001",
      servings: 2,
      overrides: [{
        ingredientPath: ["ingredient-1"],
        quantity: { value: 3, unit: "piece" },
      }],
    }), []);

    assert.equal(requests[0].init?.method, "POST");
    assert.equal(
      new URL(String(requests[0].input)).pathname.endsWith(
        "/recipes/recipe%2Fone/versions/3/shopping-intents",
      ),
      true,
    );
    assert.deepEqual(JSON.parse(String(requests[0].init?.body)), {
      operationId: "recipe-shopping-0001",
      servings: 2,
      overrides: [{
        ingredientPath: ["ingredient-1"],
        quantity: { value: 3, unit: "piece" },
      }],
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
