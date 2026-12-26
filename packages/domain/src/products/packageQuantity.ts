import type { Quantity } from "../shared/model.js";
import { normalizeQuantity, quantityDimension } from "../shared/quantity.js";

// A total alone gives no evidence about the number of items inside the pack.
export function parsePackageLabel(text: string, source: "receipt" | "catalog" = "catalog") {
  if (text.length > 512 || /\d(?:ml|kg|l|g)\d/i.test(text) || /drained|abtropf|serving|portion/i.test(text)) return;
  const matches = [...text.matchAll(/(?:(\d{1,9})\s*[x×]\s*)?(\d{1,12}(?:[.,]\d{1,9})?)\s*(kg|g|ml|l)\b/gi)];
  const match = matches[0];
  if (!match || matches.length !== 1) return;
  const before = text.slice(0, match.index).trimEnd();
  const after = text.slice(match.index + match[0].length).trimStart();
  if (source === "catalog" && (before || after)) return;
  // A range, broken amount or nested multiplier can leave a valid-looking tail.
  if (/[\d.,+–—-]$|\d\s*[x×]$|\d\s*(?:to|bis)$/i.test(before)
    || /^(?:[x×]\s*\d|[+–—-]\s*\d|%)/i.test(after)) return;
  const count = match[1] ? Number(match[1]) : undefined;
  const amount = Number(match[2]!.replace(",", "."));
  if (count === 0 || amount <= 0) return;
  const unit = match[3]!.toLowerCase() as "kg" | "g" | "ml" | "l";
  const total = { value: Number((amount * (count ?? 1)).toPrecision(15)), unit };
  return { text, count, each: count ? { value: amount, unit } : undefined, total, dimension: quantityDimension(unit) };
}

// Proposal only. The existing quantity correction is the point of acceptance.
export function purchasedPackTotal(acquired: Quantity, pack: Quantity): Quantity | undefined {
  if (acquired.unit !== "piece" || !Number.isSafeInteger(acquired.value) || acquired.value <= 0
    || pack.unit === "piece" || !Number.isFinite(pack.value) || pack.value <= 0) return;
  const normalized = normalizeQuantity(pack);
  const value = Number((normalized.value * acquired.value).toPrecision(15));
  if (!Number.isFinite(value) || value <= 0) return;
  return { value, unit: normalized.unit };
}
