import { z } from "zod";
import { retainsInputFields } from "./durableCommandValidation.js";
import { recipeCookRequestSchema } from "./recipes.js";
import {
  preparedDishEatRequestSchema,
  preparedDishCloseRequestSchema,
  preparedDishFreezeRequestSchema,
} from "./preparations.js";

// A durable mobile command retains the complete server request. Its identity
// and event time must agree with the outer outbox row, including after transfer.
export const preparationCommandSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("cook"),
    recipeId: z.string().min(1),
    recipeVersion: z.number().int().positive(),
    request: recipeCookRequestSchema,
  }).strict(),
  z.object({
    action: z.literal("eat"),
    preparationId: z.string().min(1),
    request: preparedDishEatRequestSchema,
  }).strict(),
  z.object({
    action: z.literal("close"),
    preparationId: z.string().min(1),
    request: preparedDishCloseRequestSchema,
  }).strict(),
  z.object({
    action: z.literal("freeze"),
    preparationId: z.string().min(1),
    request: preparedDishFreezeRequestSchema,
  }).strict(),
]);

export type PreparationCommand = z.infer<typeof preparationCommandSchema>;

export function parsePreparationCommand(payload: unknown, operationId: string, eventAt: string): PreparationCommand | null {
  const parsed = preparationCommandSchema.safeParse(payload);
  if (!parsed.success || parsed.data.request.operationId !== operationId || parsed.data.request.eventAt !== eventAt
    || !retainsInputFields(payload, parsed.data)) return null;
  return parsed.data;
}
