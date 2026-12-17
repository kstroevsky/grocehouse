import assert from "node:assert/strict";
import test from "node:test";
import type { StocktakeItem, StocktakeSession } from "@groceries/domain";
import {
  createStocktakeActions,
  createStocktakeObservationActions,
  type StocktakeActionsRuntime,
  type StocktakeObservationActionsRuntime,
} from "../stocktakeActions";
import { parseStocktakeCount } from "../stocktakeScreenModel";

function stocktake(): StocktakeSession {
  return {
    id: "stocktake-1",
    state: "open",
    createdAt: "2026-11-22T12:00:00.000Z",
    items: [],
  };
}

function item(): StocktakeItem {
  return {
    id: "item-1",
    lotId: "lot-1",
    productId: "product-1",
    displayName: "Milk",
    expectedRemaining: 2,
    unit: "piece",
    state: "unseen",
  };
}

function runtime(overrides: Partial<StocktakeActionsRuntime> = {}) {
  const calls: string[] = [];
  let activeStocktake: StocktakeSession | null = stocktake();
  let input = "2";
  const base: StocktakeActionsRuntime = {
    runBusy: async (work) => {
      calls.push("busy");
      await work();
      return true;
    },
    currentStocktake: () => activeStocktake,
    stocktakeInput: () => input,
    parseCount: parseStocktakeCount,
    workflow: {
      start: async () => ({ status: "active", stocktake: stocktake(), resumed: false }),
      reviewItem: async (args) => {
        calls.push(`review:${args.action}:${args.countedRemaining ?? "none"}`);
        args.afterEnqueue?.();
        return { status: "applied" };
      },
      cancel: async (args) => {
        calls.push(`cancel:${args.stocktakeId}`);
        args.afterEnqueue?.();
        return { status: "cancelled" };
      },
      apply: async (stocktakeId) => {
        calls.push(`apply:${stocktakeId}`);
        return { status: "applied", correctionCount: 0 };
      },
    },
    refreshRemote: async () => {
      calls.push("refresh-remote");
    },
    setStocktake: (next) => {
      activeStocktake = next;
      calls.push(`stocktake:${next.id}`);
    },
    setStocktakeInput: (value) => {
      input = value;
      calls.push(`input:${value}`);
    },
    setScreen: (screen) => calls.push(`screen:${screen}`),
    setMessage: (message) => calls.push(`message:${message}`),
    setError: (error) => calls.push(`error:${error}`),
  };
  return {
    calls,
    runtime: { ...base, ...overrides },
    setActiveStocktake: (next: StocktakeSession | null) => {
      activeStocktake = next;
    },
    setInput: (value: string) => {
      input = value;
    },
  };
}

test("start publishes the active stocktake and distinguishes new from resumed sessions", async () => {
  const started = runtime();
  await createStocktakeActions(started.runtime).start();
  assert.deepEqual(started.calls, [
    "busy",
    "stocktake:stocktake-1",
    "input:",
    "screen:stocktake",
    "message:Stocktake started",
  ]);

  const resumed = runtime();
  resumed.runtime.workflow = {
    ...resumed.runtime.workflow,
    start: async () => ({ status: "active", stocktake: stocktake(), resumed: true }),
  };
  await createStocktakeActions(resumed.runtime).start();
  assert.equal(resumed.calls.at(-1), "message:Open stocktake resumed");
});

test("start forwards an exact location scope to the durable workflow", async () => {
  const state = runtime();
  state.runtime.workflow = {
    ...state.runtime.workflow,
    start: async (locationScope) => {
      state.calls.push(`scope:${locationScope}`);
      return { status: "active", stocktake: stocktake(), resumed: false };
    },
  };

  await createStocktakeActions(state.runtime).start("Fridge");
  assert.deepEqual(state.calls.slice(0, 3), ["busy", "scope:Fridge", "stocktake:stocktake-1"]);
});

test("start preserves recovery, review, and queued status messages", async () => {
  const cases = [
    ["blocked", "Stocktake start needs recovery before it can be tried again."],
    ["needs_review", "Stocktake start needs review before it can be tried again."],
    ["queued", "Stocktake start queued and will retry automatically when household changes can sync."],
  ] as const;

  for (const [status, expected] of cases) {
    const state = runtime();
    state.runtime.workflow = { ...state.runtime.workflow, start: async () => ({ status }) };
    await createStocktakeActions(state.runtime).start();
    assert.deepEqual(state.calls, ["busy", `message:${expected}`]);
  }
});

test("count review validates input before busy work and forwards the parsed quantity", async () => {
  const invalid = runtime();
  invalid.setInput("not-a-number");
  await createStocktakeActions(invalid.runtime).reviewItem(item(), "count");
  assert.deepEqual(invalid.calls, ["error:Enter a valid quantity of zero or more."]);

  const valid = runtime();
  valid.setInput("1.5");
  await createStocktakeActions(valid.runtime).reviewItem(item(), "count");
  assert.deepEqual(valid.calls, ["busy", "review:count:1.5", "input:"]);
});

test("count review can confirm the expected quantity without depending on typed input", async () => {
  const state = runtime();
  state.setInput("not-a-number");

  await createStocktakeActions(state.runtime).reviewItem(item(), "count", item().expectedRemaining);

  assert.deepEqual(state.calls, ["busy", "review:count:2", "input:"]);
});

test("skip review omits a count and reports queued updates", async () => {
  const state = runtime();
  state.runtime.workflow = {
    ...state.runtime.workflow,
    reviewItem: async (args) => {
      state.calls.push(`review:${args.action}:${args.countedRemaining ?? "none"}`);
      args.afterEnqueue?.();
      return { status: "queued" };
    },
  };
  await createStocktakeActions(state.runtime).reviewItem(item(), "skip");
  assert.deepEqual(state.calls, [
    "busy",
    "review:skip:none",
    "input:",
    "message:Milk stocktake update queued for retry",
  ]);
});

test("cancel keeps enqueue-time navigation and reports durable outcome", async () => {
  const cancelled = runtime();
  await createStocktakeActions(cancelled.runtime).cancel();
  assert.deepEqual(cancelled.calls, [
    "busy",
    "cancel:stocktake-1",
    "input:",
    "screen:kitchen",
    "message:Stocktake cancelled. Pantry was unchanged.",
  ]);

  const queued = runtime();
  queued.runtime.workflow = {
    ...queued.runtime.workflow,
    cancel: async (args) => {
      queued.calls.push(`cancel:${args.stocktakeId}`);
      args.afterEnqueue?.();
      return { status: "queued" };
    },
  };
  await createStocktakeActions(queued.runtime).cancel();
  assert.equal(
    queued.calls.at(-1),
    "message:Stocktake cancellation queued and will retry automatically when earlier household changes can sync.",
  );
});

test("apply handles queued and applied outcomes and refreshes only committed stocktakes", async () => {
  const queued = runtime();
  queued.runtime.workflow = {
    ...queued.runtime.workflow,
    apply: async () => ({ status: "queued" }),
  };
  await createStocktakeActions(queued.runtime).apply();
  assert.deepEqual(queued.calls, [
    "busy",
    "screen:kitchen",
    "message:Stocktake apply is queued and will retry automatically when household changes can sync.",
  ]);

  const applied = runtime();
  applied.runtime.workflow = {
    ...applied.runtime.workflow,
    apply: async (stocktakeId) => {
      applied.calls.push(`apply:${stocktakeId}`);
      return { status: "applied", correctionCount: 2 };
    },
  };
  await createStocktakeActions(applied.runtime).apply();
  assert.deepEqual(applied.calls, [
    "busy",
    "apply:stocktake-1",
    "input:",
    "screen:kitchen",
    "message:Stocktake applied with 2 corrections.",
    "refresh-remote",
  ]);
});

test("apply keeps a committed result successful when the remote refresh fails", async () => {
  const state = runtime({ refreshRemote: async () => { throw new Error("offline"); } });
  state.runtime.workflow = {
    ...state.runtime.workflow,
    apply: async () => ({ status: "applied", correctionCount: 1 }),
  };
  await createStocktakeActions(state.runtime).apply();
  assert.equal(state.calls.at(-1), "message:Stocktake applied with 1 correction.");
});

test("stocktake actions ignore item, cancel, and apply requests after the active stocktake clears", async () => {
  const state = runtime();
  state.setActiveStocktake(null);
  const actions = createStocktakeActions(state.runtime);
  await actions.reviewItem(item(), "skip");
  await actions.cancel();
  await actions.apply();
  assert.deepEqual(state.calls, []);
});

test("stocktake observation actions retain selected evidence without changing review items", async () => {
  const calls: string[] = [];
  let active = stocktake();
  const retained: StocktakeSession = {
    ...active,
    observations: [{
      id: "stocktake-observation-1",
      viewType: "perspective",
      contentType: "image/jpeg",
      sizeBytes: 123,
      createdAt: "2026-11-27T12:00:00.000Z",
    }],
  };
  const runtime: StocktakeObservationActionsRuntime = {
    runBusy: async (work) => {
      calls.push("busy");
      await work();
      return true;
    },
    currentStocktake: () => active,
    requestCameraPermission: async () => ({ granted: true }),
    chooseImage: async () => ({
      canceled: false,
      assets: [{
        uri: "file:///stocktake/fridge.heic",
        fileName: "fridge.heic",
        width: 3000,
        height: 4000,
      }],
    }),
    takeImage: async () => ({ canceled: true }),
    prepareObservationImage: async (source) => {
      calls.push(`prepare:${source.uri}:${source.originalName}:${source.width}x${source.height}`);
      return {
        uri: "file:///stocktake/prepared-fridge.jpg",
        originalName: "fridge.jpg",
        contentType: "image/jpeg",
        release: () => calls.push("release"),
      };
    },
    uploadObservation: async (args) => {
      calls.push(`upload:${args.sessionId}:${args.observationId}:${args.viewType}:${args.uri}:${args.originalName}:${args.contentType}`);
      return retained;
    },
    nextObservationId: () => "stocktake-observation-1",
    setStocktake: (next) => {
      active = next;
      calls.push(`stocktake:${next.observations?.length ?? 0}`);
    },
    setMessage: (message) => calls.push(`message:${message}`),
    reanalyzeStocktakePhotos: async (next) => {
      calls.push(`reanalyze:${next.id}:${next.observations?.length ?? 0}`);
    },
  };

  await createStocktakeObservationActions(runtime).chooseObservation("label", true);

  assert.deepEqual(calls, [
    "busy",
    "prepare:file:///stocktake/fridge.heic:fridge.heic:3000x4000",
    "upload:stocktake-1:stocktake-observation-1:label:file:///stocktake/prepared-fridge.jpg:fridge.jpg:image/jpeg",
    "stocktake:1",
    "release",
    "message:Label stocktake photo retained",
    "reanalyze:stocktake-1:1",
  ]);
  assert.deepEqual(active.items, []);
});

test("stocktake picker retains every selected photo before analyzing the combined evidence", async () => {
  const calls: string[] = [];
  let active = stocktake();
  let serial = 0;
  const runtime: StocktakeObservationActionsRuntime = {
    runBusy: async (work) => { await work(); return true; },
    currentStocktake: () => active,
    requestCameraPermission: async () => ({ granted: true }),
    chooseImage: async () => ({
      canceled: false,
      assets: [
        { uri: "file:///front.heic", fileName: "front.heic" },
        { uri: "file:///side.png", fileName: "side.png" },
      ],
    }),
    takeImage: async () => ({ canceled: true }),
    prepareObservationImage: async (source) => ({
      uri: `file:///prepared-${source.originalName}.jpg`,
      originalName: `${source.originalName}.jpg`,
      contentType: "image/jpeg",
      release: () => calls.push(`release:${source.originalName}`),
    }),
    uploadObservation: async (args) => {
      calls.push(`upload:${args.sessionId}:${args.observationId}:${args.uri}`);
      return {
        ...active,
        observations: [
          ...(active.observations ?? []),
          { id: args.observationId, viewType: args.viewType, contentType: "image/jpeg", sizeBytes: 123, createdAt: "2026-12-17T00:00:00.000Z" },
        ],
      };
    },
    nextObservationId: () => `observation-${++serial}`,
    setStocktake: (next) => {
      active = next;
      calls.push(`stocktake:${next.observations?.length}`);
    },
    setMessage: (message) => calls.push(`message:${message}`),
    reanalyzeStocktakePhotos: async (next) => { calls.push(`reanalyze:${next.observations?.map((observation) => observation.id).join(",")}`); },
  };

  await createStocktakeObservationActions(runtime).chooseObservation("overview", true);

  assert.deepEqual(calls, [
    "upload:stocktake-1:observation-1:file:///prepared-front.heic.jpg",
    "stocktake:1",
    "release:front.heic",
    "upload:stocktake-1:observation-2:file:///prepared-side.png.jpg",
    "stocktake:2",
    "release:side.png",
    "message:Overview stocktake photos retained",
    "reanalyze:observation-1,observation-2",
  ]);
  assert.deepEqual(active.items, []);
});

test("stocktake batch reports partial retention and reanalyzes it when the second upload fails", async () => {
  const calls: string[] = [];
  let active = stocktake();
  let serial = 0;
  const failure = new Error("Second photo upload failed");
  const runtime: StocktakeObservationActionsRuntime = {
    runBusy: async (work) => { await work(); return true; },
    currentStocktake: () => active,
    requestCameraPermission: async () => ({ granted: true }),
    chooseImage: async () => ({ canceled: false, assets: [
      { uri: "file:///front.jpg" }, { uri: "file:///side.jpg" },
    ] }),
    takeImage: async () => ({ canceled: true }),
    prepareObservationImage: async (source) => ({
      uri: source.uri,
      originalName: source.originalName,
      contentType: "image/jpeg",
      release: () => calls.push(`release:${source.uri}`),
    }),
    uploadObservation: async (args) => {
      calls.push(`upload:${args.observationId}`);
      if (args.observationId === "observation-2") throw failure;
      return {
        ...active,
        observations: [{ id: args.observationId, viewType: args.viewType, contentType: "image/jpeg", sizeBytes: 100, createdAt: "2026-12-17T00:00:00.000Z" }],
      };
    },
    nextObservationId: () => `observation-${++serial}`,
    setStocktake: (next) => { active = next; calls.push(`stocktake:${next.observations?.length}`); },
    setMessage: (message) => calls.push(`message:${message}`),
    reanalyzeStocktakePhotos: async (next) => { calls.push(`reanalyze:${next.observations?.length}`); },
  };

  await assert.rejects(createStocktakeObservationActions(runtime).chooseObservation("perspective", true), (error) => error === failure);

  assert.deepEqual(calls, [
    "upload:observation-1",
    "stocktake:1",
    "release:file:///front.jpg",
    "upload:observation-2",
    "release:file:///side.jpg",
    "message:1 of 2 perspective stocktake photos retained. Check retained photos before retrying.",
    "reanalyze:1",
  ]);
  assert.deepEqual(active.observations?.map((observation) => observation.id), ["observation-1"]);
});

test("stocktake camera evidence records a capture time for source provenance", async () => {
  let capturedAt: string | undefined;
  const runtime: StocktakeObservationActionsRuntime = {
    runBusy: async (work) => {
      await work();
      return true;
    },
    currentStocktake: stocktake,
    requestCameraPermission: async () => ({ granted: true }),
    chooseImage: async () => ({ canceled: true }),
    takeImage: async () => ({
      canceled: false,
      assets: [{ uri: "file:///stocktake/camera.jpg", fileName: "camera.jpg" }],
    }),
    prepareObservationImage: async (source) => ({
      uri: source.uri,
      originalName: source.originalName,
      contentType: "image/jpeg",
      release: () => undefined,
    }),
    uploadObservation: async (args) => {
      capturedAt = args.capturedAt;
      return stocktake();
    },
    nextObservationId: () => "stocktake-observation-1",
    setStocktake: () => undefined,
    setMessage: () => undefined,
  };

  const before = Date.now();
  await createStocktakeObservationActions(runtime).takeObservation("label");
  const after = Date.now();

  assert.ok(capturedAt);
  const captureTime = Date.parse(capturedAt);
  assert.ok(Number.isFinite(captureTime));
  assert.ok(captureTime >= before && captureTime <= after);
});

test("stocktake camera evidence requires permission before capture", async () => {
  let captureCalls = 0;
  const runtime: StocktakeObservationActionsRuntime = {
    runBusy: async (work) => {
      await work();
      return true;
    },
    currentStocktake: stocktake,
    requestCameraPermission: async () => ({ granted: false }),
    chooseImage: async () => ({ canceled: true }),
    takeImage: async () => {
      captureCalls += 1;
      return { canceled: true };
    },
    prepareObservationImage: async () => {
      throw new Error("unexpected image preparation");
    },
    uploadObservation: async () => stocktake(),
    nextObservationId: () => "stocktake-observation-1",
    setStocktake: () => undefined,
    setMessage: () => undefined,
  };

  await assert.rejects(
    createStocktakeObservationActions(runtime).takeObservation("overview"),
    /Camera permission is required to take a stocktake photo/,
  );
  assert.equal(captureCalls, 0);
});
