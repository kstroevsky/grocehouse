import assert from "node:assert/strict";
import test from "node:test";
import type { MovementItem, PantryItem } from "../../api";
import { createInventoryActions, type InventoryActionsRuntime } from "../inventoryActions";

function pantryItem(overrides: Partial<PantryItem> = {}): PantryItem {
  return {
    lotId: "lot-1",
    productId: "product-1",
    displayName: "Milk",
    remaining: 2,
    acquired: 3,
    unit: "piece",
    ...overrides,
  };
}

function movement(overrides: Partial<MovementItem> = {}): MovementItem {
  return {
    id: "movement-1",
    kind: "consume",
    operationId: "consume-original",
    lotId: "lot-1",
    productId: "product-1",
    displayName: "Milk",
    quantity: 1,
    unit: "piece",
    occurredAt: "2026-11-22T12:00:00.000Z",
    ...overrides,
  };
}

function runtime(overrides: Partial<InventoryActionsRuntime> = {}) {
  const calls: string[] = [];
  let undoable: MovementItem | null = movement();
  const base: InventoryActionsRuntime = {
    runBusy: async (work) => {
      calls.push("busy");
      await work();
      return true;
    },
    workflow: {
      relocateLot: async (_, location, onApplied) => {
        calls.push(`relocate:${location ?? "unassigned"}`);
        onApplied?.();
        return { status: "applied" };
      },
      applyStockAction: async (_, kind, amount, onApplied) => {
        calls.push(`stock:${kind}:${amount}`);
        onApplied?.();
        return { status: "applied" };
      },
      applyStockCorrection: async (_, amount, onApplied) => {
        calls.push(`correction:${amount}`);
        onApplied?.();
        return { status: "applied" };
      },
      markLotOpened: async (_, onApplied) => {
        calls.push("open");
        onApplied?.();
        return { status: "applied" };
      },
      savePrintedExpiry: async (_, date, onApplied) => {
        calls.push(`expiry:${date}`);
        onApplied?.();
        return { status: "applied" };
      },
      assessLotFreshness: async (_, assessment, onApplied, note) => {
        calls.push(`freshness:${assessment}`);
        if (note !== undefined) calls.push(`freshness-note:${note}`);
        onApplied?.();
        return { status: "applied" };
      },
      undoMovement: async (_, onApplied) => {
        calls.push("undo");
        onApplied?.();
        return { status: "applied" };
      },
    },
    currentUndoableMovement: () => undoable,
    clearCorrectionInput: (lotId) => calls.push(`clear-correction:${lotId}`),
    clearExpiryInput: (lotId) => calls.push(`clear-expiry:${lotId}`),
    setMessage: (message) => calls.push(`message:${message}`),
  };
  return {
    calls,
    runtime: { ...base, ...overrides },
    setUndoable: (next: MovementItem | null) => {
      undoable = next;
    },
  };
}

test("stock actions preserve applied messages and queued or review outcomes", async () => {
  const used = runtime();
  await createInventoryActions(used.runtime).applyStockAction(pantryItem(), "consume", 1);
  assert.deepEqual(used.calls, ["busy", "stock:consume:1", "message:Used Milk"]);

  const discarded = runtime();
  await createInventoryActions(discarded.runtime).applyStockAction(pantryItem(), "discard", 2);
  assert.equal(discarded.calls.at(-1), "message:Discarded Milk");

  for (const [status, message] of [
    ["queued", "Milk change queued for retry"],
    ["needs_review", "Milk change needs review"],
  ] as const) {
    const state = runtime();
    state.runtime.workflow = { ...state.runtime.workflow, applyStockAction: async () => ({ status }) };
    await createInventoryActions(state.runtime).applyStockAction(pantryItem(), "consume", 1);
    assert.deepEqual(state.calls, ["busy", `message:${message}`]);
  }
});

test("correction clears its input only after an applied mutation and keeps display formatting", async () => {
  const applied = runtime();
  await createInventoryActions(applied.runtime).applyStockCorrection(pantryItem(), 1);
  assert.deepEqual(applied.calls, [
    "busy",
    "correction:1",
    "clear-correction:lot-1",
    "message:Corrected Milk to 1×",
  ]);

  const queued = runtime();
  queued.runtime.workflow = { ...queued.runtime.workflow, applyStockCorrection: async () => ({ status: "queued" }) };
  await createInventoryActions(queued.runtime).applyStockCorrection(pantryItem(), 1);
  assert.deepEqual(queued.calls, ["busy", "message:Milk correction queued for retry"]);
});

test("opened lots and invalid or stale expiry dates are ignored before busy work", async () => {
  const state = runtime();
  const actions = createInventoryActions(state.runtime);
  await actions.markLotOpened(pantryItem({ openedAt: "2026-11-22T12:00:00.000Z" }));
  await actions.savePrintedExpiry(pantryItem(), "2026-02-30");
  await actions.savePrintedExpiry(
    pantryItem({
      printedExpiry: {
        date: "2026-12-01",
        source: "manual_entry",
        observedAt: "2026-11-22T12:00:00.000Z",
      },
    }),
    "2026-12-02",
  );
  assert.deepEqual(state.calls, []);
});

test("opened, expiry, and freshness applied callbacks preserve Kitchen state updates", async () => {
  const state = runtime();
  const actions = createInventoryActions(state.runtime);
  await actions.markLotOpened(pantryItem());
  await actions.savePrintedExpiry(pantryItem(), "2026-12-01");
  await actions.assessLotFreshness(pantryItem(), "use_soon");
  assert.deepEqual(state.calls, [
    "busy", "open", "message:Opened Milk",
    "busy", "expiry:2026-12-01", "clear-expiry:lot-1", "message:Saved printed expiry for Milk",
    "busy", "freshness:use_soon", "message:Milk marked use soon",
  ]);
});

test("freshness assessment forwards a user-provided note through the inventory action", async () => {
  const state = runtime();
  await createInventoryActions(state.runtime).assessLotFreshness(pantryItem(), "spoiled", "Package smells sour");
  assert.deepEqual(state.calls, [
    "busy", "freshness:spoiled", "freshness-note:Package smells sour", "message:Milk marked spoiled",
  ]);
});

test("mutation recovery statuses preserve feature-specific messages", async () => {
  const state = runtime();
  state.runtime.workflow = {
    ...state.runtime.workflow,
    markLotOpened: async () => ({ status: "needs_review" }),
    savePrintedExpiry: async () => ({ status: "queued" }),
    assessLotFreshness: async () => ({ status: "needs_review" }),
  };
  const actions = createInventoryActions(state.runtime);
  await actions.markLotOpened(pantryItem());
  await actions.savePrintedExpiry(pantryItem(), "2026-12-01");
  await actions.assessLotFreshness(pantryItem(), "fresh");
  assert.deepEqual(state.calls, [
    "busy", "message:Milk open state needs review",
    "busy", "message:Milk printed expiry queued for retry",
    "busy", "message:Milk freshness assessment needs review",
  ]);
});

test("undo uses the current movement and ignores requests after it clears", async () => {
  const applied = runtime();
  await createInventoryActions(applied.runtime).undoLast();
  assert.deepEqual(applied.calls, ["busy", "undo", "message:Undid consume for Milk"]);

  const review = runtime();
  review.runtime.workflow = { ...review.runtime.workflow, undoMovement: async () => ({ status: "needs_review" }) };
  await createInventoryActions(review.runtime).undoLast();
  assert.deepEqual(review.calls, ["busy", "message:Undo for Milk needs review"]);

  const cleared = runtime();
  cleared.setUndoable(null);
  await createInventoryActions(cleared.runtime).undoLast();
  assert.deepEqual(cleared.calls, []);
});
