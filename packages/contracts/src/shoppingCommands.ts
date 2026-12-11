import { z } from "zod";
import { retainsInputFields } from "./durableCommandValidation.js";
import {
  addRecipeShoppingRequestSchema,
  createDepletionShoppingIntentRequestSchema,
  createShoppingIntentRequestSchema,
  deleteMinimumStockRuleRequestSchema,
  minimumStockRuleRequestSchema,
  refreshMinimumStockRequestSchema,
  resolveShoppingIntentRequestSchema,
  updateShoppingIntentRequestSchema,
} from "./shopping.js";

const resourceId = z.string().min(1).max(500);

export const shoppingCommandSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), request: createShoppingIntentRequestSchema }).strict(),
  z.object({ action: z.literal("recipe"), recipeId: resourceId, recipeVersion: z.number().int().positive(), request: addRecipeShoppingRequestSchema }).strict(),
  z.object({ action: z.literal("depletion"), movementId: resourceId, request: createDepletionShoppingIntentRequestSchema }).strict(),
  z.object({ action: z.literal("resolve"), intentId: resourceId, request: resolveShoppingIntentRequestSchema }).strict(),
  z.object({ action: z.literal("edit"), intentId: resourceId, request: updateShoppingIntentRequestSchema }).strict(),
  z.object({ action: z.literal("save_rule"), productId: resourceId, request: minimumStockRuleRequestSchema }).strict(),
  z.object({ action: z.literal("remove_rule"), productId: resourceId, request: deleteMinimumStockRuleRequestSchema }).strict(),
  z.object({ action: z.literal("refresh"), request: refreshMinimumStockRequestSchema }).strict(),
]);

export type ShoppingCommand = z.infer<typeof shoppingCommandSchema>;

export function parseShoppingCommand(payload: unknown, operationId: string, eventAt: string): ShoppingCommand | null {
  const parsed = shoppingCommandSchema.safeParse(payload);
  if (!parsed.success || parsed.data.request.operationId !== operationId || parsed.data.request.eventAt !== eventAt
    || !retainsInputFields(payload, parsed.data)) return null;
  return parsed.data;
}
