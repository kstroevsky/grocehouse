import type {
  RecipeAvailabilityResult,
  RecipeBatchIngredientOverride,
  RecipeDefinition,
} from "@groceries/domain";
import { requestJson } from "./request";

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

export async function fetchRecipes(): Promise<RecipeSummary[]> {
  const response = await requestJson<{ recipes: RecipeSummary[] }>("/recipes");
  return response.recipes;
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
