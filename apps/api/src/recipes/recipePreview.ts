import {
  deriveRecipeAvailability,
  deriveRecipeDemand,
  deriveShoppingRequirements,
  type DerivedShoppingRequirementsResult,
  type RecipeAvailabilityResult,
  type RecipeBatchIngredientOverride,
  type RecipeDefinition,
  type RecipeDemandResult,
  type RecipeRef,
} from "@groceries/domain";
import type { DatabaseSession } from "../db/client.js";
import { loadProductConversionSettings, type ProductConversionSettings } from "../products/productConversions.js";
import { loadRecipeDefinition } from "./recipes.js";
import { loadUsableStockLots } from "../inventory/usableStock.js";

export class RecipePreviewProductReferenceError extends Error {
  constructor(readonly productId: string) {
    super(`Product ${productId} was not found`);
  }
}

export interface RecipePreviewResult {
  recipe: Pick<RecipeDefinition, "id" | "version" | "name">;
  servings: number;
  demand: RecipeDemandResult;
  availability: RecipeAvailabilityResult;
  shopping: DerivedShoppingRequirementsResult;
}

function recipeKey(ref: RecipeRef): string {
  return `${ref.id}@${ref.version}`;
}

async function loadRecipeGraph(
  db: DatabaseSession,
  householdId: string,
  root: RecipeDefinition,
): Promise<Map<string, RecipeDefinition>> {
  const recipes = new Map<string, RecipeDefinition>();

  const visit = async (recipe: RecipeDefinition): Promise<void> => {
    const key = recipeKey(recipe);
    if (recipes.has(key)) return;
    recipes.set(key, recipe);

    for (const ingredient of recipe.ingredients) {
      if (ingredient.kind !== "recipe") continue;
      const ref = { id: ingredient.recipeId, version: ingredient.recipeVersion };
      if (recipes.has(recipeKey(ref))) continue;
      const nested = await loadRecipeDefinition(db, householdId, ref.id, ref.version);
      if (nested) await visit(nested);
    }
  };

  await visit(root);
  return recipes;
}

function candidateProductIds(
  recipes: Iterable<RecipeDefinition>,
  overrides: readonly RecipeBatchIngredientOverride[],
): string[] {
  const ids = new Set<string>();
  for (const recipe of recipes) {
    for (const ingredient of recipe.ingredients) {
      if (ingredient.kind !== "product") continue;
      ids.add(ingredient.productId);
      for (const substitution of ingredient.substitutions ?? []) ids.add(substitution.productId);
    }
  }
  for (const override of overrides) {
    if (override.selection?.kind === "custom_product") ids.add(override.selection.productId);
  }
  return [...ids].sort();
}

async function loadConversionSettings(
  db: DatabaseSession,
  householdId: string,
  productIds: readonly string[],
): Promise<Map<string, ProductConversionSettings>> {
  const settings = new Map<string, ProductConversionSettings>();
  for (const productId of productIds) {
    settings.set(productId, await loadProductConversionSettings(db, householdId, productId));
  }
  return settings;
}

async function requireAccessibleDemandProducts(
  db: DatabaseSession,
  householdId: string,
  productIds: Iterable<string>,
): Promise<void> {
  for (const productId of new Set(productIds)) {
    const result = await db.query<{ id: string } & Record<string, unknown>>(
      `SELECT id
         FROM products
        WHERE id=$1
          AND (owner_household_id IS NULL OR owner_household_id=$2)
        LIMIT 1`,
      [productId, householdId],
    );
    if (!result.rows[0]) throw new RecipePreviewProductReferenceError(productId);
  }
}

export async function previewRecipe(
  db: DatabaseSession,
  householdId: string,
  recipe: RecipeDefinition,
  servings: number,
  overrides: RecipeBatchIngredientOverride[] = [],
): Promise<RecipePreviewResult> {
  const recipeGraph = await loadRecipeGraph(db, householdId, recipe);
  const possibleProductIds = candidateProductIds(recipeGraph.values(), overrides);
  const settings = await loadConversionSettings(db, householdId, possibleProductIds);
  const demand = deriveRecipeDemand({
    recipe,
    servings,
    overrides,
    resolveRecipe: (ref) => recipeGraph.get(recipeKey(ref)),
    conversionEdgesForProduct: (productId) => settings.get(productId)?.edges ?? [],
    preferredUseUnitForProduct: (productId) => settings.get(productId)?.preferences.preferredUseUnit ?? undefined,
  });

  const demandedProductIds = [...new Set(demand.demands.map((item) => item.productId))].sort();
  await requireAccessibleDemandProducts(db, householdId, demandedProductIds);
  const lots = await loadUsableStockLots(db, householdId, demandedProductIds);
  const availability = deriveRecipeAvailability({
    demand,
    lots,
    conversionEdgesForProduct: (productId) => settings.get(productId)?.edges ?? [],
  });
  const shopping = deriveShoppingRequirements({
    sources: [{
      recipe: { id: recipe.id, version: recipe.version },
      recipeServings: recipe.servings,
      servings,
      demand,
      availability,
    }],
    conversionEdgesForProduct: (productId) => settings.get(productId)?.edges ?? [],
    preferredShoppingUnitForProduct: (productId) =>
      settings.get(productId)?.preferences.preferredShoppingUnit ?? undefined,
  });

  return {
    recipe: { id: recipe.id, version: recipe.version, name: recipe.name },
    servings,
    demand,
    availability,
    shopping,
  };
}
