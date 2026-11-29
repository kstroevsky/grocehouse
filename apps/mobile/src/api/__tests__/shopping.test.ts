import assert from "node:assert/strict";
import test from "node:test";
import {
  fetchMinimumStockRules,
  refreshMinimumStockSuggestions,
  removeMinimumStockRule,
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
