import type { PriceBasis, QuantityConversionEdge } from "@groceries/domain";
import type { DatabaseSession } from "../db/client.js";
import { NUTRIENTS, loadNutrition, nutritionContribution } from "../products/nutritionEvidence.js";
import {
  type NutrientSnapshot,
  type PreparationEvidenceSnapshot,
} from "../preparations/preparationEvidence.js";

type NutritionStatus = "exact" | "estimated" | "incomplete";
type MealCostStatus = "exact" | "incomplete";

interface MealCostAccumulator {
  mealCount: number;
  completeMealCount: number;
  status: MealCostStatus;
  knownMinor: number;
}

interface NutritionAccumulator {
  mealCount: number;
  completeMealCount: number;
  estimatedMealCount: number;
  status: NutritionStatus;
  nutrients: Map<string, {
    unit: NutrientSnapshot["unit"];
    knownValue: number;
    status: NutritionStatus;
    mealCount: number;
  }>;
}

interface AvailableNutritionAccumulator {
  lotCount: number;
  completeLotCount: number;
  estimatedLotCount: number;
  status: NutritionStatus;
  nutrients: Map<string, {
    unit: NutrientSnapshot["unit"];
    knownValue: number;
    status: NutritionStatus;
  }>;
}

function iso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function jsonValue<T>(value: T | string | null): T | undefined {
  if (value === null) return undefined;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as T;
  } catch {
    return undefined;
  }
}

function combineNutritionStatus(left: NutritionStatus, right: NutritionStatus): NutritionStatus {
  if (left === "incomplete" || right === "incomplete") return "incomplete";
  if (left === "estimated" || right === "estimated") return "estimated";
  return "exact";
}

function mealCostAccumulator(): MealCostAccumulator {
  return {
    mealCount: 0,
    completeMealCount: 0,
    status: "exact",
    knownMinor: 0,
  };
}

function recordMealCost(
  accumulator: MealCostAccumulator,
  cost: PreparationEvidenceSnapshot["cost"] | undefined,
  fraction: number,
  mealCount: number,
): void {
  accumulator.mealCount += mealCount;
  if (!cost || !Number.isFinite(fraction) || fraction <= 0 || !Number.isFinite(cost.knownMinor) || cost.knownMinor < 0) {
    accumulator.status = "incomplete";
    return;
  }

  accumulator.knownMinor += cost.knownMinor * fraction;
  if (cost.status === "exact") accumulator.completeMealCount += mealCount;
  else accumulator.status = "incomplete";
}

function summarizeMealCost(accumulator: MealCostAccumulator) {
  return {
    currency: "EUR" as const,
    mealCount: accumulator.mealCount,
    completeMealCount: accumulator.completeMealCount,
    status: accumulator.status,
    knownMinor: accumulator.knownMinor,
    totalMinor: accumulator.status === "exact" ? accumulator.knownMinor : null,
  };
}

function nutritionAccumulator(): NutritionAccumulator {
  return {
    mealCount: 0,
    completeMealCount: 0,
    estimatedMealCount: 0,
    status: "exact",
    nutrients: new Map(),
  };
}

function recordMealNutrition(
  accumulator: NutritionAccumulator,
  nutrition: PreparationEvidenceSnapshot["nutrition"] | undefined,
  fraction: number,
  mealCount: number,
): void {
  accumulator.mealCount += mealCount;
  if (!nutrition?.totals || !Number.isFinite(fraction) || fraction <= 0) {
    accumulator.status = "incomplete";
    return;
  }

  accumulator.status = combineNutritionStatus(accumulator.status, nutrition.status);
  if (nutrition.status !== "incomplete") accumulator.completeMealCount += mealCount;
  const nutrients = Object.entries(nutrition.totals);
  if (nutrients.some(([, nutrient]) => nutrient.status === "estimated")) accumulator.estimatedMealCount += mealCount;

  for (const [key, nutrient] of nutrients) {
    const current = accumulator.nutrients.get(key) ?? {
      unit: nutrient.unit,
      knownValue: 0,
      status: "exact" as const,
      mealCount: 0,
    };
    current.knownValue += nutrient.knownValue * fraction;
    current.status = combineNutritionStatus(current.status, nutrient.status);
    current.mealCount += mealCount;
    accumulator.nutrients.set(key, current);
  }
}

function summarizeNutrition(accumulator: NutritionAccumulator) {
  return {
    mealCount: accumulator.mealCount,
    completeMealCount: accumulator.completeMealCount,
    estimatedMealCount: accumulator.estimatedMealCount,
    status: accumulator.status,
    nutrients: [...accumulator.nutrients.entries()]
      .map(([key, nutrient]) => {
        const status = nutrient.mealCount === accumulator.mealCount ? nutrient.status : "incomplete" as const;
        return {
          key,
          unit: nutrient.unit,
          knownValue: nutrient.knownValue,
          value: status === "incomplete" ? null : nutrient.knownValue,
          status,
        };
      })
      .sort((left, right) => left.key.localeCompare(right.key)),
  };
}

function availableNutritionAccumulator(): AvailableNutritionAccumulator {
  return {
    lotCount: 0,
    completeLotCount: 0,
    estimatedLotCount: 0,
    status: "exact",
    nutrients: new Map(NUTRIENTS.map((nutrient) => [nutrient.key, {
      unit: nutrient.unit,
      knownValue: 0,
      status: "exact" as const,
    }])),
  };
}

function recordAvailableNutrition(
  accumulator: AvailableNutritionAccumulator,
  nutrition: PreparationEvidenceSnapshot["nutrition"] | undefined,
  fraction = 1,
): void {
  accumulator.lotCount += 1;
  const valid = nutrition?.totals && Number.isFinite(fraction) && fraction > 0;
  const lotStatus = valid ? nutrition.status : "incomplete";
  accumulator.status = combineNutritionStatus(accumulator.status, lotStatus);
  if (lotStatus !== "incomplete") accumulator.completeLotCount += 1;
  if (lotStatus === "estimated" || (valid && Object.values(nutrition.totals).some((nutrient) => nutrient.status === "estimated"))) {
    accumulator.estimatedLotCount += 1;
  }

  for (const nutrientDefinition of NUTRIENTS) {
    const current = accumulator.nutrients.get(nutrientDefinition.key)!;
    const nutrient = valid ? nutrition.totals[nutrientDefinition.key] : undefined;
    if (!nutrient) {
      current.status = "incomplete";
      continue;
    }
    current.knownValue += nutrient.knownValue * fraction;
    current.status = combineNutritionStatus(current.status, nutrient.status);
  }
}

function summarizeAvailableNutrition(accumulator: AvailableNutritionAccumulator) {
  return {
    lotCount: accumulator.lotCount,
    completeLotCount: accumulator.completeLotCount,
    estimatedLotCount: accumulator.estimatedLotCount,
    status: accumulator.status,
    nutrients: [...accumulator.nutrients.entries()].map(([key, nutrient]) => ({
      key,
      unit: nutrient.unit,
      knownValue: nutrient.knownValue,
      value: nutrient.status === "incomplete" ? null : nutrient.knownValue,
      status: nutrient.status,
    })),
  };
}

export async function historyPurchases(db: DatabaseSession, householdId: string) {
  const result = await db.query<{
    id: string;
    receipt_draft_id: string;
    store_name: string;
    purchased_at: string | Date;
    printed_total_minor: number | string;
    line_count: number | string;
  } & Record<string, unknown>>(
    `SELECT p.id, p.receipt_draft_id, p.store_name, p.purchased_at, p.printed_total_minor,
            count(pl.id)::int AS line_count
       FROM purchases p
       JOIN purchase_lines pl ON pl.purchase_id=p.id
      WHERE p.household_id=$1
        AND p.printed_total_minor IS NOT NULL
      GROUP BY p.id
      ORDER BY p.purchased_at DESC, p.created_at DESC, p.id DESC`,
    [householdId],
  );
  return result.rows.map((row) => ({
    id: row.id,
    receiptDraftId: row.receipt_draft_id,
    storeName: row.store_name,
    purchasedAt: iso(row.purchased_at),
    printedTotalMinor: Number(row.printed_total_minor),
    lineCount: Number(row.line_count),
  }));
}

/** A bounded History view. The legacy purchases query stays complete for household snapshots. */
export async function historyPurchasesPage(db: DatabaseSession, householdId: string, beforePurchaseId?: string) {
  const result = await db.query<{
    id: string;
    receipt_draft_id: string;
    store_name: string;
    purchased_at: string | Date;
    printed_total_minor: number | string;
    line_count: number | string;
  } & Record<string, unknown>>(
    `SELECT p.id, p.receipt_draft_id, p.store_name, p.purchased_at, p.printed_total_minor,
            count(pl.id)::int AS line_count
       FROM purchases p
       JOIN purchase_lines pl ON pl.purchase_id=p.id
      WHERE p.household_id=$1
        AND p.printed_total_minor IS NOT NULL
        AND ($2::text IS NULL OR (p.purchased_at, p.created_at, p.id) < (
          SELECT cursor.purchased_at, cursor.created_at, cursor.id FROM purchases cursor
           WHERE cursor.household_id=$1 AND cursor.id=$2 AND cursor.printed_total_minor IS NOT NULL
        ))
      GROUP BY p.id
      ORDER BY p.purchased_at DESC, p.created_at DESC, p.id DESC
      LIMIT 51`,
    [householdId, beforePurchaseId ?? null],
  );
  const rows = result.rows.slice(0, 50);
  return {
    purchases: rows.map((row) => ({
      id: row.id,
      receiptDraftId: row.receipt_draft_id,
      storeName: row.store_name,
      purchasedAt: iso(row.purchased_at),
      printedTotalMinor: Number(row.printed_total_minor),
      lineCount: Number(row.line_count),
    })),
    nextBeforePurchaseId: result.rows.length > 50 ? rows[rows.length - 1]?.id : undefined,
  };
}

/** Read the immutable confirmed lines of one household purchase without modifying its stock evidence. */
export async function historyPurchaseDetail(db: DatabaseSession, householdId: string, purchaseId: string) {
  const result = await db.query<{
    id: string;
    receipt_draft_id: string;
    store_name: string;
    purchased_at: string | Date;
    printed_total_minor: number | string;
    currency: string;
    receipt_kind: string | null;
    parser_provider: string | null;
    parser_version: string | null;
    image_sha256: string | null;
    original_sha256: string | null;
    original_bytes: string | number | null;
    media_content_type: string | null;
    media_size_bytes: string | number | null;
    line_id: string | null;
    source_candidate_id: string | null;
    sequence: number | null;
    raw_text: string | null;
    role: string | null;
    paid_minor: number | null;
    line_currency: string | null;
    product_id: string | null;
    product_name: string | null;
    acquisition_quantity: string | number | null;
    acquisition_unit: string | null;
    package_quantity: string | number | null;
    package_unit: string | null;
    price_basis_json: unknown;
  } & Record<string, unknown>>(
    `SELECT p.id, p.receipt_draft_id, p.store_name, p.purchased_at, p.printed_total_minor,
            p.currency, pl.id AS line_id, pl.source_candidate_id, pl.sequence, pl.raw_text, pl.role, pl.paid_minor,
            pl.currency AS line_currency, pl.product_id, products.display_name AS product_name,
            pl.acquisition_quantity, pl.acquisition_unit, pl.package_quantity, pl.package_unit,
            pl.price_basis_json, s.kind AS receipt_kind, d.parser_provider, d.parser_version,
            original.sha256 AS original_sha256, original.media_size_bytes AS original_bytes,
            s.sha256 AS image_sha256, s.media_content_type, s.media_size_bytes
       FROM purchases p
       LEFT JOIN receipt_drafts d ON d.id=p.receipt_draft_id AND d.household_id=p.household_id
       LEFT JOIN receipt_sources s ON s.id=d.source_id AND s.household_id=p.household_id
       LEFT JOIN receipt_sources original ON original.id='original:' || s.id AND original.household_id=p.household_id
         AND s.kind='image-derivative' AND original.kind='heic-original' AND original.media_content_type='image/heic'
       LEFT JOIN purchase_lines pl ON pl.purchase_id=p.id
       LEFT JOIN products ON products.id=pl.product_id
      WHERE p.household_id=$1 AND p.id=$2 AND p.printed_total_minor IS NOT NULL
      ORDER BY pl.sequence, pl.id`,
    [householdId, purchaseId],
  );
  const first = result.rows[0];
  if (!first) return null;
  const lines = result.rows.filter((row) => row.line_id !== null).map((row) => ({
    id: row.line_id!,
    sourceCandidateId: row.source_candidate_id!,
    sequence: Number(row.sequence),
    rawText: row.raw_text!,
    role: row.role!,
    paidMinor: Number(row.paid_minor),
    currency: row.line_currency!,
    ...(row.product_id !== null ? { productId: row.product_id } : {}),
    ...(row.product_name !== null ? { productName: row.product_name } : {}),
    ...(row.acquisition_quantity !== null ? { acquisitionQuantity: Number(row.acquisition_quantity) } : {}),
    ...(row.acquisition_unit !== null ? { acquisitionUnit: row.acquisition_unit } : {}),
    ...(row.package_quantity !== null ? { packageQuantity: Number(row.package_quantity) } : {}),
    ...(row.package_unit !== null ? { packageUnit: row.package_unit } : {}),
    ...(row.price_basis_json !== null ? { priceBasis: jsonValue(row.price_basis_json) } : {}),
  }));
  // Manual and fixture hashes identify commands or fixtures, never image bytes.
  const image = ["image-derivative", "image-upload", "image"].includes(first.receipt_kind ?? "");
  const sizeBytes = Number(first.media_size_bytes);
  const receiptEvidence = image || first.receipt_kind === "manual-entry" ? {
    method: first.receipt_kind === "manual-entry" ? "manual"
      : first.parser_provider === "manual-entry" ? "manual-recovery"
      : first.parser_provider === "android-mlkit-latin" ? "android" : "image",
    ...(first.original_sha256 && /^[a-f0-9]{64}$/.test(first.original_sha256) && Number(first.original_bytes) > 0
      ? { original: { sha256: first.original_sha256, sizeBytes: Number(first.original_bytes), contentType: "image/heic" } }
      : {}),
    parserProvider: first.parser_provider,
    parserVersion: first.parser_version,
    ...(image && first.image_sha256 && /^[a-f0-9]{64}$/.test(first.image_sha256)
      && Number.isSafeInteger(sizeBytes) && sizeBytes > 0
      && (first.media_content_type === "image/jpeg" || first.media_content_type === "image/png")
      ? { upload: { sha256: first.image_sha256, contentType: first.media_content_type, sizeBytes } } : {}),
  } : undefined;
  return {
    ...(receiptEvidence ? { receiptEvidence } : {}),
    purchase: {
      id: first.id,
      receiptDraftId: first.receipt_draft_id,
      storeName: first.store_name,
      purchasedAt: iso(first.purchased_at),
      printedTotalMinor: Number(first.printed_total_minor),
      currency: first.currency,
      lineCount: lines.length,
    },
    lines,
  };
}

function movementEvidence(metadata: unknown): {
  reason?: string; approximate?: boolean; fromLocation?: string | null; toLocation?: string | null;
} {
  let parsed = metadata;
  if (typeof parsed === "string") {
    try { parsed = JSON.parse(parsed) as unknown; } catch { return {}; }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const record = parsed as Record<string, unknown>;
  return {
    ...(["cooking", "direct_use", "spoilage", "waste", "other", "prepared_dish_meal"].includes(String(record.reason))
      ? { reason: record.reason as string } : {}),
    ...(typeof record.approximate === "boolean" ? { approximate: record.approximate } : {}),
    ...((record.fromLocation === null || typeof record.fromLocation === "string")
      && (record.toLocation === null || typeof record.toLocation === "string")
      ? { fromLocation: record.fromLocation, toLocation: record.toLocation } : {}),
  };
}

type HistoryMovementRow = {
  id: string;
  kind: string;
  operation_id: string;
  lot_id: string;
  product_id: string;
  display_name: string;
  quantity: number | string;
  normalized_unit: "piece" | "g" | "ml";
  occurred_at: string | Date;
  reverses_movement_id: string | null;
  is_reversed?: boolean;
  linked_preparation_id: string | null;
  metadata: unknown;
} & Record<string, unknown>;

async function householdMovementRows(db: DatabaseSession, householdId: string, beforeMovementId?: string) {
  const paging = beforeMovementId !== undefined;
  const result = await db.query<HistoryMovementRow>(
    `SELECT m.id, m.kind, coalesce(oi.client_operation_id, m.operation_id) AS operation_id,
            m.lot_id, l.product_id, p.display_name,
            m.quantity, m.normalized_unit, m.occurred_at, m.reverses_movement_id, m.metadata,
            EXISTS (SELECT 1 FROM stock_movements reversal
                     WHERE reversal.household_id=m.household_id
                       AND reversal.reverses_movement_id=m.id) AS is_reversed,
            preparation.id AS linked_preparation_id
       FROM stock_movements m
       JOIN stock_lots l ON l.id=m.lot_id
       JOIN products p ON p.id=l.product_id
       JOIN operation_intents oi ON oi.id=m.operation_id
       LEFT JOIN recipe_preparation_inputs linked ON linked.movement_id=m.id
       LEFT JOIN recipe_preparations preparation ON preparation.id=linked.preparation_id
         AND preparation.household_id=m.household_id
      WHERE m.household_id=$1
        ${paging ? `AND (m.occurred_at, m.id) < (
          SELECT cursor.occurred_at, cursor.id FROM stock_movements cursor
           WHERE cursor.household_id=$1 AND cursor.id=$2
        )` : ""}
      ORDER BY m.occurred_at DESC, m.id DESC
      LIMIT ${paging ? 51 : 100}`,
    paging ? [householdId, beforeMovementId] : [householdId],
  );
  return result.rows;
}

function movementHistoryEntry(row: HistoryMovementRow) {
  return {
    id: row.id,
    kind: row.kind,
    operationId: row.operation_id,
    lotId: row.lot_id,
    productId: row.product_id,
    displayName: row.display_name,
    quantity: Number(row.quantity),
    unit: row.normalized_unit,
    occurredAt: iso(row.occurred_at),
    reversesMovementId: row.reverses_movement_id ?? undefined,
    ...(row.is_reversed ? { isReversed: true } : {}),
    ...(row.linked_preparation_id ? { linkedPreparationId: row.linked_preparation_id } : {}),
    ...movementEvidence(row.metadata),
  };
}

export async function historyMovements(db: DatabaseSession, householdId: string) {
  return (await householdMovementRows(db, householdId)).map(movementHistoryEntry);
}

/** Page older movements after the last item in the 100-item household snapshot. */
export async function historyMovementsPage(db: DatabaseSession, householdId: string, beforeMovementId: string) {
  const rows = await householdMovementRows(db, householdId, beforeMovementId);
  const hasMore = rows.length > 50;
  const page = rows.slice(0, 50);
  return {
    movements: page.map(movementHistoryEntry),
    nextBeforeMovementId: hasMore ? page[page.length - 1]?.id : undefined,
  };
}

/** Page a single lot's immutable movement ledger using its last movement as a cursor. */
export async function historyLotMovements(
  db: DatabaseSession,
  householdId: string,
  lotId: string,
  beforeMovementId?: string,
) {
  const result = await db.query<{
    id: string;
    kind: string;
    operation_id: string;
    lot_id: string;
    product_id: string;
    display_name: string;
    quantity: number | string;
    normalized_unit: "piece" | "g" | "ml";
    occurred_at: string | Date;
    reverses_movement_id: string | null;
    linked_preparation_id: string | null;
    metadata: unknown;
  } & Record<string, unknown>>(
    `SELECT m.id, m.kind, coalesce(oi.client_operation_id, m.operation_id) AS operation_id,
            m.lot_id, l.product_id, p.display_name,
            m.quantity, m.normalized_unit, m.occurred_at, m.reverses_movement_id, m.metadata,
            preparation.id AS linked_preparation_id
       FROM stock_movements m
       JOIN stock_lots l ON l.id=m.lot_id
       JOIN products p ON p.id=l.product_id
       JOIN operation_intents oi ON oi.id=m.operation_id
       LEFT JOIN recipe_preparation_inputs linked ON linked.movement_id=m.id
       LEFT JOIN recipe_preparations preparation ON preparation.id=linked.preparation_id
         AND preparation.household_id=m.household_id
      WHERE m.household_id=$1 AND m.lot_id=$2
        AND ($3::text IS NULL OR (m.occurred_at, m.id) < (
          SELECT cursor.occurred_at, cursor.id FROM stock_movements cursor
           WHERE cursor.household_id=$1 AND cursor.lot_id=$2 AND cursor.id=$3
        ))
      ORDER BY m.occurred_at DESC, m.id DESC
      LIMIT 51`,
    [householdId, lotId, beforeMovementId ?? null],
  );
  const hasMore = result.rows.length > 50;
  const rows = result.rows.slice(0, 50);
  return {
    movements: rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      operationId: row.operation_id,
      lotId: row.lot_id,
      productId: row.product_id,
      displayName: row.display_name,
      quantity: Number(row.quantity),
      unit: row.normalized_unit,
      occurredAt: iso(row.occurred_at),
      reversesMovementId: row.reverses_movement_id ?? undefined,
      ...(row.linked_preparation_id ? { linkedPreparationId: row.linked_preparation_id } : {}),
      ...movementEvidence(row.metadata),
    })),
    nextBeforeMovementId: hasMore ? rows[rows.length - 1]?.id : undefined,
  };
}

export async function householdStatistics(db: DatabaseSession, householdId: string) {
  const spendingResult = await db.query<{
    purchase_count: number | string;
    confirmed_line_count: number | string;
    receipt_total_minor: number | string;
    confirmed_line_total_minor: number | string;
  } & Record<string, unknown>>(
    `SELECT count(p.id)::int AS purchase_count,
            coalesce(sum(line_totals.line_count), 0)::int AS confirmed_line_count,
            coalesce(sum(p.printed_total_minor), 0)::bigint AS receipt_total_minor,
            coalesce(sum(line_totals.paid_minor), 0)::bigint AS confirmed_line_total_minor
       FROM purchases p
       LEFT JOIN (
         SELECT purchase_id, count(*)::int AS line_count, sum(paid_minor)::bigint AS paid_minor
           FROM purchase_lines
          GROUP BY purchase_id
       ) line_totals ON line_totals.purchase_id=p.id
      WHERE p.household_id=$1
        AND p.printed_total_minor IS NOT NULL`,
    [householdId],
  );
  const spending = spendingResult.rows[0];
  const receiptTotalMinor = Number(spending?.receipt_total_minor ?? 0);
  const confirmedLineTotalMinor = Number(spending?.confirmed_line_total_minor ?? 0);

  // Calendar months use UTC because households do not yet have a stored time zone.
  // Keep the buckets and the purchase bounds in UTC regardless of the database session zone.
  const monthlySpendingResult = await db.query<{
    month: string;
    purchase_count: number | string;
    confirmed_line_count: number | string;
    receipt_total_minor: number | string;
    confirmed_line_total_minor: number | string;
  } & Record<string, unknown>>(
    `SELECT to_char(months.month_start, 'YYYY-MM') AS month,
            count(p.id)::int AS purchase_count,
            coalesce(sum(lines.line_count), 0)::int AS confirmed_line_count,
            coalesce(sum(p.printed_total_minor), 0)::bigint AS receipt_total_minor,
            coalesce(sum(lines.paid_minor), 0)::bigint AS confirmed_line_total_minor
       FROM generate_series(
         date_trunc('month', now() AT TIME ZONE 'UTC') - interval '5 months',
         date_trunc('month', now() AT TIME ZONE 'UTC'),
         interval '1 month'
       ) AS months(month_start)
       LEFT JOIN purchases p
         ON p.household_id=$1
        AND p.printed_total_minor IS NOT NULL
        AND p.purchased_at >= months.month_start AT TIME ZONE 'UTC'
        AND p.purchased_at < (months.month_start + interval '1 month') AT TIME ZONE 'UTC'
       LEFT JOIN LATERAL (
         SELECT count(*)::int AS line_count,
                coalesce(sum(paid_minor), 0)::bigint AS paid_minor
           FROM purchase_lines
          WHERE purchase_id=p.id
       ) lines ON TRUE
      GROUP BY months.month_start
      ORDER BY months.month_start`,
    [householdId],
  );

  // Keep the five highest receipt-spending store labels and aggregate the rest.
  // Labels are evidence from the receipt, so spelling variants remain distinct.
  const storeSpendingResult = await db.query<{
    store_name: string | null;
    is_other: boolean;
    purchase_count: number | string;
    confirmed_line_count: number | string;
    receipt_total_minor: number | string;
    confirmed_line_total_minor: number | string;
  } & Record<string, unknown>>(
    `WITH store_totals AS (
       SELECT nullif(btrim(p.store_name), '') AS store_name,
              count(*)::int AS purchase_count,
              coalesce(sum(p.printed_total_minor), 0)::bigint AS receipt_total_minor,
              coalesce(sum(lines.line_count), 0)::int AS confirmed_line_count,
              coalesce(sum(lines.paid_minor), 0)::bigint AS confirmed_line_total_minor
         FROM purchases p
         LEFT JOIN LATERAL (
           SELECT count(*)::int AS line_count,
                  coalesce(sum(paid_minor), 0)::bigint AS paid_minor
             FROM purchase_lines
            WHERE purchase_id=p.id
         ) lines ON TRUE
        WHERE p.household_id=$1
          AND p.printed_total_minor IS NOT NULL
          AND p.purchased_at >= (date_trunc('month', now() AT TIME ZONE 'UTC') - interval '5 months') AT TIME ZONE 'UTC'
          AND p.purchased_at < (date_trunc('month', now() AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC'
        GROUP BY nullif(btrim(p.store_name), '')
     ), ranked AS (
       SELECT store_totals.*,
              row_number() OVER (ORDER BY receipt_total_minor DESC, store_name ASC NULLS LAST) AS store_rank
         FROM store_totals
     )
     SELECT CASE WHEN store_rank <= 5 THEN store_name ELSE NULL END AS store_name,
            (store_rank > 5) AS is_other,
            sum(purchase_count)::int AS purchase_count,
            sum(confirmed_line_count)::int AS confirmed_line_count,
            sum(receipt_total_minor)::bigint AS receipt_total_minor,
            sum(confirmed_line_total_minor)::bigint AS confirmed_line_total_minor
       FROM ranked
      GROUP BY CASE WHEN store_rank <= 5 THEN store_name ELSE NULL END, (store_rank > 5)
      ORDER BY is_other, receipt_total_minor DESC, store_name ASC NULLS LAST`,
    [householdId],
  );

  // Attribute confirmed-line spending only to the product identity saved on the
  // purchased line. Keep unmapped lines visible without guessing an identity.
  const productSpendingResult = await db.query<{
    product_id: string | null;
    display_name: string | null;
    is_other: boolean;
    purchase_count: number | string;
    line_count: number | string;
    paid_total_minor: number | string;
  } & Record<string, unknown>>(
    `WITH eligible_lines AS (
       SELECT p.id AS purchase_id, pl.product_id, pl.paid_minor
         FROM purchases p
         JOIN purchase_lines pl ON pl.purchase_id=p.id
        WHERE p.household_id=$1
          AND p.printed_total_minor IS NOT NULL
          AND p.purchased_at >= (date_trunc('month', now() AT TIME ZONE 'UTC') - interval '5 months') AT TIME ZONE 'UTC'
          AND p.purchased_at < (date_trunc('month', now() AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC'
     ), product_ranks AS (
       SELECT product_id,
              row_number() OVER (ORDER BY sum(paid_minor) DESC, product_id) AS product_rank
         FROM eligible_lines
        WHERE product_id IS NOT NULL
        GROUP BY product_id
     ), grouped_lines AS (
       SELECT lines.purchase_id, lines.paid_minor,
              CASE WHEN ranks.product_rank <= 5 THEN lines.product_id ELSE NULL END AS product_id,
              coalesce(ranks.product_rank > 5, false) AS is_other
         FROM eligible_lines lines
         LEFT JOIN product_ranks ranks ON ranks.product_id=lines.product_id
     )
     SELECT grouped.product_id, grouped.is_other, max(products.display_name) AS display_name,
            count(DISTINCT grouped.purchase_id)::int AS purchase_count,
            count(*)::int AS line_count,
            coalesce(sum(grouped.paid_minor), 0)::bigint AS paid_total_minor
       FROM grouped_lines grouped
       LEFT JOIN products ON products.id=grouped.product_id
      GROUP BY grouped.product_id, grouped.is_other
      ORDER BY grouped.is_other, (grouped.product_id IS NULL), paid_total_minor DESC, display_name ASC`,
    [householdId],
  );

  const movementResult = await db.query<{
    kind: "consume" | "discard";
    normalized_unit: "piece" | "g" | "ml";
    quantity: number | string;
    movement_count: number | string;
  } & Record<string, unknown>>(
    `SELECT movement.kind, movement.normalized_unit,
            sum(movement.quantity) AS quantity,
            count(*)::int AS movement_count
       FROM stock_movements movement
      WHERE movement.household_id=$1
        AND movement.kind IN ('consume', 'discard')
        AND NOT EXISTS (
          SELECT 1
            FROM stock_movements reversal
           WHERE reversal.household_id=movement.household_id
             AND reversal.reverses_movement_id=movement.id
        )
      GROUP BY movement.kind, movement.normalized_unit
      ORDER BY movement.kind, movement.normalized_unit`,
    [householdId],
  );

  const movementTotals = (kind: "consume" | "discard") => movementResult.rows
    .filter((row) => row.kind === kind)
    .map((row) => ({
      unit: row.normalized_unit,
      quantity: Number(row.quantity),
      movementCount: Number(row.movement_count),
    }));

  const wasteReasonResult = await db.query<{
    reason: "spoilage" | "waste" | "other" | "unspecified";
    normalized_unit: "piece" | "g" | "ml";
    quantity: number | string;
    movement_count: number | string;
  }>(
    `SELECT CASE
              WHEN movement.metadata->>'reason' IN ('spoilage', 'waste', 'other')
                THEN movement.metadata->>'reason'
              ELSE 'unspecified'
            END AS reason,
            movement.normalized_unit,
            sum(movement.quantity) AS quantity,
            count(*)::int AS movement_count
       FROM stock_movements movement
      WHERE movement.household_id=$1
        AND movement.kind='discard'
        AND NOT EXISTS (
          SELECT 1
            FROM stock_movements reversal
           WHERE reversal.household_id=movement.household_id
             AND reversal.reverses_movement_id=movement.id
        )
      GROUP BY reason, movement.normalized_unit
      ORDER BY reason, movement.normalized_unit`,
    [householdId],
  );

  const pantryResult = await db.query<{
    lot_id: string;
    product_id: string;
    remaining_quantity: number | string;
    normalized_unit: "piece" | "g" | "ml";
    output_quantity: number | string | null;
    nutrition_json: PreparationEvidenceSnapshot["nutrition"] | string | null;
  } & Record<string, unknown>>(
    `SELECT lot.id AS lot_id, lot.product_id, lot.remaining_quantity, lot.normalized_unit,
            preparation.output_quantity, evidence.nutrition_json
       FROM stock_lots lot
       LEFT JOIN recipe_preparations preparation
         ON preparation.household_id=lot.household_id
        AND preparation.output_lot_id=lot.id
       LEFT JOIN recipe_preparation_evidence evidence
         ON evidence.preparation_id=preparation.id
      WHERE lot.household_id=$1
        AND lot.remaining_quantity > 0
      ORDER BY lot.id`,
    [householdId],
  );
  const nutrimentFields = await loadNutrition(
    db,
    householdId,
    pantryResult.rows.map((row) => row.product_id),
  );
  const conversionResult = await db.query<{
    product_id: string;
    id: string;
    from_unit: QuantityConversionEdge["fromUnit"];
    to_unit: QuantityConversionEdge["toUnit"];
    factor: number | string | null;
    status: QuantityConversionEdge["status"];
    provenance_kind: string;
    provenance_reference: string | null;
    provenance_note: string | null;
  } & Record<string, unknown>>(
    `SELECT product_id, id, from_unit, to_unit, factor, status,
            provenance_kind, provenance_reference, provenance_note
       FROM product_conversion_edges
      WHERE household_id=$1
      ORDER BY product_id, id`,
    [householdId],
  );
  const conversionEdges = new Map<string, QuantityConversionEdge[]>();
  for (const row of conversionResult.rows) {
    const edges = conversionEdges.get(row.product_id) ?? [];
    edges.push({
      id: row.id,
      fromUnit: row.from_unit,
      toUnit: row.to_unit,
      factor: row.factor === null ? undefined : Number(row.factor),
      status: row.status,
      provenance: {
        kind: row.provenance_kind,
        ...(row.provenance_reference ? { reference: row.provenance_reference } : {}),
        ...(row.provenance_note ? { note: row.provenance_note } : {}),
      },
    });
    conversionEdges.set(row.product_id, edges);
  }
  const availableNutrition = availableNutritionAccumulator();
  for (const row of pantryResult.rows) {
    const remaining = Number(row.remaining_quantity);
    if (row.output_quantity !== null) {
      const nutrition = jsonValue<PreparationEvidenceSnapshot["nutrition"]>(row.nutrition_json);
      recordAvailableNutrition(availableNutrition, nutrition, remaining / Number(row.output_quantity));
      continue;
    }

    const { nutrients } = nutritionContribution(nutrimentFields.get(row.product_id),
      { value: remaining, unit: row.normalized_unit }, conversionEdges.get(row.product_id) ?? []);
    const totals = Object.fromEntries(nutrients.map(({ key, value, status, unit }) =>
      [key, { value, knownValue: value ?? 0, unit, status }],
    )) as PreparationEvidenceSnapshot["nutrition"]["totals"];
    const status = NUTRIENTS.reduce<NutritionStatus>(
      (current, nutrient) => combineNutritionStatus(current, totals[nutrient.key].status),
      "exact",
    );
    recordAvailableNutrition(availableNutrition, {
      status,
      basis: { quantity: remaining, unit: row.normalized_unit },
      totals,
      inputs: [],
    });
  }

  const mealResult = await db.query<{
    member_id: string;
    unit: "piece" | "g" | "ml";
    quantity: number | string;
    meal_count: number | string;
    output_quantity: number | string;
    cost_json: PreparationEvidenceSnapshot["cost"] | string | null;
    nutrition_json: PreparationEvidenceSnapshot["nutrition"] | string | null;
  } & Record<string, unknown>>(
    `SELECT meal.member_id, meal.unit, sum(meal.quantity) AS quantity, count(*)::int AS meal_count,
            preparation.output_quantity, evidence.cost_json, evidence.nutrition_json
       FROM recipe_meals meal
       JOIN recipe_preparations preparation
         ON preparation.id=meal.preparation_id
        AND preparation.household_id=meal.household_id
       LEFT JOIN recipe_preparation_evidence evidence
         ON evidence.preparation_id=meal.preparation_id
      WHERE meal.household_id=$1
        AND meal.reversal_movement_id IS NULL
      GROUP BY meal.member_id, meal.unit, meal.preparation_id, preparation.output_quantity, evidence.cost_json, evidence.nutrition_json
      ORDER BY meal.member_id, meal.preparation_id, meal.unit`,
    [householdId],
  );
  const householdMeals = new Map<"piece" | "g" | "ml", { quantity: number; mealCount: number }>();
  const memberMeals = new Map<string, Array<{ unit: "piece" | "g" | "ml"; quantity: number; mealCount: number }>>();
  const householdMealCost = mealCostAccumulator();
  const memberMealCost = new Map<string, MealCostAccumulator>();
  const householdNutrition = nutritionAccumulator();
  const memberNutrition = new Map<string, NutritionAccumulator>();
  for (const row of mealResult.rows) {
    const quantity = Number(row.quantity);
    const mealCount = Number(row.meal_count);
    const household = householdMeals.get(row.unit) ?? { quantity: 0, mealCount: 0 };
    household.quantity += quantity;
    household.mealCount += mealCount;
    householdMeals.set(row.unit, household);
    const member = memberMeals.get(row.member_id) ?? [];
    const memberQuantity = member.find((item) => item.unit === row.unit);
    if (memberQuantity) {
      memberQuantity.quantity += quantity;
      memberQuantity.mealCount += mealCount;
    } else {
      member.push({ unit: row.unit, quantity, mealCount });
    }
    memberMeals.set(row.member_id, member);

    const cost = jsonValue<PreparationEvidenceSnapshot["cost"]>(row.cost_json);
    const nutrition = jsonValue<PreparationEvidenceSnapshot["nutrition"]>(row.nutrition_json);
    const fraction = quantity / Number(row.output_quantity);
    recordMealCost(householdMealCost, cost, fraction, mealCount);
    const personalMealCost = memberMealCost.get(row.member_id) ?? mealCostAccumulator();
    recordMealCost(personalMealCost, cost, fraction, mealCount);
    memberMealCost.set(row.member_id, personalMealCost);
    recordMealNutrition(householdNutrition, nutrition, fraction, mealCount);
    const personalNutrition = memberNutrition.get(row.member_id) ?? nutritionAccumulator();
    recordMealNutrition(personalNutrition, nutrition, fraction, mealCount);
    memberNutrition.set(row.member_id, personalNutrition);
  }

  return {
    spending: {
      currency: "EUR" as const,
      purchaseCount: Number(spending?.purchase_count ?? 0),
      confirmedLineCount: Number(spending?.confirmed_line_count ?? 0),
      receiptTotalMinor,
      confirmedLineTotalMinor,
      receiptLineDifferenceMinor: receiptTotalMinor - confirmedLineTotalMinor,
      monthly: monthlySpendingResult.rows.map((row) => {
        const monthReceiptMinor = Number(row.receipt_total_minor);
        const monthLineMinor = Number(row.confirmed_line_total_minor);
        return {
          month: row.month,
          purchaseCount: Number(row.purchase_count),
          confirmedLineCount: Number(row.confirmed_line_count),
          receiptTotalMinor: monthReceiptMinor,
          confirmedLineTotalMinor: monthLineMinor,
          receiptLineDifferenceMinor: monthReceiptMinor - monthLineMinor,
        };
      }),
      stores: storeSpendingResult.rows.map((row) => {
        const storeReceiptMinor = Number(row.receipt_total_minor);
        const storeLineMinor = Number(row.confirmed_line_total_minor);
        return {
          storeName: row.store_name,
          isOther: row.is_other,
          purchaseCount: Number(row.purchase_count),
          confirmedLineCount: Number(row.confirmed_line_count),
          receiptTotalMinor: storeReceiptMinor,
          confirmedLineTotalMinor: storeLineMinor,
          receiptLineDifferenceMinor: storeReceiptMinor - storeLineMinor,
        };
      }),
      products: productSpendingResult.rows.map((row) => ({
        productId: row.product_id,
        displayName: row.display_name,
        isOther: row.is_other,
        purchaseCount: Number(row.purchase_count),
        lineCount: Number(row.line_count),
        paidTotalMinor: Number(row.paid_total_minor),
      })),
    },
    foodUse: movementTotals("consume"),
    waste: movementTotals("discard"),
    wasteByReason: wasteReasonResult.rows.map((row) => ({
      reason: row.reason,
      unit: row.normalized_unit,
      quantity: Number(row.quantity),
      movementCount: Number(row.movement_count),
    })),
    availableNutrition: summarizeAvailableNutrition(availableNutrition),
    meals: {
      household: [...householdMeals.entries()]
        .map(([unit, total]) => ({ unit, ...total }))
        .sort((left, right) => left.unit.localeCompare(right.unit)),
      members: [...memberMeals.entries()].map(([memberId, quantities]) => ({
        memberId,
        quantities: quantities.sort((left, right) => left.unit.localeCompare(right.unit)),
      })),
    },
    mealCost: {
      household: summarizeMealCost(householdMealCost),
      members: [...memberMealCost.entries()].map(([memberId, cost]) => ({
        memberId,
        ...summarizeMealCost(cost),
      })),
    },
    nutrition: {
      household: summarizeNutrition(householdNutrition),
      members: [...memberNutrition.entries()].map(([memberId, nutrition]) => ({
        memberId,
        ...summarizeNutrition(nutrition),
      })),
    },
  };
}

/** Price observations are immutable, so the final observation ID is a stable page cursor. */
export async function historyPricesPage(db: DatabaseSession, householdId: string, beforePriceId?: string) {
  const result = await db.query<{
    id: string;
    purchase_line_id: string;
    purchase_id: string;
    product_id: string;
    display_name: string;
    raw_text: string;
    store_name: string;
    observed_at: string | Date;
    paid_minor: number | string;
    currency: "EUR";
    basis_json: PriceBasis | string;
  } & Record<string, unknown>>(
    `SELECT po.id, po.purchase_line_id, pl.purchase_id, po.product_id, p.display_name, pl.raw_text,
            po.store_name, po.observed_at, po.paid_minor, po.currency, po.basis_json
       FROM price_observations po
       JOIN products p ON p.id=po.product_id
       JOIN purchase_lines pl ON pl.id=po.purchase_line_id
      WHERE po.household_id=$1
        AND ($2::text IS NULL OR (po.observed_at, po.id) < (
          SELECT cursor.observed_at, cursor.id FROM price_observations cursor
           WHERE cursor.household_id=$1 AND cursor.id=$2
        ))
      ORDER BY po.observed_at DESC, po.id DESC
      LIMIT 201`,
    [householdId, beforePriceId ?? null],
  );
  const rows = result.rows.slice(0, 200);
  return {
    prices: rows.map((row) => ({
      id: row.id,
      purchaseLineId: row.purchase_line_id,
      purchaseId: row.purchase_id,
      productId: row.product_id,
      displayName: row.display_name,
      rawText: row.raw_text,
      storeName: row.store_name,
      observedAt: iso(row.observed_at),
      paidMinor: Number(row.paid_minor),
      currency: row.currency,
      basis: jsonValue<PriceBasis>(row.basis_json)!,
    })),
    nextBeforePriceId: result.rows.length > 200 ? rows[rows.length - 1]?.id : undefined,
  };
}

/** The original latest-200 read contract also feeds cached household snapshots. */
export async function historyPrices(db: DatabaseSession, householdId: string) {
  return (await historyPricesPage(db, householdId)).prices;
}
