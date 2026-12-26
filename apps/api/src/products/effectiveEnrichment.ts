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

export async function loadEffectiveEnrichmentFields(
  db: DatabaseSession,
  householdId: string,
  productIds: readonly string[],
  fieldName: string,
): Promise<Map<string, EffectiveEnrichmentFieldRow>> {
  const uniqueProductIds = [...new Set(productIds)];
  if (uniqueProductIds.length === 0) return new Map();

  const result = await db.query<EffectiveEnrichmentFieldRow>(
    `SELECT DISTINCT ON (field.product_id)
            field.id, field.product_id, field.value_json, field.provider, field.provider_record_id,
            field.fetched_at, field.confidence, field.user_override
       FROM enrichment_fields field
      WHERE field.field_name=$1
        AND field.provider <> 'keenable'
        AND field.product_id=ANY($3::text[])
        AND (
          (
            field.user_override=true
            AND (field.household_id IS NULL OR field.household_id=$2)
          )
          OR (
            field.user_override=false
            AND
            NOT EXISTS (
              SELECT 1
                FROM enrichment_fields override_field
               WHERE override_field.product_id=field.product_id
                 AND override_field.field_name=field.field_name
                 AND override_field.user_override=true
                 AND (override_field.household_id IS NULL OR override_field.household_id=$2)
            )
            AND NOT EXISTS (
              SELECT 1
                FROM enrichment_fields conflicting_field
               WHERE conflicting_field.product_id=field.product_id
                 AND conflicting_field.field_name=field.field_name
                 AND conflicting_field.user_override=false
                 AND conflicting_field.value_json IS DISTINCT FROM field.value_json
            )
          )
        )
      ORDER BY field.product_id, field.user_override DESC,
               CASE WHEN field.household_id=$2 THEN 1 ELSE 0 END DESC,
               field.fetched_at DESC, field.id DESC`,
    [fieldName, householdId, uniqueProductIds],
  );

  return new Map(result.rows.map((row) => [row.product_id, row]));
}
