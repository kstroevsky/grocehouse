import { z } from "zod";

import { androidReceiptObservationSubmissionSchema } from "./receiptOcr.js";
import { moneySchema, quantitySchema } from "./common.js";



export const receiptLineRoleSchema = z.enum(["stock", "discount", "deposit", "bag", "tax", "tender", "total", "other"]);

export const priceBasisSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("line"), paid: moneySchema }),
  z.object({ kind: z.literal("package"), paid: moneySchema, packages: z.number().positive() }),
  z.object({ kind: z.literal("piece"), paid: moneySchema, pieces: z.number().positive() }),
  z.object({ kind: z.literal("mass"), paid: moneySchema, quantity: quantitySchema }),
  z.object({ kind: z.literal("volume"), paid: moneySchema, quantity: quantitySchema }),
]);

const sourceRegionSchema = z.object({
  page: z.number().int().nonnegative(),
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  width: z.number().positive().max(1),
  height: z.number().positive().max(1),
});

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
  sourceRegion: sourceRegionSchema.extend({ price: sourceRegionSchema.optional() }).optional(),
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
  printedTotal: moneySchema.nullable(),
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

export type CreateFixtureDraftRequest = z.infer<typeof createFixtureDraftRequestSchema>;

export const createManualReceiptDraftRequestSchema = z.object({
  operationId: z.string().min(8).max(200),
  storeName: z.string().trim().min(1).max(200),
  purchasedAt: z.string().datetime(),
  printedTotalMinor: z.number().int().nonnegative().max(100_000_000).nullable(),
  lines: z.array(z.object({
    label: z.string().trim().min(1).max(300),
    quantity: quantitySchema.refine(({ value, unit }) =>
      value <= 1_000_000 && (unit !== "piece" || Number.isInteger(value)),
      "Quantity must be bounded and pieces must be whole numbers"),
    paidMinor: z.number().int().nonnegative().max(1_000_000),
  }).strict()).min(1).max(100),
}).strict();

// The original submission travels with pending work only. Manual HTTP requests carry evidence alone.
export const manualReceiptRecoveryCommandSchema = z.object({
  sessionId: z.string().min(1),
  uri: z.string().min(1).refine(uri => uri !== "manual:purchase" && uri !== "receipt:missing"),
  originalName: z.string().min(1),
  evidence: createManualReceiptDraftRequestSchema.omit({ operationId: true }),
  nativeSubmission: androidReceiptObservationSubmissionSchema.optional(),
}).strict().refine(value => !value.nativeSubmission || value.nativeSubmission.intakeId === value.sessionId);

export type CreateManualReceiptDraftRequest = z.infer<typeof createManualReceiptDraftRequestSchema>;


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

export type ConfirmDraftRequest = z.infer<typeof confirmDraftRequestSchema>;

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

export type ResolveDuplicateReviewRequest = z.infer<typeof resolveDuplicateReviewRequestSchema>;

export const receiptPriceCheckCommandSchema = z.object({
  draftId: z.string().min(1),
  reviewRevision: z.number().int().nonnegative(),
  role: z.enum(["stock", "deposit"]),
  paidMinor: z.number().int().positive(),
  lineIds: z.array(z.string().min(1)).min(2).max(6)
    .refine((ids) => new Set(ids).size === ids.length, "Duplicate receipt row"),
}).strict();

export type ReceiptPriceCheckCommand = z.infer<typeof receiptPriceCheckCommandSchema>;

export const receiptPriceCheckRequestSchema = receiptPriceCheckCommandSchema.omit({ draftId: true }).extend({
  operationId: z.string().min(8),
  eventAt: z.string().datetime().optional(),
});

export const updateDraftLineRequestSchema = z.object({
  reviewedRole: z.enum(["stock", "deposit"]).optional(),
  paidMinor: z.number().int(),
  textEntryCharacters: z.number().int().nonnegative().max(64).optional(),
  ...receiptReviewMutationGuardShape,
}).refine(
  ({ operationId, reviewRevision }) => (operationId === undefined) === (reviewRevision === undefined),
  { message: "operationId and reviewRevision must be provided together", path: ["operationId"] },
);

export type ReviewedReceiptRole = NonNullable<z.infer<typeof updateDraftLineRequestSchema>["reviewedRole"]>;
export type UpdateDraftLineRequest = z.infer<typeof updateDraftLineRequestSchema>;

const correctedReceiptQuantitySchema = quantitySchema.refine(({ value, unit }) =>
  value <= 1_000_000 && (unit !== "piece" || Number.isInteger(value)),
  "Quantity must be bounded and pieces must be whole numbers");

const receiptLineQuantityCorrectionObject = z.object({
  verifiedPaidMinor: z.number().int().positive().optional(),
  acquisitionQuantity: correctedReceiptQuantitySchema,
  packageQuantity: correctedReceiptQuantitySchema.nullable(),
}).strict();

const validPackageQuantity = ({ acquisitionQuantity, packageQuantity }: z.infer<typeof receiptLineQuantityCorrectionObject>) =>
  acquisitionQuantity.unit === "piece" || packageQuantity === null;
const packageQuantityIssue = { message: "A measured total cannot also specify a package size", path: ["packageQuantity"] };

const validSingleItem = ({ verifiedPaidMinor, acquisitionQuantity, packageQuantity }: z.infer<typeof receiptLineQuantityCorrectionObject>) =>
  verifiedPaidMinor === undefined || (acquisitionQuantity.unit === "piece" && acquisitionQuantity.value === 1 && packageQuantity === null);
const singleItemIssue = { message: "Price verification requires one item without a package size", path: ["verifiedPaidMinor"] };

export const receiptLineQuantityCorrectionSchema = receiptLineQuantityCorrectionObject.refine(validPackageQuantity, packageQuantityIssue).refine(validSingleItem, singleItemIssue);
export type ReceiptLineQuantityCorrection = z.infer<typeof receiptLineQuantityCorrectionSchema>;

export const receiptLineQuantityCommandSchema = receiptLineQuantityCorrectionObject.extend({
  draftId: z.string().min(1),
  lineId: z.string().min(1),
  reviewRevision: z.number().int().nonnegative(),
}).refine(validPackageQuantity, packageQuantityIssue).refine(validSingleItem, singleItemIssue);

export type ReceiptLineQuantityCommand = z.infer<typeof receiptLineQuantityCommandSchema>;

export const updateDraftLineQuantityRequestSchema = receiptLineQuantityCorrectionObject.extend({
  operationId: z.string().min(8),
  reviewRevision: z.number().int().nonnegative(),
  eventAt: z.string().datetime().optional(),
}).refine(validPackageQuantity, packageQuantityIssue).refine(validSingleItem, singleItemIssue);

export const updateDraftPrintedTotalRequestSchema = z.object({
  printedTotalMinor: z.number().int().nonnegative(),
  textEntryCharacters: z.number().int().nonnegative().max(64).optional(),
  ...receiptReviewMutationGuardShape,
}).refine(
  ({ operationId, reviewRevision }) => (operationId === undefined) === (reviewRevision === undefined),
  { message: "operationId and reviewRevision must be provided together", path: ["operationId"] },
);

export type UpdateDraftPrintedTotalRequest = z.infer<typeof updateDraftPrintedTotalRequestSchema>;

export const receiptPurchaseDateCommandSchema = z.object({
  draftId: z.string().min(1),
  purchasedAt: z.string().datetime(),
  reviewRevision: z.number().int().nonnegative(),
}).strict();

export type ReceiptPurchaseDateCommand = z.infer<typeof receiptPurchaseDateCommandSchema>;

export const updateDraftPurchaseDateRequestSchema = receiptPurchaseDateCommandSchema.omit({ draftId: true }).extend({
  operationId: z.string().min(8),
  eventAt: z.string().datetime().optional(),
}).strict();

const receiptRetryActionGuardShape = {
  operationId: z.string().min(8),
  eventAt: z.string().datetime().optional(),
};

export const receiptRetryActionRequestSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("queued_changes"),
    ...receiptRetryActionGuardShape,
  }),
  z.object({
    action: z.literal("recovery_photo_detection"),
    draftId: z.string().min(1),
    photoId: z.string().min(1),
    ...receiptRetryActionGuardShape,
  }),
]);

export type ReceiptRetryActionRequest = z.infer<typeof receiptRetryActionRequestSchema>;

export const receiptReviewControlPressActionSchema = z.enum([
  "refresh_recovery_evidence",
  "retry_recovery_photo_detection",
  "assign_recovery_evidence",
  "reject_recovery_evidence",
  "save_printed_total",
  "save_purchase_date",
  "save_reviewed_amount",
  "save_reviewed_quantity",
  "create_product",
  "create_generic_product",
  "match_product",
  "search_external_products",
  "choose_external_product",
  "import_external_product_for_recovery",
  "reject_product",
  "decide_duplicate",
  "confirm_purchase",
  "recover_confirmation",
]);

export type ReceiptReviewControlPressAction = z.infer<typeof receiptReviewControlPressActionSchema>;

export const receiptReviewControlPressRequestSchema = z.object({
  operationId: z.string().min(8),
  draftId: z.string().min(1),
  action: receiptReviewControlPressActionSchema,
  eventAt: z.string().datetime().optional(),
});

export type ReceiptReviewControlPressRequest = z.infer<typeof receiptReviewControlPressRequestSchema>;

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

export type ResolveDraftLineProductRequest = z.infer<typeof resolveDraftLineProductRequestSchema>;

export const receiptRecoveryCandidateRequestSchema = z.object({
  candidateId: z.string().trim().min(8).max(200),
  provider: z.string().trim().min(1).max(100),
  providerVersion: z.string().trim().min(1).max(100).optional(),
  label: z.string().trim().min(1).max(300).optional(),
  brand: z.string().trim().min(1).max(200).optional(),
  barcode: z.string().trim().min(1).max(64).optional(),
  packQuantity: quantitySchema.optional(),
  productId: z.string().min(1).optional(),
  sourceRegion: sourceRegionSchema.optional(),
  confidence: z.number().min(0).max(1).optional(),
});

export type ReceiptRecoveryCandidateRequest = z.infer<typeof receiptRecoveryCandidateRequestSchema>;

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

export type ReceiptRecoveryAssignmentRequest = z.infer<typeof receiptRecoveryAssignmentRequestSchema>;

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
