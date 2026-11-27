import { convertQuantity, normalizeQuantity, type ConversionStatus, type PriceBasis } from "@groceries/domain";
import type { DatabaseSession } from "../db/client.js";
import { loadProductConversionSettings } from "../products/productConversions.js";

type StockUnit = "piece" | "g" | "ml";
type NutritionKey = "energyKcal" | "proteinG" | "fatG" | "carbohydrateG";

interface EvidenceInput {
  lotId: string;
  quantity: number;
  unit: StockUnit;
}

interface EvidenceLotRow extends Record<string, unknown> {
  id: string;
  product_id: string;
  purchase_line_id: string | null;
  paid_minor: number | string | null;
  currency: "EUR" | null;
  acquisition_quantity: number | string | null;
  acquisition_unit: "piece" | "g" | "kg" | "ml" | "l" | null;
  package_quantity: number | string | null;
  package_unit: "piece" | "g" | "kg" | "ml" | "l" | null;
  price_basis_json: PriceBasis | string | null;
}

interface EnrichmentRow extends Record<string, unknown> {
  id: string;
  product_id: string;
  value_json: Record<string, unknown> | string;
  provider: string;
  provider_record_id: string | null;
  fetched_at: string | Date;
  confidence: number | string | null;
  user_override: boolean;
}

export interface NutrientSnapshot {
  value: number | null;
  knownValue: number;
  unit: "kcal" | "g";
  status: ConversionStatus;
}

export interface PreparationEvidenceSnapshot {
  cost: {
    status: "exact" | "incomplete";
    currency: "EUR";
    knownMinor: number;
    totalMinor: number | null;
    inputs: Array<Record<string, unknown>>;
  };
  nutrition: {
    status: ConversionStatus;
    basis: { quantity: number; unit: StockUnit };
    totals: Record<NutritionKey, NutrientSnapshot>;
    per100g?: Record<NutritionKey, NutrientSnapshot>;
    inputs: Array<Record<string, unknown>>;
  };
}

export const NUTRIENTS: ReadonlyArray<{
  key: NutritionKey;
  unit: "kcal" | "g";
  aliases: readonly string[];
}> = [
  { key: "energyKcal", unit: "kcal", aliases: ["energy-kcal_100g", "energy_kcal_100g"] },
  { key: "proteinG", unit: "g", aliases: ["proteins_100g", "protein_100g"] },
  { key: "fatG", unit: "g", aliases: ["fat_100g"] },
  { key: "carbohydrateG", unit: "g", aliases: ["carbohydrates_100g", "carbohydrate_100g"] },
];

function jsonValue<T>(value: T | string | null): T | null {
  if (value === null) return null;
  return typeof value === "string" ? JSON.parse(value) as T : value;
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function nutrientValue(nutriments: Record<string, unknown>, aliases: readonly string[]): number | undefined {
  for (const alias of aliases) {
    const value = finiteNumber(nutriments[alias]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function combineStatus(a: ConversionStatus, b: ConversionStatus): ConversionStatus {
  if (a === "incomplete" || b === "incomplete") return "incomplete";
  if (a === "estimated" || b === "estimated") return "estimated";
  return "exact";
}

function emptyNutrients(): Record<NutritionKey, NutrientSnapshot> {
  return Object.fromEntries(NUTRIENTS.map((nutrient) => [nutrient.key, {
    value: 0,
    knownValue: 0,
    unit: nutrient.unit,
    status: "exact" as const,
  }])) as Record<NutritionKey, NutrientSnapshot>;
}

async function loadEvidenceLots(
  db: DatabaseSession,
  householdId: string,
  lotIds: readonly string[],
): Promise<Map<string, EvidenceLotRow>> {
  const unique = [...new Set(lotIds)];
  const placeholders = unique.map((_, index) => `$${index + 2}`).join(",");
  const result = await db.query<EvidenceLotRow>(
    `SELECT lot.id, lot.product_id, lot.purchase_line_id,
            line.paid_minor, line.currency, line.acquisition_quantity, line.acquisition_unit,
            line.package_quantity, line.package_unit, line.price_basis_json
       FROM stock_lots lot
       LEFT JOIN purchase_lines line ON line.id=lot.purchase_line_id
      WHERE lot.household_id=$1 AND lot.id IN (${placeholders})`,
    [householdId, ...unique],
  );
  return new Map(result.rows.map((row) => [row.id, row]));
}

async function loadNutrimentFields(
  db: DatabaseSession,
  productIds: readonly string[],
): Promise<Map<string, EnrichmentRow>> {
  const unique = [...new Set(productIds)];
  const placeholders = unique.map((_, index) => `$${index + 1}`).join(",");
  const result = await db.query<EnrichmentRow>(
    `SELECT id, product_id, value_json, provider, provider_record_id, fetched_at, confidence, user_override
       FROM enrichment_fields
      WHERE field_name='nutriments' AND product_id IN (${placeholders})
      ORDER BY product_id, user_override DESC, fetched_at DESC, id DESC`,
    unique,
  );
  const selected = new Map<string, EnrichmentRow>();
  for (const row of result.rows) {
    if (!selected.has(row.product_id)) selected.set(row.product_id, row);
  }
  return selected;
}

function costForInput(input: EvidenceInput, lot: EvidenceLotRow): Record<string, unknown> {
  const basis = jsonValue<PriceBasis>(lot.price_basis_json);
  const paidMinor = lot.paid_minor === null ? undefined : Number(lot.paid_minor);
  const acquisitionQuantity = lot.acquisition_quantity === null ? undefined : Number(lot.acquisition_quantity);
  if (
    !lot.purchase_line_id
    || paidMinor === undefined
    || !Number.isFinite(paidMinor)
    || paidMinor < 0
    || lot.currency !== "EUR"
    || acquisitionQuantity === undefined
    || !Number.isFinite(acquisitionQuantity)
    || acquisitionQuantity <= 0
    || !lot.acquisition_unit
    || !basis
  ) {
    return { lotId: input.lotId, status: "incomplete", costMinor: null, reason: "missing_purchase_denominator" };
  }

  const normalized = normalizeQuantity({
    value: acquisitionQuantity,
    unit: lot.acquisition_unit,
  });
  if (normalized.unit !== input.unit || normalized.value <= 0) {
    return {
      lotId: input.lotId,
      status: "incomplete",
      costMinor: null,
      reason: "incompatible_purchase_denominator",
      purchaseLineId: lot.purchase_line_id,
    };
  }

  const costMinor = paidMinor * input.quantity / normalized.value;
  return {
    lotId: input.lotId,
    status: "exact",
    costMinor,
    purchaseLineId: lot.purchase_line_id,
    paidMinor,
    currency: lot.currency,
    denominator: { value: normalized.value, unit: normalized.unit },
    acquisitionQuantity: { value: acquisitionQuantity, unit: lot.acquisition_unit },
    ...(lot.package_quantity !== null && lot.package_unit
      ? { packageQuantity: { value: Number(lot.package_quantity), unit: lot.package_unit } }
      : {}),
    priceBasis: basis,
  };
}

export async function buildPreparationEvidenceSnapshot(
  db: DatabaseSession,
  householdId: string,
  inputs: readonly EvidenceInput[],
  output: { quantity: number; unit: StockUnit },
): Promise<PreparationEvidenceSnapshot> {
  const lots = await loadEvidenceLots(db, householdId, inputs.map((input) => input.lotId));
  const productIds = [...new Set(inputs.map((input) => lots.get(input.lotId)?.product_id).filter((id): id is string => Boolean(id)))];
  const nutrimentFields = productIds.length > 0 ? await loadNutrimentFields(db, productIds) : new Map<string, EnrichmentRow>();

  const costInputs: Array<Record<string, unknown>> = [];
  const nutritionInputs: Array<Record<string, unknown>> = [];
  const totals = emptyNutrients();
  let allCostsKnown = true;

  for (const input of inputs) {
    const lot = lots.get(input.lotId);
    if (!lot) throw new Error(`Evidence lot ${input.lotId} was not found`);

    const cost = costForInput(input, lot);
    costInputs.push(cost);
    if (cost.status !== "exact") allCostsKnown = false;

    const field = nutrimentFields.get(lot.product_id);
    const nutriments = field ? jsonValue<Record<string, unknown>>(field.value_json) : null;
    const settings = await loadProductConversionSettings(db, householdId, lot.product_id);
    const mass = convertQuantity({ value: input.quantity, unit: input.unit }, "g", settings.edges);
    const nutrientValues: Record<string, unknown> = {};

    for (const nutrient of NUTRIENTS) {
      const per100g = nutriments ? nutrientValue(nutriments, nutrient.aliases) : undefined;
      const known = per100g !== undefined && mass.output !== undefined;
      const status: ConversionStatus = known ? mass.status : "incomplete";
      const contribution = known ? per100g * mass.output!.value / 100 : null;
      nutrientValues[nutrient.key] = {
        value: contribution,
        unit: nutrient.unit,
        status,
        ...(per100g !== undefined ? { sourcePer100g: per100g } : {}),
      };

      const total = totals[nutrient.key];
      if (contribution !== null) total.knownValue += contribution;
      total.status = combineStatus(total.status, status);
      total.value = total.status === "incomplete" ? null : total.knownValue;
    }

    nutritionInputs.push({
      lotId: input.lotId,
      productId: lot.product_id,
      quantity: input.quantity,
      unit: input.unit,
      massBasis: mass.output
        ? { value: mass.output.value, unit: mass.output.unit, status: mass.status, path: mass.path }
        : { value: null, unit: "g", status: "incomplete", path: mass.path },
      nutrients: nutrientValues,
      ...(field ? {
        source: {
          enrichmentFieldId: field.id,
          provider: field.provider,
          providerRecordId: field.provider_record_id,
          fetchedAt: field.fetched_at instanceof Date ? field.fetched_at.toISOString() : new Date(field.fetched_at).toISOString(),
          confidence: field.confidence === null ? null : Number(field.confidence),
          userOverride: field.user_override,
          basis: { quantity: 100, unit: "g" },
        },
      } : { source: null }),
    });
  }

  const knownMinor = costInputs.reduce((sum, input) => sum + (typeof input.costMinor === "number" ? input.costMinor : 0), 0);
  const nutritionStatus = NUTRIENTS.reduce<ConversionStatus>(
    (status, nutrient) => combineStatus(status, totals[nutrient.key].status),
    "exact",
  );
  const per100g = output.unit === "g"
    ? Object.fromEntries(NUTRIENTS.map((nutrient) => {
        const total = totals[nutrient.key];
        return [nutrient.key, {
          value: total.value === null ? null : total.value * 100 / output.quantity,
          knownValue: total.knownValue * 100 / output.quantity,
          unit: total.unit,
          status: total.status,
        }];
      })) as Record<NutritionKey, NutrientSnapshot>
    : undefined;

  return {
    cost: {
      status: allCostsKnown ? "exact" : "incomplete",
      currency: "EUR",
      knownMinor,
      totalMinor: allCostsKnown ? knownMinor : null,
      inputs: costInputs,
    },
    nutrition: {
      status: nutritionStatus,
      basis: { quantity: output.quantity, unit: output.unit },
      totals,
      ...(per100g ? { per100g } : {}),
      inputs: nutritionInputs,
    },
  };
}

export function scalePreparationEvidence(
  snapshot: PreparationEvidenceSnapshot,
  fraction: number,
): Pick<PreparationEvidenceSnapshot, "cost" | "nutrition"> {
  const scaleNutrients = (values: Record<NutritionKey, NutrientSnapshot>) => Object.fromEntries(
    NUTRIENTS.map((nutrient) => {
      const value = values[nutrient.key];
      return [nutrient.key, {
        ...value,
        value: value.value === null ? null : value.value * fraction,
        knownValue: value.knownValue * fraction,
      }];
    }),
  ) as Record<NutritionKey, NutrientSnapshot>;

  return {
    cost: {
      ...snapshot.cost,
      knownMinor: snapshot.cost.knownMinor * fraction,
      totalMinor: snapshot.cost.totalMinor === null ? null : snapshot.cost.totalMinor * fraction,
      inputs: [],
    },
    nutrition: {
      ...snapshot.nutrition,
      basis: {
        quantity: snapshot.nutrition.basis.quantity * fraction,
        unit: snapshot.nutrition.basis.unit,
      },
      totals: scaleNutrients(snapshot.nutrition.totals),
      inputs: [],
    },
  };
}
