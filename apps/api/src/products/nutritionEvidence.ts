import type { ProductNutrition } from "@groceries/contracts";
import { convertQuantity, type Quantity, type QuantityConversionEdge } from "@groceries/domain";
import type { DatabaseSession } from "../db/client.js";
import { staleProductEvidenceSql, visibleProductEvidenceSql, type EffectiveEnrichmentFieldRow } from "./effectiveEnrichment.js";

export const NUTRIENTS = [
  { key: "energyKcal", unit: "kcal", aliases: ["energy-kcal_100g", "energy_kcal_100g"], printed: "energy-kcal" },
  { key: "proteinG", unit: "g", aliases: ["proteins_100g", "protein_100g"], printed: "proteins_g" },
  { key: "fatG", unit: "g", aliases: ["fat_100g"], printed: "fat_g" },
  { key: "carbohydrateG", unit: "g", aliases: ["carbohydrates_100g", "carbohydrate_100g"], printed: "carbohydrates_g" },
] as const;

type Basis = ProductNutrition["sources"][number]["basis"];

function declaredBasis(provider: string, values: Record<string, unknown>): Basis {
  if ("basis" in values) {
    const basis = values.basis as Record<string, unknown> | null;
    if (provider !== "stocktake_label" || basis?.kind !== "per_quantity"
      || (basis.unit !== "g" && basis.unit !== "ml") || typeof basis.value !== "number"
      || !Number.isFinite(basis.value) || basis.value <= 0) return null;
    return { quantity: basis.value, unit: basis.unit };
  }
  // These two input contracts explicitly define the unstructured form per 100 g.
  if (provider === "manual" || provider === "stocktake_label") return { quantity: 100, unit: "g" };
  if (values.nutrition_data_per === "100g") return { quantity: 100, unit: "g" };
  if (values.nutrition_data_per === "100ml") return { quantity: 100, unit: "ml" };
  return null;
}

function amount(value: unknown) {
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim())) value = Number(value);
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

// Rows are already household-filtered, with the household correction first.
export function resolveNutrition(rows: readonly EffectiveEnrichmentFieldRow[]): ProductNutrition {
  const panels = rows.filter(row => !["keenable", "usda_fooddata_central"].includes(row.provider)
    && !(row.provider === "manual" && row.value_json && typeof row.value_json === "object"
      && !Object.keys(row.value_json).length)).map(row => {
    const values = row.value_json && typeof row.value_json === "object" && !Array.isArray(row.value_json)
      ? row.value_json as Record<string, unknown> : {};
    const basis = declaredBasis(row.provider, values);
    const source = {
      enrichmentFieldId: row.id, provider: row.provider, providerRecordId: row.provider_record_id,
      fetchedAt: new Date(row.fetched_at).toISOString(),
      confidence: row.confidence === null ? null : Number(row.confidence), userOverride: row.user_override, basis,
    };
    return { values, source, basis };
  });
  const units = new Set(panels.flatMap(p => p.basis ? [p.basis.unit] : []));
  const preferred = panels.find(p => p.source.userOverride);
  const basisUnit = preferred ? preferred.basis?.unit ?? null : units.size === 1 ? [...units][0]! : null;
  const components: ProductNutrition["components"] = NUTRIENTS.map(({ key, unit, aliases, printed }) => {
    const readings = panels.flatMap(panel => {
      if (!basisUnit || panel.basis?.unit !== basisUnit) return [];
      const names = "basis" in panel.values ? [printed]
        : basisUnit === "ml" ? aliases.map(alias => alias.replace("_100g", "_100ml")) : aliases;
      const denominator = panel.basis.quantity;
      return names.flatMap(name => {
        if (!(name in panel.values)) return [];
        const raw = amount(panel.values[name]);
        if (raw === null && !panel.source.userOverride) return [];
        const value = raw === null || denominator === 100 ? raw : amount(raw * 100 / denominator);
        return [{ source: panel.source, value }];
      });
    });
    const override = readings.find(r => r.source.userOverride);
    const selected = override ? readings.filter(r => r.source === override.source) : readings;
    const sourceIds = [...new Set(selected.map(r => r.source.enrichmentFieldId))];
    const distinct = new Set(selected.map(r => r.value));
    const per100 = distinct.size === 1 ? selected[0]!.value : null;
    const decision = !basisUnit && panels.length ? "unverified_basis"
      : !selected.length ? "missing" : distinct.size > 1 ? "conflict"
      : per100 === null ? "unknown" : override ? "override" : "accepted";
    return { key, unit, per100, decision, sourceIds };
  });
  return { basisUnit, components, sources: panels.map(p => p.source) };
}

export async function loadNutrition(db: DatabaseSession, householdId: string, ids: readonly string[]) {
  const grouped = new Map<string, EffectiveEnrichmentFieldRow[]>();
  if (ids.length) {
    const { rows } = await db.query<EffectiveEnrichmentFieldRow>(
      `SELECT f.* FROM enrichment_fields f JOIN products p ON p.id=f.product_id
        WHERE f.product_id=ANY($1::text[]) AND f.field_name='nutriments'
          AND (p.owner_household_id IS NULL OR p.owner_household_id=$2)
          AND ${visibleProductEvidenceSql} AND NOT ${staleProductEvidenceSql} AND f.provider <> 'usda_fooddata_central'
        ORDER BY f.user_override DESC, CASE WHEN f.user_override AND f.household_id=$2 THEN 1 ELSE 0 END DESC,
                 f.provider, f.fetched_at DESC, f.id DESC`, [[...new Set(ids)], householdId]);
    for (const row of rows) {
      const fields = grouped.get(row.product_id) ?? [];
      fields.push(row);
      grouped.set(row.product_id, fields);
    }
  }
  return new Map([...grouped].map(([id, fields]) => [id, resolveNutrition(fields)]));
}

export function nutritionContribution(panel: ProductNutrition | undefined, input: Quantity, edges: QuantityConversionEdge[]) {
  const evidence = panel ?? resolveNutrition([]);
  const converted = evidence.basisUnit ? convertQuantity(input, evidence.basisUnit, edges) : undefined;
  const nutrients = evidence.components.map(component => {
    const value = converted?.output && component.per100 !== null
      ? amount(component.per100 * converted.output.value / 100) : null;
    return { ...component, value, status: value !== null && converted ? converted.status : "incomplete" as const };
  });
  return { evidence, converted, nutrients };
}
