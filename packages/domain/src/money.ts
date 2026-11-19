import type { Money } from "./model.js";

export function eur(minor: number): Money {
  if (!Number.isInteger(minor)) throw new Error("Money minor units must be an integer");
  return { minor, currency: "EUR" };
}

export function addMoney(values: readonly Money[]): Money {
  return eur(values.reduce((sum, value) => sum + value.minor, 0));
}
