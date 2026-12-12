import type { PantryItem } from "../api";
import type { OutboxRow } from "../localDb";

export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function calendarDateLabel(value: string): string {
  const [year, month, day] = value.split("-");
  return year && month && day ? `${day}.${month}.${year}` : value;
}

export function freshnessLabel(
  value: NonNullable<PantryItem["freshnessAssessment"]>["assessment"],
): string {
  if (value === "use_soon") return "Use soon";
  return value === "fresh" ? "Fresh" : "Spoiled";
}

export function correctionInputState(input: string | undefined, currentRemaining: number) {
  const value = input ?? String(currentRemaining);
  const trimmed = value.trim();
  const correctedRemaining = trimmed === "" ? Number.NaN : Number(trimmed.replace(",", "."));
  const valid = Number.isFinite(correctedRemaining) && correctedRemaining >= 0;
  return {
    value,
    correctedRemaining,
    valid,
    canSubmit: valid && correctedRemaining !== currentRemaining,
  };
}

export function consumptionInputState(input: string | undefined, currentRemaining: number) {
  const value = input ?? "";
  const trimmed = value.trim();
  const validFormat = /^(?:\d+(?:[.,]\d+)?|[.,]\d+)$/.test(trimmed);
  const amount = validFormat ? Number(trimmed.replace(",", ".")) : Number.NaN;
  const canSubmit = Number.isFinite(amount) && amount > 0 && amount <= currentRemaining;
  return { value, amount, canSubmit, showError: trimmed.length > 0 && !canSubmit };
}

export function expiryInputState(input: string | undefined) {
  const value = input ?? "";
  return {
    value,
    valid: isCalendarDate(value.trim()),
  };
}

export function expiryBasisLabel(basis: readonly string[] | undefined): string | undefined {
  return basis
    ?.map((value) => value === "printed_expiry" ? "printed date" : "opened shelf life")
    .join(" + ");
}

export function reviewedStocktakeCount(items: ReadonlyArray<{ state: string }>): number {
  return items.filter((item) => item.state !== "unseen").length;
}

export type KitchenRecoveryAction = "receipt-confirmation" | "stocktake" | "discard";

export function kitchenRecoveryAction(
  kind: OutboxRow["kind"],
  hasStocktake: boolean,
): KitchenRecoveryAction {
  if (kind === "confirm_purchase") return "receipt-confirmation";
  if (kind === "stocktake_apply" && hasStocktake) return "stocktake";
  return "discard";
}

export function runtimeStatus(schema: string, pending: number, failedQueued: number): string {
  return `SQLite v${schema} · ${pending} queued${failedQueued > 0 ? ` · ${failedQueued} failed · review required` : ""}`;
}
