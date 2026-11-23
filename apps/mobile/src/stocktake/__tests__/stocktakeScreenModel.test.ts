import assert from "node:assert/strict";
import test from "node:test";
import type { StocktakeItem, StocktakeSession } from "@groceries/domain";
import { parseStocktakeCount, stocktakeScreenModel } from "../stocktakeScreenModel";

function stocktakeItem(
  id: string,
  state: StocktakeItem["state"],
  expectedRemaining: number,
  countedRemaining?: number,
): StocktakeItem {
  return {
    id,
    lotId: `lot-${id}`,
    productId: `product-${id}`,
    displayName: id,
    expectedRemaining,
    unit: "piece",
    state,
    ...(countedRemaining === undefined ? {} : { countedRemaining }),
  };
}

function session(items: StocktakeItem[]): StocktakeSession {
  return {
    id: "stocktake-1",
    state: "open",
    createdAt: "2026-11-22T12:00:00.000Z",
    items,
  };
}

test("stocktake screen model preserves review order and completion partitions", () => {
  const model = stocktakeScreenModel(session([
    stocktakeItem("unseen-first", "unseen", 4),
    stocktakeItem("counted-correction", "counted", 3, 2),
    stocktakeItem("counted-unchanged", "counted", 5, 5),
    stocktakeItem("skipped", "skipped", 7),
    stocktakeItem("unseen-second", "unseen", 1),
  ]), "2,5");

  assert.equal(model.currentItem?.id, "unseen-first");
  assert.equal(model.reviewedCount, 3);
  assert.deepEqual(model.corrections.map((item) => item.id), ["counted-correction"]);
  assert.deepEqual(model.unchanged.map((item) => item.id), ["counted-unchanged"]);
  assert.deepEqual(model.skippedItems.map((item) => item.id), ["skipped"]);
  assert.equal(model.parsedCount, 2.5);
  assert.equal(model.countIsValid, true);
});

test("stocktake count parsing preserves zero, comma decimals, and invalid-input guards", () => {
  assert.equal(parseStocktakeCount("0"), 0);
  assert.equal(parseStocktakeCount(" 1,25 "), 1.25);
  assert.equal(Number.isNaN(parseStocktakeCount("")), true);
  assert.equal(Number.isNaN(parseStocktakeCount("not-a-number")), true);

  assert.equal(stocktakeScreenModel(session([]), "-1").countIsValid, false);
  assert.equal(stocktakeScreenModel(session([]), "0").countIsValid, true);
});
