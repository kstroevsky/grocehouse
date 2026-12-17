import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  addRecipeShoppingRequestSchema,
  recipeCookRequestSchema,
  recipeDefinitionRequestSchema,
  recipePreviewRequestSchema,
} from "@groceries/contracts";
import type { AccessContext } from "../../household/accessContext.js";
import type { Database, DatabaseSession } from "../../db/client.js";
import { cookRecipe } from "../../recipes/recipeCooking.js";
import { previewRecipe, RecipePreviewProductReferenceError } from "../../recipes/recipePreview.js";
import {
  listLatestRecipes,
  listRecipeVersions,
  loadRecipeDefinition,
  RecipeReferenceError,
  RecipeVersionConflictError,
  saveRecipeDefinition,
} from "../../recipes/recipes.js";
import { createRecipeShoppingIntents } from "../../shopping/shoppingList.js";

interface RecipeRouteDependencies {
  db: Database;
  accessFor(request: FastifyRequest): AccessContext;
  loadPantry(db: DatabaseSession, householdId: string): Promise<unknown[]>;
  apiError(statusCode: number, message: string): Error & { statusCode: number };
}

export function registerRecipeRoutes(
  app: FastifyInstance,
  { db, accessFor, loadPantry, apiError }: RecipeRouteDependencies,
): void {
  app.get("/recipes", async (request) => {
    const access = accessFor(request);
    return { recipes: await listLatestRecipes(db, access.householdId) };
  });

  app.get<{ Params: { recipeId: string } }>("/recipes/:recipeId", async (request) => {
    const access = accessFor(request);
    const recipeId = request.params.recipeId.trim();
    if (!recipeId || recipeId.length > 200) throw apiError(400, "A recipe id is required");
    const recipe = await loadRecipeDefinition(db, access.householdId, recipeId);
    if (!recipe) throw apiError(404, `Recipe ${recipeId} was not found`);
    return { recipe };
  });

  app.get<{ Params: { recipeId: string } }>("/recipes/:recipeId/versions", async (request) => {
    const access = accessFor(request);
    const recipeId = request.params.recipeId.trim();
    if (!recipeId || recipeId.length > 200) throw apiError(400, "A recipe id is required");
    const versions = await listRecipeVersions(db, access.householdId, recipeId);
    if (versions.length === 0) throw apiError(404, `Recipe ${recipeId} was not found`);
    return { versions };
  });

  app.get<{ Params: { recipeId: string; version: string } }>(
    "/recipes/:recipeId/versions/:version",
    async (request) => {
      const access = accessFor(request);
      const recipeId = request.params.recipeId.trim();
      const version = Number(request.params.version);
      if (!recipeId || recipeId.length > 200) throw apiError(400, "A recipe id is required");
      if (!Number.isSafeInteger(version) || version <= 0) throw apiError(400, "Recipe version must be a positive integer");
      const recipe = await loadRecipeDefinition(db, access.householdId, recipeId, version);
      if (!recipe) throw apiError(404, `Recipe ${recipeId}@${version} was not found`);
      return { recipe };
    },
  );

  app.put<{ Params: { recipeId: string; version: string } }>(
    "/recipes/:recipeId/versions/:version",
    async (request) => {
      const access = accessFor(request);
      const recipeId = request.params.recipeId.trim();
      const version = Number(request.params.version);
      if (!recipeId || recipeId.length > 200) throw apiError(400, "A recipe id is required");
      if (!Number.isSafeInteger(version) || version <= 0) throw apiError(400, "Recipe version must be a positive integer");
      const parsed = recipeDefinitionRequestSchema.safeParse(request.body);
      if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid recipe definition");

      try {
        return await saveRecipeDefinition(db, access.householdId, {
          id: recipeId,
          version,
          ...parsed.data,
        });
      } catch (error) {
        if (error instanceof RecipeVersionConflictError) throw apiError(409, error.message);
        if (error instanceof RecipeReferenceError) {
          throw apiError(error.referenceKind === "product" ? 404 : 400, error.message);
        }
        throw error;
      }
    },
  );

  app.post<{ Params: { recipeId: string; version: string } }>(
    "/recipes/:recipeId/versions/:version/preview",
    async (request) => {
      const access = accessFor(request);
      const recipeId = request.params.recipeId.trim();
      const version = Number(request.params.version);
      if (!recipeId || recipeId.length > 200) throw apiError(400, "A recipe id is required");
      if (!Number.isSafeInteger(version) || version <= 0) throw apiError(400, "Recipe version must be a positive integer");
      const parsed = recipePreviewRequestSchema.safeParse(request.body);
      if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid recipe preview request");

      const recipe = await loadRecipeDefinition(db, access.householdId, recipeId, version);
      if (!recipe) throw apiError(404, `Recipe ${recipeId}@${version} was not found`);
      try {
        return { preview: await previewRecipe(db, access.householdId, recipe, parsed.data.servings, parsed.data.overrides) };
      } catch (error) {
        if (error instanceof RecipePreviewProductReferenceError) throw apiError(404, error.message);
        throw error;
      }
    },
  );

  app.post<{ Params: { recipeId: string; version: string } }>(
    "/recipes/:recipeId/versions/:version/cook",
    async (request) => {
      const access = accessFor(request);
      const recipeId = request.params.recipeId.trim();
      const version = Number(request.params.version);
      if (!recipeId || recipeId.length > 200) throw apiError(400, "A recipe id is required");
      if (!Number.isSafeInteger(version) || version <= 0) throw apiError(400, "Recipe version must be a positive integer");
      const parsed = recipeCookRequestSchema.safeParse(request.body);
      if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid recipe cooking request");
      const result = await cookRecipe(db, access, recipeId, version, parsed.data);
      return { result, pantry: await loadPantry(db, access.householdId) };
    },
  );

  app.post<{ Params: { recipeId: string; version: string } }>(
    "/recipes/:recipeId/versions/:version/shopping-intents",
    async (request) => {
      const access = accessFor(request);
      const recipeId = request.params.recipeId.trim();
      const version = Number(request.params.version);
      if (!recipeId || recipeId.length > 200) throw apiError(400, "A recipe id is required");
      if (!Number.isSafeInteger(version) || version <= 0) throw apiError(400, "Recipe version must be a positive integer");
      const parsed = addRecipeShoppingRequestSchema.safeParse(request.body);
      if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid recipe shopping request");
      const recipe = await loadRecipeDefinition(db, access.householdId, recipeId, version);
      if (!recipe) throw apiError(404, `Recipe ${recipeId}@${version} was not found`);
      try {
        return { result: await createRecipeShoppingIntents(db, access, recipe, parsed.data) };
      } catch (error) {
        if (error instanceof RecipePreviewProductReferenceError) throw apiError(404, error.message);
        throw error;
      }
    },
  );
}
