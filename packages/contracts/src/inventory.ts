import { z } from "zod";



export const stockActionRequestSchema = z.object({
  operationId: z.string().min(8),
  kind: z.enum(["consume", "discard"]),
  expectedRemaining: z.number().nonnegative().optional(),
  quantity: z.number().positive(),
  unit: z.enum(["piece", "g", "ml"]),
  reason: z.enum(["cooking", "direct_use", "spoilage", "waste", "other"]).optional(),
  approximate: z.boolean().optional(),
  eventAt: z.string().datetime().optional(),
}).superRefine((body, ctx) => {
  if ((body.kind === "consume" && (body.reason === "spoilage" || body.reason === "waste"))
    || (body.kind === "discard" && (body.reason === "cooking" || body.reason === "direct_use"))) {
    ctx.addIssue({ code: "custom", path: ["reason"], message: `Reason is incompatible with ${body.kind}` });
  }
});

export type StockActionRequest = z.infer<typeof stockActionRequestSchema>;
export type StockMovementReason = NonNullable<StockActionRequest["reason"]>;
export type StockActionEvidence = Pick<StockActionRequest, "reason" | "approximate">;

export const correctStockRequestSchema = z.object({
  operationId: z.string().min(8),
  expectedRemaining: z.number().nonnegative(),
  correctedRemaining: z.number().nonnegative(),
  unit: z.enum(["piece", "g", "ml"]),
  eventAt: z.string().datetime().optional(),
});

export type CorrectStockRequest = z.infer<typeof correctStockRequestSchema>;

const lotLocationSchema = z.string().trim().min(1).max(200)
  .refine((value) => !/[\x00-\x1f\x7f]/.test(value), "Location cannot contain control characters");

export const relocateLotRequestSchema = z.object({
  operationId: z.string().min(8),
  expectedRemaining: z.number().positive(),
  expectedLocation: z.string().nullable(),
  location: lotLocationSchema.nullable(),
  eventAt: z.string().datetime().optional(),
});

export type RelocateLotRequest = z.infer<typeof relocateLotRequestSchema>;

const calendarDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}, "Invalid calendar date");

export const openLotRequestSchema = z.object({
  operationId: z.string().min(8),
  eventAt: z.string().datetime().optional(),
});

export const recordPrintedExpiryRequestSchema = z.object({
  operationId: z.string().min(8),
  date: calendarDateSchema,
  source: z.string().trim().min(1).max(100),
  eventAt: z.string().datetime().optional(),
});

export const printedLabelCommandSchema = z.object({
  lotId: z.string().min(1),
  date: calendarDateSchema,
  labelType: z.enum(["use_by", "best_before"]),
  expected: z.object({ date: calendarDateSchema, revision: z.number().int().min(0).max(2147483646) }).strict().nullable(),
}).strict();

export type PrintedLabelCommand = z.infer<typeof printedLabelCommandSchema>;

export const recordFreshnessAssessmentRequestSchema = z.object({
  operationId: z.string().min(8),
  assessment: z.enum(["fresh", "use_soon", "spoiled"]),
  note: z.string().trim().min(1).max(500).optional(),
  eventAt: z.string().datetime().optional(),
});

export const undoMovementRequestSchema = z.object({
  operationId: z.string().min(8),
  eventAt: z.string().datetime().optional(),
});

export type UndoMovementRequest = z.infer<typeof undoMovementRequestSchema>;
