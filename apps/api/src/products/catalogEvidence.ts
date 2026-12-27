import { quantitySchema } from "@groceries/contracts";
import { packageDeclarations } from "@groceries/domain";
import { NUTRIENTS } from "./nutritionEvidence.js";
import { productPackageSignature } from "./productAliases.js";
import { labelText, type OpenFoodFactsProduct } from "./productData.js";
import type { EffectiveEnrichmentFieldRow } from "./effectiveEnrichment.js";

function normalize(text: string) {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

// A change in the catalog is a reason to compare the physical package.
// A missing field is handled by the stale-evidence rule instead.
export function catalogChanges(before: Record<string, unknown>, product: OpenFoodFactsProduct): string[] {
  const changes = new Set<string>();
  const size = quantitySchema.safeParse(before.package_quantity);
  const previousCount = packageDeclarations(labelText(before.quantity_text) ?? "").net?.count;
  const count = packageDeclarations(product.quantityText ?? "").net?.count;
  if ((size.success && product.packageQuantity && productPackageSignature(size.data) !== productPackageSignature(product.packageQuantity))
    || (previousCount && count && previousCount !== count)) changes.add("package");
  for (const [field, current] of [["ingredients", product.ingredients], ["allergens", product.allergens],
    ["traces", product.traces], ["label_claims", product.labelClaims]] as const) {
    const prior = labelText(before[field]);
    if (field === "ingredients" && before.ingredient_language !== product.ingredientLanguage) continue;
    if (prior && current && normalize(prior) !== normalize(current)) changes.add(field);
  }
  const old = before.nutriments;
  const next = product.nutriments;
  if (old && typeof old === "object" && next) {
    const values = old as Record<string, unknown>;
    if (values.nutrition_data_per !== next.nutrition_data_per && values.nutrition_data_per && next.nutrition_data_per) {
      changes.add("nutrition");
    } else if (values.nutrition_data_per === next.nutrition_data_per) {
      for (const nutrient of NUTRIENTS) {
        for (const alias of nutrient.aliases) {
          const key = next.nutrition_data_per === "100ml" ? alias.replace("_100g", "_100ml") : alias;
          if (typeof values[key] === "number" && typeof next[key] === "number" && values[key] !== next[key]) {
            changes.add("nutrition");
          }
        }
      }
    }
  }
  return [...changes];
}

type Field = EffectiveEnrichmentFieldRow & { field_name: string; stale: boolean };

export function resolveLabelEvidence(fields: Field[]) {
  const current = fields.filter(f => !f.stale);
  const labelDecisions = new Map<string, "accepted" | "override" | "conflict" | "unknown" | "superseded">();
  for (const name of ["ingredients", "allergens", "traces", "label_claims"]) {
    const rows = current.filter(f => f.field_name === name && f.provider !== "usda_fooddata_central");
    const override = rows.find(f => f.user_override);
    const values = new Set(rows.flatMap(f => {
      const text = labelText(f.value_json);
      return text ? [normalize(text)] : [];
    }));
    for (const f of rows) {
      const decision = !labelText(f.value_json) ? "unknown"
        : override ? (override === f ? "override" : "superseded")
        : values.size > 1 ? "conflict" : "accepted";
      labelDecisions.set(f.id, decision);
    }
  }
  const catalog = current.filter(f => f.provider === "openfoodfacts" && !f.user_override);
  return new Map(current.map(field => {
    const metadata = (name: string) => catalog.find(f => f.provider_record_id === field.provider_record_id
      && f.field_name === name && +new Date(f.fetched_at) === +new Date(field.fetched_at))?.value_json;
    const providerField = field.provider === "openfoodfacts" && !field.user_override;
    const language = providerField && field.field_name === "ingredients" && metadata("ingredient_language");
    const sourceDate = providerField && field.field_name !== "last_catalog_change" && metadata("provider_last_modified");
    return [field.id, {
      decision: labelDecisions.get(field.id),
      language: typeof language === "string" ? language : undefined,
      sourceDate: typeof sourceDate === "string" ? sourceDate : undefined,
    }];
  }));
}
