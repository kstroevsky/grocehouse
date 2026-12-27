import { convertQuantity } from "../shared/conversion.js";
import type {
  ConversionStatus,
  Quantity,
  QuantityConversionEdge,
  QuantityConversionResult,
  Unit,
} from "../shared/model.js";
import type {
  RecipeDemandIssue,
  RecipeDemandResult,
  RecipeProductDemand,
  RecipeRef,
} from "./recipe.js";
import type {
  RecipeAvailabilityResult,
  RecipeDemandAvailability,
} from "./recipeAvailability.js";

const EPSILON = 1e-9;

export interface RecipeShoppingSource {
  recipe: RecipeRef;
  recipeServings: number;
  servings: number;
  demand: RecipeDemandResult;
  availability: RecipeAvailabilityResult;
}

export interface ShoppingRequirementContribution {
  recipe: RecipeRef;
  servings: number;
  scale: number;
  ingredientPath: string[];
  productId: string;
  demand: RecipeProductDemand;
  availability: RecipeDemandAvailability;
  preferredShoppingUnit: Unit | null;
  shoppingConversion: QuantityConversionResult | null;
}

export interface DerivedShoppingRequirement {
  productId: string;
  preferredShoppingUnit: Unit | null;
  targetUnit: Unit;
  quantity: Quantity | null;
  status: ConversionStatus;
  contributions: ShoppingRequirementContribution[];
}

export interface ShoppingRequirementIssue {
  recipe: RecipeRef;
  servings: number;
  issue: RecipeDemandIssue;
}

export interface DerivedShoppingRequirementsResult {
  status: ConversionStatus;
  requirements: DerivedShoppingRequirement[];
  issues: ShoppingRequirementIssue[];
}

export interface DeriveShoppingRequirementsInput {
  sources: readonly RecipeShoppingSource[];
  conversionEdgesForProduct?: (productId: string) => readonly QuantityConversionEdge[];
  preferredShoppingUnitForProduct?: (productId: string) => Unit | undefined;
}

interface ConvertedContribution {
  contribution: ShoppingRequirementContribution;
  quantity: Quantity | null;
  status: ConversionStatus;
  targetUnit: Unit;
  unresolvedKey: string | null;
}

function combineStatus(a: ConversionStatus, b: ConversionStatus): ConversionStatus {
  if (a === "incomplete" || b === "incomplete") return "incomplete";
  if (a === "estimated" || b === "estimated") return "estimated";
  return "exact";
}

function assertPositive(value: number, label: string): void {
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${label} must be a positive finite number`);
}

function copyDemand(demand: RecipeProductDemand): RecipeProductDemand {
  return {
    ...demand,
    ingredientPath: [...demand.ingredientPath],
    requested: { ...demand.requested },
    conversion: {
      ...demand.conversion,
      input: { ...demand.conversion.input },
      ...(demand.conversion.output ? { output: { ...demand.conversion.output } } : {}),
      path: demand.conversion.path.map((step) => ({
        ...step,
        provenance: { ...step.provenance },
      })),
    },
    ...(demand.selectionProvenance ? { selectionProvenance: { ...demand.selectionProvenance } } : {}),
  };
}

function copyAvailability(availability: RecipeDemandAvailability): RecipeDemandAvailability {
  const { reviewLots: _reviewLots, ...recorded } = availability;
  return {
    ...recorded,
    ingredientPath: [...availability.ingredientPath],
    required: { ...availability.required },
    available: { ...availability.available },
    missing: availability.missing ? { ...availability.missing } : null,
    candidateLots: availability.candidateLots.map((candidate) => ({
      ...candidate,
      remaining: { ...candidate.remaining },
      conversion: {
        ...candidate.conversion,
        input: { ...candidate.conversion.input },
        ...(candidate.conversion.output ? { output: { ...candidate.conversion.output } } : {}),
        path: candidate.conversion.path.map((step) => ({
          ...step,
          provenance: { ...step.provenance },
        })),
      },
    })),
    conversionGapLotIds: [...availability.conversionGapLotIds],
  };
}

function copyConversion(conversion: QuantityConversionResult): QuantityConversionResult {
  return {
    ...conversion,
    input: { ...conversion.input },
    ...(conversion.output ? { output: { ...conversion.output } } : {}),
    path: conversion.path.map((step) => ({
      ...step,
      provenance: { ...step.provenance },
    })),
  };
}

function sourcePairs(source: RecipeShoppingSource) {
  assertPositive(source.recipeServings, "Recipe servings");
  assertPositive(source.servings, "Requested servings");
  if (source.demand.demands.length !== source.availability.demands.length) {
    throw new Error(`Recipe shopping source ${source.recipe.id}@${source.recipe.version} has mismatched demand and availability lengths`);
  }

  return source.demand.demands.map((demand, index) => {
    const availability = source.availability.demands[index]!;
    if (
      demand.productId !== availability.productId
      || demand.ingredientPath.length !== availability.ingredientPath.length
      || demand.ingredientPath.some((part, pathIndex) => part !== availability.ingredientPath[pathIndex])
    ) {
      throw new Error(`Recipe shopping source ${source.recipe.id}@${source.recipe.version} has mismatched demand and availability entries`);
    }
    return { demand, availability };
  });
}

function convertContribution(
  source: RecipeShoppingSource,
  demand: RecipeProductDemand,
  availability: RecipeDemandAvailability,
  preferredShoppingUnit: Unit | null,
  edges: readonly QuantityConversionEdge[],
): ConvertedContribution | null {
  if (availability.missing?.value !== undefined && availability.missing.value <= EPSILON) return null;

  const targetUnit = preferredShoppingUnit ?? availability.missing?.unit ?? availability.required.unit;
  let shoppingConversion: QuantityConversionResult | null = null;
  let quantity: Quantity | null = null;
  let status = availability.status;
  let unresolvedKey: string | null = null;

  if (availability.missing === null) {
    status = "incomplete";
    unresolvedKey = `availability:${availability.required.unit}:${targetUnit}`;
  } else {
    shoppingConversion = convertQuantity(
      availability.missing,
      targetUnit,
      [...edges],
    );
    status = combineStatus(status, shoppingConversion.status);
    quantity = shoppingConversion.output ? { ...shoppingConversion.output } : null;
    if (!quantity) unresolvedKey = `conversion:${availability.missing.unit}:${targetUnit}`;
  }

  return {
    contribution: {
      recipe: { ...source.recipe },
      servings: source.servings,
      scale: source.servings / source.recipeServings,
      ingredientPath: [...demand.ingredientPath],
      productId: demand.productId,
      demand: copyDemand(demand),
      availability: copyAvailability(availability),
      preferredShoppingUnit,
      shoppingConversion: shoppingConversion ? copyConversion(shoppingConversion) : null,
    },
    quantity,
    status,
    targetUnit,
    unresolvedKey,
  };
}

function addKnownContribution(
  requirements: DerivedShoppingRequirement[],
  converted: ConvertedContribution,
  edges: readonly QuantityConversionEdge[],
): boolean {
  if (!converted.quantity) return false;
  for (const requirement of requirements) {
    if (
      requirement.productId !== converted.contribution.productId
      || requirement.quantity === null
      || requirement.preferredShoppingUnit !== converted.contribution.preferredShoppingUnit
    ) {
      continue;
    }

    const missing = converted.contribution.availability.missing;
    if (!missing) continue;
    const mergeConversion = convertQuantity(missing, requirement.targetUnit, [...edges]);
    if (!mergeConversion.output) continue;
    const contribution = {
      ...converted.contribution,
      shoppingConversion: copyConversion(mergeConversion),
    };
    requirement.quantity.value += mergeConversion.output.value;
    requirement.status = combineStatus(requirement.status, combineStatus(converted.status, mergeConversion.status));
    requirement.contributions.push(contribution);
    return true;
  }
  return false;
}

export function deriveShoppingRequirements(
  input: DeriveShoppingRequirementsInput,
): DerivedShoppingRequirementsResult {
  const requirements: DerivedShoppingRequirement[] = [];
  const unresolvedRequirements = new Map<string, DerivedShoppingRequirement>();
  const issues: ShoppingRequirementIssue[] = [];
  let overallStatus: ConversionStatus = "exact";

  for (const source of input.sources) {
    overallStatus = combineStatus(overallStatus, combineStatus(source.demand.status, source.availability.status));
    for (const issue of source.demand.issues) {
      issues.push({
        recipe: { ...source.recipe },
        servings: source.servings,
        issue: { ...issue, ingredientPath: [...issue.ingredientPath] },
      });
    }

    for (const { demand, availability } of sourcePairs(source)) {
      const preferredShoppingUnit = input.preferredShoppingUnitForProduct?.(demand.productId) ?? null;
      const edges = [...(input.conversionEdgesForProduct?.(demand.productId) ?? [])];
      const converted = convertContribution(
        source,
        demand,
        availability,
        preferredShoppingUnit,
        edges,
      );
      if (!converted) continue;
      overallStatus = combineStatus(overallStatus, converted.status);

      if (converted.quantity && addKnownContribution(requirements, converted, edges)) continue;

      const unresolvedGroupKey = converted.unresolvedKey === null
        ? null
        : JSON.stringify([
            demand.productId,
            preferredShoppingUnit,
            converted.targetUnit,
            converted.unresolvedKey,
          ]);
      const existing = unresolvedGroupKey
        ? unresolvedRequirements.get(unresolvedGroupKey)
        : undefined;

      if (existing) {
        existing.status = combineStatus(existing.status, converted.status);
        existing.contributions.push(converted.contribution);
        continue;
      }

      const requirement: DerivedShoppingRequirement = {
        productId: demand.productId,
        preferredShoppingUnit,
        targetUnit: converted.targetUnit,
        quantity: converted.quantity ? { ...converted.quantity } : null,
        status: converted.status,
        contributions: [converted.contribution],
      };
      requirements.push(requirement);
      if (unresolvedGroupKey) unresolvedRequirements.set(unresolvedGroupKey, requirement);
    }
  }

  return { status: overallStatus, requirements, issues };
}
