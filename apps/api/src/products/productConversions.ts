import {
  validateConversionEdge,
  type QuantityConversionEdge,
  type Unit,
} from "@groceries/domain";
import type { DatabaseSession } from "../db/client.js";

export interface ProductUnitPreferences {
  preferredUseUnit: Unit | null;
  preferredShoppingUnit: Unit | null;
}

export interface ProductConversionSettings {
  edges: QuantityConversionEdge[];
  preferences: ProductUnitPreferences;
}

interface EdgeRow extends Record<string, unknown> {
  id: string;
  from_unit: Unit;
  to_unit: Unit;
  factor: number | string | null;
  status: QuantityConversionEdge["status"];
  provenance_kind: string;
  provenance_reference: string | null;
  provenance_note: string | null;
}

export async function loadProductConversionSettings(
  db: DatabaseSession,
  householdId: string,
  productId: string,
): Promise<ProductConversionSettings> {
  const settings = await loadProductConversionsById(db, householdId, [productId]);
  return settings.get(productId)!;
}

export async function loadProductConversionsById(
  db: DatabaseSession,
  householdId: string,
  productIds: readonly string[],
): Promise<Map<string, ProductConversionSettings>> {
  const settings = new Map<string, ProductConversionSettings>();
  for (const id of productIds) {
    settings.set(id, { edges: [], preferences: { preferredUseUnit: null, preferredShoppingUnit: null } });
  }
  if (!settings.size) return settings;
  const params = [householdId, [...settings.keys()]];
  const edges = await db.query<EdgeRow & { product_id: string }>(
    `SELECT product_id, id, from_unit, to_unit, factor, status,
            provenance_kind, provenance_reference, provenance_note
       FROM product_conversion_edges
      WHERE household_id=$1 AND product_id=ANY($2::text[])
      ORDER BY product_id, id`,
    params,
  );
  for (const row of edges.rows) {
    settings.get(row.product_id)!.edges.push({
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
  }
  const preferences = await db.query<{
    product_id: string;
    preferred_use_unit: Unit | null;
    preferred_shopping_unit: Unit | null;
  }>(
    `SELECT product_id, preferred_use_unit, preferred_shopping_unit
       FROM product_unit_preferences
      WHERE household_id=$1 AND product_id=ANY($2::text[])`,
    params,
  );
  for (const row of preferences.rows) {
    settings.get(row.product_id)!.preferences = {
      preferredUseUnit: row.preferred_use_unit,
      preferredShoppingUnit: row.preferred_shopping_unit,
    };
  }
  return settings;
}

export async function upsertProductConversionEdge(
  db: DatabaseSession,
  householdId: string,
  productId: string,
  edge: QuantityConversionEdge,
): Promise<void> {
  validateConversionEdge(edge);
  await db.query(
    `INSERT INTO product_conversion_edges(
       household_id, product_id, id, from_unit, to_unit, factor, status,
       provenance_kind, provenance_reference, provenance_note
     ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT(household_id, product_id, id)
     DO UPDATE SET
       from_unit=EXCLUDED.from_unit,
       to_unit=EXCLUDED.to_unit,
       factor=EXCLUDED.factor,
       status=EXCLUDED.status,
       provenance_kind=EXCLUDED.provenance_kind,
       provenance_reference=EXCLUDED.provenance_reference,
       provenance_note=EXCLUDED.provenance_note,
       updated_at=now()`,
    [
      householdId,
      productId,
      edge.id,
      edge.fromUnit,
      edge.toUnit,
      edge.factor ?? null,
      edge.status,
      edge.provenance.kind,
      edge.provenance.reference ?? null,
      edge.provenance.note ?? null,
    ],
  );
}

export async function deleteProductConversionEdge(
  db: DatabaseSession,
  householdId: string,
  productId: string,
  edgeId: string,
): Promise<boolean> {
  const result = await db.query<{ id: string } & Record<string, unknown>>(
    `DELETE FROM product_conversion_edges
      WHERE household_id=$1 AND product_id=$2 AND id=$3
      RETURNING id`,
    [householdId, productId, edgeId],
  );
  return result.rows.length > 0;
}

export async function saveProductUnitPreferences(
  db: DatabaseSession,
  householdId: string,
  productId: string,
  preferences: ProductUnitPreferences,
): Promise<void> {
  await db.query(
    `INSERT INTO product_unit_preferences(
       household_id, product_id, preferred_use_unit, preferred_shopping_unit
     ) VALUES($1,$2,$3,$4)
     ON CONFLICT(household_id, product_id)
     DO UPDATE SET
       preferred_use_unit=EXCLUDED.preferred_use_unit,
       preferred_shopping_unit=EXCLUDED.preferred_shopping_unit,
       updated_at=now()`,
    [householdId, productId, preferences.preferredUseUnit, preferences.preferredShoppingUnit],
  );
}
