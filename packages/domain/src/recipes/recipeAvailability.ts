import { convertQuantity } from "../shared/conversion.js";
import type {
  ConversionStatus,
  NormalizedQuantity,
  Quantity,
  QuantityConversionEdge,
  QuantityConversionResult,
} from "../shared/model.js";
import type { RecipeDemandIssue, RecipeDemandResult } from "./recipe.js";

const EPSILON = 1e-9;

export interface RecipeAvailabilityLot {
  lotId: string;
  productId: string;
  remaining: NormalizedQuantity;
}

export interface RecipeAvailabilityCandidateLot {
  lotId: string;
  remaining: NormalizedQuantity;
  conversion: QuantityConversionResult;
}

export interface RecipeDemandAvailability {
  ingredientPath: string[];
  productId: string;
  required: Quantity;
  available: Quantity;
  missing: Quantity | null;
  status: ConversionStatus;
  candidateLots: RecipeAvailabilityCandidateLot[];
  conversionGapLotIds: string[];
}

export interface RecipeAvailabilityResult {
  status: ConversionStatus;
  demands: RecipeDemandAvailability[];
  issues: RecipeDemandIssue[];
}

export interface DeriveRecipeAvailabilityInput {
  demand: RecipeDemandResult;
  lots: readonly RecipeAvailabilityLot[];
  conversionEdgesForProduct?: (productId: string) => readonly QuantityConversionEdge[];
}

function combineStatus(a: ConversionStatus, b: ConversionStatus): ConversionStatus {
  if (a === "incomplete" || b === "incomplete") return "incomplete";
  if (a === "estimated" || b === "estimated") return "estimated";
  return "exact";
}

function candidateRank(candidate: RecipeAvailabilityCandidateLot): number {
  if (candidate.conversion.status === "exact") return 0;
  if (candidate.conversion.status === "estimated") return 1;
  return 2;
}

export function deriveRecipeAvailability(input: DeriveRecipeAvailabilityInput): RecipeAvailabilityResult {
  const remainingByLot = new Map<string, RecipeAvailabilityLot>();
  for (const lot of input.lots) {
    if (lot.remaining.value <= EPSILON) continue;
    remainingByLot.set(lot.lotId, { ...lot, remaining: { ...lot.remaining } });
  }
  const availability: RecipeDemandAvailability[] = [];
  let overallStatus = input.demand.status;

  for (const demand of input.demand.demands) {
    const required = demand.conversion.output ?? demand.requested;
    const edges = [...(input.conversionEdgesForProduct?.(demand.productId) ?? [])];
    const candidates = [...remainingByLot.values()]
      .filter((lot) => lot.productId === demand.productId && lot.remaining.value > EPSILON)
      .map<RecipeAvailabilityCandidateLot>((lot) => ({
        lotId: lot.lotId,
        remaining: { ...lot.remaining },
        conversion: convertQuantity(
          { value: lot.remaining.value, unit: lot.remaining.unit },
          required.unit,
          edges,
        ),
      }))
      .sort((a, b) => candidateRank(a) - candidateRank(b) || a.lotId.localeCompare(b.lotId));

    const convertible = candidates.filter((candidate) => candidate.conversion.output !== undefined);
    const conversionGapLotIds = candidates
      .filter((candidate) => candidate.conversion.status === "incomplete")
      .map((candidate) => candidate.lotId);
    const availableValue = convertible.reduce(
      (sum, candidate) => sum + (candidate.conversion.output?.value ?? 0),
      0,
    );
    const knownShortfall = Math.max(0, required.value - availableValue);
    const missing = knownShortfall <= EPSILON
      ? { value: 0, unit: required.unit }
      : conversionGapLotIds.length > 0
        ? null
        : { value: knownShortfall, unit: required.unit };

    let status = demand.status;
    for (const candidate of convertible) status = combineStatus(status, candidate.conversion.status);
    if (missing === null) status = "incomplete";

    let needed = required.value;
    for (const candidate of convertible) {
      if (needed <= EPSILON) break;
      const current = remainingByLot.get(candidate.lotId);
      const output = candidate.conversion.output;
      if (!current || !output || output.value <= EPSILON) continue;
      const allocatedOutput = Math.min(needed, output.value);
      const factor = output.value / current.remaining.value;
      current.remaining.value = Math.max(0, current.remaining.value - allocatedOutput / factor);
      needed -= allocatedOutput;
    }

    availability.push({
      ingredientPath: [...demand.ingredientPath],
      productId: demand.productId,
      required: { ...required },
      available: { value: availableValue, unit: required.unit },
      missing,
      status,
      candidateLots: candidates,
      conversionGapLotIds,
    });
    overallStatus = combineStatus(overallStatus, status);
  }

  return {
    status: overallStatus,
    demands: availability,
    issues: input.demand.issues.map((issue) => ({ ...issue, ingredientPath: [...issue.ingredientPath] })),
  };
}
