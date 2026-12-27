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

interface LotEvidence {
  useSoon?: boolean;
  checkDate?: boolean;
  evidence?: string;
  // Only dates with an explicit meaning can influence order.
  priorityDate?: { kind: "use_by" | "best_before"; date: string };
}

export interface RecipeAvailabilityLot extends LotEvidence {
  lotId: string;
  productId: string;
  remaining: NormalizedQuantity;
}

export interface RecipeAvailabilityCandidateLot extends LotEvidence {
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
  ingredientStatus?: ConversionStatus;
  status: ConversionStatus;
  candidateLots: RecipeAvailabilityCandidateLot[];
  // Original balances in a second demand unit, for reallocation after linking prior use.
  reviewLots?: RecipeAvailabilityCandidateLot[];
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

function orderLots(lots: RecipeAvailabilityCandidateLot[]) {
  // Date comparison must be transitive even when the group mixes date kinds.
  const group = (lot: RecipeAvailabilityCandidateLot) => candidateRank(lot) * 2 + (lot.useSoon ? 0 : 1);
  const kinds = new Map<number, Set<string>>();
  for (const lot of lots) {
    if (lot.checkDate || !lot.priorityDate) continue;
    const set = kinds.get(group(lot)) ?? new Set<string>();
    set.add(lot.priorityDate.kind);
    kinds.set(group(lot), set);
  }
  return lots.sort((a, b) => Number(!!a.checkDate) - Number(!!b.checkDate)
    || group(a) - group(b)
    || (kinds.get(group(a))?.size === 1
      ? (a.priorityDate?.date ?? "9999-12-32").localeCompare(b.priorityDate?.date ?? "9999-12-32") : 0)
    || a.lotId.localeCompare(b.lotId));
}

export function deriveRecipeAvailability(input: DeriveRecipeAvailabilityInput): RecipeAvailabilityResult {
  const remainingByLot = new Map<string, RecipeAvailabilityLot>();
  for (const lot of input.lots) {
    if (lot.remaining.value <= EPSILON) continue;
    remainingByLot.set(lot.lotId, { ...lot, remaining: { ...lot.remaining } });
  }
  const availability: RecipeDemandAvailability[] = [];
  let overallStatus = input.demand.status;
  const unitsByProduct = new Map<string, Set<Quantity["unit"]>>();

  for (const demand of input.demand.demands) {
    const required = demand.conversion.output ?? demand.requested;
    const edges = [...(input.conversionEdgesForProduct?.(demand.productId) ?? [])];
    const candidatesFor = (lots: readonly RecipeAvailabilityLot[]) => orderLots(lots
      .filter((lot) => lot.productId === demand.productId && lot.remaining.value > EPSILON)
      .map<RecipeAvailabilityCandidateLot>((lot) => ({
        lotId: lot.lotId,
        ...(lot.checkDate ? { checkDate: true } : {}),
        ...(lot.useSoon ? { useSoon: true } : {}),
        ...(lot.priorityDate ? { priorityDate: lot.priorityDate } : {}),
        ...(lot.evidence ? { evidence: lot.evidence } : {}),
        remaining: { ...lot.remaining },
        conversion: convertQuantity(
          { value: lot.remaining.value, unit: lot.remaining.unit },
          required.unit,
          edges,
        ),
      })));
    const candidates = candidatesFor([...remainingByLot.values()]);
    const units = unitsByProduct.get(demand.productId) ?? new Set<Quantity["unit"]>();
    const reviewLots = units.size && !units.has(required.unit) ? candidatesFor(input.lots) : undefined;
    units.add(required.unit);
    unitsByProduct.set(demand.productId, units);

    const convertible = candidates.filter((candidate) => !candidate.checkDate && candidate.conversion.output !== undefined);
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
      : conversionGapLotIds.length > 0 || candidates.some(candidate => candidate.checkDate)
        ? null
        : { value: knownShortfall, unit: required.unit };

    let status = demand.status;
    if (missing === null) status = "incomplete";

    let needed = required.value;
    for (const candidate of convertible) {
      if (needed <= EPSILON) break;
      const current = remainingByLot.get(candidate.lotId);
      const output = candidate.conversion.output;
      if (!current || !output || output.value <= EPSILON) continue;
      status = combineStatus(status, candidate.conversion.status);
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
      ingredientStatus: demand.status,
      candidateLots: candidates,
      ...(reviewLots ? { reviewLots } : {}),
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
