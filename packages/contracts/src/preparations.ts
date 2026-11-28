import { z } from "zod";

import { stockUnitSchema } from "./common.js";



export const preparedDishEatRequestSchema = z.object({
  operationId: z.string().min(8),
  expectedRemaining: z.number().nonnegative().finite(),
  quantity: z.number().positive().finite(),
  unit: stockUnitSchema,
  memberId: z.string().trim().min(1).max(500).optional(),
  eventAt: z.string().datetime().optional(),
});

export type PreparedDishEatRequest = z.infer<typeof preparedDishEatRequestSchema>;

export const preparedDishCloseRequestSchema = z.object({
  operationId: z.string().min(8),
  expectedRemaining: z.number().positive().finite(),
  eventAt: z.string().datetime().optional(),
});

export type PreparedDishCloseRequest = z.infer<typeof preparedDishCloseRequestSchema>;

export const preparedDishFreezeRequestSchema = z.object({
  operationId: z.string().min(8),
  expectedRemaining: z.number().positive().finite(),
  eventAt: z.string().datetime().optional(),
});

export type PreparedDishFreezeRequest = z.infer<typeof preparedDishFreezeRequestSchema>;
