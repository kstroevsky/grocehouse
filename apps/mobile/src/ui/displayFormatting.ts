import type { PriceHistoryItem } from "../api";

export function euro(minor: number): string {
  return new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" }).format(minor / 100);
}

export function quantity(value: number, unit: string): string {
  const shown = Number.isInteger(value) ? String(value) : value.toFixed(unit === "kg" ? 3 : 2).replace(/0+$/, "").replace(/\.$/, "");
  return unit === "piece" ? `${shown}×` : `${shown} ${unit}`;
}

export function isUnresolvedProductId(productId?: string): boolean {
  return !productId || productId.startsWith("ocr:") || productId.startsWith("fixture:");
}

export function formatProductValue(value: unknown): string {
  if (value === null || value === undefined) return "Unknown";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value, null, 2) ?? String(value);
}

export function priceBasisLabel(item: PriceHistoryItem): string {
  const basis = item.basis;
  if (basis.kind === "line") return "receipt line";
  if (basis.kind === "package") return `${basis.packages} package${basis.packages === 1 ? "" : "s"}`;
  if (basis.kind === "piece") return `${basis.pieces} piece${basis.pieces === 1 ? "" : "s"}`;
  return quantity(basis.quantity.value, basis.quantity.unit);
}

/** Price per comparable base unit, only where the saved basis supplies that unit. */
export function paidUnitPrice(item: PriceHistoryItem): { minorPerUnit: number; unit: "piece" | "kg" | "l" } | null {
  const basis = item.basis;
  if (item.currency !== "EUR" || !Number.isSafeInteger(item.paidMinor) || item.paidMinor < 0
    || basis.paid.currency !== item.currency || basis.paid.minor !== item.paidMinor) return null;

  let baseQuantity: number;
  let unit: "piece" | "kg" | "l";
  if (basis.kind === "piece") {
    baseQuantity = basis.pieces;
    unit = "piece";
  } else if (basis.kind === "mass" && ["g", "kg"].includes(basis.quantity.unit)) {
    baseQuantity = basis.quantity.unit === "g" ? basis.quantity.value : basis.quantity.value * 1000;
    unit = "kg";
  } else if (basis.kind === "volume" && ["ml", "l"].includes(basis.quantity.unit)) {
    baseQuantity = basis.quantity.unit === "ml" ? basis.quantity.value : basis.quantity.value * 1000;
    unit = "l";
  } else {
    // A receipt-line total or a package count without verified package size
    // does not establish a comparable price per piece, mass, or volume.
    return null;
  }

  if (!Number.isFinite(baseQuantity) || baseQuantity <= 0) return null;
  const minorPerUnit = item.paidMinor * (unit === "piece" ? 1 : 1000) / baseQuantity;
  if (!Number.isFinite(minorPerUnit)) return null;
  return { minorPerUnit, unit };
}

export function paidUnitPriceLabel(item: PriceHistoryItem): string | null {
  const price = paidUnitPrice(item);
  if (!price) return null;
  const { minorPerUnit, unit } = price;
  const rounded = Math.round(minorPerUnit);
  return `${Math.abs(minorPerUnit - rounded) > 1e-8 ? "≈" : ""}${euro(minorPerUnit)} / ${unit}`;
}

/** Compare only separate dated purchases for an exact product ID, store label and unit. */
export function paidPriceComparisons(prices: readonly PriceHistoryItem[]) {
  const increases = new Set<string>();
  const ambiguous = new Set<PriceHistoryItem>();
  const labels = new Map<string, string>();
  type Comparable = { item: PriceHistoryItem; time: number; minorPerUnit: number };
  const groups = new Map<string, Comparable[]>();
  const previousByItem = new Map<PriceHistoryItem, Comparable>();
  for (const item of prices) {
    if (isUnresolvedProductId(item.productId) || !item.storeName.trim()) continue;
    const price = paidUnitPrice(item);
    const time = Date.parse(item.observedAt);
    if (!price || !Number.isFinite(time)) continue;
    const key = JSON.stringify([item.productId, item.storeName, price.unit]);
    const group = groups.get(key) ?? [];
    group.push({ item, time, minorPerUnit: price.minorPerUnit });
    groups.set(key, group);
  }

  for (const group of groups.values()) {
    // Earlier observations are strictly older in time. Among equal timestamps,
    // the original comparison prefers the lexicographically greatest ID.
    group.sort((a, b) => a.time - b.time || (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0));
    let newest: Comparable | undefined;
    let secondLine: Comparable | undefined;
    for (let start = 0; start < group.length;) {
      let end = start + 1;
      while (end < group.length && group[end].time === group[start].time) end++;
      // The detail label can show a specific earlier line. A filter must
      // not infer a trend from a tie broken solely by observation ID.
      if (end > start + 1) {
        const tied = group.slice(start, end);
        if (tied.some(entry => entry.minorPerUnit !== group[start].minorPerUnit)) {
          for (const entry of tied) ambiguous.add(entry.item);
        }
      }
      for (let index = start; index < end; index++) {
        const current = group[index].item;
        let previous = newest?.item.purchaseLineId === current.purchaseLineId ? secondLine : newest;
        if (previous?.item.id === current.id) {
          // Defensive case for malformed duplicate observation IDs. Usually a
          // database ID is unique, so all normal lookups remain constant-time.
          previous = undefined;
          for (let earlier = start - 1; earlier >= 0; earlier--) {
            const candidate = group[earlier];
            if (candidate.item.id !== current.id && candidate.item.purchaseLineId !== current.purchaseLineId) {
              previous = candidate;
              break;
            }
          }
        }
        if (previous) previousByItem.set(current, previous);
      }
      for (let index = start; index < end; index++) {
        const candidate = group[index];
        if (newest?.item.purchaseLineId === candidate.item.purchaseLineId) newest = candidate;
        else if (secondLine?.item.purchaseLineId === candidate.item.purchaseLineId) {
          secondLine = newest;
          newest = candidate;
        } else {
          secondLine = newest;
          newest = candidate;
        }
      }
      start = end;
    }
  }

  for (const current of prices) {
    const previous = previousByItem.get(current);
    if (!previous) continue;

    const earlierLabel = paidUnitPriceLabel(previous.item);
    if (!earlierLabel) continue;
    let change = "";
    if (previous.minorPerUnit > 0) {
      const currentPrice = paidUnitPrice(current)!;
      const percent = ((currentPrice.minorPerUnit / previous.minorPerUnit) - 1) * 100;
      if (Number.isFinite(percent)) {
        if (percent > 0 && current.purchaseLineId.trim() && previous.item.purchaseLineId.trim()
          && !ambiguous.has(previous.item) && !ambiguous.has(current)) increases.add(current.id);
        if (percent === 0) change = " · unchanged";
        else if (Math.abs(percent) < 0.05) change = ` · less than 0.1% ${percent > 0 ? "higher" : "lower"}`;
        else change = ` · ${percent > 0 ? "+" : "−"}${new Intl.NumberFormat("de-DE", { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(Math.abs(percent))}%`;
      }
    }
    labels.set(current.id, `Earlier with matching store name · ${previous.item.observedAt.slice(0, 10)} · ${earlierLabel}${change}`);
  }
  return { labels, increases };
}

export function paidPriceChangeLabels(prices: readonly PriceHistoryItem[]): ReadonlyMap<string, string> {
  return paidPriceComparisons(prices).labels;
}
