import { z } from "zod";

import { quantitySchema } from "./common.js";

import { recipeBatchIngredientOverrideRequestSchema } from "./recipes.js";



export const createShoppingIntentRequestSchema = z.object({
  operationId: z.string().min(8),
  productId: z.string().trim().min(1).max(500),
  quantity: quantitySchema.optional(),
  note: z.string().trim().min(1).max(1000).optional(),
  eventAt: z.string().datetime().optional(),
});

export type CreateShoppingIntentRequest = z.infer<typeof createShoppingIntentRequestSchema>;

export const createDepletionShoppingIntentRequestSchema = z.object({
  operationId: z.string().min(8),
  quantity: quantitySchema.optional(),
  note: z.string().trim().min(1).max(1000).optional(),
  eventAt: z.string().datetime().optional(),
});

export type CreateDepletionShoppingIntentRequest = z.infer<typeof createDepletionShoppingIntentRequestSchema>;

export const addRecipeShoppingRequestSchema = z.object({
  operationId: z.string().min(8),
  servings: z.number().positive().finite(),
  overrides: z.array(recipeBatchIngredientOverrideRequestSchema).max(200).optional(),
  eventAt: z.string().datetime().optional(),
}).superRefine((request, context) => {
  const paths = new Set<string>();
  for (const [index, override] of (request.overrides ?? []).entries()) {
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

export type AddRecipeShoppingRequest = z.infer<typeof addRecipeShoppingRequestSchema>;

export const resolveShoppingIntentRequestSchema = z.object({
  operationId: z.string().min(8),
  resolution: z.enum(["completed", "no_longer_needed", "dismissed"]),
  eventAt: z.string().datetime().optional(),
});

export type ResolveShoppingIntentRequest = z.infer<typeof resolveShoppingIntentRequestSchema>;

export const updateShoppingIntentRequestSchema = z.object({
  operationId: z.string().min(8),
  expectedUpdatedAt: z.string().datetime(),
  quantity: quantitySchema.nullable(),
  note: z.string().trim().min(1).max(1000).nullable(),
  eventAt: z.string().datetime().optional(),
});

export type UpdateShoppingIntentRequest = z.infer<typeof updateShoppingIntentRequestSchema>;

export const minimumStockRuleRequestSchema = z.object({
  operationId: z.string().min(8),
  minimum: quantitySchema,
  target: quantitySchema.optional(),
  eventAt: z.string().datetime().optional(),
}).superRefine((request, context) => {
  if (!request.target) return;
  if (request.target.unit !== request.minimum.unit) {
    context.addIssue({
      code: "custom",
      message: "Minimum-stock target must use the same unit as the minimum",
      path: ["target", "unit"],
    });
  }
  if (request.target.value < request.minimum.value) {
    context.addIssue({
      code: "custom",
      message: "Minimum-stock target cannot be lower than the minimum",
      path: ["target", "value"],
    });
  }
});

export type MinimumStockRuleRequest = z.infer<typeof minimumStockRuleRequestSchema>;

export const deleteMinimumStockRuleRequestSchema = z.object({
  operationId: z.string().min(8),
  eventAt: z.string().datetime().optional(),
});

export type DeleteMinimumStockRuleRequest = z.infer<typeof deleteMinimumStockRuleRequestSchema>;

export const refreshMinimumStockRequestSchema = z.object({
  operationId: z.string().min(8),
  eventAt: z.string().datetime().optional(),
});

export type RefreshMinimumStockRequest = z.infer<typeof refreshMinimumStockRequestSchema>;
