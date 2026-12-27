import { quantityDimension, type Quantity } from "@groceries/domain";
import type { PriceHistoryItem, ShoppingIntent } from "../api";
import { isUnresolvedProductId, paidUnitPrice } from "../ui/displayFormatting";

export function hasReceiptPaidEvidence(item: PriceHistoryItem): boolean {
  return item.currency === "EUR" && Number.isSafeInteger(item.paidMinor) && item.paidMinor >= 0
    && item.paidMinor === item.basis.paid.minor && item.currency === item.basis.paid.currency
    && item.purchaseLineId.trim().length > 0 && item.storeName.trim().length > 0
    && Number.isFinite(Date.parse(item.observedAt));
}

// The card and estimate must refer to the same receipt. Don't silently fall
// back to an older observation if the latest purchase has an unusable basis.
export function shoppingPrices(prices: readonly PriceHistoryItem[], products: ReadonlyMap<string, unknown>) {
  const latest = new Map<string, PriceHistoryItem>();
  const disputed = new Set<string>();
  for (const price of prices) {
    const id = price.productId;
    if (!products.has(id) || isUnresolvedProductId(id) || !hasReceiptPaidEvidence(price)) continue;
    const previous = latest.get(id);
    if (!previous || Date.parse(price.observedAt) > Date.parse(previous.observedAt)) {
      latest.set(id, price);
      disputed.delete(id);
    } else if (Date.parse(price.observedAt) === Date.parse(previous.observedAt)) {
      const a = paidUnitPrice(price);
      const b = paidUnitPrice(previous);
      if (a?.unit !== b?.unit || a?.minorPerUnit !== b?.minorPerUnit) disputed.add(id);
    }
  }
  return { latest, disputed };
}

export type ShoppingCost = { minor: number } | { reason: string };

// Scale both sides to millionths of a gram, millilitre or piece. Reject
// excess precision instead of silently rounding a requested quantity.
function quantityTicks({ value, unit }: Quantity) {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(String(value));
  if (!match || value <= 0 || value > Number.MAX_SAFE_INTEGER) return null;
  const ticks = BigInt(match[1]! + (match[2] ?? "").padEnd(6, "0"));
  return unit === "l" || unit === "kg" ? ticks * 1000n : ticks;
}

function lineCost(item: ShoppingIntent, prices: ReturnType<typeof shoppingPrices>, repeated: boolean): ShoppingCost {
  const amount = item.quantity;
  if (repeated) return { reason: "Multiple active requests for this product" };
  if (item.quantityStatus !== "exact" || !amount || amount.unit !== item.unit
    || !["piece", "g", "kg", "ml", "l"].includes(amount.unit)
    || !Number.isFinite(amount.value) || amount.value <= 0
    || (amount.unit === "piece" && !Number.isSafeInteger(amount.value))) {
    return { reason: "Exact quantity needed" };
  }
  if (prices.disputed.has(item.productId)) return { reason: "Latest receipt prices disagree" };
  const last = prices.latest.get(item.productId);
  if (!last) return { reason: "No paid price in loaded history" };
  const basis = last.basis;
  if (!paidUnitPrice(last) || basis.kind === "line" || basis.kind === "package"
    || (basis.kind === "piece" && !Number.isSafeInteger(basis.pieces))) {
    return { reason: "No comparable unit price" };
  }
  const purchased = basis.kind === "piece" ? { unit: "piece" as const, value: basis.pieces } : basis.quantity;
  if (quantityDimension(purchased.unit) !== quantityDimension(amount.unit)) return { reason: "Different purchase unit" };
  const requestedTicks = quantityTicks(amount);
  const purchasedTicks = quantityTicks(purchased);
  if (!requestedTicks || !purchasedTicks) return { reason: "Quantity outside estimate range" };
  const minor = Number((BigInt(last.paidMinor) * requestedTicks + purchasedTicks / 2n) / purchasedTicks);
  return Number.isSafeInteger(minor) ? { minor } : { reason: "Quantity outside estimate range" };
}

export function estimateShoppingCost(
  visible: readonly ShoppingIntent[], all: readonly ShoppingIntent[], prices: ReturnType<typeof shoppingPrices>,
) {
  // A filter can hide a second request for the same product. Its overlap
  // with the visible request is unknown, even when both have quantities.
  const counts = new Map<string, number>();
  for (const item of all) {
    if (item.state === "active") counts.set(item.productId, (counts.get(item.productId) ?? 0) + 1);
  }
  const lines = new Map<string, ShoppingCost>();
  let total = 0;
  let priced = 0;
  for (const item of visible) {
    if (item.state !== "active") continue;
    const cost = lineCost(item, prices, (counts.get(item.productId) ?? 0) > 1);
    lines.set(item.id, cost);
    if ("minor" in cost) {
      total += cost.minor;
      priced++;
    }
  }
  return { lines, priced, total: priced && Number.isSafeInteger(total) ? total : null };
}
