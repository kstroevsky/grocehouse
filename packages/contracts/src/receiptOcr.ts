import { z } from "zod";
import type {
  NormalizedReceiptOcrObservation,
  NormalizedReceiptOcrResult,
} from "@groceries/domain";

export const normalizedReceiptOcrObservationSchema = z.object({
  text: z.string().min(1).max(1_000),
  alternatives: z.array(z.string().min(1).max(1_000)).max(8).optional(),
  confidence: z.number().min(0).max(1).optional(),
  totalRecovery: z.boolean().optional(),
  page: z.number().int().min(0).max(100).optional(),
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  width: z.number().min(0).max(1),
  height: z.number().min(0).max(1),
}).strict().superRefine((observation, context) => {
  if (observation.x + observation.width > 1.000001) {
    context.addIssue({ code: "custom", path: ["width"], message: "Observation must fit inside the normalized page" });
  }
  if (observation.y + observation.height > 1.000001) {
    context.addIssue({ code: "custom", path: ["height"], message: "Observation must fit inside the normalized page" });
  }
}) satisfies z.ZodType<NormalizedReceiptOcrObservation>;

export const normalizedReceiptOcrResultSchema = z.object({
  provider: z.string().trim().min(1).max(80),
  coordinateSystem: z.literal("normalized-bottom-left"),
  capturedAt: z.string().max(64).optional(),
  observations: z.array(normalizedReceiptOcrObservationSchema).min(1).max(500),
}).strict() satisfies z.ZodType<NormalizedReceiptOcrResult>;

export type NormalizedReceiptOcrObservationPayload = z.infer<typeof normalizedReceiptOcrObservationSchema>;
export type NormalizedReceiptOcrResultPayload = z.infer<typeof normalizedReceiptOcrResultSchema>;
