import assert from "node:assert/strict";
import test from "node:test";
import type { ProductDetail, UsdaFoodCandidate } from "../../api";
import { productWorkflowReducer, type ProductWorkflowState } from "../productWorkflow";

function detail(id: string, name: string): ProductDetail {
  return {
    product: {
      id,
      kind: "packaged",
      displayName: name,
    },
    publicPrices: [],
    fields: [],
  };
}

function candidate(fdcId: number, description: string): UsdaFoodCandidate {
  return { fdcId, description } as UsdaFoodCandidate;
}

function initial(): ProductWorkflowState<"kitchen" | "review"> {
  return {
    detail: null,
    returnTo: "kitchen",
    usdaQuery: "old query",
    usdaCandidates: [candidate(1, "old")],
  };
}

test("opening a product establishes return target, default USDA query and clears old candidates", () => {
  const opened = productWorkflowReducer(initial(), {
    type: "open",
    detail: detail("product-1", "Whole milk"),
    returnTo: "review",
  });

  assert.deepEqual(opened, {
    detail: detail("product-1", "Whole milk"),
    returnTo: "review",
    usdaQuery: "Whole milk",
    usdaCandidates: [],
  });
});

test("price refresh replaces product detail without losing search state", () => {
  const state = {
    ...initial(),
    detail: detail("product-1", "Whole milk"),
    usdaQuery: "milk 3.5%",
    usdaCandidates: [candidate(2, "Milk")],
  };
  const refreshed = detail("product-1", "Whole milk refreshed");

  const next = productWorkflowReducer(state, { type: "replace_detail", detail: refreshed });

  assert.equal(next.detail, refreshed);
  assert.equal(next.usdaQuery, "milk 3.5%");
  assert.deepEqual(next.usdaCandidates, [candidate(2, "Milk")]);
  assert.equal(next.returnTo, "kitchen");
});

test("USDA mapping replaces detail and clears only the candidate list", () => {
  const state = {
    ...initial(),
    detail: detail("product-1", "Whole milk"),
    usdaQuery: "milk",
    usdaCandidates: [candidate(3, "Milk, whole")],
  };
  const mapped = detail("product-1", "Whole milk mapped");

  const next = productWorkflowReducer(state, { type: "map_food", detail: mapped });

  assert.equal(next.detail, mapped);
  assert.equal(next.usdaQuery, "milk");
  assert.deepEqual(next.usdaCandidates, []);
});

test("clearing receipt-linked product detail preserves the return and search context", () => {
  const state = {
    ...initial(),
    detail: detail("product-1", "Whole milk"),
    returnTo: "review" as const,
    usdaQuery: "milk",
  };

  const next = productWorkflowReducer(state, { type: "clear_detail" });

  assert.equal(next.detail, null);
  assert.equal(next.returnTo, "review");
  assert.equal(next.usdaQuery, "milk");
  assert.deepEqual(next.usdaCandidates, [candidate(1, "old")]);
});
