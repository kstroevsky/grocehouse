import type { NormalizedQuantity, Quantity, QuantityDimension, Unit } from "./model.js";

const dimensionByUnit: Record<Unit, QuantityDimension> = {
  piece: "count",
  g: "mass",
  kg: "mass",
  ml: "volume",
  l: "volume",
};

export function quantityDimension(unit: Unit): QuantityDimension {
  return dimensionByUnit[unit];
}

export function normalizeQuantity(quantity: Quantity): NormalizedQuantity {
  if (!Number.isFinite(quantity.value) || quantity.value <= 0) {
    throw new Error("Quantity must be a positive finite number");
  }

  switch (quantity.unit) {
    case "piece":
      return { value: quantity.value, unit: "piece", dimension: "count" };
    case "g":
      return { value: quantity.value, unit: "g", dimension: "mass" };
    case "kg":
      return { value: quantity.value * 1000, unit: "g", dimension: "mass" };
    case "ml":
      return { value: quantity.value, unit: "ml", dimension: "volume" };
    case "l":
      return { value: quantity.value * 1000, unit: "ml", dimension: "volume" };
  }
}

export function assertSameDimension(a: NormalizedQuantity, b: NormalizedQuantity): void {
  if (a.dimension !== b.dimension) {
    throw new Error(`Incompatible quantity dimensions: ${a.dimension} vs ${b.dimension}`);
  }
}
