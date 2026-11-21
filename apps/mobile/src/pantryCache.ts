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

function pendingStockAction(row: OutboxRecord): { lotId: string; quantity: number; unit: PantryItem["unit"] } | null {
  if (row.state !== "pending" || (row.kind !== "consume" && row.kind !== "discard")) return null;
  if (row.payload_hash !== payloadDigest(row.payload_json)) return null;
  let value: unknown;
  try {
    value = JSON.parse(row.payload_json) as unknown;
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  if (
    typeof payload.lotId !== "string" ||
    typeof payload.quantity !== "number" ||
    !Number.isFinite(payload.quantity) ||
    payload.quantity <= 0 ||
    !isPantryUnit(payload.unit)
  ) {
    return null;
  }
  return { lotId: payload.lotId, quantity: payload.quantity, unit: payload.unit };
}

export function projectPendingStockActions(items: PantryItem[], rows: OutboxRecord[]): PantryItem[] {
  const byLot = new Map(items.map((item) => [item.lotId, { ...item }]));
  for (const row of rows) {
    const action = pendingStockAction(row);
    if (!action) continue;
    const item = byLot.get(action.lotId);
    if (!item || item.unit !== action.unit) continue;
    item.remaining = Math.max(0, item.remaining - action.quantity);
    if (item.remaining === 0) byLot.delete(item.lotId);
  }
  return items.flatMap((item) => {
    const projected = byLot.get(item.lotId);
    return projected ? [projected] : [];
  });
}
