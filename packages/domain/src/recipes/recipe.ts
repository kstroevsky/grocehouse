import { convertQuantity } from "../shared/conversion.js";
import type {
  ConversionProvenance,
  ConversionStatus,
  Quantity,
  QuantityConversionEdge,
  QuantityConversionResult,
  Unit,
} from "../shared/model.js";

type CompleteStatus = Exclude<ConversionStatus, "incomplete">;

export interface RecipeRef {
  id: string;
  version: number;
}

export interface RecipeProductSubstitution {
  id: string;
  productId: string;
  quantity: Quantity;
  status: CompleteStatus;
  provenance: ConversionProvenance;
}

export interface RecipeProductIngredient {
  id: string;
  kind: "product";
  productId: string;
  quantity: Quantity;
  substitutions?: RecipeProductSubstitution[];
}

export interface RecipeSubrecipeIngredient {
  id: string;
  kind: "recipe";
  recipeId: string;
  recipeVersion: number;
  servings: number;
}

export type RecipeIngredient = RecipeProductIngredient | RecipeSubrecipeIngredient;

export interface RecipeDefinition extends RecipeRef {
  name: string;
  servings: number;
  ingredients: RecipeIngredient[];
}

export type RecipeBatchSelection =
  | { kind: "substitution"; substitutionId: string }
  | {
      kind: "custom_product";
      productId: string;
      status: CompleteStatus;
      provenance: ConversionProvenance;
    };

export interface RecipeBatchIngredientOverride {
  ingredientPath: string[];
  selection?: RecipeBatchSelection;
  quantity?: Quantity;
}

export interface RecipeProductDemand {
  ingredientPath: string[];
  productId: string;
  requested: Quantity;
  conversion: QuantityConversionResult;
  status: ConversionStatus;
  selection: "recipe" | "substitution" | "custom_product";
  selectionId?: string;
  selectionProvenance?: ConversionProvenance;
}

export type RecipeDemandIssue =
  | {
      kind: "missing_recipe";
      ingredientPath: string[];
      recipe: RecipeRef;
    }
  | {
      kind: "recipe_cycle";
      ingredientPath: string[];
      cycle: RecipeRef[];
    }
  | {
      kind: "invalid_override";
      ingredientPath: string[];
      message: string;
    }
  | {
      kind: "override_not_found";
      ingredientPath: string[];
    };

export interface RecipeDemandResult {
  status: ConversionStatus;
  demands: RecipeProductDemand[];
  issues: RecipeDemandIssue[];
}

export interface DeriveRecipeDemandInput {
  recipe: RecipeDefinition;
  servings: number;
  resolveRecipe: (ref: RecipeRef) => RecipeDefinition | undefined;
  overrides?: RecipeBatchIngredientOverride[];
  conversionEdgesForProduct?: (productId: string) => readonly QuantityConversionEdge[];
  preferredUseUnitForProduct?: (productId: string) => Unit | undefined;
}

function assertPositive(value: number, label: string): void {
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${label} must be a positive finite number`);
}

function assertQuantity(quantity: Quantity, label: string): void {
  assertPositive(quantity.value, label);
}

function recipeKey(ref: RecipeRef): string {
  return `${ref.id}@${ref.version}`;
}

function pathKey(path: readonly string[]): string {
  return JSON.stringify(path);
}

function combineStatus(a: ConversionStatus, b: ConversionStatus): ConversionStatus {
  if (a === "incomplete" || b === "incomplete") return "incomplete";
  if (a === "estimated" || b === "estimated") return "estimated";
  return "exact";
}

export function validateRecipeDefinition(recipe: RecipeDefinition): void {
  if (!recipe.id.trim()) throw new Error("Recipe id is required");
  if (!Number.isInteger(recipe.version) || recipe.version <= 0) {
    throw new Error("Recipe version must be a positive integer");
  }
  if (!recipe.name.trim()) throw new Error("Recipe name is required");
  assertPositive(recipe.servings, "Recipe servings");

  const ingredientIds = new Set<string>();
  for (const ingredient of recipe.ingredients) {
    if (!ingredient.id.trim()) throw new Error("Recipe ingredient id is required");
    if (ingredientIds.has(ingredient.id)) throw new Error(`Duplicate recipe ingredient id: ${ingredient.id}`);
    ingredientIds.add(ingredient.id);

    if (ingredient.kind === "recipe") {
      if (!ingredient.recipeId.trim()) throw new Error("Sub-recipe id is required");
      if (!Number.isInteger(ingredient.recipeVersion) || ingredient.recipeVersion <= 0) {
        throw new Error("Sub-recipe version must be a positive integer");
      }
      assertPositive(ingredient.servings, "Sub-recipe servings");
      continue;
    }

    if (!ingredient.productId.trim()) throw new Error("Recipe product id is required");
    assertQuantity(ingredient.quantity, "Recipe ingredient quantity");
    const substitutionIds = new Set<string>();
    for (const substitution of ingredient.substitutions ?? []) {
      if (!substitution.id.trim()) throw new Error("Substitution id is required");
      if (substitutionIds.has(substitution.id)) {
        throw new Error(`Duplicate substitution id on ingredient ${ingredient.id}: ${substitution.id}`);
      }
      substitutionIds.add(substitution.id);
      if (!substitution.productId.trim()) throw new Error("Substitution product id is required");
      if (!substitution.provenance.kind.trim()) throw new Error("Substitution provenance kind is required");
      assertQuantity(substitution.quantity, "Substitution quantity");
    }
  }
}

export function deriveRecipeDemand(input: DeriveRecipeDemandInput): RecipeDemandResult {
  validateRecipeDefinition(input.recipe);
  assertPositive(input.servings, "Requested servings");

  const overrideByPath = new Map<string, RecipeBatchIngredientOverride>();
  for (const override of input.overrides ?? []) {
    if (override.ingredientPath.length === 0 || override.ingredientPath.some((part) => !part.trim())) {
      throw new Error("Override ingredient path must contain non-empty ingredient ids");
    }
    if (override.quantity) assertQuantity(override.quantity, "Override quantity");
    if (override.selection?.kind === "custom_product") {
      if (!override.selection.productId.trim()) throw new Error("Custom product id is required");
      if (!override.selection.provenance.kind.trim()) throw new Error("Custom selection provenance kind is required");
    }
    const key = pathKey(override.ingredientPath);
    if (overrideByPath.has(key)) throw new Error(`Duplicate recipe override path: ${override.ingredientPath.join("/")}`);
    overrideByPath.set(key, override);
  }

  const usedOverrides = new Set<string>();
  const demands: RecipeProductDemand[] = [];
  const issues: RecipeDemandIssue[] = [];

  const visit = (
    recipe: RecipeDefinition,
    requestedServings: number,
    ingredientPath: string[],
    stack: RecipeRef[],
  ): void => {
    validateRecipeDefinition(recipe);
    const scale = requestedServings / recipe.servings;

    for (const ingredient of recipe.ingredients) {
      const currentPath = [...ingredientPath, ingredient.id];
      if (ingredient.kind === "recipe") {
        const ref: RecipeRef = { id: ingredient.recipeId, version: ingredient.recipeVersion };
        const repeatedAt = stack.findIndex((entry) => recipeKey(entry) === recipeKey(ref));
        if (repeatedAt >= 0) {
          issues.push({
            kind: "recipe_cycle",
            ingredientPath: currentPath,
            cycle: [...stack.slice(repeatedAt), ref],
          });
          continue;
        }
        const nested = input.resolveRecipe(ref);
        if (!nested) {
          issues.push({ kind: "missing_recipe", ingredientPath: currentPath, recipe: ref });
          continue;
        }
        if (nested.id !== ref.id || nested.version !== ref.version) {
          throw new Error(`Recipe resolver returned ${recipeKey(nested)} for ${recipeKey(ref)}`);
        }
        visit(nested, ingredient.servings * scale, currentPath, [...stack, ref]);
        continue;
      }

      const key = pathKey(currentPath);
      const override = overrideByPath.get(key);
      if (override) usedOverrides.add(key);

      let productId = ingredient.productId;
      let quantity = { ...ingredient.quantity, value: ingredient.quantity.value * scale };
      let selection: RecipeProductDemand["selection"] = "recipe";
      let selectionId: string | undefined;
      let selectionStatus: ConversionStatus = "exact";
      let selectionProvenance: ConversionProvenance | undefined;

      if (override?.selection?.kind === "substitution") {
        const selectedSubstitutionId = override.selection.substitutionId;
        const substitution = ingredient.substitutions?.find(
          (candidate) => candidate.id === selectedSubstitutionId,
        );
        if (!substitution) {
          issues.push({
            kind: "invalid_override",
            ingredientPath: currentPath,
            message: `Unknown substitution: ${selectedSubstitutionId}`,
          });
          continue;
        }
        productId = substitution.productId;
        quantity = { ...substitution.quantity, value: substitution.quantity.value * scale };
        selection = "substitution";
        selectionId = substitution.id;
        selectionStatus = substitution.status;
        selectionProvenance = substitution.provenance;
      } else if (override?.selection?.kind === "custom_product") {
        if (!override.quantity) {
          issues.push({
            kind: "invalid_override",
            ingredientPath: currentPath,
            message: "Custom product selection requires an explicit batch quantity",
          });
          continue;
        }
        productId = override.selection.productId;
        selection = "custom_product";
        selectionStatus = override.selection.status;
        selectionProvenance = override.selection.provenance;
      }

      if (override?.quantity) quantity = { ...override.quantity };

      const targetUnit = input.preferredUseUnitForProduct?.(productId) ?? quantity.unit;
      const conversion = convertQuantity(
        quantity,
        targetUnit,
        [...(input.conversionEdgesForProduct?.(productId) ?? [])],
      );
      const status = combineStatus(selectionStatus, conversion.status);
      demands.push({
        ingredientPath: currentPath,
        productId,
        requested: quantity,
        conversion,
        status,
        selection,
        selectionId,
        selectionProvenance,
      });
    }
  };

  const root: RecipeRef = { id: input.recipe.id, version: input.recipe.version };
  visit(input.recipe, input.servings, [], [root]);

  for (const [key, override] of overrideByPath) {
    if (!usedOverrides.has(key)) {
      issues.push({ kind: "override_not_found", ingredientPath: [...override.ingredientPath] });
    }
  }

  let status: ConversionStatus = issues.length > 0 ? "incomplete" : "exact";
  for (const demand of demands) status = combineStatus(status, demand.status);
  return { status, demands, issues };
}
