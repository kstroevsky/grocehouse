import type { DatabaseSession } from "../db/client.js";

export interface EffectiveEnrichmentFieldRow extends Record<string, unknown> {
  id: string;
  product_id: string;
  value_json: unknown;
  provider: string;
  provider_record_id: string | null;
  fetched_at: string | Date;
  confidence: number | string | null;
  user_override: boolean;
}

// Both product queries bind the household as $2. Older V1 restores lost
// household_id but kept the owner in manual provider record IDs.
export const visibleProductEvidenceSql = `f.provider <> 'keenable' AND (
  f.household_id=$2 OR (f.household_id IS NULL
    AND f.provider NOT IN ('stocktake_label', 'usda_fooddata_central')
    AND (f.provider <> 'manual' OR f.provider_record_id IN ($2, 'legacy-global')))
)`;

// Every accepted exact catalog snapshot contains a name. Keep omitted
// evidence inspectable, but do not carry it forward into a newer snapshot.
export const staleProductEvidenceSql = `(f.provider='openfoodfacts' AND f.field_name <> 'last_catalog_change' AND NOT f.user_override AND EXISTS (
  SELECT 1 FROM enrichment_fields latest
   WHERE latest.product_id=f.product_id AND latest.provider=f.provider
     AND latest.provider_record_id=f.provider_record_id AND latest.field_name='product_name'
     AND latest.household_id IS NULL AND NOT latest.user_override AND latest.fetched_at>f.fetched_at
))`;

export async function loadEffectiveEnrichmentFields(
  db: DatabaseSession,
  householdId: string,
  productIds: readonly string[],
  fieldName: "ingredients" | "allergens" | "opened_shelf_life_days",
): Promise<Map<string, EffectiveEnrichmentFieldRow>> {
  const uniqueProductIds = [...new Set(productIds)];
  if (uniqueProductIds.length === 0) return new Map();

  const result = await db.query<EffectiveEnrichmentFieldRow>(
    `WITH eligible AS (
       SELECT f.* FROM enrichment_fields f JOIN products p ON p.id=f.product_id
        WHERE f.field_name=$1 AND f.product_id=ANY($3::text[])
          AND NOT (f.provider='manual' AND f.value_json='{}'::jsonb)
          AND (p.owner_household_id IS NULL OR p.owner_household_id=$2)
          AND ${visibleProductEvidenceSql} AND NOT ${staleProductEvidenceSql} AND f.provider <> 'usda_fooddata_central'
     )
     SELECT DISTINCT ON (field.product_id)
            field.id, field.product_id, field.value_json, field.provider, field.provider_record_id,
            field.fetched_at, field.confidence, field.user_override
       FROM eligible field
      WHERE field.user_override OR NOT EXISTS (
        SELECT 1 FROM eligible other
         WHERE other.product_id=field.product_id
           AND (other.user_override OR other.value_json IS DISTINCT FROM field.value_json)
      )
      ORDER BY field.product_id, field.user_override DESC,
               CASE WHEN field.household_id=$2 THEN 1 ELSE 0 END DESC,
               field.fetched_at DESC, field.id DESC`,
    [fieldName, householdId, uniqueProductIds],
  );

  return new Map(result.rows.map((row) => [row.product_id, row]));
}
