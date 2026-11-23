import type { StocktakeSession } from "@groceries/domain";

export function parseStocktakeCount(value: string): number {
  return value.trim() === ""
    ? Number.NaN
    : Number(value.trim().replace(",", "."));
}

export function stocktakeScreenModel(stocktake: StocktakeSession, input: string) {
  const unseenItems = stocktake.items.filter((item) => item.state === "unseen");
  const countedItems = stocktake.items.filter((item) => item.state === "counted");
  const skippedItems = stocktake.items.filter((item) => item.state === "skipped");
  const corrections = countedItems.filter((item) => item.countedRemaining !== item.expectedRemaining);
  const unchanged = countedItems.filter((item) => item.countedRemaining === item.expectedRemaining);
  const parsedCount = parseStocktakeCount(input);

  return {
    currentItem: unseenItems[0],
    countedItems,
    skippedItems,
    corrections,
    unchanged,
    parsedCount,
    countIsValid: Number.isFinite(parsedCount) && parsedCount >= 0,
    reviewedCount: countedItems.length + skippedItems.length,
  };
}
