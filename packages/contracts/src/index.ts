import { z } from "zod";

export const moneySchema = z.object({ minor: z.number().int(), currency: z.literal("EUR") });
export const unitSchema = z.enum(["piece", "g", "kg", "ml", "l"]);
export const quantitySchema = z.object({ value: z.number().positive(), unit: unitSchema });
export const receiptLineRoleSchema = z.enum(["stock", "discount", "deposit", "bag", "tax", "tender", "total", "other"]);

export const priceBasisSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("line"), paid: moneySchema }),
  z.object({ kind: z.literal("package"), paid: moneySchema, packages: z.number().positive() }),
  z.object({ kind: z.literal("piece"), paid: moneySchema, pieces: z.number().positive() }),
  z.object({ kind: z.literal("mass"), paid: moneySchema, quantity: quantitySchema }),
  z.object({ kind: z.literal("volume"), paid: moneySchema, quantity: quantitySchema }),
]);

export const receiptLineCandidateSchema = z.object({
  id: z.string().min(1),
  sequence: z.number().int().nonnegative(),
  rawText: z.string().min(1),
  role: receiptLineRoleSchema,
  paidAmount: moneySchema,
  acquisitionQuantity: quantitySchema.optional(),
  packageQuantity: quantitySchema.optional(),
  explicitCount: z.number().positive().optional(),
  priceBasis: priceBasisSchema.optional(),
  productId: z.string().min(1).optional(),
  productResolution: z.enum([
    "retailer_alias",
    "receipt_history",
    "barcode",
    "external_search",
    "manual",
    "new_product",
    "generic",
    "recovery_photo",
  ]).optional(),
  confidence: z.number().min(0).max(1).optional(),
  confirmationState: z.enum(["pending", "confirmed"]).optional(),
});

export const receiptIntegrityCheckSchema = z.object({
  rule: z.enum(["required_presence", "receipt_total", "item_sum", "quantity_unit_price"]),
  state: z.enum(["pass", "fail", "insufficient_evidence"]),
  message: z.string().min(1),
  evidence: z.record(z.string(), z.unknown()).optional(),
});

export const receiptDraftSchema = z.object({
  id: z.string().min(1),
  storeName: z.string().min(1),
  purchasedAt: z.string().datetime(),
  currency: z.literal("EUR"),
  printedTotal: moneySchema,
  parser: z.object({ provider: z.string().min(1), version: z.string().min(1) }),
  lines: z.array(receiptLineCandidateSchema).min(1),
  integrityChecks: z.array(receiptIntegrityCheckSchema).optional(),
  reviewRevision: z.number().int().nonnegative().optional(),
  productMatchRevision: z.number().int().nonnegative().optional(),
  productMatchesReviewedRevision: z.number().int().nonnegative().optional(),
  duplicateReview: z.object({
    state: z.enum(["clear", "needs_review", "same_purchase", "distinct_purchase"]),
    matchedDraftId: z.string().min(1).optional(),
    reason: z.enum(["source_hash", "content_fingerprint", "retailer_time_total", "fiscal_identity"]).optional(),
  }).optional(),
});

export const confirmPurchaseRequestSchema = z.object({
  operationId: z.string().min(8),
  draft: receiptDraftSchema,
});

export type ConfirmPurchaseRequest = z.infer<typeof confirmPurchaseRequestSchema>;

export const fixtureReceiptIdSchema = z.enum(["edeka", "kaufland"]);

export const createFixtureDraftRequestSchema = z.object({
  intakeId: z.string().min(8),
  fixtureId: fixtureReceiptIdSchema,
  originalName: z.string().min(1).max(500),
});

export const confirmDraftRequestSchema = z.object({
  operationId: z.string().min(8),
  reviewRevision: z.number().int().nonnegative().optional(),
  productMatchRevision: z.number().int().nonnegative().optional(),
  lineIds: z.array(z.string().min(1)).min(1).refine(
    (lineIds) => new Set(lineIds).size === lineIds.length,
    { message: "lineIds must not contain duplicates" },
  ).optional(),
  eventAt: z.string().datetime().optional(),
}).refine(
  ({ reviewRevision, productMatchRevision }) =>
    (reviewRevision === undefined) === (productMatchRevision === undefined),
  { message: "reviewRevision and productMatchRevision must be provided together", path: ["reviewRevision"] },
);

const receiptReviewMutationGuardShape = {
  operationId: z.string().min(8).optional(),
  reviewRevision: z.number().int().nonnegative().optional(),
  eventAt: z.string().datetime().optional(),
};

export const resolveDuplicateReviewRequestSchema = z.object({
  action: z.enum(["same_purchase", "distinct_purchase"]),
  ...receiptReviewMutationGuardShape,
}).refine(
  ({ operationId, reviewRevision }) => (operationId === undefined) === (reviewRevision === undefined),
  { message: "operationId and reviewRevision must be provided together", path: ["operationId"] },
);

export const stockActionRequestSchema = z.object({
  operationId: z.string().min(8),
  kind: z.enum(["consume", "discard"]),
  expectedRemaining: z.number().nonnegative().optional(),
  quantity: z.number().positive(),
  unit: z.enum(["piece", "g", "ml"]),
  eventAt: z.string().datetime().optional(),
});

export const correctStockRequestSchema = z.object({
  operationId: z.string().min(8),
  expectedRemaining: z.number().nonnegative(),
  correctedRemaining: z.number().nonnegative(),
  unit: z.enum(["piece", "g", "ml"]),
  eventAt: z.string().datetime().optional(),
});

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

export const recordFreshnessAssessmentRequestSchema = z.object({
  operationId: z.string().min(8),
  assessment: z.enum(["fresh", "use_soon", "spoiled"]),
  note: z.string().trim().min(1).max(500).optional(),
  eventAt: z.string().datetime().optional(),
});

export const createStocktakeRequestSchema = z.object({
  sessionId: z.string().trim().min(8).max(80).regex(/^[A-Za-z0-9._:-]+$/),
  locationScope: z.string().trim().min(1).max(200).optional(),
});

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

export const applyStocktakeRequestSchema = z.object({
  operationId: z.string().min(8),
  eventAt: z.string().datetime().optional(),
});

export const undoMovementRequestSchema = z.object({
  operationId: z.string().min(8),
  eventAt: z.string().datetime().optional(),
});

export const updateDraftLineRequestSchema = z.object({
  paidMinor: z.number().int(),
  ...receiptReviewMutationGuardShape,
}).refine(
  ({ operationId, reviewRevision }) => (operationId === undefined) === (reviewRevision === undefined),
  { message: "operationId and reviewRevision must be provided together", path: ["operationId"] },
);

export const resolveDraftLineProductRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), ...receiptReviewMutationGuardShape, productMatchRevision: z.number().int().nonnegative().optional() }),
  z.object({ action: z.literal("create_generic"), ...receiptReviewMutationGuardShape, productMatchRevision: z.number().int().nonnegative().optional() }),
  z.object({ action: z.literal("match"), productId: z.string().min(1), source: z.enum(["manual", "barcode", "external_search"]).optional(), ...receiptReviewMutationGuardShape, productMatchRevision: z.number().int().nonnegative().optional() }),
  z.object({ action: z.literal("reject"), ...receiptReviewMutationGuardShape, productMatchRevision: z.number().int().nonnegative().optional() }),
]).refine(
  ({ operationId, reviewRevision, productMatchRevision }) => {
    const guarded = operationId !== undefined || reviewRevision !== undefined || productMatchRevision !== undefined;
    return !guarded || (operationId !== undefined && reviewRevision !== undefined && productMatchRevision !== undefined);
  },
  { message: "operationId, reviewRevision and productMatchRevision must be provided together", path: ["operationId"] },
);

export const receiptRecoveryCandidateRequestSchema = z.object({
  candidateId: z.string().trim().min(8).max(200),
  provider: z.string().trim().min(1).max(100),
  providerVersion: z.string().trim().min(1).max(100).optional(),
  label: z.string().trim().min(1).max(300).optional(),
  brand: z.string().trim().min(1).max(200).optional(),
  barcode: z.string().trim().min(1).max(64).optional(),
  packQuantity: quantitySchema.optional(),
  productId: z.string().min(1).optional(),
  sourceRegion: z.object({
    page: z.number().int().nonnegative(),
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    width: z.number().positive().max(1),
    height: z.number().positive().max(1),
  }).optional(),
  confidence: z.number().min(0).max(1).optional(),
});

export const receiptRecoveryAssignmentRequestSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("assign"),
    assignmentId: z.string().trim().min(8).max(200),
    lineId: z.string().min(1),
    productId: z.string().min(1),
    operationId: z.string().min(8).optional(),
    reviewRevision: z.number().int().nonnegative().optional(),
    productMatchRevision: z.number().int().nonnegative().optional(),
    eventAt: z.string().datetime().optional(),
  }),
  z.object({
    action: z.literal("reject"),
    operationId: z.string().min(8).optional(),
    reviewRevision: z.number().int().nonnegative().optional(),
    productMatchRevision: z.number().int().nonnegative().optional(),
    eventAt: z.string().datetime().optional(),
  }),
]).refine(
  ({ operationId, reviewRevision, productMatchRevision }) => {
    const guarded = operationId !== undefined || reviewRevision !== undefined || productMatchRevision !== undefined;
    return !guarded || (operationId !== undefined && reviewRevision !== undefined && productMatchRevision !== undefined);
  },
  { message: "operationId, reviewRevision and productMatchRevision must be provided together", path: ["operationId"] },
);

export const barcodeLookupRequestSchema = z.object({
  barcode: z.string().trim().min(8).max(32),
  barcodeType: z.enum(["upc_e"]).optional(),
  ...receiptReviewMutationGuardShape,
  productMatchRevision: z.number().int().nonnegative().optional(),
}).refine(
  ({ operationId, reviewRevision, productMatchRevision }) => {
    const guarded = operationId !== undefined || reviewRevision !== undefined || productMatchRevision !== undefined;
    return !guarded || (operationId !== undefined && reviewRevision !== undefined && productMatchRevision !== undefined);
  },
  { message: "operationId, reviewRevision and productMatchRevision must be provided together", path: ["operationId"] },
);
export const externalProductSearchRequestSchema = z.object({ query: z.string().trim().min(2).max(100) });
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

export const productUnitPreferencesRequestSchema = z.object({
  preferredUseUnit: unitSchema.nullable(),
  preferredShoppingUnit: unitSchema.nullable(),
});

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

const stockUnitSchema = z.enum(["piece", "g", "ml"]);

export const recipeCookInputRequestSchema = z.object({
  ingredientPath: z.array(z.string().trim().min(1).max(200)).min(1).max(50),
  lotId: z.string().trim().min(1).max(500),
  expectedRemaining: z.number().nonnegative().finite(),
  quantity: z.number().positive().finite(),
  unit: stockUnitSchema,
});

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
  for (const [index, input] of request.inputs.entries()) {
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

export const preparedDishEatRequestSchema = z.object({
  operationId: z.string().min(8),
  expectedRemaining: z.number().nonnegative().finite(),
  quantity: z.number().positive().finite(),
  unit: stockUnitSchema,
  memberId: z.string().trim().min(1).max(500).optional(),
  eventAt: z.string().datetime().optional(),
});

export const preparedDishCloseRequestSchema = z.object({
  operationId: z.string().min(8),
  expectedRemaining: z.number().positive().finite(),
  eventAt: z.string().datetime().optional(),
});

export const createShoppingIntentRequestSchema = z.object({
  operationId: z.string().min(8),
  productId: z.string().trim().min(1).max(500),
  quantity: quantitySchema.optional(),
  note: z.string().trim().min(1).max(1000).optional(),
  eventAt: z.string().datetime().optional(),
});

export const createDepletionShoppingIntentRequestSchema = z.object({
  operationId: z.string().min(8),
  quantity: quantitySchema.optional(),
  note: z.string().trim().min(1).max(1000).optional(),
  eventAt: z.string().datetime().optional(),
});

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

export const resolveShoppingIntentRequestSchema = z.object({
  operationId: z.string().min(8),
  resolution: z.enum(["completed", "no_longer_needed", "dismissed"]),
  eventAt: z.string().datetime().optional(),
});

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

export const deleteMinimumStockRuleRequestSchema = z.object({
  operationId: z.string().min(8),
  eventAt: z.string().datetime().optional(),
});

export const refreshMinimumStockRequestSchema = z.object({
  operationId: z.string().min(8),
  eventAt: z.string().datetime().optional(),
});

export type CreateFixtureDraftRequest = z.infer<typeof createFixtureDraftRequestSchema>;
export type ConfirmDraftRequest = z.infer<typeof confirmDraftRequestSchema>;
export type ResolveDuplicateReviewRequest = z.infer<typeof resolveDuplicateReviewRequestSchema>;
export type StockActionRequest = z.infer<typeof stockActionRequestSchema>;
export type CorrectStockRequest = z.infer<typeof correctStockRequestSchema>;
export type CreateStocktakeRequest = z.infer<typeof createStocktakeRequestSchema>;
export type UpdateStocktakeItemRequest = z.infer<typeof updateStocktakeItemRequestSchema>;
export type ApplyStocktakeRequest = z.infer<typeof applyStocktakeRequestSchema>;
export type UndoMovementRequest = z.infer<typeof undoMovementRequestSchema>;
export type UpdateDraftLineRequest = z.infer<typeof updateDraftLineRequestSchema>;
export type ResolveDraftLineProductRequest = z.infer<typeof resolveDraftLineProductRequestSchema>;
export type ReceiptRecoveryCandidateRequest = z.infer<typeof receiptRecoveryCandidateRequestSchema>;
export type ReceiptRecoveryAssignmentRequest = z.infer<typeof receiptRecoveryAssignmentRequestSchema>;
export type ProductConversionEdgeRequest = z.infer<typeof productConversionEdgeRequestSchema>;
export type ProductUnitPreferencesRequest = z.infer<typeof productUnitPreferencesRequestSchema>;
export type RecipeDefinitionRequest = z.infer<typeof recipeDefinitionRequestSchema>;
export type RecipePreviewRequest = z.infer<typeof recipePreviewRequestSchema>;
export type RecipeCookRequest = z.infer<typeof recipeCookRequestSchema>;
export type PreparedDishEatRequest = z.infer<typeof preparedDishEatRequestSchema>;
export type PreparedDishCloseRequest = z.infer<typeof preparedDishCloseRequestSchema>;
export type CreateShoppingIntentRequest = z.infer<typeof createShoppingIntentRequestSchema>;
export type CreateDepletionShoppingIntentRequest = z.infer<typeof createDepletionShoppingIntentRequestSchema>;
export type AddRecipeShoppingRequest = z.infer<typeof addRecipeShoppingRequestSchema>;
export type ResolveShoppingIntentRequest = z.infer<typeof resolveShoppingIntentRequestSchema>;
export type MinimumStockRuleRequest = z.infer<typeof minimumStockRuleRequestSchema>;
export type DeleteMinimumStockRuleRequest = z.infer<typeof deleteMinimumStockRuleRequestSchema>;
export type RefreshMinimumStockRequest = z.infer<typeof refreshMinimumStockRequestSchema>;
