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

export function needsDateCheck(item: {
  printedExpiry?: { date: string };
  effectiveExpiry?: { date: string; basis: readonly string[] };
  freshnessAssessment?: { assessment: string; assessedAt: string };
}, today: string): boolean {
  if (item.printedExpiry && item.printedExpiry.date < today) return true;
  const expiry = item.effectiveExpiry;
  if (!expiry || expiry.date >= today) return false;
  const review = item.freshnessAssessment;
  return !expiry.basis.includes("opened_shelf_life") || expiry.basis.includes("printed_expiry")
    || !review || !["fresh", "use_soon"].includes(review.assessment)
    || !Number.isFinite(Date.parse(review.assessedAt)) || kitchenDay(new Date(review.assessedAt)) <= expiry.date;
}
