import type {
  NormalizedQuantity,
  RecipeAvailabilityResult,
  RecipeBatchIngredientOverride,
  RecipeDefinition,
} from "@groceries/domain";
import { requestJson } from "./request";
import type { PantryItem } from "./types";

export interface RecipeSummary {
  id: string;
  version: number;
  name: string;
  servings: number;
}

export interface RecipePreview {
  recipe: Pick<RecipeDefinition, "id" | "version" | "name">;
  servings: number;
  availability: RecipeAvailabilityResult;
}

export interface RecipeFreshCookInput {
  ingredientPath: string[];
  lotId: string;
  expectedRemaining: number;
  expectedEvidence?: string;
  quantity: number;
  unit: NormalizedQuantity["unit"];
}

export interface RecipeLinkedCookInput {
  ingredientPath: string[];
  linkedMovementId: string;
}

export type RecipeCookInput = RecipeFreshCookInput | RecipeLinkedCookInput;

export interface RecipeCookRequest {
  operationId: string;
  servings: number;
  overrides?: RecipeBatchIngredientOverride[];
  inputs: RecipeCookInput[];
  output: {
    productId?: string;
    displayName?: string;
    quantity: number;
    unit: NormalizedQuantity["unit"];
    location?: string;
  };
  eventAt?: string;
}

export interface RecipeCookingResult {
  preparationId: string;
  recipeId: string;
  recipeVersion: number;
  servings: number;
  status: "exact" | "estimated" | "incomplete";
  output: {
    quantity: number;
    unit: NormalizedQuantity["unit"];
    location?: string;
  };
}

export interface RecipeCookResponse {
  result: RecipeCookingResult;
  pantry: PantryItem[];
}

export async function fetchRecipes(): Promise<RecipeSummary[]> {
  const response = await requestJson<{ recipes: RecipeSummary[] }>("/recipes");
  return response.recipes;
}

export async function fetchRecipeVersions(recipeId: string): Promise<RecipeSummary[]> {
  const response = await requestJson<{ versions: RecipeSummary[] }>(
    `/recipes/${encodeURIComponent(recipeId)}/versions`,
  );
  return response.versions;
}

export async function fetchRecipeVersion(recipeId: string, version: number): Promise<RecipeDefinition> {
  const response = await requestJson<{ recipe: RecipeDefinition }>(
    `/recipes/${encodeURIComponent(recipeId)}/versions/${version}`,
  );
  return response.recipe;
}

export async function fetchRecipeVersionGraph(recipeId: string, version: number): Promise<RecipeDefinition[]> {
  const definitions: RecipeDefinition[] = [];
  const pending = [{ id: recipeId, version }];
  const seen = new Set<string>();

  while (pending.length > 0) {
    const reference = pending.shift()!;
    const key = `${reference.id}\0${reference.version}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const definition = await fetchRecipeVersion(reference.id, reference.version);
    definitions.push(definition);
    for (const ingredient of definition.ingredients) {
      if (ingredient.kind !== "recipe") continue;
      pending.push({ id: ingredient.recipeId, version: ingredient.recipeVersion });
    }
  }

  return definitions;
}

export async function saveRecipeVersion(recipe: RecipeDefinition): Promise<{ recipe: RecipeDefinition; created: boolean }> {
  const response = await requestJson<{ recipe: RecipeDefinition; created: boolean }>(
    `/recipes/${encodeURIComponent(recipe.id)}/versions/${recipe.version}`,
    {
      method: "PUT",
      body: JSON.stringify({
        name: recipe.name,
        servings: recipe.servings,
        ingredients: recipe.ingredients,
      }),
    },
  );
  return response;
}

export async function previewRecipeVersion(
  recipeId: string,
  version: number,
  servings: number,
  overrides?: RecipeBatchIngredientOverride[],
): Promise<RecipePreview> {
  const response = await requestJson<{ preview: RecipePreview }>(
    `/recipes/${encodeURIComponent(recipeId)}/versions/${version}/preview`,
    {
      method: "POST",
      body: JSON.stringify({ servings, ...(overrides ? { overrides } : {}) }),
    },
  );
  return response.preview;
}

export function cookRecipeVersion(
  recipeId: string,
  version: number,
  request: RecipeCookRequest,
): Promise<RecipeCookResponse> {
  return requestJson<RecipeCookResponse>(
    `/recipes/${encodeURIComponent(recipeId)}/versions/${version}/cook`,
    {
      method: "POST",
      body: JSON.stringify(request),
    },
  );
}
