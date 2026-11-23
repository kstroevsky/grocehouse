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
