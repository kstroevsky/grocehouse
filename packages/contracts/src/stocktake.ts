import { z } from "zod";



export const createStocktakeRequestSchema = z.object({
  sessionId: z.string().trim().min(8).max(80).regex(/^[A-Za-z0-9._:-]+$/),
  locationScope: z.string().trim().min(1).max(200).optional(),
});

export type CreateStocktakeRequest = z.infer<typeof createStocktakeRequestSchema>;

export const stocktakeObservationViewTypeSchema = z.enum([
  "overview",
  "perspective",
  "package",
  "barcode",
  "label",
]);

export const uploadStocktakeObservationQuerySchema = z.object({
  observationId: z.string().trim().min(8).max(200).regex(/^[A-Za-z0-9._:-]+$/),
  viewType: stocktakeObservationViewTypeSchema,
  capturedAt: z.string().datetime().optional(),
});

export type UploadStocktakeObservationQuery = z.infer<typeof uploadStocktakeObservationQuerySchema>;

export const stocktakePhotoQuantitySchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("unknown") }),
  z.object({
    status: z.literal("observed"),
    value: z.number().nonnegative(),
    unit: z.enum(["piece", "g", "ml"]),
  }),
  z.object({
    status: z.literal("estimated"),
    value: z.number().nonnegative(),
    unit: z.enum(["piece", "g", "ml"]),
  }),
]);

const stocktakePhotoLabelFactEvidence = {
  confidence: z.number().min(0).max(1),
  evidenceObservationId: z.string().trim().min(1).max(200),
};

const stocktakePhotoPer100gNutrimentsSchema = z.object({
  "energy-kcal_100g": z.number().nonnegative().nullable(),
  proteins_100g: z.number().nonnegative().nullable(),
  fat_100g: z.number().nonnegative().nullable(),
  carbohydrates_100g: z.number().nonnegative().nullable(),
}).refine(
  (value) => Object.values(value).some((nutrient) => nutrient !== null),
  "At least one per-100g nutrient must be readable",
);

const stocktakePhotoPrintedNutritionBasisSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("per_quantity"),
    value: z.number().positive(),
    unit: z.enum(["g", "ml"]),
    printedText: z.string().trim().min(1).max(100),
  }).strict(),
  z.object({
    kind: z.literal("serving"),
    printedText: z.string().trim().min(1).max(100),
  }).strict(),
  z.object({
    kind: z.literal("package"),
    printedText: z.string().trim().min(1).max(100),
  }).strict(),
]);

const stocktakePhotoPrintedNutrimentsSchema = z.object({
  basis: stocktakePhotoPrintedNutritionBasisSchema,
  "energy-kcal": z.number().nonnegative().nullable(),
  proteins_g: z.number().nonnegative().nullable(),
  fat_g: z.number().nonnegative().nullable(),
  carbohydrates_g: z.number().nonnegative().nullable(),
}).strict().refine(
  (value) => [value["energy-kcal"], value.proteins_g, value.fat_g, value.carbohydrates_g]
    .some((nutrient) => nutrient !== null),
  "At least one nutrient must be readable for the printed basis",
);

export const stocktakePhotoLabelFactSchema = z.discriminatedUnion("fieldName", [
  z.object({
    fieldName: z.literal("product_name"),
    value: z.string().trim().min(1).max(200),
    ...stocktakePhotoLabelFactEvidence,
  }),
  z.object({
    fieldName: z.literal("brand"),
    value: z.string().trim().min(1).max(200),
    ...stocktakePhotoLabelFactEvidence,
  }),
  z.object({
    fieldName: z.literal("variant"),
    value: z.string().trim().min(1).max(200),
    ...stocktakePhotoLabelFactEvidence,
  }),
  z.object({
    fieldName: z.literal("quantity_text"),
    value: z.string().trim().min(1).max(100),
    ...stocktakePhotoLabelFactEvidence,
  }),
  z.object({
    fieldName: z.literal("package_quantity"),
    value: z.object({
      value: z.number().positive(),
      unit: z.enum(["piece", "g", "kg", "ml", "l"]),
    }),
    ...stocktakePhotoLabelFactEvidence,
  }),
  z.object({
    fieldName: z.literal("pack_count"),
    value: z.number().int().positive(),
    ...stocktakePhotoLabelFactEvidence,
  }),
  z.object({
    fieldName: z.literal("ingredients"),
    value: z.string().trim().min(1).max(8000),
    ...stocktakePhotoLabelFactEvidence,
  }),
  z.object({
    fieldName: z.literal("allergens"),
    value: z.string().trim().min(1).max(2000),
    ...stocktakePhotoLabelFactEvidence,
  }),
  z.object({
    fieldName: z.literal("nutriments"),
    value: z.union([
      stocktakePhotoPer100gNutrimentsSchema,
      stocktakePhotoPrintedNutrimentsSchema,
    ]),
    ...stocktakePhotoLabelFactEvidence,
  }),
]);

export const stocktakePhotoProposalSchema = z.object({
  proposalId: z.string().trim().min(1).max(80),
  overlapGroupId: z.string().trim().min(1).max(100).optional(),
  displayName: z.string().trim().min(1).max(200),
  stocktakeItemId: z.string().trim().min(1).max(200).optional(),
  productId: z.string().trim().min(1).max(200).optional(),
  barcode: z.string().trim().min(4).max(32).optional(),
  packageState: z.enum(["sealed", "opened", "unknown"]),
  quantity: stocktakePhotoQuantitySchema,
  confidence: z.number().min(0).max(1),
  evidenceObservationIds: z.array(z.string().trim().min(1).max(200)).min(1).max(20),
  labelFacts: z.array(stocktakePhotoLabelFactSchema).max(20).optional(),
});

export const stocktakePhotoFollowUpSchema = z.object({
  requestId: z.string().trim().min(1).max(80),
  viewType: z.enum(["perspective", "package", "barcode", "label"]),
  prompt: z.string().trim().min(1).max(500),
  relatedProposalIds: z.array(z.string().trim().min(1).max(80)).max(20),
});

export const stocktakePhotoAnalysisSchema = z.object({
  proposals: z.array(stocktakePhotoProposalSchema).max(100),
  followUps: z.array(stocktakePhotoFollowUpSchema).max(20),
});

export type StocktakePhotoAnalysis = z.infer<typeof stocktakePhotoAnalysisSchema>;

export const resolveStocktakePhotoBarcodeRequestSchema = z.object({
  analysis: stocktakePhotoAnalysisSchema,
  requestId: z.string().trim().min(1).max(80),
  proposalId: z.string().trim().min(1).max(80),
  barcode: z.string().trim().min(8).max(32),
  barcodeType: z.enum(["upc_e"]).optional(),
});

export type ResolveStocktakePhotoBarcodeRequest = z.infer<typeof resolveStocktakePhotoBarcodeRequestSchema>;

export const addStocktakeFoundItemRequestSchema = z.object({
  clientItemId: z.string().trim().min(8).max(80).regex(/^[A-Za-z0-9._:-]+$/),
  sourceProposalId: z.string().trim().min(1).max(80),
  overlapGroupId: z.string().trim().min(1).max(100).optional(),
  displayName: z.string().trim().min(1).max(200),
  productId: z.string().trim().min(1).max(200).optional(),
  countedQuantity: z.number().positive().max(1_000_000_000),
  unit: z.enum(["piece", "g", "ml"]),
  location: z.string().trim().min(1).max(200).optional(),
  evidenceObservationIds: z.array(z.string().trim().min(1).max(200)).min(1).max(20),
}).strict();

export type AddStocktakeFoundItemRequest = z.infer<typeof addStocktakeFoundItemRequestSchema>;

export const updateStocktakeFoundItemRequestSchema = z.object({
  expectedCountedQuantity: z.number().positive().max(1_000_000_000),
  countedQuantity: z.number().positive().max(1_000_000_000),
}).strict();

export type UpdateStocktakeFoundItemRequest = z.infer<typeof updateStocktakeFoundItemRequestSchema>;

export const renameStocktakeFoundItemRequestSchema = z.object({
  expectedDisplayName: z.string().trim().min(1).max(200),
  displayName: z.string().trim().min(1).max(200),
}).strict();

export type RenameStocktakeFoundItemRequest = z.infer<typeof renameStocktakeFoundItemRequestSchema>;

export const relocateStocktakeFoundItemRequestSchema = z.object({
  expectedLocation: z.string().trim().min(1).max(200).nullable(),
  location: z.string().trim().min(1).max(200).nullable(),
}).strict();

export type RelocateStocktakeFoundItemRequest = z.infer<typeof relocateStocktakeFoundItemRequestSchema>;

export const linkStocktakeFoundItemRequestSchema = z.object({
  expectedProductId: z.string().trim().min(1).max(200).nullable(),
  productId: z.string().trim().min(1).max(200).nullable(),
}).strict();

export type LinkStocktakeFoundItemRequest = z.infer<typeof linkStocktakeFoundItemRequestSchema>;

const stocktakeItemExpectedStateSchema = z.discriminatedUnion("expectedState", [
  z.object({ expectedState: z.literal("unseen") }),
  z.object({ expectedState: z.literal("skipped") }),
  z.object({ expectedState: z.literal("counted"), expectedCountedRemaining: z.number().nonnegative() }),
]);

export const updateStocktakeItemRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("count"), countedRemaining: z.number().nonnegative() }),
  z.object({ action: z.literal("skip") }),
]).and(stocktakeItemExpectedStateSchema).and(z.object({
  operationId: z.string().min(8),
  eventAt: z.string().datetime().optional(),
}));

export type UpdateStocktakeItemRequest = z.infer<typeof updateStocktakeItemRequestSchema>;

export const applyStocktakeRequestSchema = z.object({
  operationId: z.string().min(8),
  eventAt: z.string().datetime().optional(),
});

export type ApplyStocktakeRequest = z.infer<typeof applyStocktakeRequestSchema>;
