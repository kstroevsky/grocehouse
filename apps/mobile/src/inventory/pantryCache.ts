import { kitchenDay } from "@groceries/domain";
import type { PantryItem } from "../api";
import { printedLabelCommandSchema, relocateLotRequestSchema } from "@groceries/contracts";
import { payloadDigest, type OutboxRecord } from "../offline/outbox";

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
      (item.printedExpiry.labelType !== undefined &&
        (item.printedExpiry.labelType !== "best_before" && item.printedExpiry.labelType !== "use_by"
          || !Number.isSafeInteger(item.printedExpiry.revision) || Number(item.printedExpiry.revision) < 0))
      || typeof item.printedExpiry.date !== "string"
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
  const hasPurchaseOrigin = item.purchaseLineId !== undefined
    || item.storeName !== undefined
    || item.purchasedAt !== undefined
    || item.paidMinor !== undefined;
  if (
    typeof item.lotId !== "string" ||
    typeof item.productId !== "string" ||
    typeof item.displayName !== "string" ||
    typeof item.remaining !== "number" ||
    !Number.isFinite(item.remaining) ||
    typeof item.acquired !== "number" ||
    !Number.isFinite(item.acquired) ||
    !isPantryUnit(item.unit) ||
    (item.location !== undefined && item.location !== null && typeof item.location !== "string") ||
    (hasPurchaseOrigin && (
      typeof item.purchaseLineId !== "string"
      || typeof item.storeName !== "string"
      || typeof item.purchasedAt !== "string"
      || typeof item.paidMinor !== "number"
      || !Number.isFinite(item.paidMinor)
    )) ||
    !hasValidFreshnessFields(item)
  ) {
    return null;
  }
  return item as unknown as PantryItem;
}

type PendingStockMutation =
  | {
      kind: "relocate_lot";
      lotId: string;
      expectedRemaining: number;
      expectedLocation: string | null;
      location: string | null;
    }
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
  if (row.state !== "pending" || (row.kind !== "consume" && row.kind !== "discard" && row.kind !== "correction" && row.kind !== "relocate_lot")) return null;
  if (row.payload_hash !== payloadDigest(row.payload_json)) return null;
  let value: unknown;
  try {
    value = JSON.parse(row.payload_json) as unknown;
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  if (row.kind === "relocate_lot") {
    const parsed = relocateLotRequestSchema.safeParse({ ...payload, operationId: row.operation_id });
    if (!parsed.success || typeof payload.lotId !== "string") return null;
    return { kind: "relocate_lot", lotId: payload.lotId,
      expectedRemaining: parsed.data.expectedRemaining,
      expectedLocation: parsed.data.expectedLocation, location: parsed.data.location };
  }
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
    if (!item) continue;
    if (action.kind === "relocate_lot") {
      if (item.remaining === action.expectedRemaining && (item.location ?? null) === action.expectedLocation) {
        item.location = action.location;
      }
      continue;
    }
    if (item.unit !== action.unit) continue;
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

function pendingPayload(row: OutboxRecord): Record<string, unknown> | null {
  if (row.state !== "pending" || row.payload_hash !== payloadDigest(row.payload_json)) return null;
  try {
    const value = JSON.parse(row.payload_json) as unknown;
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function projectedEffectiveExpiry(item: PantryItem): PantryItem["effectiveExpiry"] {
  const candidates: Array<{ date: string; basis: "printed_expiry" | "opened_shelf_life" }> = [];
  if (item.printedExpiry) candidates.push({ date: item.printedExpiry.date, basis: "printed_expiry" });
  if (item.openedAt && item.openedShelfLife) {
    const openedExpiry = Number.isFinite(Date.parse(item.openedAt)) ? kitchenDay(new Date(item.openedAt), item.openedShelfLife.days) : undefined;
    if (openedExpiry) candidates.push({ date: openedExpiry, basis: "opened_shelf_life" });
  }
  if (candidates.length === 0) return undefined;
  const date = candidates.reduce(
    (earliest, candidate) => candidate.date < earliest ? candidate.date : earliest,
    candidates[0]!.date,
  );
  return {
    date,
    basis: candidates.filter((candidate) => candidate.date === date).map((candidate) => candidate.basis),
  };
}

export function projectPendingPantryMutations(items: PantryItem[], rows: OutboxRecord[]): PantryItem[] {
  const projected = projectPendingStockActions(items, rows);
  const byLot = new Map(projected.map((item) => [item.lotId, { ...item }]));

  for (const row of rows) {
    const payload = pendingPayload(row);
    if (!payload || typeof payload.lotId !== "string") continue;
    const item = byLot.get(payload.lotId);
    if (!item) continue;

    if (row.kind === "open_lot") {
      if (!item.openedAt) item.openedAt = row.event_at;
      item.effectiveExpiry = projectedEffectiveExpiry(item);
      continue;
    }

    if (row.kind === "printed_label") {
      const review = printedLabelCommandSchema.safeParse(payload);
      // A pending correction must never lift a confirmed restriction.
      if (review.success) item.pendingLabel = { date: review.data.date, labelType: review.data.labelType };
      continue;
    }

    if (row.kind === "printed_expiry") {
      if (
        !item.printedExpiry
        && typeof payload.date === "string"
        && typeof payload.source === "string"
      ) {
        item.printedExpiry = {
          date: payload.date,
          source: payload.source,
          observedAt: row.event_at,
        };
        item.effectiveExpiry = projectedEffectiveExpiry(item);
      }
      continue;
    }

    if (row.kind === "freshness_assessment") {
      const assessment = payload.assessment;
      if (assessment !== "fresh" && assessment !== "use_soon" && assessment !== "spoiled") continue;
      const note = typeof payload.note === "string" ? payload.note : undefined;
      item.freshnessAssessment = {
        assessment,
        ...(note ? { note } : {}),
        assessedAt: row.event_at,
      };
    }
  }

  return projected.map((item) => byLot.get(item.lotId) ?? item);
}
