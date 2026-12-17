import {
  validateRecipeDefinition,
  type RecipeDefinition,
  type RecipeIngredient,
  type RecipeProductSubstitution,
  type Unit,
} from "@groceries/domain";
import type { Database, DatabaseSession } from "../db/client.js";

export class RecipeVersionConflictError extends Error {}

export class RecipeReferenceError extends Error {
  constructor(
    readonly referenceKind: "product" | "recipe",
    readonly reference: string,
  ) {
    super(`${referenceKind === "product" ? "Product" : "Recipe"} ${reference} was not found`);
  }
}

export interface RecipeSummary {
  id: string;
  version: number;
  name: string;
  servings: number;
}

interface RecipeVersionRow extends Record<string, unknown> {
  id: string;
  version: number | string;
  name: string;
  servings: number | string;
}

interface RecipeIngredientRow extends Record<string, unknown> {
  id: string;
  position: number | string;
  kind: "product" | "recipe";
  product_id: string | null;
  quantity: number | string | null;
  unit: Unit | null;
  subrecipe_id: string | null;
  subrecipe_version: number | string | null;
  subrecipe_servings: number | string | null;
}

interface RecipeSubstitutionRow extends Record<string, unknown> {
  ingredient_id: string;
  id: string;
  position: number | string;
  product_id: string;
  quantity: number | string;
  unit: Unit;
  status: "exact" | "estimated";
  provenance_kind: string;
  provenance_reference: string | null;
  provenance_note: string | null;
}

function canonicalRecipe(recipe: RecipeDefinition): string {
  return JSON.stringify({
    id: recipe.id,
    version: recipe.version,
    name: recipe.name,
    servings: recipe.servings,
    ingredients: recipe.ingredients.map((ingredient) => ingredient.kind === "product" ? {
      id: ingredient.id,
      kind: ingredient.kind,
      productId: ingredient.productId,
      quantity: ingredient.quantity,
      substitutions: ingredient.substitutions ?? [],
    } : {
      id: ingredient.id,
      kind: ingredient.kind,
      recipeId: ingredient.recipeId,
      recipeVersion: ingredient.recipeVersion,
      servings: ingredient.servings,
    }),
  });
}

export async function loadRecipeDefinition(
  db: DatabaseSession,
  householdId: string,
  recipeId: string,
  version?: number,
): Promise<RecipeDefinition | undefined> {
  const versionResult = await db.query<RecipeVersionRow>(
    version === undefined
      ? `SELECT id, version, name, servings
           FROM recipe_versions
          WHERE household_id=$1 AND id=$2
          ORDER BY version DESC
          LIMIT 1`
      : `SELECT id, version, name, servings
           FROM recipe_versions
          WHERE household_id=$1 AND id=$2 AND version=$3
          LIMIT 1`,
    version === undefined ? [householdId, recipeId] : [householdId, recipeId, version],
  );
  const row = versionResult.rows[0];
  if (!row) return undefined;
  const resolvedVersion = Number(row.version);

  const ingredientResult = await db.query<RecipeIngredientRow>(
    `SELECT id, position, kind, product_id, quantity, unit,
            subrecipe_id, subrecipe_version, subrecipe_servings
       FROM recipe_ingredients
      WHERE household_id=$1 AND recipe_id=$2 AND recipe_version=$3
      ORDER BY position`,
    [householdId, recipeId, resolvedVersion],
  );
  const substitutionResult = await db.query<RecipeSubstitutionRow>(
    `SELECT ingredient_id, id, position, product_id, quantity, unit, status,
            provenance_kind, provenance_reference, provenance_note
       FROM recipe_substitutions
      WHERE household_id=$1 AND recipe_id=$2 AND recipe_version=$3
      ORDER BY ingredient_id, position`,
    [householdId, recipeId, resolvedVersion],
  );

  const substitutionsByIngredient = new Map<string, RecipeProductSubstitution[]>();
  for (const substitution of substitutionResult.rows) {
    const values = substitutionsByIngredient.get(substitution.ingredient_id) ?? [];
    values.push({
      id: substitution.id,
      productId: substitution.product_id,
      quantity: { value: Number(substitution.quantity), unit: substitution.unit },
      status: substitution.status,
      provenance: {
        kind: substitution.provenance_kind,
        ...(substitution.provenance_reference ? { reference: substitution.provenance_reference } : {}),
        ...(substitution.provenance_note ? { note: substitution.provenance_note } : {}),
      },
    });
    substitutionsByIngredient.set(substitution.ingredient_id, values);
  }

  const ingredients: RecipeIngredient[] = ingredientResult.rows.map((ingredient) => {
    if (ingredient.kind === "product") {
      if (!ingredient.product_id || ingredient.quantity === null || !ingredient.unit) {
        throw new Error(`Recipe ingredient ${ingredient.id} has invalid product storage`);
      }
      const substitutions = substitutionsByIngredient.get(ingredient.id) ?? [];
      return {
        id: ingredient.id,
        kind: "product",
        productId: ingredient.product_id,
        quantity: { value: Number(ingredient.quantity), unit: ingredient.unit },
        ...(substitutions.length > 0 ? { substitutions } : {}),
      };
    }
    if (!ingredient.subrecipe_id || ingredient.subrecipe_version === null || ingredient.subrecipe_servings === null) {
      throw new Error(`Recipe ingredient ${ingredient.id} has invalid sub-recipe storage`);
    }
    return {
      id: ingredient.id,
      kind: "recipe",
      recipeId: ingredient.subrecipe_id,
      recipeVersion: Number(ingredient.subrecipe_version),
      servings: Number(ingredient.subrecipe_servings),
    };
  });

  const recipe: RecipeDefinition = {
    id: row.id,
    version: resolvedVersion,
    name: row.name,
    servings: Number(row.servings),
    ingredients,
  };
  validateRecipeDefinition(recipe);
  return recipe;
}

export async function listLatestRecipes(db: DatabaseSession, householdId: string): Promise<RecipeSummary[]> {
  const result = await db.query<RecipeVersionRow>(
    `SELECT id, version, name, servings
       FROM (
         SELECT id, version, name, servings,
                row_number() OVER (PARTITION BY id ORDER BY version DESC) AS rank
           FROM recipe_versions
          WHERE household_id=$1
       ) ranked
      WHERE rank=1
      ORDER BY lower(name), id`,
    [householdId],
  );
  return result.rows.map((row) => ({
    id: row.id,
    version: Number(row.version),
    name: row.name,
    servings: Number(row.servings),
  }));
}

export async function listRecipeVersions(
  db: DatabaseSession,
  householdId: string,
  recipeId: string,
): Promise<RecipeSummary[]> {
  const result = await db.query<RecipeVersionRow>(
    `SELECT id, version, name, servings
       FROM recipe_versions
      WHERE household_id=$1 AND id=$2
      ORDER BY version DESC`,
    [householdId, recipeId],
  );
  return result.rows.map((row) => ({
    id: row.id,
    version: Number(row.version),
    name: row.name,
    servings: Number(row.servings),
  }));
}

async function requireProductReferences(
  db: DatabaseSession,
  householdId: string,
  recipe: RecipeDefinition,
): Promise<void> {
  const productIds = new Set<string>();
  for (const ingredient of recipe.ingredients) {
    if (ingredient.kind !== "product") continue;
    productIds.add(ingredient.productId);
    for (const substitution of ingredient.substitutions ?? []) productIds.add(substitution.productId);
  }
  for (const productId of productIds) {
    const result = await db.query<{ id: string } & Record<string, unknown>>(
      `SELECT id
         FROM products
        WHERE id=$1 AND (owner_household_id IS NULL OR owner_household_id=$2)
        LIMIT 1`,
      [productId, householdId],
    );
    if (!result.rows[0]) throw new RecipeReferenceError("product", productId);
  }
}

async function requireRecipeReferences(
  db: DatabaseSession,
  householdId: string,
  recipe: RecipeDefinition,
): Promise<void> {
  const references = new Map<string, { id: string; version: number }>();
  for (const ingredient of recipe.ingredients) {
    if (ingredient.kind !== "recipe") continue;
    references.set(`${ingredient.recipeId}\0${ingredient.recipeVersion}`, {
      id: ingredient.recipeId,
      version: ingredient.recipeVersion,
    });
  }
  for (const reference of references.values()) {
    const result = await db.query<{ id: string } & Record<string, unknown>>(
      `SELECT id
         FROM recipe_versions
        WHERE household_id=$1 AND id=$2 AND version=$3
        LIMIT 1`,
      [householdId, reference.id, reference.version],
    );
    if (!result.rows[0]) {
      throw new RecipeReferenceError("recipe", `${reference.id}@${reference.version}`);
    }
  }
}

export async function saveRecipeDefinition(
  db: Database,
  householdId: string,
  recipe: RecipeDefinition,
): Promise<{ recipe: RecipeDefinition; created: boolean }> {
  validateRecipeDefinition(recipe);
  return db.transaction(async (tx) => {
    const existing = await loadRecipeDefinition(tx, householdId, recipe.id, recipe.version);
    if (existing) {
      if (canonicalRecipe(existing) !== canonicalRecipe(recipe)) {
        throw new RecipeVersionConflictError(`Recipe ${recipe.id}@${recipe.version} already exists with different content`);
      }
      return { recipe: existing, created: false };
    }

    await requireProductReferences(tx, householdId, recipe);
    await requireRecipeReferences(tx, householdId, recipe);
    await tx.query(
      `INSERT INTO recipe_versions(household_id, id, version, name, servings)
       VALUES($1,$2,$3,$4,$5)`,
      [householdId, recipe.id, recipe.version, recipe.name, recipe.servings],
    );

    for (const [position, ingredient] of recipe.ingredients.entries()) {
      if (ingredient.kind === "product") {
        await tx.query(
          `INSERT INTO recipe_ingredients(
             household_id, recipe_id, recipe_version, id, position, kind,
             product_id, quantity, unit
           ) VALUES($1,$2,$3,$4,$5,'product',$6,$7,$8)`,
          [
            householdId,
            recipe.id,
            recipe.version,
            ingredient.id,
            position,
            ingredient.productId,
            ingredient.quantity.value,
            ingredient.quantity.unit,
          ],
        );
        for (const [substitutionPosition, substitution] of (ingredient.substitutions ?? []).entries()) {
          await tx.query(
            `INSERT INTO recipe_substitutions(
               household_id, recipe_id, recipe_version, ingredient_id, id, position,
               product_id, quantity, unit, status,
               provenance_kind, provenance_reference, provenance_note
             ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
            [
              householdId,
              recipe.id,
              recipe.version,
              ingredient.id,
              substitution.id,
              substitutionPosition,
              substitution.productId,
              substitution.quantity.value,
              substitution.quantity.unit,
              substitution.status,
              substitution.provenance.kind,
              substitution.provenance.reference ?? null,
              substitution.provenance.note ?? null,
            ],
          );
        }
      } else {
        await tx.query(
          `INSERT INTO recipe_ingredients(
             household_id, recipe_id, recipe_version, id, position, kind,
             subrecipe_id, subrecipe_version, subrecipe_servings
           ) VALUES($1,$2,$3,$4,$5,'recipe',$6,$7,$8)`,
          [
            householdId,
            recipe.id,
            recipe.version,
            ingredient.id,
            position,
            ingredient.recipeId,
            ingredient.recipeVersion,
            ingredient.servings,
          ],
        );
      }
    }

    return { recipe, created: true };
  });
}
