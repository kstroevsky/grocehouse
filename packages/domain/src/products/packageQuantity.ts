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

// Interpret only explicitly separated declarations. The original source label
// stays authoritative and can be shown even when a quantity needs review.
export function packageDeclarations(text: string) {
  const unknown = { net: undefined, drained: undefined, servings: undefined, review: "ambiguous" as const };
  if (!text.trim() || text.length > 512) return unknown;
  let net: ReturnType<typeof parsePackageLabel>;
  let drained: Quantity | undefined;
  let servings: number | undefined;
  const parts = text.trim().replace(/\s*\(([^()]*)\)$/, ";$1").split(/;|,\s+|\n/);
  for (const part of parts) {
    const label = part.trim();
    const count = label.match(/^(\d{1,4})\s*(?:servings?|portion(?:en)?)$/i);
    if (count) {
      if (servings || !Number(count[1])) return unknown;
      servings = Number(count[1]);
      continue;
    }
    const weight = label.match(/^(?:drained(?: weight)?|abtropfgewicht)\s*:?\s*(.+)$/i)
      ?? label.match(/^(.+?)\s+drained$/i);
    if (weight) {
      const amount = parsePackageLabel(weight[1]!);
      if (drained || !amount || amount.dimension !== "mass" || amount.count) return unknown;
      drained = amount.total;
      continue;
    }
    if (net) return unknown;
    net = parsePackageLabel(label.replace(/^(?:net(?: weight)?|netto(?:gewicht)?)\s*:?\s*(?=\d)/i, ""));
    if (!net) return unknown;
  }
  if (drained && net?.dimension === "mass" && normalizeQuantity(drained).value > normalizeQuantity(net.total).value) {
    return { ...unknown, review: "drained_exceeds_net" as const };
  }
  return { net, drained, servings, review: undefined };
}
