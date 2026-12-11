import { z } from "zod";

import { unitSchema } from "./common.js";



export const externalProductSearchRequestSchema = z.object({ query: z.string().trim().min(2).max(100) });

export const externalProductImportRequestSchema = z.object({ barcode: z.string().trim().min(1).max(32) });

export const createManualProductRequestSchema = z.object({
  displayName: z.string()
    .transform((value) => value.trim().replace(/\s+/g, " "))
    .pipe(z.string().min(1).max(150)),
}).strict();

export type CreateManualProductRequest = z.infer<typeof createManualProductRequestSchema>;

const manualNutrimentsSchema = z.object({
  "energy-kcal_100g": z.number().finite().nonnegative().nullable(),
  proteins_100g: z.number().finite().nonnegative().nullable(),
  fat_100g: z.number().finite().nonnegative().nullable(),
  carbohydrates_100g: z.number().finite().nonnegative().nullable(),
}).strict().refine(
  (value) => Object.values(value).some((nutrient) => nutrient !== null),
  "At least one per-100g nutrient must be supplied",
);

export const manualProductFieldRequestSchema = z.discriminatedUnion("fieldName", [
  z.object({
    fieldName: z.literal("ingredients"),
    value: z.string().trim().min(1).max(8000),
  }).strict(),
  z.object({
    fieldName: z.literal("allergens"),
    value: z.string().trim().min(1).max(2000),
  }).strict(),
  z.object({
    fieldName: z.literal("nutriments"),
    value: manualNutrimentsSchema,
  }).strict(),
]);

export type ManualProductFieldRequest = z.infer<typeof manualProductFieldRequestSchema>;

export const usdaSearchRequestSchema = z.object({ query: z.string().trim().min(2).max(100) });

export const usdaMapRequestSchema = z.object({ fdcId: z.number().int().positive() });

export const conversionProvenanceSchema = z.object({
  kind: z.string().trim().min(1).max(100),
  reference: z.string().trim().min(1).max(500).optional(),
  note: z.string().trim().min(1).max(1000).optional(),
});

export const productConversionEdgeRequestSchema = z.object({
  id: z.string().trim().min(1).max(200),
  fromUnit: unitSchema,
  toUnit: unitSchema,
  factor: z.number().positive().finite().optional(),
  status: z.enum(["exact", "estimated", "incomplete"]),
  provenance: conversionProvenanceSchema,
}).superRefine((edge, context) => {
  if (edge.fromUnit === edge.toUnit) {
    context.addIssue({ code: "custom", message: "Conversion edge units must differ", path: ["toUnit"] });
  }
  if (edge.status === "incomplete" && edge.factor !== undefined) {
    context.addIssue({ code: "custom", message: "Incomplete conversion edges cannot define a factor", path: ["factor"] });
  }
  if (edge.status !== "incomplete" && edge.factor === undefined) {
    context.addIssue({ code: "custom", message: "Complete conversion edges require a factor", path: ["factor"] });
  }
});

export type ProductConversionEdgeRequest = z.infer<typeof productConversionEdgeRequestSchema>;

export const productUnitPreferencesRequestSchema = z.object({
  preferredUseUnit: unitSchema.nullable(),
  preferredShoppingUnit: unitSchema.nullable(),
});

export type ProductUnitPreferencesRequest = z.infer<typeof productUnitPreferencesRequestSchema>;
