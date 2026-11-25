import assert from "node:assert/strict";
import test from "node:test";
import type { ProductDetail, UsdaFoodCandidate } from "../../api";
import {
  createProductRequestTracker,
  productWorkflowReducer,
  resolveCurrentProductRequest,
  type ProductWorkflowAction,
  type ProductWorkflowState,
} from "../productWorkflow";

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

test("a stale product refresh cannot replace the product that is currently open", () => {
  const state = {
    ...initial(),
    detail: detail("product-b", "Current product"),
  };
  const staleAction = {
    type: "replace_detail",
    detail: detail("product-a", "Late product A"),
    expectedProductId: "product-a",
  } satisfies ProductWorkflowAction<"kitchen" | "review">;

  const next = productWorkflowReducer(state, staleAction);

  assert.equal(next.detail?.product.id, "product-b");
});

test("only the newest product request can publish after controllable promises resolve out of order", async () => {
  const tracker = createProductRequestTracker();
  let resolveFirst!: (value: string) => void;
  let resolveSecond!: (value: string) => void;
  const firstLoad = new Promise<string>((resolve) => {
    resolveFirst = resolve;
  });
  const secondLoad = new Promise<string>((resolve) => {
    resolveSecond = resolve;
  });

  const firstRequest = tracker.begin();
  const firstResult = resolveCurrentProductRequest(tracker, firstRequest, () => firstLoad);
  const secondRequest = tracker.begin();
  const secondResult = resolveCurrentProductRequest(tracker, secondRequest, () => secondLoad);

  resolveSecond("product-b");
  assert.deepEqual(await secondResult, { current: true, value: "product-b" });

  resolveFirst("product-a");
  assert.deepEqual(await firstResult, { current: false });
});

test("a product-open request cannot publish after its originating screen changes", async () => {
  const tracker = createProductRequestTracker();
  let currentScreen: "kitchen" | "history" = "kitchen";
  let resolveLoad!: (value: string) => void;
  const load = new Promise<string>((resolve) => {
    resolveLoad = resolve;
  });
  const request = tracker.begin();
  const result = resolveCurrentProductRequest(
    tracker,
    request,
    () => load,
    () => currentScreen === "kitchen",
  );

  currentScreen = "history";
  resolveLoad("product-a");

  assert.deepEqual(await result, { current: false });
});

test("leaving product context suppresses a late product failure", async () => {
  const tracker = createProductRequestTracker();
  let rejectLoad!: (reason: Error) => void;
  const load = new Promise<string>((_resolve, reject) => {
    rejectLoad = reject;
  });
  const request = tracker.begin();
  const result = resolveCurrentProductRequest(tracker, request, () => load);

  tracker.invalidate();
  rejectLoad(new Error("late request failed"));

  assert.deepEqual(await result, { current: false });
});
