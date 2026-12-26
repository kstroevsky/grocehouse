import { assertSameDimension } from "./shared/quantity.js";
import type { NormalizedQuantity, StockLot, StockMovement } from "./shared/model.js";

export interface ApplyMovementResult {
  lot: StockLot;
  movement: StockMovement;
}

export function consumeFromLot(args: {
  lot: StockLot;
  quantity: NormalizedQuantity;
  operationId: string;
  occurredAt: string;
}): ApplyMovementResult {
  assertSameDimension(args.lot.remaining, args.quantity);
  if (args.quantity.value <= 0 || args.quantity.value > args.lot.remaining.value) {
    throw new Error("Consumption must be positive and cannot exceed remaining stock");
  }
  const remaining = { ...args.lot.remaining, value: args.lot.remaining.value - args.quantity.value };
  return {
    lot: { ...args.lot, remaining },
    movement: {
      id: `${args.operationId}:consume:${args.lot.id}`,
      kind: "consume",
      operationId: args.operationId,
      lotId: args.lot.id,
      quantity: { ...args.quantity },
      occurredAt: args.occurredAt,
    },
  };
}

export function reverseMovement(args: {
  movement: StockMovement;
  operationId: string;
  occurredAt: string;
}): StockMovement {
  return {
    id: `${args.operationId}:reversal:${args.movement.id}`,
    kind: "reversal",
    operationId: args.operationId,
    lotId: args.movement.lotId,
    purchaseLineId: args.movement.purchaseLineId,
    quantity: { ...args.movement.quantity },
    occurredAt: args.occurredAt,
    reversesMovementId: args.movement.id,
  };
}

// German household pilot. Compare label days independently of the device or server zone.
const pilotCalendar = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin" });

export function kitchenDay(at = new Date(), days = 0): string {
  const day = pilotCalendar.format(at);
  if (!days) return day;
  const calendar = new Date(day + "T00:00:00Z");
  calendar.setUTCDate(calendar.getUTCDate() + days);
  return calendar.toISOString().slice(0, 10);
}

interface DateEvidence {
  printedExpiry?: { date: string; labelType?: "use_by" | "best_before"; observedAt?: string };
  effectiveExpiry?: { date: string; basis: readonly string[] };
  openedAt?: string;
  openedShelfLife?: { days: number };
  freshnessAssessment?: { assessment: string; assessedAt: string };
}

export function dateReview(item: DateEvidence, today: string) {
  const printed = item.printedExpiry;
  const review = item.freshnessAssessment;
  const reviewedDay = review && ["fresh", "use_soon"].includes(review.assessment)
    && Number.isFinite(Date.parse(review.assessedAt)) ? kitchenDay(new Date(review.assessedAt)) : undefined;
  if (printed && printed.date < today) {
    if (printed.labelType === "use_by") return "past_use_by";
    if (printed.labelType !== "best_before") return "unknown_label";
    if (!review || reviewedDay !== today || (printed.observedAt && Date.parse(review.assessedAt) < Date.parse(printed.observedAt))) {
      return "quality_check";
    }
  }
  // The earlier printed date can hide an independent opened-package estimate.
  const expiry = item.effectiveExpiry;
  const estimate = item.openedAt && item.openedShelfLife && Number.isFinite(Date.parse(item.openedAt))
    ? kitchenDay(new Date(item.openedAt), item.openedShelfLife.days)
    : expiry?.basis.includes("opened_shelf_life") ? expiry.date : undefined;
  if (!printed && expiry && expiry.date < today && expiry.basis.includes("printed_expiry")) return "unknown_label";
  if (estimate && estimate < today && (!reviewedDay || reviewedDay <= estimate || reviewedDay > today)) {
    return "opening_check";
  }
  return null;
}

export function needsDateCheck(item: DateEvidence, today: string): boolean {
  return dateReview(item, today) !== null;
}
