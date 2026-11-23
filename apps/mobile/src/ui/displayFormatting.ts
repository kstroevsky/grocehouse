import type { PriceHistoryItem } from "../api";

export function euro(minor: number): string {
  return new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" }).format(minor / 100);
}

export function quantity(value: number, unit: string): string {
  const shown = Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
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
