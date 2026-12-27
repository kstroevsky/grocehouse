import { previewRecipeVersion, type RecipePreview, type RecipeSummary } from "../api/recipes";

// Refill a free slot immediately. One slow request should not stall the next group.
const MAX_IN_FLIGHT = 4;

export async function previewSavedRecipes(
  recipes: readonly RecipeSummary[],
  isCurrent: () => boolean,
  publish: (ready: RecipePreview[]) => void,
): Promise<void> {
  let ready: RecipePreview[] = [];
  let next = 0;
  let first = true;
  async function worker() {
    while (next < recipes.length && isCurrent()) {
      const recipe = recipes[next++]!;
      let preview: RecipePreview;
      try {
        preview = await previewRecipeVersion(recipe.id, recipe.version, recipe.servings);
      } catch {
        // Missing previews get individual retry controls when the scan finishes.
        continue;
      }
      if (!isCurrent()) return;
      ready.push(preview);
      // Publish the first result and the tail immediately. Group middle updates
      // so large collections do not force a full list render per response.
      if (first || ready.length >= MAX_IN_FLIGHT || next === recipes.length) {
        publish(ready);
        ready = [];
        first = false;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(MAX_IN_FLIGHT, recipes.length) }, worker));
  if (isCurrent() && ready.length) publish(ready);
}
