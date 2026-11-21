import type { PantryItem } from "./api";
import { payloadDigest, type OutboxRecord } from "./outbox";

function isPantryUnit(value: unknown): value is PantryItem["unit"] {
  return value === "piece" || value === "g" || value === "ml";
}

export function parseCachedPantryItem(payloadJson: string): PantryItem | null {
  let value: unknown;
  try {
    value = JSON.parse(payloadJson) as unknown;
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  if (
    typeof item.lotId !== "string" ||
    typeof item.productId !== "string" ||
    typeof item.displayName !== "string" ||
    typeof item.remaining !== "number" ||
    !Number.isFinite(item.remaining) ||
    typeof item.acquired !== "number" ||
    !Number.isFinite(item.acquired) ||
    !isPantryUnit(item.unit) ||
    typeof item.purchaseLineId !== "string" ||
    typeof item.storeName !== "string" ||
    typeof item.purchasedAt !== "string" ||
    typeof item.paidMinor !== "number" ||
    !Number.isFinite(item.paidMinor)
  ) {
    return null;
  }
  return item as unknown as PantryItem;
}

type PendingStockMutation =
  | {
      kind: "stock_action";
      lotId: string;
      expectedRemaining?: number;
      quantity: number;
      unit: PantryItem["unit"];
    }
  | {
      kind: "correction";
      lotId: string;
      expectedRemaining: number;
      correctedRemaining: number;
      unit: PantryItem["unit"];
    };

function pendingStockMutation(row: OutboxRecord): PendingStockMutation | null {
  if (row.state !== "pending" || (row.kind !== "consume" && row.kind !== "discard" && row.kind !== "correction")) return null;
  if (row.payload_hash !== payloadDigest(row.payload_json)) return null;
  let value: unknown;
  try {
    value = JSON.parse(row.payload_json) as unknown;
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  if (row.kind === "correction") {
    if (
      typeof payload.lotId !== "string" ||
      typeof payload.expectedRemaining !== "number" ||
      !Number.isFinite(payload.expectedRemaining) ||
      payload.expectedRemaining < 0 ||
      typeof payload.correctedRemaining !== "number" ||
      !Number.isFinite(payload.correctedRemaining) ||
      payload.correctedRemaining < 0 ||
      !isPantryUnit(payload.unit)
    ) {
      return null;
    }
    return {
      kind: "correction",
      lotId: payload.lotId,
      expectedRemaining: payload.expectedRemaining,
      correctedRemaining: payload.correctedRemaining,
      unit: payload.unit,
    };
  }
  if (
    typeof payload.lotId !== "string" ||
    typeof payload.quantity !== "number" ||
    !Number.isFinite(payload.quantity) ||
    payload.quantity <= 0 ||
    !isPantryUnit(payload.unit)
  ) {
    return null;
  }
  const expectedRemaining = payload.expectedRemaining;
  if (
    expectedRemaining !== undefined
    && (typeof expectedRemaining !== "number" || !Number.isFinite(expectedRemaining) || expectedRemaining < 0)
  ) {
    return null;
  }
  return {
    kind: "stock_action",
    lotId: payload.lotId,
    ...(expectedRemaining !== undefined ? { expectedRemaining } : {}),
    quantity: payload.quantity,
    unit: payload.unit,
  };
}

export function projectPendingStockActions(items: PantryItem[], rows: OutboxRecord[]): PantryItem[] {
  const byLot = new Map(items.map((item) => [item.lotId, { ...item }]));
  for (const row of rows) {
    const action = pendingStockMutation(row);
    if (!action) continue;
    const item = byLot.get(action.lotId);
    if (!item || item.unit !== action.unit) continue;
    if (action.kind === "correction") {
      if (item.remaining !== action.expectedRemaining) continue;
      item.remaining = action.correctedRemaining;
      continue;
    }
    if (action.expectedRemaining !== undefined && item.remaining !== action.expectedRemaining) continue;
    item.remaining = Math.max(0, item.remaining - action.quantity);
  }
  return items.flatMap((item) => {
    const projected = byLot.get(item.lotId);
    return projected && projected.remaining > 0 ? [projected] : [];
  });
}
