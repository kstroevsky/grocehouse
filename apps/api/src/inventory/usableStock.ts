import { normalizeQuantity } from "@groceries/domain";
import type { DatabaseSession } from "../db/client.js";

export interface UsableStockLot {
  lotId: string;
  productId: string;
  remaining: ReturnType<typeof normalizeQuantity>;
}

export async function loadUsableStockLots(
  db: DatabaseSession,
  householdId: string,
  productIds: readonly string[],
): Promise<UsableStockLot[]> {
  if (productIds.length === 0) return [];
  const placeholders = productIds.map((_, index) => `$${index + 2}`).join(",");
  const result = await db.query<{
    lot_id: string;
    product_id: string;
    remaining_quantity: number | string;
    normalized_unit: "piece" | "g" | "ml";
    freshness_assessment: string | null;
  } & Record<string, unknown>>(
    `SELECT l.id AS lot_id,
            l.product_id,
            l.remaining_quantity,
            l.normalized_unit,
            (SELECT e.metadata->>'assessment'
               FROM stock_lot_events e
              WHERE e.household_id=l.household_id
                AND e.lot_id=l.id
                AND e.kind='freshness_assessment'
              ORDER BY e.occurred_at DESC, e.id DESC
              LIMIT 1) AS freshness_assessment
       FROM stock_lots l
      WHERE l.household_id=$1
        AND l.remaining_quantity > 0
        AND l.product_id IN (${placeholders})
      ORDER BY l.created_at, l.id`,
    [householdId, ...productIds],
  );

  return result.rows
    .filter((row) => row.freshness_assessment !== "spoiled")
    .map((row) => ({
      lotId: row.lot_id,
      productId: row.product_id,
      remaining: normalizeQuantity({ value: Number(row.remaining_quantity), unit: row.normalized_unit }),
    }));
}
