import type { PriceBasis } from "@groceries/domain";
import type { DatabaseSession } from "../db/client.js";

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
      GROUP BY p.id
      ORDER BY p.purchased_at DESC, p.created_at DESC`,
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

export async function historyMovements(db: DatabaseSession, householdId: string) {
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
  } & Record<string, unknown>>(
    `SELECT m.id, m.kind, coalesce(oi.client_operation_id, m.operation_id) AS operation_id,
            m.lot_id, l.product_id, p.display_name,
            m.quantity, m.normalized_unit, m.occurred_at, m.reverses_movement_id
       FROM stock_movements m
       JOIN stock_lots l ON l.id=m.lot_id
       JOIN products p ON p.id=l.product_id
       JOIN operation_intents oi ON oi.id=m.operation_id
      WHERE m.household_id=$1
      ORDER BY m.occurred_at DESC, m.id DESC
      LIMIT 100`,
    [householdId],
  );
  return result.rows.map((row) => ({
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
  }));
}

export async function historyPrices(db: DatabaseSession, householdId: string) {
  const result = await db.query<{
    id: string;
    purchase_line_id: string;
    product_id: string;
    display_name: string;
    raw_text: string;
    store_name: string;
    observed_at: string | Date;
    paid_minor: number | string;
    currency: "EUR";
    basis_json: PriceBasis | string;
  } & Record<string, unknown>>(
    `SELECT po.id, po.purchase_line_id, po.product_id, p.display_name, pl.raw_text,
            po.store_name, po.observed_at, po.paid_minor, po.currency, po.basis_json
       FROM price_observations po
       JOIN products p ON p.id=po.product_id
       JOIN purchase_lines pl ON pl.id=po.purchase_line_id
      WHERE po.household_id=$1
      ORDER BY po.observed_at DESC, po.id DESC
      LIMIT 200`,
    [householdId],
  );
  return result.rows.map((row) => ({
    id: row.id,
    purchaseLineId: row.purchase_line_id,
    productId: row.product_id,
    displayName: row.display_name,
    rawText: row.raw_text,
    storeName: row.store_name,
    observedAt: iso(row.observed_at),
    paidMinor: Number(row.paid_minor),
    currency: row.currency,
    basis: jsonValue<PriceBasis>(row.basis_json)!,
  }));
}
