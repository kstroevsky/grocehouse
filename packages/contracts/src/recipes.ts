import { z } from "zod";

import { quantitySchema, stockUnitSchema } from "./common.js";

import { conversionProvenanceSchema } from "./products.js";



export const recipeProductSubstitutionRequestSchema = z.object({
  id: z.string().trim().min(1).max(200),
  productId: z.string().trim().min(1).max(200),
  quantity: quantitySchema,
  status: z.enum(["exact", "estimated"]),
  provenance: conversionProvenanceSchema,
});

export const recipeIngredientRequestSchema = z.discriminatedUnion("kind", [
  z.object({
    id: z.string().trim().min(1).max(200),
    kind: z.literal("product"),
    productId: z.string().trim().min(1).max(200),
    quantity: quantitySchema,
    substitutions: z.array(recipeProductSubstitutionRequestSchema).max(50).optional(),
  }),
  z.object({
    id: z.string().trim().min(1).max(200),
    kind: z.literal("recipe"),
    recipeId: z.string().trim().min(1).max(200),
    recipeVersion: z.number().int().positive(),
    servings: z.number().positive().finite(),
  }),
]);

export const recipeDefinitionRequestSchema = z.object({
  name: z.string().trim().min(1).max(200),
  servings: z.number().positive().finite(),
  ingredients: z.array(recipeIngredientRequestSchema).max(200),
}).superRefine((recipe, context) => {
  const ingredientIds = new Set<string>();
  for (const [ingredientIndex, ingredient] of recipe.ingredients.entries()) {
    if (ingredientIds.has(ingredient.id)) {
      context.addIssue({
        code: "custom",
        message: `Duplicate recipe ingredient id: ${ingredient.id}`,
        path: ["ingredients", ingredientIndex, "id"],
      });
    }
    ingredientIds.add(ingredient.id);
    if (ingredient.kind !== "product") continue;

    const substitutionIds = new Set<string>();
    for (const [substitutionIndex, substitution] of (ingredient.substitutions ?? []).entries()) {
      if (substitutionIds.has(substitution.id)) {
        context.addIssue({
          code: "custom",
          message: `Duplicate substitution id: ${substitution.id}`,
          path: ["ingredients", ingredientIndex, "substitutions", substitutionIndex, "id"],
        });
      }
      substitutionIds.add(substitution.id);
    }
  }
});

export type RecipeDefinitionRequest = z.infer<typeof recipeDefinitionRequestSchema>;

export const recipeBatchSelectionRequestSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("substitution"),
    substitutionId: z.string().trim().min(1).max(200),
  }),
  z.object({
    kind: z.literal("custom_product"),
    productId: z.string().trim().min(1).max(200),
    status: z.enum(["exact", "estimated"]),
    provenance: conversionProvenanceSchema,
  }),
]);

export const recipeBatchIngredientOverrideRequestSchema = z.object({
  ingredientPath: z.array(z.string().trim().min(1).max(200)).min(1).max(50),
  selection: recipeBatchSelectionRequestSchema.optional(),
  quantity: quantitySchema.optional(),
});

export const recipePreviewRequestSchema = z.object({
  servings: z.number().positive().finite(),
  overrides: z.array(recipeBatchIngredientOverrideRequestSchema).max(200).optional(),
}).superRefine((preview, context) => {
  const paths = new Set<string>();
  for (const [index, override] of (preview.overrides ?? []).entries()) {
    const key = JSON.stringify(override.ingredientPath);
    if (paths.has(key)) {
      context.addIssue({
        code: "custom",
        message: `Duplicate recipe override path: ${override.ingredientPath.join("/")}`,
        path: ["overrides", index, "ingredientPath"],
      });
    }
    paths.add(key);
  }
});

export type RecipePreviewRequest = z.infer<typeof recipePreviewRequestSchema>;

const recipeFreshCookInputRequestSchema = z.object({
  ingredientPath: z.array(z.string().trim().min(1).max(200)).min(1).max(50),
  lotId: z.string().trim().min(1).max(500),
  expectedRemaining: z.number().nonnegative().finite(),
  expectedEvidence: z.string().min(1).max(128).optional(),
  quantity: z.number().positive().finite(),
  unit: stockUnitSchema,
});

const recipeLinkedCookInputRequestSchema = z.object({
  ingredientPath: z.array(z.string().trim().min(1).max(200)).min(1).max(50),
  linkedMovementId: z.string().trim().min(1).max(500),
});

export const recipeCookInputRequestSchema = z.union([
  recipeFreshCookInputRequestSchema,
  recipeLinkedCookInputRequestSchema,
]);

export const recipeCookRequestSchema = z.object({
  operationId: z.string().min(8),
  servings: z.number().positive().finite(),
  overrides: z.array(recipeBatchIngredientOverrideRequestSchema).max(200).optional(),
  inputs: z.array(recipeCookInputRequestSchema).min(1).max(500),
  output: z.object({
    productId: z.string().trim().min(1).max(500).optional(),
    displayName: z.string().trim().min(1).max(200).optional(),
    quantity: z.number().positive().finite(),
    unit: stockUnitSchema,
    location: z.string().trim().min(1).max(200).optional(),
  }),
  eventAt: z.string().datetime().optional(),
}).superRefine((request, context) => {
  const overridePaths = new Set<string>();
  for (const [index, override] of (request.overrides ?? []).entries()) {
    const key = JSON.stringify(override.ingredientPath);
    if (overridePaths.has(key)) {
      context.addIssue({
        code: "custom",
        message: `Duplicate recipe override path: ${override.ingredientPath.join("/")}`,
        path: ["overrides", index, "ingredientPath"],
      });
    }
    overridePaths.add(key);
  }

  const inputKeys = new Set<string>();
  const linkedMovementIds = new Set<string>();
  for (const [index, input] of request.inputs.entries()) {
    if ("linkedMovementId" in input) {
      if (linkedMovementIds.has(input.linkedMovementId)) {
        context.addIssue({
          code: "custom",
          message: `Duplicate linked recipe movement: ${input.linkedMovementId}`,
          path: ["inputs", index, "linkedMovementId"],
        });
      }
      linkedMovementIds.add(input.linkedMovementId);
      continue;
    }
    const key = JSON.stringify([input.ingredientPath, input.lotId]);
    if (inputKeys.has(key)) {
      context.addIssue({
        code: "custom",
        message: `Duplicate recipe input lot for path: ${input.ingredientPath.join("/")}`,
        path: ["inputs", index, "lotId"],
      });
    }
    inputKeys.add(key);
  }
});

export type RecipeCookRequest = z.infer<typeof recipeCookRequestSchema>;
