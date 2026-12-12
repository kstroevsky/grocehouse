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

/** Price per comparable base unit, only where the saved basis supplies that unit. */
export function paidUnitPriceLabel(item: PriceHistoryItem): string | null {
  const basis = item.basis;
  if (!Number.isFinite(item.paidMinor) || item.paidMinor < 0
    || basis.paid.currency !== item.currency || basis.paid.minor !== item.paidMinor) return null;

  let baseQuantity: number;
  let unit: "piece" | "kg" | "l";
  if (basis.kind === "piece") {
    baseQuantity = basis.pieces;
    unit = "piece";
  } else if (basis.kind === "mass" && ["g", "kg"].includes(basis.quantity.unit)) {
    baseQuantity = basis.quantity.unit === "g" ? basis.quantity.value / 1000 : basis.quantity.value;
    unit = "kg";
  } else if (basis.kind === "volume" && ["ml", "l"].includes(basis.quantity.unit)) {
    baseQuantity = basis.quantity.unit === "ml" ? basis.quantity.value / 1000 : basis.quantity.value;
    unit = "l";
  } else {
    // A receipt-line total or a package count without verified package size
    // does not establish a comparable price per piece, mass, or volume.
    return null;
  }

  if (!Number.isFinite(baseQuantity) || baseQuantity <= 0) return null;
  const minorPerUnit = item.paidMinor / baseQuantity;
  if (!Number.isFinite(minorPerUnit)) return null;
  const rounded = Math.round(minorPerUnit);
  return `${Math.abs(minorPerUnit - rounded) > 1e-8 ? "≈" : ""}${euro(minorPerUnit)} / ${unit}`;
}
