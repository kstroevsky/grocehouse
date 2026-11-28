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
        AND field.product_id=ANY($2::text[])
        AND (
          field.user_override=true
          OR (
            NOT EXISTS (
              SELECT 1
                FROM enrichment_fields override_field
               WHERE override_field.product_id=field.product_id
                 AND override_field.field_name=field.field_name
                 AND override_field.user_override=true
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
      ORDER BY field.product_id, field.user_override DESC, field.fetched_at DESC, field.id DESC`,
    [fieldName, uniqueProductIds],
  );

  return new Map(result.rows.map((row) => [row.product_id, row]));
}
