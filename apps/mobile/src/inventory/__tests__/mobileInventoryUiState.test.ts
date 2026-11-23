import assert from "node:assert/strict";
import test from "node:test";
import type { MovementItem } from "../../api";
import {
  clearInventoryInput,
  currentUndoableMovement,
  updateInventoryInput,
} from "../mobileInventoryUiState";

function movement(
  id: string,
  kind: string,
  overrides: Partial<MovementItem> = {},
): MovementItem {
  return {
    id,
    kind,
    operationId: `operation:${id}`,
    lotId: "lot-1",
    productId: "product-1",
    displayName: "Milk",
    quantity: 1,
    unit: "piece",
    occurredAt: "2026-11-22T12:00:00.000Z",
    ...overrides,
  };
}

test("inventory UI state selects the first reversible stock movement that has not been reversed", () => {
  const movements = [
    movement("consume-reversed", "consume"),
    movement("undo-consume", "undo", { reversesMovementId: "consume-reversed" }),
    movement("receipt", "purchase"),
    movement("correction-current", "correction"),
    movement("discard-older", "discard"),
  ];

  assert.equal(currentUndoableMovement(movements)?.id, "correction-current");
});

test("inventory UI state returns no undo candidate when all reversible movements are reversed", () => {
  const movements = [
    movement("discard-reversed", "discard"),
    movement("undo-discard", "undo", { reversesMovementId: "discard-reversed" }),
    movement("receipt", "purchase"),
  ];

  assert.equal(currentUndoableMovement(movements), null);
});

test("inventory input updates and clears one lot without disturbing another lot", () => {
  const first = updateInventoryInput({}, "lot-1", "2.5");
  const second = updateInventoryInput(first, "lot-2", "2026-12-01");

  assert.deepEqual(second, {
    "lot-1": "2.5",
    "lot-2": "2026-12-01",
  });
  assert.deepEqual(clearInventoryInput(second, "lot-1"), {
    "lot-2": "2026-12-01",
  });
});

test("clearing an absent inventory input preserves the current state object", () => {
  const current = { "lot-1": "2.5" };

  assert.equal(clearInventoryInput(current, "lot-2"), current);
});
