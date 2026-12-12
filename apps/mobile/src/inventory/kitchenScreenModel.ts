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

export function pantryProductGroups(items: readonly PantryItem[]) {
  const groups = new Map<string, {
    productId: string;
    displayName: string;
    lotCount: number;
    totals: Array<{ unit: PantryItem["unit"]; remaining: number }>;
  }>();
  for (const item of items) {
    let group = groups.get(item.productId);
    if (!group) {
      group = { productId: item.productId, displayName: item.displayName, lotCount: 0, totals: [] };
      groups.set(item.productId, group);
    }
    group.lotCount += 1;
    const total = group.totals.find((entry) => entry.unit === item.unit);
    if (total) total.remaining += item.remaining;
    else group.totals.push({ unit: item.unit, remaining: item.remaining });
  }
  return [...groups.values()];
}

export function matchingPantryLots(
  items: readonly PantryItem[], search: string, productId: string | null,
  locationFilter: { location: string | null } | null = null,
) {
  const normalized = search.trim().toLocaleLowerCase();
  return items.filter((item) =>
    (productId === null || item.productId === productId) &&
    (locationFilter === null || (item.location ?? null) === locationFilter.location) &&
    (item.displayName.toLocaleLowerCase().includes(normalized) ||
      (item.storeName ?? "").toLocaleLowerCase().includes(normalized)),
  );
}

export function pantryPriorityDate(item: PantryItem) {
  return item.effectiveExpiry?.date ?? item.printedExpiry?.date;
}

export function localCalendarDate(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

export function pantryExpiryCountdown(item: PantryItem, today: string): string | null {
  const expiry = pantryPriorityDate(item);
  if (!expiry || !isCalendarDate(expiry) || !isCalendarDate(today)) return null;
  const days = Math.round((Date.parse(`${expiry}T00:00:00.000Z`) - Date.parse(`${today}T00:00:00.000Z`)) / 86_400_000);
  if (days < 0) return `Date passed ${-days} day${days === -1 ? "" : "s"} ago`;
  if (days === 0) return "Date is today";
  if (days === 1) return "Date is tomorrow";
  if (days <= 7) return `Date in ${days} days`;
  return null;
}

export function pantryNeedsAttention(item: PantryItem, today: string) {
  const assessment = item.freshnessAssessment?.assessment;
  if (assessment === "use_soon" || assessment === "spoiled") return true;
  const expiry = pantryPriorityDate(item);
  if (!expiry) return false;
  const sevenDaysAhead = new Date(`${today}T12:00:00.000Z`);
  sevenDaysAhead.setUTCDate(sevenDaysAhead.getUTCDate() + 7);
  return expiry <= sevenDaysAhead.toISOString().slice(0, 10);
}

export function pantryLotsByExpiry(items: readonly PantryItem[]) {
  return items.map((item, index) => ({ item, index }))
    .sort((left, right) => {
      const a = pantryPriorityDate(left.item);
      const b = pantryPriorityDate(right.item);
      if (!a) return b ? 1 : left.index - right.index;
      if (!b) return -1;
      return a.localeCompare(b) || left.index - right.index;
    })
    .map(({ item }) => item);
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
