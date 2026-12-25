import { kitchenDay } from "@groceries/domain";
import type { DatabaseSession } from "../db/client.js";
import { loadEffectiveEnrichmentFields } from "../products/effectiveEnrichment.js";

function iso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function jsonValue<T>(value: T | string | null): T | undefined {
  if (value === null) return undefined;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as T;
  } catch {
    return value as T;
  }
}

function openedShelfLifeDays(value: unknown): number | undefined {
  const parsed = jsonValue<unknown>(value as string | null);
  const days = typeof parsed === "number"
    ? parsed
    : parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>).days
      : undefined;
  return typeof days === "number" && Number.isInteger(days) && days > 0 ? days : undefined;
}

function effectiveExpiry(args: {
  printedExpiry?: string;
  openedAt?: string;
  openedShelfLifeDays?: number;
}): { date: string; basis: Array<"printed_expiry" | "opened_shelf_life"> } | undefined {
  const candidates: Array<{ date: string; basis: "printed_expiry" | "opened_shelf_life" }> = [];
  if (args.printedExpiry) candidates.push({ date: args.printedExpiry, basis: "printed_expiry" });
  if (args.openedAt && args.openedShelfLifeDays) {
    candidates.push({ date: kitchenDay(new Date(args.openedAt), args.openedShelfLifeDays), basis: "opened_shelf_life" });
  }
  if (candidates.length === 0) return undefined;
  const date = candidates.reduce((earliest, candidate) => candidate.date < earliest ? candidate.date : earliest, candidates[0]!.date);
  return { date, basis: candidates.filter((candidate) => candidate.date === date).map((candidate) => candidate.basis) };
}

export async function loadPantry(db: DatabaseSession, householdId: string, productIds?: readonly string[]) {
  const result = await db.query<{
    lot_id: string;
    product_id: string;
    display_name: string;
    remaining_quantity: number | string;
    acquired_quantity: number | string;
    normalized_unit: "piece" | "g" | "ml";
    location: string | null;
    purchase_line_id: string | null;
    store_name: string | null;
    purchased_at: string | Date | null;
    paid_minor: number | string | null;
    opened_at: string | Date | null;
    printed_expiry_value: unknown | null;
    printed_expiry_source: string | null;
    printed_expiry_observed_at: string | Date | null;
    freshness_at: string | Date | null;
    freshness_metadata: unknown | null;
  } & Record<string, unknown>>(
    `SELECT l.id AS lot_id, l.product_id, p.display_name,
            l.remaining_quantity, l.acquired_quantity, l.normalized_unit, l.location,
            l.purchase_line_id, pu.store_name, pu.purchased_at, pl.paid_minor,
            (SELECT e.occurred_at
               FROM stock_lot_events e
              WHERE e.household_id=l.household_id AND e.lot_id=l.id AND e.kind='opened'
              ORDER BY e.occurred_at, e.id
              LIMIT 1) AS opened_at,
            (SELECT evidence.value_json
               FROM stock_lot_evidence evidence
              WHERE evidence.household_id=l.household_id AND evidence.lot_id=l.id AND evidence.kind='printed_expiry'
              ORDER BY evidence.observed_at, evidence.id
              LIMIT 1) AS printed_expiry_value,
            (SELECT evidence.source_kind
               FROM stock_lot_evidence evidence
              WHERE evidence.household_id=l.household_id AND evidence.lot_id=l.id AND evidence.kind='printed_expiry'
              ORDER BY evidence.observed_at, evidence.id
              LIMIT 1) AS printed_expiry_source,
            (SELECT evidence.observed_at
               FROM stock_lot_evidence evidence
              WHERE evidence.household_id=l.household_id AND evidence.lot_id=l.id AND evidence.kind='printed_expiry'
              ORDER BY evidence.observed_at, evidence.id
              LIMIT 1) AS printed_expiry_observed_at,
            (SELECT e.occurred_at
               FROM stock_lot_events e
              WHERE e.household_id=l.household_id AND e.lot_id=l.id AND e.kind='freshness_assessment'
              ORDER BY e.occurred_at DESC, e.id DESC
              LIMIT 1) AS freshness_at,
            (SELECT e.metadata || jsonb_build_object('eventId', e.id)
               FROM stock_lot_events e
              WHERE e.household_id=l.household_id AND e.lot_id=l.id AND e.kind='freshness_assessment'
              ORDER BY e.occurred_at DESC, e.id DESC
              LIMIT 1) AS freshness_metadata
       FROM stock_lots l
       JOIN products p ON p.id=l.product_id
       LEFT JOIN purchase_lines pl ON pl.id=l.purchase_line_id
       LEFT JOIN purchases pu ON pu.id=pl.purchase_id
      WHERE l.household_id=$1 AND l.remaining_quantity > 0
        ${productIds ? "AND l.product_id = ANY($2::text[])" : ""}
      ORDER BY pu.purchased_at DESC NULLS LAST, pl.sequence NULLS LAST, l.created_at DESC, l.id`,
    productIds ? [householdId, [...productIds]] : [householdId],
  );
  const shelfLifeFields = await loadEffectiveEnrichmentFields(
    db,
    householdId,
    result.rows.map((row) => row.product_id),
    "opened_shelf_life_days",
  );
  return result.rows.map((row) => {
    const printedValue = jsonValue<{ date?: unknown }>(row.printed_expiry_value as { date?: unknown } | string | null);
    const printedExpiry = typeof printedValue?.date === "string" ? printedValue.date : undefined;
    const openedAt = row.opened_at ? iso(row.opened_at) : undefined;
    const shelfLifeField = shelfLifeFields.get(row.product_id);
    const shelfLifeDays = openedShelfLifeDays(shelfLifeField?.value_json ?? null);
    const expiry = effectiveExpiry({ printedExpiry, openedAt, openedShelfLifeDays: shelfLifeDays });
    const freshness = jsonValue<{ eventId?: string; assessment?: unknown; note?: unknown }>(
      row.freshness_metadata as { assessment?: unknown; note?: unknown } | string | null,
    );
    const freshnessAssessment = freshness
      && (freshness.assessment === "fresh" || freshness.assessment === "use_soon" || freshness.assessment === "spoiled")
      && row.freshness_at
      ? {
          assessment: freshness.assessment,
          ...(typeof freshness.note === "string" ? { note: freshness.note } : {}),
          assessedAt: iso(row.freshness_at),
        }
      : undefined;

    return {
      ...(productIds ? { freshnessEventId: freshness?.eventId } : {}),
      lotId: row.lot_id,
      productId: row.product_id,
      displayName: row.display_name,
      remaining: Number(row.remaining_quantity),
      acquired: Number(row.acquired_quantity),
      unit: row.normalized_unit,
      location: row.location ?? null,
      ...(row.purchase_line_id && row.store_name && row.purchased_at && row.paid_minor !== null
        ? {
            purchaseLineId: row.purchase_line_id,
            storeName: row.store_name,
            purchasedAt: iso(row.purchased_at),
            paidMinor: Number(row.paid_minor),
          }
        : {}),
      ...(openedAt ? { openedAt } : {}),
      ...(printedExpiry && row.printed_expiry_source && row.printed_expiry_observed_at
        ? {
            printedExpiry: {
              date: printedExpiry,
              source: row.printed_expiry_source,
              observedAt: iso(row.printed_expiry_observed_at),
            },
          }
        : {}),
      ...(shelfLifeDays && shelfLifeField
        ? {
            openedShelfLife: {
              days: shelfLifeDays,
              provider: shelfLifeField.provider,
              fetchedAt: iso(shelfLifeField.fetched_at),
            },
          }
        : {}),
      ...(expiry ? { effectiveExpiry: expiry } : {}),
      ...(freshnessAssessment ? { freshnessAssessment } : {}),
    };
  });
}
