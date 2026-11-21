import type { PantryItem } from "./api";
import { payloadDigest, type OutboxRecord } from "./outbox";

function isPantryUnit(value: unknown): value is PantryItem["unit"] {
  return value === "piece" || value === "g" || value === "ml";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasValidFreshnessFields(item: Record<string, unknown>): boolean {
  if (item.openedAt !== undefined && typeof item.openedAt !== "string") return false;

  if (item.printedExpiry !== undefined) {
    if (!isRecord(item.printedExpiry)) return false;
    if (
      typeof item.printedExpiry.date !== "string"
      || typeof item.printedExpiry.source !== "string"
      || typeof item.printedExpiry.observedAt !== "string"
    ) return false;
  }

  if (item.openedShelfLife !== undefined) {
    if (!isRecord(item.openedShelfLife)) return false;
    if (
      typeof item.openedShelfLife.days !== "number"
      || !Number.isInteger(item.openedShelfLife.days)
      || item.openedShelfLife.days <= 0
      || typeof item.openedShelfLife.provider !== "string"
      || typeof item.openedShelfLife.fetchedAt !== "string"
    ) return false;
  }

  if (item.effectiveExpiry !== undefined) {
    if (!isRecord(item.effectiveExpiry) || typeof item.effectiveExpiry.date !== "string") return false;
    if (
      !Array.isArray(item.effectiveExpiry.basis)
      || item.effectiveExpiry.basis.length === 0
      || item.effectiveExpiry.basis.some((basis) => basis !== "printed_expiry" && basis !== "opened_shelf_life")
    ) return false;
  }

  if (item.freshnessAssessment !== undefined) {
    if (!isRecord(item.freshnessAssessment)) return false;
    if (
      item.freshnessAssessment.assessment !== "fresh"
      && item.freshnessAssessment.assessment !== "use_soon"
      && item.freshnessAssessment.assessment !== "spoiled"
    ) return false;
    if (item.freshnessAssessment.note !== undefined && typeof item.freshnessAssessment.note !== "string") return false;
    if (typeof item.freshnessAssessment.assessedAt !== "string") return false;
  }

  return true;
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
    !Number.isFinite(item.paidMinor) ||
    !hasValidFreshnessFields(item)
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
