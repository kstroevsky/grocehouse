import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  applyStocktakeRequestSchema,
  addRecipeShoppingRequestSchema,
  barcodeLookupRequestSchema,
  confirmDraftRequestSchema,
  correctStockRequestSchema,
  createDepletionShoppingIntentRequestSchema,
  createShoppingIntentRequestSchema,
  createStocktakeRequestSchema,
  createFixtureDraftRequestSchema,
  deleteMinimumStockRuleRequestSchema,
  externalProductSearchRequestSchema,
  openLotRequestSchema,
  preparedDishCloseRequestSchema,
  preparedDishEatRequestSchema,
  recordFreshnessAssessmentRequestSchema,
  recordPrintedExpiryRequestSchema,
  productConversionEdgeRequestSchema,
  productUnitPreferencesRequestSchema,
  refreshMinimumStockRequestSchema,
  recipeCookRequestSchema,
  recipeDefinitionRequestSchema,
  recipePreviewRequestSchema,
  receiptRecoveryAssignmentRequestSchema,
  receiptRecoveryCandidateRequestSchema,
  resolveDuplicateReviewRequestSchema,
  resolveShoppingIntentRequestSchema,
  resolveDraftLineProductRequestSchema,
  stockActionRequestSchema,
  usdaMapRequestSchema,
  usdaSearchRequestSchema,
  undoMovementRequestSchema,
  updateDraftLineRequestSchema,
  updateStocktakeItemRequestSchema,
  minimumStockRuleRequestSchema,
  type ReceiptRecoveryCandidateRequest,
} from "@groceries/contracts";
import {
  confirmPurchase,
  confirmPurchaseSubset,
  createLedger,
  evaluateReceiptIntegrity,
  receiptIntegrityAllowsCompletion,
  receiptLineApprovalState,
  type PriceBasis,
  type ReceiptDraft,
  type ReceiptLineCandidate,
} from "@groceries/domain";
import { edekaReceipt, kauflandReceipt } from "@groceries/testing";
import type { Database, DatabaseSession } from "./db/client.js";
import { extractReceiptFromImage, receiptOcrIdentity } from "./ocr/receiptOcr.js";
import {
  createLocalReceiptMediaStore,
  type ReceiptMediaStore,
} from "./receiptMediaStore.js";
import {
  fetchOpenPrices,
  fetchUsdaFoodDetails,
  lookupOpenFoodFactsProduct,
  normalizeGtin,
  searchOpenFoodFactsProducts,
  searchUsdaFoods,
  type OpenFoodFactsProduct,
  type OpenPriceObservation,
  type UsdaFoodCandidate,
} from "./productData.js";
import {
  loadProductDetail,
  persistOpenFoodFactsProduct,
  persistOpenPrices,
  persistUsdaFoodMapping,
  readLookupCache,
  writeLookupCache,
} from "./productCatalog.js";
import {
  deleteProductConversionEdge,
  loadProductConversionSettings,
  saveProductUnitPreferences,
  upsertProductConversionEdge,
} from "./productConversions.js";
import {
  listLatestRecipes,
  loadRecipeDefinition,
  RecipeReferenceError,
  RecipeVersionConflictError,
  saveRecipeDefinition,
} from "./recipes.js";
import { previewRecipe, RecipePreviewProductReferenceError } from "./recipePreview.js";
import { cookRecipe } from "./recipeCooking.js";
import {
  closePreparedDish,
  eatPreparedDish,
  listPreparedDishes,
  loadPreparedDish,
} from "./preparedDishes.js";
import {
  createDepletionShoppingIntent,
  createExplicitShoppingIntent,
  createRecipeShoppingIntents,
  listShoppingIntents,
  resolveShoppingIntent,
} from "./shoppingList.js";
import {
  deleteMinimumStockRule,
  listMinimumStockRules,
  refreshMinimumStockIntents,
  upsertMinimumStockRule,
} from "./minimumStock.js";
import { listRecurringShoppingSuggestions } from "./recurringShopping.js";
import {
  decodeHouseholdBackup,
  exportHouseholdBackup,
  householdBackupSummary,
} from "./householdBackup.js";
import {
  HouseholdBackupImportConflictError,
  HouseholdBackupSchemaError,
  importHouseholdBackup,
} from "./householdBackupImport.js";
import { householdPantrySyncResult, householdSnapshotSyncResult } from "./householdSync.js";
import {
  learnProductAliases,
  normalizeProductAliasLabel,
  normalizeRetailerScope,
  provisionalProductId,
  recordProductAliasRejection,
  resolveProductAliasesWithStats,
} from "./productAliases.js";
import { suggestRecoveryReceiptLines } from "./recoveryMatching.js";
import {
  type AccessContext,
  householdScopedId,
  LEGACY_HOUSEHOLD_ID,
  operationStorageId,
  requireRequestAccess,
} from "./accessContext.js";
import { lockOperationKey, payloadHash, readExistingOperation } from "./operationIntents.js";

const FOUND_LOOKUP_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const NOT_FOUND_LOOKUP_TTL_MS = 6 * 60 * 60 * 1000;
const SEARCH_LOOKUP_TTL_MS = 24 * 60 * 60 * 1000;
const OPEN_FOOD_FACTS_SEARCH_CACHE_PROVIDER = "openfoodfacts_search_v2";
const OPEN_PRICES_LOOKUP_TTL_MS = 12 * 60 * 60 * 1000;
const USDA_LOOKUP_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RECEIPT_EXTRACTION_STALE_AFTER_MS = 60_000;
const RECOVERY_PHOTO_DETECTION_STALE_AFTER_MS = 60_000;

type JsonObject = Record<string, unknown>;

interface DraftRow extends Record<string, unknown> {
  id: string;
  store_name: string;
  purchased_at: string | Date;
  currency: "EUR";
  printed_total_minor: number | string;
  parser_provider: string;
  parser_version: string;
  status: string;
  review_revision: number | string;
  product_match_revision: number | string;
  product_matches_reviewed_revision: number | string;
  duplicate_review_state: "clear" | "needs_review" | "same_purchase" | "distinct_purchase";
  duplicate_match_draft_id: string | null;
  duplicate_match_reason: "source_hash" | "content_fingerprint" | "retailer_time_total" | "fiscal_identity" | null;
}

interface CandidateRow extends Record<string, unknown> {
  id: string;
  sequence: number | string;
  raw_text: string;
  role: ReceiptLineCandidate["role"];
  paid_minor: number | string;
  currency: "EUR";
  acquisition_quantity: number | string | null;
  acquisition_unit: ReceiptLineCandidate["acquisitionQuantity"] extends { unit: infer U } ? U : never;
  package_quantity: number | string | null;
  package_unit: ReceiptLineCandidate["packageQuantity"] extends { unit: infer U } ? U : never;
  explicit_count: number | string | null;
  product_id: string | null;
  price_basis_json: PriceBasis | string | null;
  confidence: number | string | null;
  source_region: ReceiptLineCandidate["sourceRegion"] | string | null;
  product_resolution: ReceiptLineCandidate["productResolution"] | null;
  confirmation_state: "pending" | "confirmed";
}

interface ReceiptIntakeRow extends Record<string, unknown> {
  id: string;
  client_intake_id: string;
  source_id: string;
  draft_id: string;
  state: "pending" | "processing" | "failed" | "completed";
  attempt_count: number | string;
  last_error: string | null;
  processing_owner: string | null;
  processing_started_at: string | Date | null;
  created_at: string | Date;
  updated_at: string | Date;
  completed_at: string | Date | null;
  original_name: string;
  sha256: string;
  media_storage_key: string | null;
  media_content_type: string | null;
  media_size_bytes: number | string | null;
}

interface RecoveryPhotoRow extends Record<string, unknown> {
  id: string;
  client_photo_id: string;
  receipt_draft_id: string;
  media_storage_key: string;
  original_name: string;
  content_type: string;
  size_bytes: number | string;
  sha256: string;
  created_by_member_id: string;
  created_at: string | Date;
}

interface RecoveryCandidateRow extends Record<string, unknown> {
  id: string;
  recovery_photo_id: string;
  client_candidate_id: string;
  provider: string;
  provider_version: string | null;
  label: string | null;
  brand: string | null;
  barcode: string | null;
  pack_quantity: number | string | null;
  pack_unit: NonNullable<ReceiptLineCandidate["packageQuantity"]>["unit"] | null;
  product_id: string | null;
  source_region: ReceiptLineCandidate["sourceRegion"] | string | null;
  confidence: number | string | null;
  payload_hash: string;
  state: "proposed" | "assigned" | "rejected";
  created_at: string | Date;
}

interface RecoveryAssignmentRow extends Record<string, unknown> {
  id: string;
  client_assignment_id: string;
  recovery_candidate_id: string;
  receipt_line_id: string;
  product_id: string;
  payload_hash: string;
  state: "accepted" | "rejected" | "superseded";
  confirmed_by_member_id: string;
  confirmed_at: string | Date;
  superseded_at: string | Date | null;
}

interface StocktakeSessionRow extends Record<string, unknown> {
  id: string;
  client_session_id: string;
  location_scope: string | null;
  state: "open" | "applied" | "cancelled";
  created_at: string | Date;
  applied_at: string | Date | null;
}

interface StocktakeItemRow extends Record<string, unknown> {
  id: string;
  lot_id: string;
  product_id: string;
  display_name: string;
  expected_quantity: number | string;
  normalized_unit: "piece" | "g" | "ml";
  location: string | null;
  state: "unseen" | "counted" | "skipped";
  counted_quantity: number | string | null;
}

type ReceiptExtractor = (imagePath: string, draftId: string) => Promise<ReceiptDraft>;

interface ReceiptExtractorIdentity {
  provider: string;
  model?: string;
  parserVersion?: string;
}

export interface ReceiptExtractionStrategy {
  extractor: ReceiptExtractor;
  identity: ReceiptExtractorIdentity;
}

export type RecoveryPhotoDetectionCandidate = Omit<
  ReceiptRecoveryCandidateRequest,
  "candidateId" | "provider" | "providerVersion"
>;

/** Detector regions use normalized [0, 1] coordinates in the EXIF-oriented image, with a top-left origin. */
export type RecoveryPhotoDetector = (
  imagePath: string,
  context: {
    draftId: string;
    photoId: string;
    sha256: string;
    originalName: string;
    contentType: string;
  },
) => Promise<RecoveryPhotoDetectionCandidate[]>;

export interface RecoveryPhotoDetectorIdentity {
  provider: string;
  providerVersion?: string;
}

export interface P1RouteDependencies {
  receiptExtractor?: ReceiptExtractor;
  receiptExtractorIdentity?: ReceiptExtractorIdentity;
  receiptFallbackExtractors?: ReceiptExtractionStrategy[];
  receiptMediaStore?: ReceiptMediaStore;
  recoveryPhotoDetector?: RecoveryPhotoDetector;
  recoveryPhotoDetectorIdentity?: RecoveryPhotoDetectorIdentity;
  processingOwner?: string;
}

function apiError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function iso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function jsonValue<T>(value: T | string | null): T | undefined {
  if (value === null) return undefined;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as T;
  } catch {
    return value as T;
  }
}

function openedShelfLifeDays(value: unknown): number | undefined {
  const parsed = jsonValue<unknown>(value as string | null);
  const days = typeof parsed === "number"
    ? parsed
    : parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>).days
      : undefined;
  return typeof days === "number" && Number.isInteger(days) && days > 0 ? days : undefined;
}

function addUtcDays(value: string, days: number): string {
  const date = new Date(value);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function effectiveExpiry(args: {
  printedExpiry?: string;
  openedAt?: string;
  openedShelfLifeDays?: number;
}): { date: string; basis: Array<"printed_expiry" | "opened_shelf_life"> } | undefined {
  const candidates: Array<{ date: string; basis: "printed_expiry" | "opened_shelf_life" }> = [];
  if (args.printedExpiry) candidates.push({ date: args.printedExpiry, basis: "printed_expiry" });
  if (args.openedAt && args.openedShelfLifeDays) {
    candidates.push({ date: addUtcDays(args.openedAt, args.openedShelfLifeDays), basis: "opened_shelf_life" });
  }
  if (candidates.length === 0) return undefined;
  const date = candidates.reduce((earliest, candidate) => candidate.date < earliest ? candidate.date : earliest, candidates[0]!.date);
  return { date, basis: candidates.filter((candidate) => candidate.date === date).map((candidate) => candidate.basis) };
}

function reviewedDraftContent(draft: ReceiptDraft) {
  return {
    id: draft.id,
    storeName: draft.storeName,
    purchasedAt: draft.purchasedAt,
    currency: draft.currency,
    printedTotal: draft.printedTotal,
    parser: draft.parser,
    lines: draft.lines.map((line) => ({ ...line, confirmationState: undefined })),
    duplicateReview: draft.duplicateReview ?? null,
  };
}

function scopeProvisionalProductId(householdId: string, productId: string | undefined): string | undefined {
  if (!productId || householdId === LEGACY_HOUSEHOLD_ID) return productId;
  if (productId.startsWith("ocr:")) {
    return householdScopedId("ocr", householdId, productId.slice("ocr:".length));
  }
  if (productId.startsWith("fixture:")) {
    return householdScopedId("fixture", householdId, productId.slice("fixture:".length));
  }
  return productId;
}

function scopeProvisionalProducts(householdId: string, lines: ReceiptLineCandidate[]): ReceiptLineCandidate[] {
  return lines.map((line) => ({
    ...line,
    productId: scopeProvisionalProductId(householdId, line.productId),
  }));
}

function candidateStorageId(householdId: string, intakeId: string, lineId: string): string {
  return householdScopedId("candidate", householdId, `${intakeId}:${lineId}`);
}

function fixtureFor(id: "edeka" | "kaufland"): ReceiptDraft {
  return id === "edeka" ? edekaReceipt : kauflandReceipt;
}

async function loadDraft(
  db: DatabaseSession,
  draftId: string,
  householdId: string,
): Promise<ReceiptDraft & { status: string }> {
  const draftResult = await db.query<DraftRow>(
    `SELECT id, store_name, purchased_at, currency, printed_total_minor, parser_provider, parser_version, status,
            review_revision,
            product_match_revision, product_matches_reviewed_revision,
            duplicate_review_state, duplicate_match_draft_id, duplicate_match_reason
       FROM receipt_drafts WHERE id=$1 AND household_id=$2`,
    [draftId, householdId],
  );
  const row = draftResult.rows[0];
  if (!row) throw apiError(404, `Receipt draft ${draftId} was not found`);

  const lineResult = await db.query<CandidateRow>(
    `SELECT id, sequence, raw_text, role, paid_minor, currency,
            acquisition_quantity, acquisition_unit, package_quantity, package_unit,
            explicit_count, product_id, price_basis_json, confidence, source_region, product_resolution,
            confirmation_state
       FROM receipt_line_candidates
      WHERE draft_id=$1
      ORDER BY sequence`,
    [draftId],
  );

  const draft: ReceiptDraft & { status: string } = {
    id: row.id,
    storeName: row.store_name,
    purchasedAt: iso(row.purchased_at),
    currency: row.currency,
    printedTotal: { minor: Number(row.printed_total_minor), currency: row.currency },
    parser: { provider: row.parser_provider, version: row.parser_version },
    status: row.status,
    reviewRevision: Number(row.review_revision),
    productMatchRevision: Number(row.product_match_revision),
    productMatchesReviewedRevision: Number(row.product_matches_reviewed_revision),
    duplicateReview: {
      state: row.duplicate_review_state,
      ...(row.duplicate_match_draft_id ? { matchedDraftId: row.duplicate_match_draft_id } : {}),
      ...(row.duplicate_match_reason ? { reason: row.duplicate_match_reason } : {}),
    },
    lines: lineResult.rows.map((line) => ({
      id: line.id,
      sequence: Number(line.sequence),
      rawText: line.raw_text,
      role: line.role,
      paidAmount: { minor: Number(line.paid_minor), currency: line.currency },
      acquisitionQuantity: line.acquisition_quantity === null || !line.acquisition_unit
        ? undefined
        : { value: Number(line.acquisition_quantity), unit: line.acquisition_unit },
      packageQuantity: line.package_quantity === null || !line.package_unit
        ? undefined
        : { value: Number(line.package_quantity), unit: line.package_unit },
      explicitCount: line.explicit_count === null ? undefined : Number(line.explicit_count),
      productId: line.product_id ?? undefined,
      productResolution: line.product_resolution ?? undefined,
      confirmationState: line.confirmation_state,
      priceBasis: jsonValue<PriceBasis>(line.price_basis_json),
      confidence: line.confidence === null ? undefined : Number(line.confidence),
      sourceRegion: jsonValue<ReceiptLineCandidate["sourceRegion"]>(line.source_region),
    })),
  };
  draft.integrityChecks = evaluateReceiptIntegrity(draft);
  return draft;
}

interface ReceiptImportIdentity {
  sourceSha256: string;
  fiscalIdentityKey?: string;
  retailerIdentityKey: string;
  contentFingerprint: string;
}

function buildReceiptImportIdentity(draft: ReceiptDraft, sourceSha256: string): ReceiptImportIdentity {
  const retailerIdentityKey = [
    normalizeRetailerScope(draft.storeName),
    draft.purchasedAt,
    draft.currency,
    draft.printedTotal.minor,
  ].join("|");
  const contentFingerprint = createHash("sha256").update(JSON.stringify({
    retailerIdentityKey,
    lines: [...draft.lines]
      .sort((a, b) => a.sequence - b.sequence)
      .map((line) => ({
        role: line.role,
        paidMinor: line.paidAmount.minor,
        rawText: normalizeProductAliasLabel(line.rawText),
      })),
  })).digest("hex");
  return { sourceSha256, retailerIdentityKey, contentFingerprint };
}

async function findDuplicateReceipt(
  db: DatabaseSession,
  householdId: string,
  identity: ReceiptImportIdentity,
): Promise<{ draftId: string; reason: "source_hash" | "content_fingerprint" | "retailer_time_total" | "fiscal_identity" } | undefined> {
  const result = await db.query<{
    draft_id: string;
    reason: "source_hash" | "content_fingerprint" | "retailer_time_total" | "fiscal_identity";
  } & Record<string, unknown>>(
    `SELECT draft_id,
            CASE
              WHEN $1::text IS NOT NULL AND fiscal_identity_key=$1 THEN 'fiscal_identity'
              WHEN source_sha256=$2 THEN 'source_hash'
              WHEN content_fingerprint=$3 THEN 'content_fingerprint'
              ELSE 'retailer_time_total'
            END AS reason
       FROM receipt_import_identities
      WHERE household_id=$5
        AND (($1::text IS NOT NULL AND fiscal_identity_key=$1)
         OR source_sha256=$2
         OR content_fingerprint=$3
         OR retailer_identity_key=$4)
      ORDER BY CASE
        WHEN $1::text IS NOT NULL AND fiscal_identity_key=$1 THEN 1
        WHEN source_sha256=$2 THEN 2
        WHEN content_fingerprint=$3 THEN 3
        ELSE 4
      END, created_at ASC
      LIMIT 1`,
    [
      identity.fiscalIdentityKey ?? null,
      identity.sourceSha256,
      identity.contentFingerprint,
      identity.retailerIdentityKey,
      householdId,
    ],
  );
  const row = result.rows[0];
  return row ? { draftId: row.draft_id, reason: row.reason } : undefined;
}

async function saveReceiptImportIdentity(
  db: DatabaseSession,
  householdId: string,
  draftId: string,
  identity: ReceiptImportIdentity,
): Promise<void> {
  await db.query(
    `INSERT INTO receipt_import_identities
      (draft_id, household_id, source_sha256, fiscal_identity_key, retailer_identity_key, content_fingerprint)
     VALUES($1,$2,$3,$4,$5,$6)`,
    [
      draftId,
      householdId,
      identity.sourceSha256,
      identity.fiscalIdentityKey ?? null,
      identity.retailerIdentityKey,
      identity.contentFingerprint,
    ],
  );
}

async function loadPantry(db: DatabaseSession, householdId: string) {
  const result = await db.query<{
    lot_id: string;
    product_id: string;
    display_name: string;
    remaining_quantity: number | string;
    acquired_quantity: number | string;
    normalized_unit: "piece" | "g" | "ml";
    purchase_line_id: string | null;
    store_name: string | null;
    purchased_at: string | Date | null;
    paid_minor: number | string | null;
    opened_at: string | Date | null;
    printed_expiry_value: unknown | null;
    printed_expiry_source: string | null;
    printed_expiry_observed_at: string | Date | null;
    opened_shelf_life_value: unknown | null;
    opened_shelf_life_provider: string | null;
    opened_shelf_life_fetched_at: string | Date | null;
    freshness_at: string | Date | null;
    freshness_metadata: unknown | null;
  } & Record<string, unknown>>(
    `SELECT l.id AS lot_id, l.product_id, p.display_name,
            l.remaining_quantity, l.acquired_quantity, l.normalized_unit,
            l.purchase_line_id, pu.store_name, pu.purchased_at, pl.paid_minor,
            (SELECT e.occurred_at
               FROM stock_lot_events e
              WHERE e.household_id=l.household_id AND e.lot_id=l.id AND e.kind='opened'
              ORDER BY e.occurred_at, e.id
              LIMIT 1) AS opened_at,
            (SELECT evidence.value_json
               FROM stock_lot_evidence evidence
              WHERE evidence.household_id=l.household_id AND evidence.lot_id=l.id AND evidence.kind='printed_expiry'
              ORDER BY evidence.observed_at, evidence.id
              LIMIT 1) AS printed_expiry_value,
            (SELECT evidence.source_kind
               FROM stock_lot_evidence evidence
              WHERE evidence.household_id=l.household_id AND evidence.lot_id=l.id AND evidence.kind='printed_expiry'
              ORDER BY evidence.observed_at, evidence.id
              LIMIT 1) AS printed_expiry_source,
            (SELECT evidence.observed_at
               FROM stock_lot_evidence evidence
              WHERE evidence.household_id=l.household_id AND evidence.lot_id=l.id AND evidence.kind='printed_expiry'
              ORDER BY evidence.observed_at, evidence.id
              LIMIT 1) AS printed_expiry_observed_at,
            (SELECT field.value_json
               FROM enrichment_fields field
              WHERE field.product_id=l.product_id AND field.field_name='opened_shelf_life_days'
              ORDER BY field.user_override DESC, field.fetched_at DESC, field.id DESC
              LIMIT 1) AS opened_shelf_life_value,
            (SELECT field.provider
               FROM enrichment_fields field
              WHERE field.product_id=l.product_id AND field.field_name='opened_shelf_life_days'
              ORDER BY field.user_override DESC, field.fetched_at DESC, field.id DESC
              LIMIT 1) AS opened_shelf_life_provider,
            (SELECT field.fetched_at
               FROM enrichment_fields field
              WHERE field.product_id=l.product_id AND field.field_name='opened_shelf_life_days'
              ORDER BY field.user_override DESC, field.fetched_at DESC, field.id DESC
              LIMIT 1) AS opened_shelf_life_fetched_at,
            (SELECT e.occurred_at
               FROM stock_lot_events e
              WHERE e.household_id=l.household_id AND e.lot_id=l.id AND e.kind='freshness_assessment'
              ORDER BY e.occurred_at DESC, e.id DESC
              LIMIT 1) AS freshness_at,
            (SELECT e.metadata
               FROM stock_lot_events e
              WHERE e.household_id=l.household_id AND e.lot_id=l.id AND e.kind='freshness_assessment'
              ORDER BY e.occurred_at DESC, e.id DESC
              LIMIT 1) AS freshness_metadata
       FROM stock_lots l
       JOIN products p ON p.id=l.product_id
       LEFT JOIN purchase_lines pl ON pl.id=l.purchase_line_id
       LEFT JOIN purchases pu ON pu.id=pl.purchase_id
      WHERE l.household_id=$1 AND l.remaining_quantity > 0
      ORDER BY pu.purchased_at DESC NULLS LAST, pl.sequence NULLS LAST, l.created_at DESC, l.id`,
    [householdId],
  );
  return result.rows.map((row) => {
    const printedValue = jsonValue<{ date?: unknown }>(row.printed_expiry_value as { date?: unknown } | string | null);
    const printedExpiry = typeof printedValue?.date === "string" ? printedValue.date : undefined;
    const openedAt = row.opened_at ? iso(row.opened_at) : undefined;
    const shelfLifeDays = openedShelfLifeDays(row.opened_shelf_life_value);
    const expiry = effectiveExpiry({ printedExpiry, openedAt, openedShelfLifeDays: shelfLifeDays });
    const freshness = jsonValue<{ assessment?: unknown; note?: unknown }>(
      row.freshness_metadata as { assessment?: unknown; note?: unknown } | string | null,
    );
    const freshnessAssessment = freshness
      && (freshness.assessment === "fresh" || freshness.assessment === "use_soon" || freshness.assessment === "spoiled")
      && row.freshness_at
      ? {
          assessment: freshness.assessment,
          ...(typeof freshness.note === "string" ? { note: freshness.note } : {}),
          assessedAt: iso(row.freshness_at),
        }
      : undefined;

    return {
      lotId: row.lot_id,
      productId: row.product_id,
      displayName: row.display_name,
      remaining: Number(row.remaining_quantity),
      acquired: Number(row.acquired_quantity),
      unit: row.normalized_unit,
      ...(row.purchase_line_id && row.store_name && row.purchased_at && row.paid_minor !== null
        ? {
            purchaseLineId: row.purchase_line_id,
            storeName: row.store_name,
            purchasedAt: iso(row.purchased_at),
            paidMinor: Number(row.paid_minor),
          }
        : {}),
      ...(openedAt ? { openedAt } : {}),
      ...(printedExpiry && row.printed_expiry_source && row.printed_expiry_observed_at
        ? {
            printedExpiry: {
              date: printedExpiry,
              source: row.printed_expiry_source,
              observedAt: iso(row.printed_expiry_observed_at),
            },
          }
        : {}),
      ...(shelfLifeDays && row.opened_shelf_life_provider && row.opened_shelf_life_fetched_at
        ? {
            openedShelfLife: {
              days: shelfLifeDays,
              provider: row.opened_shelf_life_provider,
              fetchedAt: iso(row.opened_shelf_life_fetched_at),
            },
          }
        : {}),
      ...(expiry ? { effectiveExpiry: expiry } : {}),
      ...(freshnessAssessment ? { freshnessAssessment } : {}),
    };
  });
}

async function loadStocktake(db: DatabaseSession, householdId: string, clientSessionId: string) {
  const sessionResult = await db.query<StocktakeSessionRow>(
    `SELECT id, client_session_id, location_scope, state, created_at, applied_at
       FROM stocktake_sessions
      WHERE household_id=$1 AND client_session_id=$2`,
    [householdId, clientSessionId],
  );
  const session = sessionResult.rows[0];
  if (!session) throw apiError(404, `Stocktake ${clientSessionId} was not found`);

  const itemResult = await db.query<StocktakeItemRow>(
    `SELECT i.id, i.lot_id, i.product_id, p.display_name, i.expected_quantity,
            i.normalized_unit, i.location, i.state, i.counted_quantity
       FROM stocktake_items i
       JOIN products p ON p.id=i.product_id
      WHERE i.session_id=$1
      ORDER BY p.display_name, i.id`,
    [session.id],
  );
  return {
    id: session.client_session_id,
    locationScope: session.location_scope ?? undefined,
    state: session.state,
    createdAt: iso(session.created_at),
    appliedAt: session.applied_at ? iso(session.applied_at) : undefined,
    items: itemResult.rows.map((item) => ({
      id: item.id,
      lotId: item.lot_id,
      productId: item.product_id,
      displayName: item.display_name,
      expectedRemaining: Number(item.expected_quantity),
      unit: item.normalized_unit,
      location: item.location ?? undefined,
      state: item.state,
      countedRemaining: item.counted_quantity === null ? undefined : Number(item.counted_quantity),
    })),
  };
}

async function loadOpenStocktake(db: DatabaseSession, householdId: string) {
  const result = await db.query<{ client_session_id: string } & Record<string, unknown>>(
    `SELECT client_session_id
       FROM stocktake_sessions
      WHERE household_id=$1 AND state='open'
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [householdId],
  );
  const row = result.rows[0];
  return row ? loadStocktake(db, householdId, row.client_session_id) : undefined;
}

async function loadProducts(db: DatabaseSession, householdId: string) {
  const result = await db.query<{
    id: string;
    kind: "packaged" | "generic";
    display_name: string;
    barcode: string | null;
  } & Record<string, unknown>>(
    `SELECT id, kind, display_name, barcode
       FROM products
      WHERE id NOT LIKE 'ocr:%' AND id NOT LIKE 'fixture:%'
        AND (owner_household_id IS NULL OR owner_household_id=$1)
      ORDER BY lower(display_name), id`,
    [householdId],
  );
  return result.rows.map((row) => ({ id: row.id, kind: row.kind, displayName: row.display_name, barcode: row.barcode ?? undefined }));
}

function isProvisionalProductId(productId: string | null | undefined): boolean {
  return !productId || productId.startsWith("ocr:") || productId.startsWith("fixture:");
}

function isHouseholdOwnedProductId(productId: string): boolean {
  return isProvisionalProductId(productId) || productId.startsWith("product:") || productId.startsWith("generic:");
}

async function requireAccessibleProduct(db: DatabaseSession, householdId: string, productId: string): Promise<void> {
  const product = await db.query<{ id: string } & Record<string, unknown>>(
    `SELECT id
       FROM products
      WHERE id=$1
        AND (owner_household_id IS NULL OR owner_household_id=$2)
      LIMIT 1`,
    [productId, householdId],
  );
  if (!product.rows[0]) throw apiError(404, `Product ${productId} was not found`);
}

async function requireEditableRecoveryDraft(
  db: DatabaseSession,
  householdId: string,
  draftId: string,
): Promise<void> {
  const draft = await db.query<{ status: string } & Record<string, unknown>>(
    `SELECT status FROM receipt_drafts WHERE id=$1 AND household_id=$2 FOR UPDATE`,
    [draftId, householdId],
  );
  if (!draft.rows[0]) throw apiError(404, `Receipt draft ${draftId} was not found`);
  if (draft.rows[0].status === "confirmed") throw apiError(409, "Confirmed receipts cannot accept recovery evidence");
}

async function requireRecoveryPhoto(
  db: DatabaseSession,
  householdId: string,
  draftId: string,
  clientPhotoId: string,
): Promise<RecoveryPhotoRow> {
  const result = await db.query<RecoveryPhotoRow>(
    `SELECT p.id, p.client_photo_id, p.receipt_draft_id, p.media_storage_key,
            p.original_name, p.content_type, p.size_bytes, p.sha256,
            p.created_by_member_id, p.created_at
       FROM receipt_recovery_photos p
      WHERE p.household_id=$1 AND p.receipt_draft_id=$2 AND p.client_photo_id=$3`,
    [householdId, draftId, clientPhotoId],
  );
  const photo = result.rows[0];
  if (!photo) throw apiError(404, `Recovery photo ${clientPhotoId} was not found`);
  return photo;
}

function recoveryPhotoDetectionClientOperationId(
  photo: RecoveryPhotoRow,
  identity: RecoveryPhotoDetectorIdentity,
): string {
  const digest = createHash("sha256")
    .update(`${photo.id}\0${identity.provider}\0${identity.providerVersion ?? ""}`)
    .digest("hex")
    .slice(0, 32);
  return `recovery-detect:${digest}`;
}

function normalizeDetectedRecoveryCandidates(
  detected: RecoveryPhotoDetectionCandidate[],
  identity: RecoveryPhotoDetectorIdentity,
): ReceiptRecoveryCandidateRequest[] {
  const occurrences = new Map<string, number>();
  return detected.map((candidate) => {
    const parsed = receiptRecoveryCandidateRequestSchema.parse({
      candidateId: "detected-placeholder",
      ...candidate,
      provider: identity.provider,
      providerVersion: identity.providerVersion,
    });
    const { candidateId: _placeholder, ...evidence } = parsed;
    const digest = payloadHash(evidence).slice(0, 32);
    const occurrence = (occurrences.get(digest) ?? 0) + 1;
    occurrences.set(digest, occurrence);
    return receiptRecoveryCandidateRequestSchema.parse({
      ...evidence,
      candidateId: `detected:${digest}:${occurrence}`,
    });
  });
}

async function persistRecoveryCandidate(
  tx: DatabaseSession,
  householdId: string,
  photo: RecoveryPhotoRow,
  body: ReceiptRecoveryCandidateRequest,
): Promise<void> {
  const candidatePayloadHash = payloadHash(body);
  if (body.productId) await requireAccessibleProduct(tx, householdId, body.productId);

  const existing = await tx.query<{ payload_hash: string } & Record<string, unknown>>(
    `SELECT payload_hash
       FROM receipt_recovery_candidates
      WHERE recovery_photo_id=$1 AND client_candidate_id=$2`,
    [photo.id, body.candidateId],
  );
  if (existing.rows[0]) {
    if (existing.rows[0].payload_hash !== candidatePayloadHash) {
      throw apiError(409, `Recovery candidate ${body.candidateId} was retried with different evidence`);
    }
    return;
  }

  const candidateStorageId = householdScopedId(
    "recovery-candidate",
    householdId,
    `${photo.id}:${body.candidateId}`,
  );
  await tx.query(
    `INSERT INTO receipt_recovery_candidates
      (id, recovery_photo_id, client_candidate_id, provider, provider_version,
       label, brand, barcode, pack_quantity, pack_unit, product_id, source_region,
       confidence, payload_hash)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14)`,
    [
      candidateStorageId,
      photo.id,
      body.candidateId,
      body.provider,
      body.providerVersion ?? null,
      body.label ?? null,
      body.brand ?? null,
      body.barcode ?? null,
      body.packQuantity?.value ?? null,
      body.packQuantity?.unit ?? null,
      body.productId ?? null,
      body.sourceRegion ? JSON.stringify(body.sourceRegion) : null,
      body.confidence ?? null,
      candidatePayloadHash,
    ],
  );
}

async function claimRecoveryPhotoDetection(
  db: Database,
  access: AccessContext,
  photo: RecoveryPhotoRow,
  identity: RecoveryPhotoDetectorIdentity,
): Promise<{ alreadyCompleted: boolean; storageOperationId: string; operationHash: string; runToken?: string }> {
  const clientOperationId = recoveryPhotoDetectionClientOperationId(photo, identity);
  const storageOperationId = operationStorageId(access.householdId, clientOperationId);
  const operationHash = payloadHash({
    kind: "receipt-recovery-photo-detection",
    draftId: photo.receipt_draft_id,
    photoId: photo.client_photo_id,
    sha256: photo.sha256,
    provider: identity.provider,
    providerVersion: identity.providerVersion ?? null,
  });
  const runToken = randomUUID();

  return db.transaction(async (tx) => {
    await lockOperationKey(tx, storageOperationId);
    const existing = await tx.query<{
      payload_hash: string;
      state: "started" | "committed" | "failed";
      result_json: JsonObject | string | null;
      updated_at: string | Date;
    } & Record<string, unknown>>(
      `SELECT payload_hash, state, result_json, updated_at
         FROM operation_intents
        WHERE id=$1 AND household_id=$2`,
      [storageOperationId, access.householdId],
    );
    const row = existing.rows[0];
    if (row) {
      if (row.payload_hash !== operationHash) {
        throw apiError(409, `Recovery photo detection operation ${clientOperationId} has conflicting evidence`);
      }
      if (row.state === "committed") {
        return { alreadyCompleted: true, storageOperationId, operationHash };
      }
      if (
        row.state === "started"
        && Date.now() - new Date(row.updated_at).getTime() < RECOVERY_PHOTO_DETECTION_STALE_AFTER_MS
      ) {
        throw apiError(409, "Recovery photo detection is already in progress");
      }
      await tx.query(
        `UPDATE operation_intents
            SET state='started', result_json=$3::jsonb, updated_at=now()
          WHERE id=$1 AND household_id=$2`,
        [storageOperationId, access.householdId, JSON.stringify({ runToken })],
      );
      return { alreadyCompleted: false, storageOperationId, operationHash, runToken };
    }

    await tx.query(
      `INSERT INTO operation_intents
        (id, household_id, client_operation_id, kind, payload_hash, state, result_json, original_event_at)
       VALUES($1,$2,$3,'receipt-recovery-photo-detection',$4,'started',$5::jsonb,$6)`,
      [
        storageOperationId,
        access.householdId,
        clientOperationId,
        operationHash,
        JSON.stringify({ runToken }),
        iso(photo.created_at),
      ],
    );
    return { alreadyCompleted: false, storageOperationId, operationHash, runToken };
  });
}

async function finishRecoveryPhotoDetection(
  db: Database,
  access: AccessContext,
  photo: RecoveryPhotoRow,
  claim: { storageOperationId: string; operationHash: string; runToken: string },
  candidates: ReceiptRecoveryCandidateRequest[],
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockOperationKey(tx, claim.storageOperationId);
    const current = await tx.query<{
      payload_hash: string;
      state: "started" | "committed" | "failed";
      result_json: JsonObject | string | null;
    } & Record<string, unknown>>(
      `SELECT payload_hash, state, result_json
         FROM operation_intents
        WHERE id=$1 AND household_id=$2`,
      [claim.storageOperationId, access.householdId],
    );
    const operation = current.rows[0];
    if (!operation || operation.payload_hash !== claim.operationHash) {
      throw apiError(409, "Recovery photo detection operation changed before completion");
    }
    if (operation.state === "committed") return;
    const started = jsonValue<{ runToken?: string }>(operation.result_json);
    if (operation.state !== "started" || started?.runToken !== claim.runToken) {
      throw apiError(409, "Recovery photo detection attempt was superseded");
    }

    await requireEditableRecoveryDraft(tx, access.householdId, photo.receipt_draft_id);
    const currentPhoto = await requireRecoveryPhoto(
      tx,
      access.householdId,
      photo.receipt_draft_id,
      photo.client_photo_id,
    );
    if (currentPhoto.sha256 !== photo.sha256) {
      throw apiError(409, "Recovery photo changed before detection completed");
    }
    for (const candidate of candidates) {
      await persistRecoveryCandidate(tx, access.householdId, currentPhoto, candidate);
    }
    await tx.query(
      `UPDATE operation_intents
          SET state='committed', result_json=$3::jsonb, updated_at=now()
        WHERE id=$1 AND household_id=$2`,
      [
        claim.storageOperationId,
        access.householdId,
        JSON.stringify({ candidateIds: candidates.map((candidate) => candidate.candidateId) }),
      ],
    );
  });
}

async function failRecoveryPhotoDetection(
  db: Database,
  access: AccessContext,
  claim: { storageOperationId: string; runToken: string },
  error: unknown,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockOperationKey(tx, claim.storageOperationId);
    const current = await tx.query<{
      state: string;
      result_json: JsonObject | string | null;
    } & Record<string, unknown>>(
      `SELECT state, result_json
         FROM operation_intents
        WHERE id=$1 AND household_id=$2`,
      [claim.storageOperationId, access.householdId],
    );
    const operation = current.rows[0];
    const started = operation ? jsonValue<{ runToken?: string }>(operation.result_json) : undefined;
    if (!operation || operation.state !== "started" || started?.runToken !== claim.runToken) return;
    await tx.query(
      `UPDATE operation_intents
          SET state='failed', result_json=$3::jsonb, updated_at=now()
        WHERE id=$1 AND household_id=$2`,
      [claim.storageOperationId, access.householdId, JSON.stringify({ error: errorText(error) })],
    );
  });
}

async function runRecoveryPhotoDetection(
  db: Database,
  mediaStore: ReceiptMediaStore,
  detector: RecoveryPhotoDetector,
  identity: RecoveryPhotoDetectorIdentity,
  access: AccessContext,
  draftId: string,
  clientPhotoId: string,
): Promise<void> {
  const photo = await requireRecoveryPhoto(db, access.householdId, draftId, clientPhotoId);
  const claim = await claimRecoveryPhotoDetection(db, access, photo, identity);
  if (claim.alreadyCompleted) return;
  if (!claim.runToken) throw new Error("Recovery photo detection claim did not allocate an attempt token");

  try {
    const imagePath = await mediaStore.resolvePath(photo.media_storage_key, photo.sha256);
    const detected = await detector(imagePath, {
      draftId,
      photoId: clientPhotoId,
      sha256: photo.sha256,
      originalName: photo.original_name,
      contentType: photo.content_type,
    });
    const candidates = normalizeDetectedRecoveryCandidates(detected, identity);
    await finishRecoveryPhotoDetection(
      db,
      access,
      photo,
      {
        storageOperationId: claim.storageOperationId,
        operationHash: claim.operationHash,
        runToken: claim.runToken,
      },
      candidates,
    );
  } catch (error) {
    await failRecoveryPhotoDetection(
      db,
      access,
      { storageOperationId: claim.storageOperationId, runToken: claim.runToken },
      error,
    );
    throw error;
  }
}

async function loadRecoveryPhotos(
  db: DatabaseSession,
  householdId: string,
  draftId: string,
) {
  const draft = await db.query<{ id: string } & Record<string, unknown>>(
    `SELECT id FROM receipt_drafts WHERE id=$1 AND household_id=$2`,
    [draftId, householdId],
  );
  if (!draft.rows[0]) throw apiError(404, `Receipt draft ${draftId} was not found`);

  const recoveryLines = await db.query<{
    id: string;
    raw_text: string;
    package_quantity: number | string | null;
    package_unit: NonNullable<ReceiptLineCandidate["packageQuantity"]>["unit"] | null;
    product_id: string | null;
  } & Record<string, unknown>>(
    `SELECT id, raw_text, package_quantity, package_unit, product_id
       FROM receipt_line_candidates
      WHERE draft_id=$1 AND role='stock' AND confirmation_state='pending'
      ORDER BY sequence`,
    [draftId],
  );
  const unresolvedLines = recoveryLines.rows
    .filter((line) => isProvisionalProductId(line.product_id))
    .map((line) => ({
      id: line.id,
      rawText: line.raw_text,
      packageQuantity: line.package_quantity === null || !line.package_unit
        ? undefined
        : { value: Number(line.package_quantity), unit: line.package_unit },
    }));

  const photos = await db.query<RecoveryPhotoRow>(
    `SELECT id, client_photo_id, receipt_draft_id, media_storage_key, original_name,
            content_type, size_bytes, sha256, created_by_member_id, created_at
       FROM receipt_recovery_photos
      WHERE household_id=$1 AND receipt_draft_id=$2
      ORDER BY created_at, id`,
    [householdId, draftId],
  );
  if (photos.rows.length === 0) return [];

  const candidates = await db.query<RecoveryCandidateRow>(
    `SELECT c.id, c.recovery_photo_id, c.client_candidate_id, c.provider, c.provider_version,
            c.label, c.brand, c.barcode, c.pack_quantity, c.pack_unit, c.product_id,
            c.source_region, c.confidence, c.payload_hash, c.state, c.created_at
       FROM receipt_recovery_candidates c
       JOIN receipt_recovery_photos p ON p.id=c.recovery_photo_id
      WHERE p.household_id=$1 AND p.receipt_draft_id=$2
      ORDER BY c.created_at, c.id`,
    [householdId, draftId],
  );
  const suggestionsByCandidateId = suggestRecoveryReceiptLines(
    candidates.rows
      .filter((candidate) => candidate.state === "proposed")
      .map((candidate) => ({
        id: candidate.id,
        label: candidate.label ?? undefined,
        brand: candidate.brand ?? undefined,
        barcode: candidate.barcode ?? undefined,
        packQuantity: candidate.pack_quantity === null || !candidate.pack_unit
          ? undefined
          : { value: Number(candidate.pack_quantity), unit: candidate.pack_unit },
      })),
    unresolvedLines,
  );
  const assignments = await db.query<RecoveryAssignmentRow>(
    `SELECT a.id, a.client_assignment_id, a.recovery_candidate_id, a.receipt_line_id,
            a.product_id, a.payload_hash, a.state, a.confirmed_by_member_id,
            a.confirmed_at, a.superseded_at
       FROM receipt_recovery_assignments a
       JOIN receipt_recovery_candidates c ON c.id=a.recovery_candidate_id
       JOIN receipt_recovery_photos p ON p.id=c.recovery_photo_id
      WHERE p.household_id=$1 AND p.receipt_draft_id=$2
      ORDER BY a.confirmed_at, a.id`,
    [householdId, draftId],
  );

  return photos.rows.map((photo) => ({
    id: photo.id,
    clientPhotoId: photo.client_photo_id,
    originalName: photo.original_name,
    contentType: photo.content_type,
    sizeBytes: Number(photo.size_bytes),
    sha256: photo.sha256,
    createdByMemberId: photo.created_by_member_id,
    createdAt: iso(photo.created_at),
    candidates: candidates.rows
      .filter((candidate) => candidate.recovery_photo_id === photo.id)
      .map((candidate) => {
        const packQuantity = candidate.pack_quantity === null || !candidate.pack_unit
          ? undefined
          : { value: Number(candidate.pack_quantity), unit: candidate.pack_unit };
        const suggestion = suggestionsByCandidateId.get(candidate.id);
        return {
          id: candidate.id,
          clientCandidateId: candidate.client_candidate_id,
          provider: candidate.provider,
          providerVersion: candidate.provider_version ?? undefined,
          label: candidate.label ?? undefined,
          brand: candidate.brand ?? undefined,
          barcode: candidate.barcode ?? undefined,
          packQuantity,
          productId: candidate.product_id ?? undefined,
          sourceRegion: jsonValue<ReceiptLineCandidate["sourceRegion"]>(candidate.source_region),
          confidence: candidate.confidence === null ? undefined : Number(candidate.confidence),
          state: candidate.state,
          createdAt: iso(candidate.created_at),
          suggestedLineId: suggestion?.lineId,
          suggestedLineScore: suggestion?.score,
          suggestedLineReasons: suggestion?.reasons,
          assignments: assignments.rows
            .filter((assignment) => assignment.recovery_candidate_id === candidate.id)
            .map((assignment) => ({
              id: assignment.id,
              clientAssignmentId: assignment.client_assignment_id,
              lineId: assignment.receipt_line_id,
              productId: assignment.product_id,
              state: assignment.state,
              confirmedByMemberId: assignment.confirmed_by_member_id,
              confirmedAt: iso(assignment.confirmed_at),
              supersededAt: assignment.superseded_at ? iso(assignment.superseded_at) : undefined,
            })),
        };
      }),
  }));
}

async function supersedeRecoveryAssignmentsForLine(
  tx: DatabaseSession,
  lineId: string,
  candidateState: "proposed" | "rejected",
): Promise<void> {
  const active = await tx.query<{ recovery_candidate_id: string } & Record<string, unknown>>(
    `UPDATE receipt_recovery_assignments
        SET state=$2, superseded_at=now()
      WHERE receipt_line_id=$1 AND state='accepted'
      RETURNING recovery_candidate_id`,
    [lineId, candidateState === "rejected" ? "rejected" : "superseded"],
  );
  for (const assignment of active.rows) {
    await tx.query(
      `UPDATE receipt_recovery_candidates SET state=$2 WHERE id=$1`,
      [assignment.recovery_candidate_id, candidateState],
    );
  }
}

async function initializeMatchingMetrics(
  tx: DatabaseSession,
  householdId: string,
  draftId: string,
  storeName: string,
  lines: ReceiptLineCandidate[],
  repeatAliasEligible: number,
  repeatAliasHits: number,
): Promise<void> {
  const stockLines = lines.filter((line) => line.role === "stock");
  await tx.query(
    `INSERT INTO matching_session_metrics
      (receipt_draft_id, household_id, retailer_scope, eligible_stock_line_count, repeat_alias_eligible_count,
       repeat_alias_hit_count, automatic_preselection_count, review_started_at)
     VALUES($1,$2,$3,$4,$5,$6,$6,now())
     ON CONFLICT(receipt_draft_id) DO NOTHING`,
    [draftId, householdId, normalizeRetailerScope(storeName), stockLines.length, repeatAliasEligible, repeatAliasHits],
  );
}

async function matchingMetricsSummary(db: DatabaseSession, householdId: string) {
  const result = await db.query<{
    sessions: number | string;
    eligible_stock_lines: number | string;
    repeat_alias_eligible: number | string;
    repeat_alias_hits: number | string;
    automatic_preselections: number | string;
    wrong_preselections: number | string;
    corrections: number | string;
    barcode_scans: number | string;
    external_searches: number | string;
    manual_query_chars: number | string;
    completed_reviews: number | string;
    average_review_duration_ms: number | string | null;
  } & Record<string, unknown>>(
    `SELECT count(*)::int AS sessions,
            coalesce(sum(eligible_stock_line_count),0)::int AS eligible_stock_lines,
            coalesce(sum(repeat_alias_eligible_count),0)::int AS repeat_alias_eligible,
            coalesce(sum(repeat_alias_hit_count),0)::int AS repeat_alias_hits,
            coalesce(sum(automatic_preselection_count),0)::int AS automatic_preselections,
            coalesce(sum(wrong_preselection_count),0)::int AS wrong_preselections,
            coalesce(sum(correction_count),0)::int AS corrections,
            coalesce(sum(barcode_scan_count),0)::int AS barcode_scans,
            coalesce(sum(external_search_count),0)::int AS external_searches,
            coalesce(sum(manual_query_chars),0)::int AS manual_query_chars,
            count(review_completed_at)::int AS completed_reviews,
            avg(review_duration_ms) FILTER (WHERE review_duration_ms IS NOT NULL) AS average_review_duration_ms
       FROM matching_session_metrics
      WHERE household_id=$1`,
    [householdId],
  );
  const row = result.rows[0];
  const eligible = Number(row?.repeat_alias_eligible ?? 0);
  const automaticPreselections = Number(row?.automatic_preselections ?? 0);
  const wrongPreselections = Number(row?.wrong_preselections ?? 0);
  return {
    sessions: Number(row?.sessions ?? 0),
    eligibleStockLines: Number(row?.eligible_stock_lines ?? 0),
    repeatAliasEligible: eligible,
    repeatAliasHits: Number(row?.repeat_alias_hits ?? 0),
    repeatAliasHitRate: eligible > 0 ? Number(row?.repeat_alias_hits ?? 0) / eligible : null,
    automaticPreselections,
    wrongPreselections,
    falsePreselectionRate: automaticPreselections > 0 ? wrongPreselections / automaticPreselections : null,
    corrections: Number(row?.corrections ?? 0),
    barcodeScans: Number(row?.barcode_scans ?? 0),
    externalSearches: Number(row?.external_searches ?? 0),
    manualQueryCharacters: Number(row?.manual_query_chars ?? 0),
    completedReviews: Number(row?.completed_reviews ?? 0),
    averageReviewDurationMs: row?.average_review_duration_ms === null || row?.average_review_duration_ms === undefined
      ? null
      : Number(row.average_review_duration_ms),
  };
}

interface UnresolvedProductLineRow extends Record<string, unknown> {
  id: string;
  status: string;
  confirmation_state: "pending" | "confirmed";
  store_name: string;
  role: string;
  product_id: string | null;
}

async function requireUnresolvedProductLine(
  tx: DatabaseSession,
  householdId: string,
  draftId: string,
  lineId: string,
): Promise<UnresolvedProductLineRow> {
  const draft = await tx.query<{ status: string } & Record<string, unknown>>(
    `SELECT status FROM receipt_drafts WHERE id=$1 AND household_id=$2 FOR UPDATE`,
    [draftId, householdId],
  );
  if (!draft.rows[0]) throw apiError(404, `Receipt draft ${draftId} was not found`);
  if (draft.rows[0].status === "confirmed") throw apiError(409, "Confirmed receipt lines cannot be changed");

  const result = await tx.query<UnresolvedProductLineRow>(
    `SELECT l.id, d.status, l.confirmation_state, d.store_name, l.role, l.product_id
       FROM receipt_line_candidates l
       JOIN receipt_drafts d ON d.id=l.draft_id
      WHERE d.id=$1 AND d.household_id=$2 AND l.id=$3`,
    [draftId, householdId, lineId],
  );
  const line = result.rows[0];
  if (!line) throw apiError(404, `Receipt line ${lineId} was not found`);
  if (line.confirmation_state === "confirmed") throw apiError(409, "Confirmed receipt lines cannot be changed");
  if (line.role !== "stock") throw apiError(400, "Only stock lines can be matched to products");
  if (!isProvisionalProductId(line.product_id)) {
    throw apiError(409, "Reject the current product match before searching for another product");
  }
  return line;
}

async function lookupCachedOpenFoodFacts(
  db: Database,
  barcode: string,
): Promise<{ product: OpenFoodFactsProduct | null; cacheHit: boolean }> {
  const cached = await readLookupCache<OpenFoodFactsProduct | null>(db, "openfoodfacts", barcode);
  if (cached?.status === "not_found") return { product: null, cacheHit: true };

  let product = cached?.status === "found" ? cached.response : null;
  if (!cached) product = await lookupOpenFoodFactsProduct(barcode);

  if (product) {
    await db.transaction(async (tx) => {
      await persistOpenFoodFactsProduct(tx, product!);
      if (!cached) {
        await writeLookupCache(tx, "openfoodfacts", barcode, "found", product, FOUND_LOOKUP_TTL_MS);
      }
    });
  } else if (!cached) {
    await writeLookupCache(db, "openfoodfacts", barcode, "not_found", null, NOT_FOUND_LOOKUP_TTL_MS);
  }

  return { product, cacheHit: Boolean(cached) };
}

async function resolveDraftLineWithBarcode(
  db: Database,
  householdId: string,
  draftId: string,
  lineId: string,
  rawBarcode: string,
  source: "barcode" | "external_search",
  barcodeType?: "upc_e",
  guard?: {
    operationId: string;
    reviewRevision: number;
    productMatchRevision: number;
    eventAt?: string;
  },
): Promise<{ draft: ReceiptDraft & { status: string }; product?: Awaited<ReturnType<typeof loadProductDetail>>; cacheHit: boolean }> {
  let barcode: string;
  try {
    barcode = normalizeGtin(rawBarcode, barcodeType);
  } catch (error) {
    throw apiError(400, error instanceof Error ? error.message : "Invalid barcode");
  }

  const storageOperationId = guard ? operationStorageId(householdId, guard.operationId) : undefined;
  const hash = guard
    ? payloadHash({
        kind: source === "barcode" ? "receipt-barcode-lookup" : "receipt-external-product-choose",
        draftId,
        lineId,
        barcode: rawBarcode,
        barcodeType: barcodeType ?? null,
        reviewRevision: guard.reviewRevision,
        productMatchRevision: guard.productMatchRevision,
        eventAt: guard.eventAt ?? null,
      })
    : undefined;

  if (guard) {
    const prior = await db.transaction(async (tx) => {
      await lockOperationKey(tx, storageOperationId!);
      const existing = await readExistingOperation(tx, householdId, guard.operationId, hash!);
      if (existing) return existing;
      const draft = await tx.query<{
        status: string;
        review_revision: number | string;
        product_match_revision: number | string;
      } & Record<string, unknown>>(
        `SELECT status, review_revision, product_match_revision
           FROM receipt_drafts
          WHERE id=$1 AND household_id=$2
          FOR UPDATE`,
        [draftId, householdId],
      );
      if (!draft.rows[0]) throw apiError(404, `Receipt draft ${draftId} was not found`);
      if (
        Number(draft.rows[0].review_revision) !== guard.reviewRevision
        || Number(draft.rows[0].product_match_revision) !== guard.productMatchRevision
      ) {
        throw apiError(409, "Receipt draft changed after this product lookup was made. Review the updated receipt before retrying.");
      }
      await requireUnresolvedProductLine(tx, householdId, draftId, lineId);
      return undefined;
    });
    if (prior) {
      return prior as unknown as {
        draft: ReceiptDraft & { status: string };
        product?: Awaited<ReturnType<typeof loadProductDetail>>;
        cacheHit: boolean;
      };
    }
  } else {
    await db.transaction(async (tx) => {
      await requireUnresolvedProductLine(tx, householdId, draftId, lineId);
      if (source === "barcode") {
        await tx.query(
          `UPDATE matching_session_metrics
              SET barcode_scan_count=barcode_scan_count+1
            WHERE receipt_draft_id=$1 AND household_id=$2`,
          [draftId, householdId],
        );
      }
    });
  }

  let lookup: { product: OpenFoodFactsProduct | null; cacheHit: boolean };
  try {
    lookup = await lookupCachedOpenFoodFacts(db, barcode);
  } catch (error) {
    throw apiError(502, error instanceof Error ? error.message : "Open Food Facts lookup failed");
  }

  return db.transaction(async (tx) => {
    if (guard) {
      await lockOperationKey(tx, storageOperationId!);
      const prior = await readExistingOperation(tx, householdId, guard.operationId, hash!);
      if (prior) {
        return prior as unknown as {
          draft: ReceiptDraft & { status: string };
          product?: Awaited<ReturnType<typeof loadProductDetail>>;
          cacheHit: boolean;
        };
      }
      const draft = await tx.query<{
        status: string;
        review_revision: number | string;
        product_match_revision: number | string;
      } & Record<string, unknown>>(
        `SELECT status, review_revision, product_match_revision
           FROM receipt_drafts
          WHERE id=$1 AND household_id=$2
          FOR UPDATE`,
        [draftId, householdId],
      );
      if (!draft.rows[0]) throw apiError(404, `Receipt draft ${draftId} was not found`);
      if (
        Number(draft.rows[0].review_revision) !== guard.reviewRevision
        || Number(draft.rows[0].product_match_revision) !== guard.productMatchRevision
      ) {
        throw apiError(409, "Receipt draft changed after this product lookup was made. Review the updated receipt before retrying.");
      }
    }

    await requireUnresolvedProductLine(tx, householdId, draftId, lineId);
    if (guard) {
      await tx.query(
        `INSERT INTO operation_intents
          (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
         VALUES($1,$2,$3,$4,$5,'started',$6)`,
        [
          storageOperationId,
          householdId,
          guard.operationId,
          source === "barcode" ? "receipt_barcode_lookup" : "receipt_external_product_choose",
          hash,
          guard.eventAt ?? new Date().toISOString(),
        ],
      );
      if (source === "barcode") {
        await tx.query(
          `UPDATE matching_session_metrics
              SET barcode_scan_count=barcode_scan_count+1
            WHERE receipt_draft_id=$1 AND household_id=$2`,
          [draftId, householdId],
        );
      }
    }

    let product: Awaited<ReturnType<typeof loadProductDetail>> | undefined;
    if (lookup.product) {
      const persisted = await persistOpenFoodFactsProduct(tx, lookup.product);
      await tx.query(
        `UPDATE receipt_line_candidates
            SET product_id=$1, product_resolution=$2
          WHERE id=$3 AND draft_id=$4`,
        [persisted.id, source, lineId, draftId],
      );
      await tx.query(
        `UPDATE receipt_drafts
            SET review_revision=review_revision+1,
                product_match_revision=product_match_revision+1
          WHERE id=$1 AND household_id=$2`,
        [draftId, householdId],
      );
      await tx.query(
        `UPDATE matching_session_metrics
            SET correction_count=correction_count+1
          WHERE receipt_draft_id=$1 AND household_id=$2`,
        [draftId, householdId],
      );
      product = await loadProductDetail(tx, persisted.id) ?? undefined;
    }
    const result = {
      draft: await loadDraft(tx, draftId, householdId),
      ...(product ? { product } : {}),
      cacheHit: lookup.cacheHit,
    };
    if (guard) {
      await tx.query(
        `UPDATE operation_intents
            SET state='committed', result_json=$3::jsonb, updated_at=now()
          WHERE id=$1 AND household_id=$2`,
        [storageOperationId, householdId, JSON.stringify(result)],
      );
    }
    return result;
  });
}

async function historyPurchases(db: DatabaseSession, householdId: string) {
  const result = await db.query<{
    id: string;
    receipt_draft_id: string;
    store_name: string;
    purchased_at: string | Date;
    printed_total_minor: number | string;
    line_count: number | string;
  } & Record<string, unknown>>(
    `SELECT p.id, p.receipt_draft_id, p.store_name, p.purchased_at, p.printed_total_minor,
            count(pl.id)::int AS line_count
       FROM purchases p
       JOIN purchase_lines pl ON pl.purchase_id=p.id
      WHERE p.household_id=$1
      GROUP BY p.id
      ORDER BY p.purchased_at DESC, p.created_at DESC`,
    [householdId],
  );
  return result.rows.map((row) => ({
    id: row.id,
    receiptDraftId: row.receipt_draft_id,
    storeName: row.store_name,
    purchasedAt: iso(row.purchased_at),
    printedTotalMinor: Number(row.printed_total_minor),
    lineCount: Number(row.line_count),
  }));
}

async function historyMovements(db: DatabaseSession, householdId: string) {
  const result = await db.query<{
    id: string;
    kind: string;
    operation_id: string;
    lot_id: string;
    product_id: string;
    display_name: string;
    quantity: number | string;
    normalized_unit: "piece" | "g" | "ml";
    occurred_at: string | Date;
    reverses_movement_id: string | null;
  } & Record<string, unknown>>(
    `SELECT m.id, m.kind, coalesce(oi.client_operation_id, m.operation_id) AS operation_id,
            m.lot_id, l.product_id, p.display_name,
            m.quantity, m.normalized_unit, m.occurred_at, m.reverses_movement_id
       FROM stock_movements m
       JOIN stock_lots l ON l.id=m.lot_id
       JOIN products p ON p.id=l.product_id
       JOIN operation_intents oi ON oi.id=m.operation_id
      WHERE m.household_id=$1
      ORDER BY m.occurred_at DESC, m.id DESC
      LIMIT 100`,
    [householdId],
  );
  return result.rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    operationId: row.operation_id,
    lotId: row.lot_id,
    productId: row.product_id,
    displayName: row.display_name,
    quantity: Number(row.quantity),
    unit: row.normalized_unit,
    occurredAt: iso(row.occurred_at),
    reversesMovementId: row.reverses_movement_id ?? undefined,
  }));
}

async function historyPrices(db: DatabaseSession, householdId: string) {
  const result = await db.query<{
    id: string;
    purchase_line_id: string;
    product_id: string;
    display_name: string;
    raw_text: string;
    store_name: string;
    observed_at: string | Date;
    paid_minor: number | string;
    currency: "EUR";
    basis_json: PriceBasis | string;
  } & Record<string, unknown>>(
    `SELECT po.id, po.purchase_line_id, po.product_id, p.display_name, pl.raw_text,
            po.store_name, po.observed_at, po.paid_minor, po.currency, po.basis_json
       FROM price_observations po
       JOIN products p ON p.id=po.product_id
       JOIN purchase_lines pl ON pl.id=po.purchase_line_id
      WHERE po.household_id=$1
      ORDER BY po.observed_at DESC, po.id DESC
      LIMIT 200`,
    [householdId],
  );
  return result.rows.map((row) => ({
    id: row.id,
    purchaseLineId: row.purchase_line_id,
    productId: row.product_id,
    displayName: row.display_name,
    rawText: row.raw_text,
    storeName: row.store_name,
    observedAt: iso(row.observed_at),
    paidMinor: Number(row.paid_minor),
    currency: row.currency,
    basis: jsonValue<PriceBasis>(row.basis_json)!,
  }));
}

function receiptIntakeResponse(row: ReceiptIntakeRow) {
  return {
    intakeId: row.client_intake_id,
    state: row.state,
    attempts: Number(row.attempt_count),
    lastError: row.last_error ?? undefined,
    draftId: row.state === "completed" ? row.draft_id : undefined,
    source: {
      originalName: row.original_name,
      sha256: row.sha256,
      contentType: row.media_content_type ?? undefined,
      sizeBytes: row.media_size_bytes === null ? undefined : Number(row.media_size_bytes),
    },
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    completedAt: row.completed_at === null ? undefined : iso(row.completed_at),
  };
}

async function loadReceiptIntake(
  db: DatabaseSession,
  householdId: string,
  clientIntakeId: string,
): Promise<ReceiptIntakeRow | undefined> {
  const result = await db.query<ReceiptIntakeRow>(
    `SELECT i.id, i.client_intake_id, i.source_id, i.draft_id, i.state, i.attempt_count,
            i.last_error, i.processing_owner, i.processing_started_at, i.created_at,
            i.updated_at, i.completed_at, s.original_name, s.sha256,
            s.media_storage_key, s.media_content_type, s.media_size_bytes
       FROM receipt_intakes i
       JOIN receipt_sources s ON s.id=i.source_id
      WHERE i.household_id=$1 AND i.client_intake_id=$2`,
    [householdId, clientIntakeId],
  );
  return result.rows[0];
}

async function requireReceiptIntake(
  db: DatabaseSession,
  householdId: string,
  clientIntakeId: string,
): Promise<ReceiptIntakeRow> {
  const row = await loadReceiptIntake(db, householdId, clientIntakeId);
  if (!row) throw apiError(404, "Receipt intake was not found");
  return row;
}

async function acceptReceiptImageIntake(
  db: Database,
  mediaStore: ReceiptMediaStore,
  access: AccessContext,
  args: { intakeId: string; originalName: string; contentType: string; buffer: Buffer },
): Promise<ReceiptIntakeRow> {
  const sourceId = householdScopedId("source", access.householdId, args.intakeId);
  const draftId = householdScopedId("draft", access.householdId, args.intakeId);
  const intakeStorageId = householdScopedId("intake", access.householdId, args.intakeId);
  const sourceSha256 = createHash("sha256").update(args.buffer).digest("hex");
  const existing = await loadReceiptIntake(db, access.householdId, args.intakeId);
  if (existing && existing.sha256 !== sourceSha256) {
    throw apiError(409, "intakeId is already bound to a different receipt image");
  }
  const media = await mediaStore.persist(args.buffer, sourceSha256);
  const now = new Date().toISOString();

  return db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO receipt_sources
        (id, household_id, kind, original_name, sha256, media_storage_key, media_content_type, media_size_bytes, created_at)
       VALUES($1,$2,'image-upload',$3,$4,$5,$6,$7,$8)
       ON CONFLICT(id) DO NOTHING`,
      [sourceId, access.householdId, args.originalName, sourceSha256, media.storageKey, args.contentType, media.sizeBytes, now],
    );
    await tx.query(
      `UPDATE receipt_sources
          SET media_storage_key=coalesce(media_storage_key,$1),
              media_content_type=coalesce(media_content_type,$2),
              media_size_bytes=coalesce(media_size_bytes,$3)
        WHERE id=$4 AND household_id=$5 AND sha256=$6`,
      [media.storageKey, args.contentType, media.sizeBytes, sourceId, access.householdId, sourceSha256],
    );
    await tx.query(
      `INSERT INTO receipt_intakes
        (id, household_id, client_intake_id, source_id, draft_id, created_by_member_id, state, created_at, updated_at)
       VALUES($1,$2,$3,$4,$5,$6,'pending',$7,$7)
       ON CONFLICT(household_id, client_intake_id) DO NOTHING`,
      [intakeStorageId, access.householdId, args.intakeId, sourceId, draftId, access.memberId, now],
    );

    const accepted = await loadReceiptIntake(tx, access.householdId, args.intakeId);
    if (!accepted) throw new Error("Receipt intake acceptance did not persist");
    if (accepted.source_id !== sourceId || accepted.draft_id !== draftId || accepted.sha256 !== sourceSha256) {
      throw apiError(409, "intakeId is already bound to a different receipt image");
    }
    if (accepted.media_storage_key !== media.storageKey) {
      throw apiError(409, "intakeId is already bound to different retained source media");
    }
    const existingDraft = await tx.query<{ id: string } & Record<string, unknown>>(
      `SELECT id FROM receipt_drafts WHERE id=$1 AND household_id=$2`,
      [draftId, access.householdId],
    );
    if (existingDraft.rows[0] && accepted.state !== "completed") {
      await tx.query(
        `UPDATE receipt_intakes
            SET state='completed', last_error=NULL, processing_owner=NULL,
                processing_started_at=NULL, updated_at=$1, completed_at=coalesce(completed_at,$1)
          WHERE id=$2 AND household_id=$3`,
        [now, intakeStorageId, access.householdId],
      );
      return requireReceiptIntake(tx, access.householdId, args.intakeId);
    }
    return accepted;
  });
}

async function claimReceiptExtraction(
  db: Database,
  access: AccessContext,
  clientIntakeId: string,
  processingOwner: string,
): Promise<{ row: ReceiptIntakeRow; alreadyCompleted: boolean }> {
  return db.transaction(async (tx) => {
    const locked = await tx.query<ReceiptIntakeRow>(
      `SELECT i.id, i.client_intake_id, i.source_id, i.draft_id, i.state, i.attempt_count,
              i.last_error, i.processing_owner, i.processing_started_at, i.created_at,
              i.updated_at, i.completed_at, s.original_name, s.sha256,
              s.media_storage_key, s.media_content_type, s.media_size_bytes
         FROM receipt_intakes i
         JOIN receipt_sources s ON s.id=i.source_id
        WHERE i.household_id=$1 AND i.client_intake_id=$2
        FOR UPDATE OF i`,
      [access.householdId, clientIntakeId],
    );
    const row = locked.rows[0];
    if (!row) throw apiError(404, "Receipt intake was not found");
    if (row.state === "completed") return { row, alreadyCompleted: true };
    const now = new Date().toISOString();
    if (row.state === "processing") {
      const startedAt = row.processing_started_at ? new Date(row.processing_started_at).getTime() : Number.NaN;
      if (Number.isFinite(startedAt) && Date.now() - startedAt < RECEIPT_EXTRACTION_STALE_AFTER_MS) {
        throw apiError(409, "Receipt intake extraction is already in progress");
      }
      await tx.query(
        `UPDATE receipt_extraction_attempts
            SET state='failed', error_text=$1, completed_at=$2
          WHERE intake_id=$3 AND state='processing'`,
        ["Interrupted extraction recovered by a later server process", now, row.id],
      );
    }

    await tx.query(
      `UPDATE receipt_intakes
          SET state='processing', last_error=NULL,
              processing_owner=$1, processing_started_at=$2, updated_at=$2
        WHERE id=$3 AND household_id=$4`,
      [processingOwner, now, row.id, access.householdId],
    );
    return {
      row: await requireReceiptIntake(tx, access.householdId, clientIntakeId),
      alreadyCompleted: false,
    };
  });
}

async function beginReceiptExtractionAttempt(
  db: Database,
  access: AccessContext,
  intake: ReceiptIntakeRow,
  processingOwner: string,
  extractorIdentity: ReceiptExtractorIdentity,
): Promise<number> {
  return db.transaction(async (tx) => {
    const locked = await tx.query<{
      state: string;
      attempt_count: number | string;
      processing_owner: string | null;
    } & Record<string, unknown>>(
      `SELECT state, attempt_count, processing_owner
         FROM receipt_intakes
        WHERE id=$1 AND household_id=$2
        FOR UPDATE`,
      [intake.id, access.householdId],
    );
    const row = locked.rows[0];
    if (!row || row.state !== "processing" || row.processing_owner !== processingOwner) {
      throw apiError(409, "Receipt extraction claim is no longer current");
    }
    const attemptNumber = Number(row.attempt_count) + 1;
    const now = new Date().toISOString();
    await tx.query(
      `UPDATE receipt_intakes
          SET attempt_count=$1, updated_at=$2
        WHERE id=$3 AND household_id=$4`,
      [attemptNumber, now, intake.id, access.householdId],
    );
    await tx.query(
      `INSERT INTO receipt_extraction_attempts
        (id, household_id, intake_id, attempt_number, triggered_by_member_id, state,
         provider, provider_model, parser_version, started_at)
       VALUES($1,$2,$3,$4,$5,'processing',$6,$7,$8,$9)`,
      [
        `${intake.id}:attempt:${attemptNumber}`,
        access.householdId,
        intake.id,
        attemptNumber,
        access.memberId,
        extractorIdentity.provider,
        extractorIdentity.model ?? null,
        extractorIdentity.parserVersion ?? null,
        now,
      ],
    );
    return attemptNumber;
  });
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 4000);
}

async function finishReceiptExtractionAttempt(
  db: Database,
  access: AccessContext,
  intakeStorageId: string,
  attemptNumber: number,
  processingOwner: string,
  args: { result?: ReceiptDraft; error?: unknown },
): Promise<void> {
  await db.transaction(async (tx) => {
    const locked = await tx.query<{
      state: string;
      attempt_count: number | string;
      processing_owner: string | null;
    } & Record<string, unknown>>(
      `SELECT state, attempt_count, processing_owner
         FROM receipt_intakes
        WHERE id=$1 AND household_id=$2
        FOR UPDATE`,
      [intakeStorageId, access.householdId],
    );
    const row = locked.rows[0];
    if (!row || row.state !== "processing" || Number(row.attempt_count) !== attemptNumber || row.processing_owner !== processingOwner) {
      throw apiError(409, "Receipt extraction attempt is no longer current");
    }
    const now = new Date().toISOString();
    if (args.result) {
      const integrityChecks = evaluateReceiptIntegrity(args.result);
      await tx.query(
        `UPDATE receipt_extraction_attempts
            SET state='completed', provider=$1, parser_version=$2,
                result_json=$3::jsonb, integrity_checks_json=$4::jsonb,
                error_text=NULL, completed_at=$5
          WHERE intake_id=$6 AND attempt_number=$7 AND state='processing'`,
        [
          args.result.parser.provider,
          args.result.parser.version,
          JSON.stringify(args.result),
          JSON.stringify(integrityChecks),
          now,
          intakeStorageId,
          attemptNumber,
        ],
      );
      return;
    }
    await tx.query(
      `UPDATE receipt_extraction_attempts
          SET state='failed', error_text=$1, completed_at=$2
        WHERE intake_id=$3 AND attempt_number=$4 AND state='processing'`,
      [errorText(args.error), now, intakeStorageId, attemptNumber],
    );
  });
}

async function markReceiptExtractionFailed(
  db: Database,
  access: AccessContext,
  intakeStorageId: string,
  attemptNumber: number,
  processingOwner: string,
  error: unknown,
): Promise<void> {
  const message = errorText(error);
  await db.transaction(async (tx) => {
    const locked = await tx.query<{
      state: string;
      attempt_count: number | string;
      processing_owner: string | null;
    } & Record<string, unknown>>(
      `SELECT state, attempt_count, processing_owner
         FROM receipt_intakes
        WHERE id=$1 AND household_id=$2
        FOR UPDATE`,
      [intakeStorageId, access.householdId],
    );
    const row = locked.rows[0];
    if (!row || row.state !== "processing" || Number(row.attempt_count) !== attemptNumber || row.processing_owner !== processingOwner) {
      return;
    }
    const now = new Date().toISOString();
    await tx.query(
      `UPDATE receipt_extraction_attempts
          SET state='failed', error_text=$1, completed_at=$2
        WHERE intake_id=$3 AND attempt_number=$4 AND state='processing'`,
      [message, now, intakeStorageId, attemptNumber],
    );
    await tx.query(
      `UPDATE receipt_intakes
          SET state='failed', last_error=$1, processing_owner=NULL,
              processing_started_at=NULL, updated_at=$2
        WHERE id=$3 AND household_id=$4`,
      [message, now, intakeStorageId, access.householdId],
    );
  });
}

async function persistExtractedImageDraft(
  tx: DatabaseSession,
  access: AccessContext,
  intakeId: string,
  sourceId: string,
  sourceSha256: string,
  extracted: ReceiptDraft,
): Promise<void> {
  const draftId = householdScopedId("draft", access.householdId, intakeId);
  if (extracted.id !== draftId) throw new Error("Receipt extractor returned an unexpected draft identity");

  const alreadyCreated = await tx.query<{ id: string } & Record<string, unknown>>(
    `SELECT id FROM receipt_drafts WHERE id=$1 AND household_id=$2`,
    [draftId, access.householdId],
  );
  if (alreadyCreated.rows.length > 0) return;

  const aliasResolution = await resolveProductAliasesWithStats(
    tx,
    extracted.storeName,
    extracted.lines,
    access.householdId,
  );
  const resolvedLines = scopeProvisionalProducts(access.householdId, aliasResolution.lines);
  const importIdentity = buildReceiptImportIdentity(extracted, sourceSha256);
  const duplicate = await findDuplicateReceipt(tx, access.householdId, importIdentity);
  await tx.query(
    `INSERT INTO receipt_drafts
      (id, household_id, source_id, store_name, purchased_at, currency, printed_total_minor, parser_provider, parser_version, status,
       duplicate_review_state, duplicate_match_draft_id, duplicate_match_reason)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'needs_review',$10,$11,$12)`,
    [
      draftId,
      access.householdId,
      sourceId,
      extracted.storeName,
      extracted.purchasedAt,
      extracted.currency,
      extracted.printedTotal.minor,
      extracted.parser.provider,
      extracted.parser.version,
      duplicate ? "needs_review" : "clear",
      duplicate?.draftId ?? null,
      duplicate?.reason ?? null,
    ],
  );
  await saveReceiptImportIdentity(tx, access.householdId, draftId, importIdentity);
  for (const line of resolvedLines) {
    await tx.query(
      `INSERT INTO receipt_line_candidates
        (id, draft_id, sequence, raw_text, role, paid_minor, currency,
         acquisition_quantity, acquisition_unit, package_quantity, package_unit,
         explicit_count, product_id, price_basis_json, confidence, source_region, product_resolution)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16::jsonb,$17)`,
      [
        candidateStorageId(access.householdId, intakeId, line.id),
        draftId,
        line.sequence,
        line.rawText,
        line.role,
        line.paidAmount.minor,
        line.paidAmount.currency,
        line.acquisitionQuantity?.value ?? null,
        line.acquisitionQuantity?.unit ?? null,
        line.packageQuantity?.value ?? null,
        line.packageQuantity?.unit ?? null,
        line.explicitCount ?? null,
        line.productId ?? null,
        line.priceBasis ? JSON.stringify(line.priceBasis) : null,
        line.confidence ?? null,
        line.sourceRegion ? JSON.stringify(line.sourceRegion) : null,
        line.productResolution ?? null,
      ],
    );
  }
  await initializeMatchingMetrics(
    tx,
    access.householdId,
    draftId,
    extracted.storeName,
    resolvedLines,
    aliasResolution.eligibleCount,
    aliasResolution.hitCount,
  );
}

async function completeReceiptExtraction(
  db: Database,
  access: AccessContext,
  intake: ReceiptIntakeRow,
  attemptNumber: number,
  processingOwner: string,
  extracted: ReceiptDraft,
): Promise<void> {
  await db.transaction(async (tx) => {
    const locked = await tx.query<{
      state: string;
      attempt_count: number | string;
      processing_owner: string | null;
    } & Record<string, unknown>>(
      `SELECT state, attempt_count, processing_owner
         FROM receipt_intakes
        WHERE id=$1 AND household_id=$2
        FOR UPDATE`,
      [intake.id, access.householdId],
    );
    const row = locked.rows[0];
    if (!row || row.state !== "processing" || Number(row.attempt_count) !== attemptNumber || row.processing_owner !== processingOwner) {
      throw apiError(409, "Receipt extraction attempt is no longer current");
    }

    await persistExtractedImageDraft(
      tx,
      access,
      intake.client_intake_id,
      intake.source_id,
      intake.sha256,
      extracted,
    );
    const now = new Date().toISOString();
    const integrityChecks = evaluateReceiptIntegrity(extracted);
    await tx.query(
      `UPDATE receipt_extraction_attempts
          SET state='completed', provider=$1, parser_version=$2,
              result_json=$3::jsonb, integrity_checks_json=$4::jsonb,
              error_text=NULL, completed_at=$5
        WHERE intake_id=$6 AND attempt_number=$7 AND state='processing'`,
      [
        extracted.parser.provider,
        extracted.parser.version,
        JSON.stringify(extracted),
        JSON.stringify(integrityChecks),
        now,
        intake.id,
        attemptNumber,
      ],
    );
    await tx.query(
      `UPDATE receipt_intakes
          SET state='completed', last_error=NULL, processing_owner=NULL,
              processing_started_at=NULL, updated_at=$1, completed_at=$1
        WHERE id=$2 AND household_id=$3`,
      [now, intake.id, access.householdId],
    );
  });
}

async function runReceiptExtraction(
  db: Database,
  mediaStore: ReceiptMediaStore,
  strategies: ReceiptExtractionStrategy[],
  access: AccessContext,
  intakeId: string,
  processingOwner: string,
): Promise<ReceiptDraft> {
  const claim = await claimReceiptExtraction(db, access, intakeId, processingOwner);
  if (claim.alreadyCompleted) {
    return loadDraft(db, claim.row.draft_id, access.householdId);
  }
  const intake = claim.row;

  if (!intake.media_storage_key) {
    const error = new Error("Receipt intake is missing retained source media");
    await markReceiptExtractionFailed(db, access, intake.id, Number(intake.attempt_count), processingOwner, error);
    throw apiError(500, "Stored receipt source is unavailable or corrupted");
  }

  let imagePath: string;
  try {
    imagePath = await mediaStore.resolvePath(intake.media_storage_key, intake.sha256);
  } catch (error) {
    await db.query(
      `UPDATE receipt_intakes
          SET state='failed', last_error=$1, processing_owner=NULL,
              processing_started_at=NULL, updated_at=$2
        WHERE id=$3 AND household_id=$4 AND state='processing' AND processing_owner=$5`,
      [errorText(error), new Date().toISOString(), intake.id, access.householdId, processingOwner],
    );
    throw apiError(500, "Stored receipt source is unavailable or corrupted");
  }

  let lastFailure: unknown = new Error("Receipt extraction produced no usable lines");
  for (const [index, strategy] of strategies.entries()) {
    const attemptNumber = await beginReceiptExtractionAttempt(
      db,
      access,
      intake,
      processingOwner,
      strategy.identity,
    );
    let extracted: ReceiptDraft;
    try {
      extracted = await strategy.extractor(imagePath, intake.draft_id);
    } catch (error) {
      lastFailure = error;
      if (index < strategies.length - 1) {
        await finishReceiptExtractionAttempt(
          db,
          access,
          intake.id,
          attemptNumber,
          processingOwner,
          { error },
        );
        continue;
      }
      await markReceiptExtractionFailed(db, access, intake.id, attemptNumber, processingOwner, error);
      throw apiError(422, "Receipt extraction failed; the retained intake can be retried");
    }

    if (extracted.lines.length === 0 && index < strategies.length - 1) {
      lastFailure = new Error("Receipt extraction returned no line candidates");
      await finishReceiptExtractionAttempt(
        db,
        access,
        intake.id,
        attemptNumber,
        processingOwner,
        { result: extracted },
      );
      continue;
    }

    if (extracted.lines.length === 0) {
      const error = new Error("Receipt extraction returned no line candidates");
      await markReceiptExtractionFailed(db, access, intake.id, attemptNumber, processingOwner, error);
      throw apiError(422, "Receipt extraction failed; the retained intake can be retried");
    }

    try {
      await completeReceiptExtraction(db, access, intake, attemptNumber, processingOwner, extracted);
    } catch (error) {
      await markReceiptExtractionFailed(db, access, intake.id, attemptNumber, processingOwner, error);
      throw error;
    }
    return loadDraft(db, intake.draft_id, access.householdId);
  }
  throw lastFailure;
}

export function registerP1Routes(app: FastifyInstance, db: Database, dependencies: P1RouteDependencies = {}) {
  const receiptExtractor = dependencies.receiptExtractor ?? extractReceiptFromImage;
  const receiptExtractorIdentity = dependencies.receiptExtractorIdentity ?? receiptOcrIdentity;
  const receiptExtractionStrategies: ReceiptExtractionStrategy[] = [
    { extractor: receiptExtractor, identity: receiptExtractorIdentity },
    ...(dependencies.receiptFallbackExtractors ?? []),
  ];
  const receiptMediaStore = dependencies.receiptMediaStore ?? createLocalReceiptMediaStore();
  const recoveryPhotoDetector = dependencies.recoveryPhotoDetector;
  const recoveryPhotoDetectorIdentity = dependencies.recoveryPhotoDetectorIdentity;
  if ((recoveryPhotoDetector === undefined) !== (recoveryPhotoDetectorIdentity === undefined)) {
    throw new Error("Recovery photo detector and identity must be configured together");
  }
  const processingOwner = dependencies.processingOwner ?? randomUUID();
  const activeReceiptExtractions = new Map<string, Promise<ReceiptDraft>>();
  const activeRecoveryPhotoDetections = new Map<string, Promise<void>>();
  const extractAcceptedReceipt = (access: AccessContext, intakeId: string): Promise<ReceiptDraft> => {
    const key = `${access.householdId}\0${intakeId}`;
    const active = activeReceiptExtractions.get(key);
    if (active) return active;
    const running = runReceiptExtraction(
      db,
      receiptMediaStore,
      receiptExtractionStrategies,
      access,
      intakeId,
      processingOwner,
    );
    activeReceiptExtractions.set(key, running);
    running.then(
      () => {
        if (activeReceiptExtractions.get(key) === running) activeReceiptExtractions.delete(key);
      },
      () => {
        if (activeReceiptExtractions.get(key) === running) activeReceiptExtractions.delete(key);
      },
    );
    return running;
  };
  const detectRecoveryPhoto = (
    access: AccessContext,
    draftId: string,
    clientPhotoId: string,
  ): Promise<void> | undefined => {
    if (!recoveryPhotoDetector || !recoveryPhotoDetectorIdentity) return undefined;
    const key = `${access.householdId}\0${draftId}\0${clientPhotoId}\0${recoveryPhotoDetectorIdentity.provider}\0${recoveryPhotoDetectorIdentity.providerVersion ?? ""}`;
    const active = activeRecoveryPhotoDetections.get(key);
    if (active) return active;
    const running = runRecoveryPhotoDetection(
      db,
      receiptMediaStore,
      recoveryPhotoDetector,
      recoveryPhotoDetectorIdentity,
      access,
      draftId,
      clientPhotoId,
    );
    activeRecoveryPhotoDetections.set(key, running);
    running.then(
      () => {
        if (activeRecoveryPhotoDetections.get(key) === running) activeRecoveryPhotoDetections.delete(key);
      },
      () => {
        if (activeRecoveryPhotoDetections.get(key) === running) activeRecoveryPhotoDetections.delete(key);
      },
    );
    return running;
  };
  const accessByRequest = new WeakMap<FastifyRequest, AccessContext>();
  app.addHook("preHandler", async (request) => {
    if (request.url === "/health") return;
    accessByRequest.set(request, await requireRequestAccess(db, request));
  });
  const accessFor = (request: FastifyRequest): AccessContext => {
    const access = accessByRequest.get(request);
    if (!access) throw apiError(500, "Request access context was not initialized");
    return access;
  };

  app.post<{ Querystring: { intakeId?: string } }>("/receipt-drafts/from-image", async (request) => {
    const access = accessFor(request);
    const intakeId = request.query.intakeId?.trim();
    if (!intakeId || intakeId.length < 8 || intakeId.length > 200) {
      throw apiError(400, "A stable intakeId is required");
    }
    const upload = await request.file();
    if (!upload) throw apiError(400, "A receipt image is required");
    if (!upload.mimetype.startsWith("image/")) throw apiError(415, "Receipt upload must be an image");
    const buffer = await upload.toBuffer();
    if (buffer.length === 0) throw apiError(400, "Receipt image is empty");

    await acceptReceiptImageIntake(db, receiptMediaStore, access, {
      intakeId,
      originalName: upload.filename,
      contentType: upload.mimetype,
      buffer,
    });
    return { draft: await extractAcceptedReceipt(access, intakeId) };
  });

  app.get<{ Params: { intakeId: string } }>("/receipt-intakes/:intakeId", async (request) => {
    const access = accessFor(request);
    const intakeId = request.params.intakeId.trim();
    if (!intakeId) throw apiError(400, "Receipt intake ID is required");
    const intake = await requireReceiptIntake(db, access.householdId, intakeId);
    return { intake: receiptIntakeResponse(intake) };
  });

  app.post<{ Params: { intakeId: string } }>("/receipt-intakes/:intakeId/retry", async (request) => {
    const access = accessFor(request);
    const intakeId = request.params.intakeId.trim();
    if (!intakeId) throw apiError(400, "Receipt intake ID is required");
    await requireReceiptIntake(db, access.householdId, intakeId);
    return { draft: await extractAcceptedReceipt(access, intakeId) };
  });

  app.post("/receipt-drafts/from-fixture", async (request) => {
    const access = accessFor(request);
    const body = createFixtureDraftRequestSchema.parse(request.body);
    const fixture = fixtureFor(body.fixtureId);
    const draftId = householdScopedId("draft", access.householdId, body.intakeId);
    const sourceId = householdScopedId("source", access.householdId, body.intakeId);

    await db.transaction(async (tx) => {
      const existing = await tx.query<{ id: string } & Record<string, unknown>>(
        `SELECT id FROM receipt_drafts WHERE id=$1 AND household_id=$2`,
        [draftId, access.householdId],
      );
      if (existing.rows.length > 0) return;
      const aliasResolution = await resolveProductAliasesWithStats(
        tx,
        fixture.storeName,
        fixture.lines,
        access.householdId,
      );
      const resolvedLines = scopeProvisionalProducts(access.householdId, aliasResolution.lines);

      const sourceFingerprint = createHash("sha256")
        .update(`${body.intakeId}:${body.fixtureId}:${body.originalName}`)
        .digest("hex");
      const importIdentity = buildReceiptImportIdentity(fixture, sourceFingerprint);
      const duplicate = await findDuplicateReceipt(tx, access.householdId, importIdentity);
      await tx.query(
        `INSERT INTO receipt_sources(id, household_id, kind, original_name, sha256, created_at)
         VALUES($1,$2,'fixture-reference',$3,$4,$5)`,
        [sourceId, access.householdId, body.originalName, sourceFingerprint, new Date().toISOString()],
      );
      await tx.query(
        `INSERT INTO receipt_drafts
          (id, household_id, source_id, store_name, purchased_at, currency, printed_total_minor, parser_provider, parser_version, status,
           duplicate_review_state, duplicate_match_draft_id, duplicate_match_reason)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'needs_review',$10,$11,$12)`,
        [
          draftId,
          access.householdId,
          sourceId,
          fixture.storeName,
          fixture.purchasedAt,
          fixture.currency,
          fixture.printedTotal.minor,
          "deterministic-fixture",
          fixture.parser.version,
          duplicate ? "needs_review" : "clear",
          duplicate?.draftId ?? null,
          duplicate?.reason ?? null,
        ],
      );
      await saveReceiptImportIdentity(tx, access.householdId, draftId, importIdentity);
      for (const line of resolvedLines) {
        await tx.query(
          `INSERT INTO receipt_line_candidates
            (id, draft_id, sequence, raw_text, role, paid_minor, currency,
             acquisition_quantity, acquisition_unit, package_quantity, package_unit,
             explicit_count, product_id, price_basis_json, confidence, source_region, product_resolution)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16::jsonb,$17)`,
          [
            candidateStorageId(access.householdId, body.intakeId, line.id),
            draftId,
            line.sequence,
            line.rawText,
            line.role,
            line.paidAmount.minor,
            line.paidAmount.currency,
            line.acquisitionQuantity?.value ?? null,
            line.acquisitionQuantity?.unit ?? null,
            line.packageQuantity?.value ?? null,
            line.packageQuantity?.unit ?? null,
            line.explicitCount ?? null,
            line.productId ?? null,
            line.priceBasis ? JSON.stringify(line.priceBasis) : null,
            line.confidence ?? null,
            line.sourceRegion ? JSON.stringify(line.sourceRegion) : null,
            line.productResolution ?? null,
          ],
        );
      }
      await initializeMatchingMetrics(
        tx,
        access.householdId,
        draftId,
        fixture.storeName,
        resolvedLines,
        aliasResolution.eligibleCount,
        aliasResolution.hitCount,
      );
    });

    return { draft: await loadDraft(db, draftId, access.householdId) };
  });

  app.post<{ Params: { draftId: string }; Querystring: { photoId?: string } }>(
    "/receipt-drafts/:draftId/recovery-photos",
    async (request) => {
      const access = accessFor(request);
      const clientPhotoId = request.query.photoId?.trim();
      if (!clientPhotoId || clientPhotoId.length < 8 || clientPhotoId.length > 200) {
        throw apiError(400, "A stable photoId is required");
      }
      const upload = await request.file();
      if (!upload) throw apiError(400, "A grouped recovery image is required");
      if (!upload.mimetype.startsWith("image/")) throw apiError(415, "Recovery upload must be an image");
      const buffer = await upload.toBuffer();
      if (buffer.length === 0) throw apiError(400, "Recovery image is empty");

      const sha256 = createHash("sha256").update(buffer).digest("hex");
      const persisted = await receiptMediaStore.persist(buffer, sha256);
      const photoStorageId = householdScopedId(
        "recovery-photo",
        access.householdId,
        `${request.params.draftId}:${clientPhotoId}`,
      );

      await db.transaction(async (tx) => {
        await requireEditableRecoveryDraft(tx, access.householdId, request.params.draftId);
        const existing = await tx.query<{ sha256: string } & Record<string, unknown>>(
          `SELECT sha256
             FROM receipt_recovery_photos
            WHERE household_id=$1 AND receipt_draft_id=$2 AND client_photo_id=$3`,
          [access.householdId, request.params.draftId, clientPhotoId],
        );
        if (existing.rows[0]) {
          if (existing.rows[0].sha256 !== sha256) {
            throw apiError(409, `Recovery photo ${clientPhotoId} was already used for different image evidence`);
          }
          return;
        }
        await tx.query(
          `INSERT INTO receipt_recovery_photos
            (id, household_id, receipt_draft_id, client_photo_id, media_storage_key,
             original_name, content_type, size_bytes, sha256, created_by_member_id)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            photoStorageId,
            access.householdId,
            request.params.draftId,
            clientPhotoId,
            persisted.storageKey,
            upload.filename,
            upload.mimetype,
            persisted.sizeBytes,
            sha256,
            access.memberId,
          ],
        );
      });

      await detectRecoveryPhoto(access, request.params.draftId, clientPhotoId);

      const recoveryPhotos = await loadRecoveryPhotos(db, access.householdId, request.params.draftId);
      return { recoveryPhoto: recoveryPhotos.find((photo) => photo.clientPhotoId === clientPhotoId) };
    },
  );

  app.get<{ Params: { draftId: string } }>("/receipt-drafts/:draftId/recovery-photos", async (request) => {
    const access = accessFor(request);
    return { recoveryPhotos: await loadRecoveryPhotos(db, access.householdId, request.params.draftId) };
  });

  app.get<{ Params: { draftId: string; photoId: string } }>(
    "/receipt-drafts/:draftId/recovery-photos/:photoId/media",
    async (request, reply) => {
      const access = accessFor(request);
      const photo = await requireRecoveryPhoto(
        db,
        access.householdId,
        request.params.draftId,
        request.params.photoId,
      );
      const path = await receiptMediaStore.resolvePath(photo.media_storage_key, photo.sha256);
      const buffer = await readFile(path);
      return reply.type(photo.content_type).send(buffer);
    },
  );

  app.post<{ Params: { draftId: string; photoId: string } }>(
    "/receipt-drafts/:draftId/recovery-photos/:photoId/candidates",
    async (request) => {
      const access = accessFor(request);
      const body = receiptRecoveryCandidateRequestSchema.parse(request.body);

      await db.transaction(async (tx) => {
        await requireEditableRecoveryDraft(tx, access.householdId, request.params.draftId);
        const photo = await requireRecoveryPhoto(
          tx,
          access.householdId,
          request.params.draftId,
          request.params.photoId,
        );
        await persistRecoveryCandidate(tx, access.householdId, photo, body);
      });

      return { recoveryPhotos: await loadRecoveryPhotos(db, access.householdId, request.params.draftId) };
    },
  );

  app.patch<{ Params: { draftId: string; photoId: string; candidateId: string } }>(
    "/receipt-drafts/:draftId/recovery-photos/:photoId/candidates/:candidateId/assignment",
    async (request) => {
      const access = accessFor(request);
      const body = receiptRecoveryAssignmentRequestSchema.parse(request.body);
      return db.transaction(async (tx) => {
        const draftResult = await tx.query<{
          status: string;
          review_revision: number | string;
          product_match_revision: number | string;
        } & Record<string, unknown>>(
          `SELECT status, review_revision, product_match_revision
             FROM receipt_drafts
            WHERE id=$1 AND household_id=$2
            FOR UPDATE`,
          [request.params.draftId, access.householdId],
        );
        const draft = draftResult.rows[0];
        if (!draft) throw apiError(404, `Receipt draft ${request.params.draftId} was not found`);

        const guarded = body.operationId !== undefined
          && body.reviewRevision !== undefined
          && body.productMatchRevision !== undefined;
        const storageOperationId = guarded ? operationStorageId(access.householdId, body.operationId!) : undefined;
        const actionPayload = body.action === "assign"
          ? {
              action: body.action,
              assignmentId: body.assignmentId,
              lineId: body.lineId,
              productId: body.productId,
            }
          : { action: body.action };
        const hash = guarded
          ? payloadHash({
              kind: "receipt-recovery-evidence",
              draftId: request.params.draftId,
              photoId: request.params.photoId,
              candidateId: request.params.candidateId,
              action: actionPayload,
              reviewRevision: body.reviewRevision,
              productMatchRevision: body.productMatchRevision,
              eventAt: body.eventAt ?? null,
            })
          : undefined;
        if (guarded) {
          await lockOperationKey(tx, storageOperationId!);
          const prior = await readExistingOperation(tx, access.householdId, body.operationId!, hash!);
          if (prior) return prior;
          if (
            Number(draft.review_revision) !== body.reviewRevision
            || Number(draft.product_match_revision) !== body.productMatchRevision
          ) {
            throw apiError(409, "Receipt draft changed after this recovery evidence decision was made. Review the updated receipt before retrying.");
          }
        }
        if (draft.status === "confirmed") throw apiError(409, "Confirmed receipts cannot accept recovery evidence");
        if (guarded) {
          await tx.query(
            `INSERT INTO operation_intents
              (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
             VALUES($1,$2,$3,$4,$5,'started',$6)`,
            [
              storageOperationId,
              access.householdId,
              body.operationId,
              body.action === "assign" ? "receipt_recovery_assignment" : "receipt_recovery_rejection",
              hash,
              body.eventAt ?? new Date().toISOString(),
            ],
          );
        }

        const photo = await requireRecoveryPhoto(
          tx,
          access.householdId,
          request.params.draftId,
          request.params.photoId,
        );
        const candidateResult = await tx.query<RecoveryCandidateRow>(
          `SELECT id, recovery_photo_id, client_candidate_id, provider, provider_version,
                  label, brand, barcode, pack_quantity, pack_unit, product_id,
                  source_region, confidence, payload_hash, state, created_at
             FROM receipt_recovery_candidates
            WHERE recovery_photo_id=$1 AND client_candidate_id=$2
            FOR UPDATE`,
          [photo.id, request.params.candidateId],
        );
        const candidate = candidateResult.rows[0];
        if (!candidate) throw apiError(404, `Recovery candidate ${request.params.candidateId} was not found`);

        if (body.action === "reject") {
          const active = await tx.query<{ id: string } & Record<string, unknown>>(
            `SELECT id FROM receipt_recovery_assignments
              WHERE recovery_candidate_id=$1 AND state='accepted'`,
            [candidate.id],
          );
          if (active.rows[0]) {
            throw apiError(409, "Reject the current receipt-line product match before rejecting assigned photo evidence");
          }
          await tx.query(
            `UPDATE receipt_recovery_candidates SET state='rejected' WHERE id=$1`,
            [candidate.id],
          );
        } else {
          const assignmentPayloadHash = payloadHash({ lineId: body.lineId, productId: body.productId });
          const existing = await tx.query<RecoveryAssignmentRow>(
            `SELECT id, client_assignment_id, recovery_candidate_id, receipt_line_id, product_id,
                    payload_hash, state, confirmed_by_member_id, confirmed_at, superseded_at
               FROM receipt_recovery_assignments
              WHERE recovery_candidate_id=$1 AND client_assignment_id=$2`,
            [candidate.id, body.assignmentId],
          );
          if (existing.rows[0]) {
            if (existing.rows[0].payload_hash !== assignmentPayloadHash) {
              throw apiError(409, `Recovery assignment ${body.assignmentId} was retried with different evidence`);
            }
          } else {
            if (candidate.state === "rejected") throw apiError(409, "Rejected photo evidence cannot be assigned");

            const activeCandidate = await tx.query<{ id: string } & Record<string, unknown>>(
              `SELECT id FROM receipt_recovery_assignments
                WHERE recovery_candidate_id=$1 AND state='accepted'`,
              [candidate.id],
            );
            if (activeCandidate.rows[0]) {
              throw apiError(409, "This recovery candidate is already assigned to a receipt line");
            }

            await requireAccessibleProduct(tx, access.householdId, body.productId);
            await requireUnresolvedProductLine(
              tx,
              access.householdId,
              request.params.draftId,
              body.lineId,
            );

            const assignmentStorageId = householdScopedId(
              "recovery-assignment",
              access.householdId,
              `${candidate.id}:${body.assignmentId}`,
            );
            await tx.query(
              `INSERT INTO receipt_recovery_assignments
                (id, client_assignment_id, recovery_candidate_id, receipt_line_id, product_id,
                 payload_hash, state, confirmed_by_member_id)
               VALUES($1,$2,$3,$4,$5,$6,'accepted',$7)`,
              [
                assignmentStorageId,
                body.assignmentId,
                candidate.id,
                body.lineId,
                body.productId,
                assignmentPayloadHash,
                access.memberId,
              ],
            );
            await tx.query(
              `UPDATE receipt_recovery_candidates SET state='assigned' WHERE id=$1`,
              [candidate.id],
            );
            await tx.query(
              `UPDATE receipt_line_candidates
                  SET product_id=$1, product_resolution='recovery_photo'
                WHERE id=$2 AND draft_id=$3`,
              [body.productId, body.lineId, request.params.draftId],
            );
            await tx.query(
              `UPDATE receipt_drafts
                  SET review_revision=review_revision+1,
                      product_match_revision=product_match_revision+1
                WHERE id=$1 AND household_id=$2`,
              [request.params.draftId, access.householdId],
            );
            await tx.query(
              `UPDATE matching_session_metrics
                  SET correction_count=correction_count+1
                WHERE receipt_draft_id=$1 AND household_id=$2`,
              [request.params.draftId, access.householdId],
            );
          }
        }

        const result = {
          draft: await loadDraft(tx, request.params.draftId, access.householdId),
          recoveryPhotos: await loadRecoveryPhotos(tx, access.householdId, request.params.draftId),
        };
        if (guarded) {
          await tx.query(
            `UPDATE operation_intents
                SET state='committed', result_json=$3::jsonb, updated_at=now()
              WHERE id=$1 AND household_id=$2`,
            [storageOperationId, access.householdId, JSON.stringify(result)],
          );
        }
        return result;
      });
    },
  );

  app.get<{ Params: { draftId: string } }>("/receipt-drafts/:draftId", async (request) => {
    const access = accessFor(request);
    return { draft: await loadDraft(db, request.params.draftId, access.householdId) };
  });

  app.patch<{ Params: { draftId: string } }>("/receipt-drafts/:draftId/duplicate-review", async (request) => {
    const access = accessFor(request);
    const body = resolveDuplicateReviewRequestSchema.parse(request.body);
    return db.transaction(async (tx) => {
      const draft = await tx.query<{
        duplicate_review_state: string;
        duplicate_match_draft_id: string | null;
        review_revision: number | string;
      } & Record<string, unknown>>(
        `SELECT duplicate_review_state, duplicate_match_draft_id, review_revision
           FROM receipt_drafts WHERE id=$1 AND household_id=$2 FOR UPDATE`,
        [request.params.draftId, access.householdId],
      );
      const row = draft.rows[0];
      if (!row) throw apiError(404, `Receipt draft ${request.params.draftId} was not found`);
      const guarded = body.operationId !== undefined && body.reviewRevision !== undefined;
      const storageOperationId = guarded ? operationStorageId(access.householdId, body.operationId!) : undefined;
      const hash = guarded
        ? payloadHash({
            kind: "receipt-duplicate-review",
            draftId: request.params.draftId,
            action: body.action,
            reviewRevision: body.reviewRevision,
            eventAt: body.eventAt ?? null,
          })
        : undefined;
      if (guarded) {
        await lockOperationKey(tx, storageOperationId!);
        const prior = await readExistingOperation(tx, access.householdId, body.operationId!, hash!);
        if (prior) return prior;
        if (Number(row.review_revision) !== body.reviewRevision) {
          throw apiError(409, "Receipt draft changed after this duplicate decision was made. Review the updated receipt before retrying.");
        }
        await tx.query(
          `INSERT INTO operation_intents
            (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
           VALUES($1,$2,$3,'receipt_duplicate_review',$4,'started',$5)`,
          [storageOperationId, access.householdId, body.operationId, hash, body.eventAt ?? new Date().toISOString()],
        );
      }
      if (!row.duplicate_match_draft_id || row.duplicate_review_state === "clear") {
        throw apiError(409, `Receipt draft ${request.params.draftId} has no duplicate candidate to review`);
      }
      if (row.duplicate_review_state === "same_purchase" || row.duplicate_review_state === "distinct_purchase") {
        if (row.duplicate_review_state !== body.action) {
          throw apiError(409, `Duplicate review for ${request.params.draftId} is already resolved`);
        }
      } else {
        await tx.query(
          `UPDATE receipt_drafts
              SET duplicate_review_state=$2,
                  review_revision=review_revision+1
            WHERE id=$1 AND household_id=$3`,
          [request.params.draftId, body.action, access.householdId],
        );
      }
      const result = { draft: await loadDraft(tx, request.params.draftId, access.householdId) };
      if (guarded) {
        await tx.query(
          `UPDATE operation_intents
              SET state='committed', result_json=$3::jsonb, updated_at=now()
            WHERE id=$1 AND household_id=$2`,
          [storageOperationId, access.householdId, JSON.stringify(result)],
        );
      }
      return result;
    });
  });

  app.patch<{ Params: { draftId: string; lineId: string } }>("/receipt-drafts/:draftId/lines/:lineId", async (request) => {
    const access = accessFor(request);
    const body = updateDraftLineRequestSchema.parse(request.body);
    return db.transaction(async (tx) => {
      const draft = await tx.query<{ status: string; review_revision: number | string } & Record<string, unknown>>(
        `SELECT status, review_revision FROM receipt_drafts WHERE id=$1 AND household_id=$2 FOR UPDATE`,
        [request.params.draftId, access.householdId],
      );
      if (!draft.rows[0]) throw apiError(404, `Receipt draft ${request.params.draftId} was not found`);
      const guarded = body.operationId !== undefined && body.reviewRevision !== undefined;
      const storageOperationId = guarded ? operationStorageId(access.householdId, body.operationId!) : undefined;
      const hash = guarded
        ? payloadHash({
            kind: "receipt-line-amount",
            draftId: request.params.draftId,
            lineId: request.params.lineId,
            paidMinor: body.paidMinor,
            reviewRevision: body.reviewRevision,
            eventAt: body.eventAt ?? null,
          })
        : undefined;
      if (guarded) {
        await lockOperationKey(tx, storageOperationId!);
        const prior = await readExistingOperation(tx, access.householdId, body.operationId!, hash!);
        if (prior) return prior;
        if (Number(draft.rows[0].review_revision) !== body.reviewRevision) {
          throw apiError(409, "Receipt draft changed after this amount edit was made. Review the updated receipt before retrying.");
        }
        await tx.query(
          `INSERT INTO operation_intents
            (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
           VALUES($1,$2,$3,'receipt_line_amount',$4,'started',$5)`,
          [storageOperationId, access.householdId, body.operationId, hash, body.eventAt ?? new Date().toISOString()],
        );
      }
      if (draft.rows[0].status === "confirmed") throw apiError(409, "Confirmed receipt lines cannot be edited");
      const line = await tx.query<{ confirmation_state: "pending" | "confirmed" } & Record<string, unknown>>(
        `SELECT confirmation_state FROM receipt_line_candidates WHERE id=$1 AND draft_id=$2`,
        [request.params.lineId, request.params.draftId],
      );
      if (!line.rows[0]) throw apiError(404, `Receipt line ${request.params.lineId} was not found`);
      if (line.rows[0].confirmation_state === "confirmed") {
        throw apiError(409, "Confirmed receipt lines cannot be edited");
      }
      const updated = await tx.query<{ id: string } & Record<string, unknown>>(
        `UPDATE receipt_line_candidates
            SET paid_minor=$1,
                confidence=1,
                price_basis_json=CASE
                  WHEN price_basis_json IS NULL THEN NULL
                  ELSE jsonb_set(price_basis_json, '{paid,minor}', to_jsonb($1::int), true)
                END
          WHERE id=$2 AND draft_id=$3
          RETURNING id`,
        [body.paidMinor, request.params.lineId, request.params.draftId],
      );
      if (!updated.rows[0]) throw apiError(404, `Receipt line ${request.params.lineId} was not found`);
      await tx.query(
        `UPDATE receipt_drafts SET review_revision=review_revision+1 WHERE id=$1 AND household_id=$2`,
        [request.params.draftId, access.householdId],
      );
      const result = { draft: await loadDraft(tx, request.params.draftId, access.householdId) };
      if (guarded) {
        await tx.query(
          `UPDATE operation_intents
              SET state='committed', result_json=$3::jsonb, updated_at=now()
            WHERE id=$1 AND household_id=$2`,
          [storageOperationId, access.householdId, JSON.stringify(result)],
        );
      }
      return result;
    });
  });

  app.patch<{ Params: { draftId: string; lineId: string } }>("/receipt-drafts/:draftId/lines/:lineId/product", async (request) => {
    const access = accessFor(request);
    const body = resolveDraftLineProductRequestSchema.parse(request.body);
    return db.transaction(async (tx) => {
      const draft = await tx.query<{
        status: string;
        store_name: string;
        review_revision: number | string;
        product_match_revision: number | string;
      } & Record<string, unknown>>(
        `SELECT status, store_name, review_revision, product_match_revision
           FROM receipt_drafts WHERE id=$1 AND household_id=$2 FOR UPDATE`,
        [request.params.draftId, access.householdId],
      );
      if (!draft.rows[0]) throw apiError(404, `Receipt draft ${request.params.draftId} was not found`);
      const guarded = body.operationId !== undefined
        && body.reviewRevision !== undefined
        && body.productMatchRevision !== undefined;
      const storageOperationId = guarded ? operationStorageId(access.householdId, body.operationId!) : undefined;
      const resolutionPayload = body.action === "match"
        ? { action: body.action, productId: body.productId, source: body.source ?? null }
        : { action: body.action };
      const hash = guarded
        ? payloadHash({
            kind: "receipt-product-resolution",
            draftId: request.params.draftId,
            lineId: request.params.lineId,
            resolution: resolutionPayload,
            reviewRevision: body.reviewRevision,
            productMatchRevision: body.productMatchRevision,
            eventAt: body.eventAt ?? null,
          })
        : undefined;
      if (guarded) {
        await lockOperationKey(tx, storageOperationId!);
        const prior = await readExistingOperation(tx, access.householdId, body.operationId!, hash!);
        if (prior) return prior;
        if (
          Number(draft.rows[0].review_revision) !== body.reviewRevision
          || Number(draft.rows[0].product_match_revision) !== body.productMatchRevision
        ) {
          throw apiError(409, "Receipt draft changed after this product decision was made. Review the updated receipt before retrying.");
        }
        await tx.query(
          `INSERT INTO operation_intents
            (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
           VALUES($1,$2,$3,'receipt_product_resolution',$4,'started',$5)`,
          [storageOperationId, access.householdId, body.operationId, hash, body.eventAt ?? new Date().toISOString()],
        );
      }
      if (draft.rows[0].status === "confirmed") throw apiError(409, "Confirmed receipt lines cannot be edited");

      const line = await tx.query<{
        id: string;
        role: string;
        raw_text: string;
        product_id: string | null;
        product_resolution: string | null;
        confirmation_state: "pending" | "confirmed";
        package_quantity: number | string | null;
        package_unit: NonNullable<ReceiptLineCandidate["packageQuantity"]>["unit"] | null;
      } & Record<string, unknown>>(
        `SELECT id, role, raw_text, product_id, product_resolution, confirmation_state, package_quantity, package_unit
           FROM receipt_line_candidates WHERE id=$1 AND draft_id=$2`,
        [request.params.lineId, request.params.draftId],
      );
      if (!line.rows[0]) throw apiError(404, `Receipt line ${request.params.lineId} was not found`);
      if (line.rows[0].confirmation_state === "confirmed") {
        throw apiError(409, "Confirmed receipt lines cannot be edited");
      }
      if (line.rows[0].role !== "stock") throw apiError(400, "Only stock lines can be assigned a product identity");

      let productId: string;
      let productResolution: ReceiptLineCandidate["productResolution"] | null = null;
      if (body.action === "create") {
        productId = `product:${request.params.lineId}`;
        productResolution = "new_product";
      } else if (body.action === "create_generic") {
        productId = `generic:${request.params.lineId}`;
        productResolution = "generic";
      } else if (body.action === "reject") {
        const currentProductId = line.rows[0].product_id;
        if (!currentProductId || currentProductId.startsWith("ocr:") || currentProductId.startsWith("fixture:")) {
          throw apiError(409, "This receipt line does not have a matched product to reject");
        }
        const persistedProduct = await tx.query<{ id: string } & Record<string, unknown>>(
          `SELECT id
             FROM products
            WHERE id=$1
              AND (owner_household_id IS NULL OR owner_household_id=$2)
            LIMIT 1`,
          [currentProductId, access.householdId],
        );
        if (persistedProduct.rows[0]) {
          await recordProductAliasRejection(
            tx,
            draft.rows[0].store_name,
            {
              id: line.rows[0].id,
              rawText: line.rows[0].raw_text,
              packageQuantity: line.rows[0].package_quantity === null || !line.rows[0].package_unit
                ? undefined
                : { value: Number(line.rows[0].package_quantity), unit: line.rows[0].package_unit },
            },
            currentProductId,
            body.eventAt ?? new Date().toISOString(),
            request.params.draftId,
            access.householdId,
          );
        }
        productId = scopeProvisionalProductId(
          access.householdId,
          provisionalProductId(draft.rows[0].store_name, line.rows[0].raw_text),
        )!;
      } else if (body.action === "match") {
        const existingProduct = await tx.query<{ id: string } & Record<string, unknown>>(
          `SELECT id FROM products
            WHERE id=$1 AND id NOT LIKE 'ocr:%' AND id NOT LIKE 'fixture:%'
              AND (owner_household_id IS NULL OR owner_household_id=$4)
           UNION
           SELECT product_id AS id FROM receipt_line_candidates
            WHERE draft_id=$2 AND id<>$3 AND product_id=$1
              AND product_id NOT LIKE 'ocr:%' AND product_id NOT LIKE 'fixture:%'
           LIMIT 1`,
          [body.productId, request.params.draftId, request.params.lineId, access.householdId],
        );
        if (!existingProduct.rows[0]) throw apiError(404, `Product ${body.productId} was not found`);
        productId = body.productId;
        productResolution = body.source ?? "manual";
      } else {
        throw apiError(400, "Unsupported product resolution action");
      }

      const changed = line.rows[0].product_id !== productId;
      const rejectedPreselection = body.action === "reject"
        && (line.rows[0].product_resolution === "retailer_alias" || line.rows[0].product_resolution === "receipt_history");
      if (changed) {
        await supersedeRecoveryAssignmentsForLine(
          tx,
          request.params.lineId,
          body.action === "reject" ? "rejected" : "proposed",
        );
      }
      await tx.query(
        `UPDATE receipt_line_candidates SET product_id=$1, product_resolution=$2 WHERE id=$3 AND draft_id=$4`,
        [productId, productResolution, request.params.lineId, request.params.draftId],
      );
      await tx.query(
        `UPDATE receipt_drafts
            SET review_revision=review_revision+1,
                product_match_revision=product_match_revision+$2
          WHERE id=$1 AND household_id=$3`,
        [request.params.draftId, changed ? 1 : 0, access.householdId],
      );
      await tx.query(
        `UPDATE matching_session_metrics
            SET correction_count=correction_count+$2,
                wrong_preselection_count=wrong_preselection_count+$3
          WHERE receipt_draft_id=$1 AND household_id=$4`,
        [request.params.draftId, changed ? 1 : 0, rejectedPreselection ? 1 : 0, access.householdId],
      );
      const result = { draft: await loadDraft(tx, request.params.draftId, access.householdId) };
      if (guarded) {
        await tx.query(
          `UPDATE operation_intents
              SET state='committed', result_json=$3::jsonb, updated_at=now()
            WHERE id=$1 AND household_id=$2`,
          [storageOperationId, access.householdId, JSON.stringify(result)],
        );
      }
      return result;
    });
  });

  app.post<{ Params: { draftId: string } }>("/receipt-drafts/:draftId/confirm", async (request) => {
    const access = accessFor(request);
    const body = confirmDraftRequestSchema.parse(request.body);
    const storageOperationId = operationStorageId(access.householdId, body.operationId);
    const requestedLineIds = body.lineIds ? [...body.lineIds].sort() : undefined;

    const result = await db.transaction(async (tx) => {
      const lockedDraft = await tx.query<{ status: string } & Record<string, unknown>>(
        `SELECT status
           FROM receipt_drafts
          WHERE id=$1 AND household_id=$2
          FOR UPDATE`,
        [request.params.draftId, access.householdId],
      );
      if (!lockedDraft.rows[0]) throw apiError(404, `Receipt draft ${request.params.draftId} was not found`);
      await lockOperationKey(tx, storageOperationId);

      const draft = await loadDraft(tx, request.params.draftId, access.householdId);
      if (body.reviewRevision === undefined || body.productMatchRevision === undefined) {
        if (!requestedLineIds) {
          const legacyHash = payloadHash({ kind: "confirm-purchase", draftId: request.params.draftId });
          const legacyPrior = await readExistingOperation(tx, access.householdId, body.operationId, legacyHash);
          if (legacyPrior) return legacyPrior;
        }
        throw apiError(409, "A new confirmation requires the revisions from the reviewed receipt draft");
      }

      let selectedLines = draft.lines;
      if (requestedLineIds) {
        const requested = new Set(requestedLineIds);
        selectedLines = draft.lines.filter((line) => requested.has(line.id));
        if (selectedLines.length !== requestedLineIds.length) {
          throw apiError(404, "One or more selected receipt lines were not found");
        }
      }

      const hash = requestedLineIds
        ? payloadHash({
            kind: "confirm-purchase",
            draftId: request.params.draftId,
            lineIds: requestedLineIds,
            reviewRevision: body.reviewRevision,
            productMatchRevision: body.productMatchRevision,
            eventAt: body.eventAt ?? null,
            reviewedDraft: reviewedDraftContent({ ...draft, lines: selectedLines }),
          })
        : payloadHash({
            kind: "confirm-purchase",
            draftId: request.params.draftId,
            reviewRevision: body.reviewRevision,
            productMatchRevision: body.productMatchRevision,
            eventAt: body.eventAt ?? null,
            reviewedDraft: reviewedDraftContent(draft),
          });
      const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
      if (prior) return prior;

      if (draft.reviewRevision !== body.reviewRevision || draft.productMatchRevision !== body.productMatchRevision) {
        throw apiError(409, "Receipt draft changed after it was reviewed. Review the updated receipt before confirming.");
      }
      if (draft.status === "confirmed") {
        throw apiError(409, `Receipt draft ${request.params.draftId} is already confirmed`);
      }

      if (requestedLineIds && selectedLines.some((line) => line.confirmationState === "confirmed")) {
        throw apiError(409, "One or more selected receipt lines are already confirmed");
      }

      if (requestedLineIds) {
        const blockedLines = selectedLines
          .map((line) => ({ line, state: receiptLineApprovalState(draft, line) }))
          .filter(({ state }) => state !== "ready");
        if (blockedLines.length > 0) {
          throw apiError(
            409,
            `Receipt lines require review or unresolved evidence before approval: ${blockedLines.map(({ line, state }) => `${line.id} (${state})`).join(", ")}`,
          );
        }
        const selectedIds = new Set(requestedLineIds);
        const remainingAfterSelection = draft.lines.filter((line) => (
          line.confirmationState !== "confirmed" && !selectedIds.has(line.id)
        ));
        if (
          remainingAfterSelection.length === 0
          && !receiptIntegrityAllowsCompletion(evaluateReceiptIntegrity(draft))
        ) {
          throw apiError(409, "Receipt-level integrity evidence must be resolved before final confirmation");
        }
      }

      const existingPurchase = await tx.query<{ id: string; operation_id: string } & Record<string, unknown>>(
        `SELECT id, operation_id
           FROM purchases
          WHERE receipt_draft_id=$1 AND household_id=$2`,
        [request.params.draftId, access.householdId],
      );
      if (!requestedLineIds && existingPurchase.rows[0]) {
        throw apiError(409, `Receipt draft ${request.params.draftId} is already confirmed`);
      }

      const duplicateState = draft.duplicateReview;
      if (duplicateState?.state === "needs_review") {
        throw apiError(409, `Receipt draft ${request.params.draftId} must resolve duplicate review before confirmation`);
      }
      if (duplicateState?.state === "same_purchase") {
        throw apiError(
          409,
          `Receipt draft ${request.params.draftId} is marked as the same purchase as ${duplicateState.matchedDraftId}`,
        );
      }

      const eventAt = body.eventAt ?? new Date().toISOString();
      await tx.query(
        `INSERT INTO operation_intents
          (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
         VALUES($1,$2,$3,'confirm_purchase',$4,'started',$5)`,
        [storageOperationId, access.householdId, body.operationId, hash, eventAt],
      );

      for (const line of selectedLines) {
        if (line.role !== "stock" || !line.productId) continue;
        const kind = line.productId.startsWith("generic:") || line.productId.includes("unknown") ? "generic" : "packaged";
        const ownerHouseholdId = isHouseholdOwnedProductId(line.productId) ? access.householdId : null;
        await tx.query(
          `INSERT INTO products(id, kind, display_name, owner_household_id)
           VALUES($1,$2,$3,$4)
           ON CONFLICT(id) DO NOTHING`,
          [line.productId, kind, line.rawText, ownerHouseholdId],
        );
      }

      const confirmation = requestedLineIds
        ? confirmPurchaseSubset({
            operationId: storageOperationId,
            draft,
            lineIds: requestedLineIds,
            purchaseId: existingPurchase.rows[0]?.id,
            now: eventAt,
          })
        : confirmPurchase({ operationId: storageOperationId, draft, now: eventAt }, createLedger());

      if (!existingPurchase.rows[0]) {
        await tx.query(
          `INSERT INTO purchases
            (id, household_id, operation_id, receipt_draft_id, store_name, purchased_at, currency, printed_total_minor)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            confirmation.purchase.id,
            access.householdId,
            confirmation.purchase.operationId,
            confirmation.purchase.receiptDraftId,
            confirmation.purchase.storeName,
            confirmation.purchase.purchasedAt,
            confirmation.purchase.printedTotal.currency,
            confirmation.purchase.printedTotal.minor,
          ],
        );
      }

      for (const line of confirmation.purchase.lines) {
        await tx.query(
          `INSERT INTO purchase_lines
            (id, purchase_id, source_candidate_id, sequence, raw_text, role, paid_minor, currency,
             product_id, acquisition_quantity, acquisition_unit, package_quantity, package_unit, price_basis_json)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb)`,
          [
            line.id,
            line.purchaseId,
            line.sourceLineId,
            line.sequence,
            line.rawText,
            line.role,
            line.paidAmount.minor,
            line.paidAmount.currency,
            line.productId ?? null,
            line.acquisitionQuantity?.value ?? null,
            line.acquisitionQuantity?.unit ?? null,
            line.packageQuantity?.value ?? null,
            line.packageQuantity?.unit ?? null,
            line.priceBasis ? JSON.stringify(line.priceBasis) : null,
          ],
        );
      }

      await learnProductAliases(
        tx,
        confirmation.purchase.storeName,
        confirmation.purchase.lines,
        eventAt,
        access.householdId,
      );

      for (const price of confirmation.prices) {
        await tx.query(
          `INSERT INTO price_observations
            (id, household_id, purchase_line_id, product_id, store_name, observed_at, paid_minor, currency, basis_json)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,
          [
            price.id,
            access.householdId,
            price.purchaseLineId,
            price.productId,
            price.storeName,
            price.observedAt,
            price.paid.minor,
            price.paid.currency,
            JSON.stringify(price.basis),
          ],
        );
      }

      for (const lot of confirmation.lots) {
        await tx.query(
          `INSERT INTO stock_lots
            (id, household_id, product_id, purchase_line_id, acquired_quantity, remaining_quantity, normalized_unit)
           VALUES($1,$2,$3,$4,$5,$6,$7)`,
          [
            lot.id,
            access.householdId,
            lot.productId,
            lot.purchaseLineId,
            lot.acquired.value,
            lot.remaining.value,
            lot.remaining.unit,
          ],
        );
      }

      for (const movement of confirmation.movements) {
        await tx.query(
          `INSERT INTO stock_movements
            (id, household_id, operation_id, kind, lot_id, purchase_line_id, quantity, normalized_unit, occurred_at, reverses_movement_id)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            movement.id,
            access.householdId,
            movement.operationId,
            movement.kind,
            movement.lotId,
            movement.purchaseLineId ?? null,
            movement.quantity.value,
            movement.quantity.unit,
            movement.occurredAt,
            movement.reversesMovementId ?? null,
          ],
        );
      }

      let remainingLineCount = 0;
      if (requestedLineIds) {
        for (const lineId of requestedLineIds) {
          const updated = await tx.query<{ id: string } & Record<string, unknown>>(
            `UPDATE receipt_line_candidates
                SET confirmation_state='confirmed', confirmed_operation_id=$1
              WHERE id=$2 AND draft_id=$3 AND confirmation_state='pending'
              RETURNING id`,
            [storageOperationId, lineId, request.params.draftId],
          );
          if (!updated.rows[0]) throw apiError(409, `Receipt line ${lineId} is already confirmed`);
        }
        const remaining = await tx.query<{ count: number | string } & Record<string, unknown>>(
          `SELECT count(*) AS count
             FROM receipt_line_candidates
            WHERE draft_id=$1 AND confirmation_state='pending'`,
          [request.params.draftId],
        );
        remainingLineCount = Number(remaining.rows[0]?.count ?? 0);
      } else {
        await tx.query(
          `UPDATE receipt_line_candidates
              SET confirmation_state='confirmed', confirmed_operation_id=$1
            WHERE draft_id=$2`,
          [storageOperationId, request.params.draftId],
        );
      }

      const fullyConfirmed = !requestedLineIds || remainingLineCount === 0;
      if (fullyConfirmed) {
        await tx.query(
          `UPDATE receipt_drafts
              SET status='confirmed',
                  product_matches_reviewed_revision=product_match_revision
            WHERE id=$1 AND household_id=$2`,
          [request.params.draftId, access.householdId],
        );
        await tx.query(
          `UPDATE matching_session_metrics
              SET review_completed_at=now(),
                  review_duration_ms=GREATEST(0, floor(extract(epoch FROM (now()-coalesce(review_started_at, now()))) * 1000)::bigint)
            WHERE receipt_draft_id=$1 AND household_id=$2`,
          [request.params.draftId, access.householdId],
        );
      }
      const summary = {
        purchaseId: confirmation.purchase.id,
        receiptDraftId: request.params.draftId,
        lotCount: confirmation.lots.length,
        movementCount: confirmation.movements.length,
        priceCount: confirmation.prices.length,
        ...(requestedLineIds
          ? { confirmedLineIds: requestedLineIds, remainingLineCount, fullyConfirmed }
          : {}),
      };
      await tx.query(
        `UPDATE operation_intents
            SET state='committed', result_json=$3::jsonb, updated_at=now()
          WHERE id=$1 AND household_id=$2`,
        [storageOperationId, access.householdId, JSON.stringify(summary)],
      );
      return summary;
    });

    return { confirmation: result, pantry: await loadPantry(db, access.householdId) };
  });

  app.post<{ Params: { draftId: string; lineId: string } }>(
    "/receipt-drafts/:draftId/lines/:lineId/products/barcode",
    async (request) => {
      const access = accessFor(request);
      const parsed = barcodeLookupRequestSchema.safeParse(request.body);
      if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "A barcode is required");
      return resolveDraftLineWithBarcode(
        db,
        access.householdId,
        request.params.draftId,
        request.params.lineId,
        parsed.data.barcode,
        "barcode",
        parsed.data.barcodeType,
        parsed.data.operationId === undefined ? undefined : {
          operationId: parsed.data.operationId,
          reviewRevision: parsed.data.reviewRevision!,
          productMatchRevision: parsed.data.productMatchRevision!,
          eventAt: parsed.data.eventAt,
        },
      );
    },
  );

  app.post<{ Params: { draftId: string; lineId: string } }>(
    "/receipt-drafts/:draftId/lines/:lineId/products/search",
    async (request) => {
      const access = accessFor(request);
      const parsed = externalProductSearchRequestSchema.safeParse(request.body);
      if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "A product search query is required");
      const query = parsed.data.query.trim();
      await db.transaction(async (tx) => {
        await requireUnresolvedProductLine(tx, access.householdId, request.params.draftId, request.params.lineId);
        await tx.query(
          `UPDATE matching_session_metrics
              SET external_search_count=external_search_count+1,
                  manual_query_chars=manual_query_chars+$2
            WHERE receipt_draft_id=$1 AND household_id=$3`,
          [request.params.draftId, query.length, access.householdId],
        );
      });

      const lookupKey = query.toLocaleLowerCase("de-DE");
      const cached = await readLookupCache<OpenFoodFactsProduct[]>(db, OPEN_FOOD_FACTS_SEARCH_CACHE_PROVIDER, lookupKey);
      if (cached?.status === "not_found") return { products: [], cacheHit: true };
      if (cached?.status === "found") return { products: cached.response, cacheHit: true };

      try {
        const products = await searchOpenFoodFactsProducts(query);
        await writeLookupCache(
          db,
          OPEN_FOOD_FACTS_SEARCH_CACHE_PROVIDER,
          lookupKey,
          products.length > 0 ? "found" : "not_found",
          products,
          SEARCH_LOOKUP_TTL_MS,
        );
        return { products, cacheHit: false };
      } catch (error) {
        throw apiError(502, error instanceof Error ? error.message : "Open Food Facts search failed");
      }
    },
  );

  app.post<{ Params: { draftId: string; lineId: string } }>(
    "/receipt-drafts/:draftId/lines/:lineId/products/search/choose",
    async (request) => {
      const access = accessFor(request);
      const parsed = barcodeLookupRequestSchema.safeParse(request.body);
      if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "A product barcode is required");
      return resolveDraftLineWithBarcode(
        db,
        access.householdId,
        request.params.draftId,
        request.params.lineId,
        parsed.data.barcode,
        "external_search",
        parsed.data.barcodeType,
        parsed.data.operationId === undefined ? undefined : {
          operationId: parsed.data.operationId,
          reviewRevision: parsed.data.reviewRevision!,
          productMatchRevision: parsed.data.productMatchRevision!,
          eventAt: parsed.data.eventAt,
        },
      );
    },
  );

  app.get<{ Params: { productId: string } }>("/products/:productId", async (request) => {
    const access = accessFor(request);
    await requireAccessibleProduct(db, access.householdId, request.params.productId);
    const detail = await loadProductDetail(db, request.params.productId);
    if (!detail) throw apiError(404, `Product ${request.params.productId} was not found`);
    return { detail };
  });

  app.get<{ Params: { productId: string } }>("/products/:productId/conversions", async (request) => {
    const access = accessFor(request);
    await requireAccessibleProduct(db, access.householdId, request.params.productId);
    return { settings: await loadProductConversionSettings(db, access.householdId, request.params.productId) };
  });

  app.put<{ Params: { productId: string } }>("/products/:productId/conversions", async (request) => {
    const access = accessFor(request);
    await requireAccessibleProduct(db, access.householdId, request.params.productId);
    const parsed = productConversionEdgeRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid conversion edge");
    await upsertProductConversionEdge(db, access.householdId, request.params.productId, parsed.data);
    return { settings: await loadProductConversionSettings(db, access.householdId, request.params.productId) };
  });

  app.delete<{ Params: { productId: string; edgeId: string } }>(
    "/products/:productId/conversions/:edgeId",
    async (request) => {
      const access = accessFor(request);
      await requireAccessibleProduct(db, access.householdId, request.params.productId);
      const edgeId = request.params.edgeId.trim();
      if (!edgeId || edgeId.length > 200) throw apiError(400, "A conversion edge id is required");
      await deleteProductConversionEdge(db, access.householdId, request.params.productId, edgeId);
      return { settings: await loadProductConversionSettings(db, access.householdId, request.params.productId) };
    },
  );

  app.put<{ Params: { productId: string } }>("/products/:productId/unit-preferences", async (request) => {
    const access = accessFor(request);
    await requireAccessibleProduct(db, access.householdId, request.params.productId);
    const parsed = productUnitPreferencesRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid unit preferences");
    await saveProductUnitPreferences(db, access.householdId, request.params.productId, parsed.data);
    return { settings: await loadProductConversionSettings(db, access.householdId, request.params.productId) };
  });

  app.get("/recipes", async (request) => {
    const access = accessFor(request);
    return { recipes: await listLatestRecipes(db, access.householdId) };
  });

  app.get<{ Params: { recipeId: string } }>("/recipes/:recipeId", async (request) => {
    const access = accessFor(request);
    const recipeId = request.params.recipeId.trim();
    if (!recipeId || recipeId.length > 200) throw apiError(400, "A recipe id is required");
    const recipe = await loadRecipeDefinition(db, access.householdId, recipeId);
    if (!recipe) throw apiError(404, `Recipe ${recipeId} was not found`);
    return { recipe };
  });

  app.get<{ Params: { recipeId: string; version: string } }>(
    "/recipes/:recipeId/versions/:version",
    async (request) => {
      const access = accessFor(request);
      const recipeId = request.params.recipeId.trim();
      const version = Number(request.params.version);
      if (!recipeId || recipeId.length > 200) throw apiError(400, "A recipe id is required");
      if (!Number.isSafeInteger(version) || version <= 0) throw apiError(400, "Recipe version must be a positive integer");
      const recipe = await loadRecipeDefinition(db, access.householdId, recipeId, version);
      if (!recipe) throw apiError(404, `Recipe ${recipeId}@${version} was not found`);
      return { recipe };
    },
  );

  app.put<{ Params: { recipeId: string; version: string } }>(
    "/recipes/:recipeId/versions/:version",
    async (request) => {
      const access = accessFor(request);
      const recipeId = request.params.recipeId.trim();
      const version = Number(request.params.version);
      if (!recipeId || recipeId.length > 200) throw apiError(400, "A recipe id is required");
      if (!Number.isSafeInteger(version) || version <= 0) throw apiError(400, "Recipe version must be a positive integer");
      const parsed = recipeDefinitionRequestSchema.safeParse(request.body);
      if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid recipe definition");

      try {
        return await saveRecipeDefinition(db, access.householdId, {
          id: recipeId,
          version,
          ...parsed.data,
        });
      } catch (error) {
        if (error instanceof RecipeVersionConflictError) throw apiError(409, error.message);
        if (error instanceof RecipeReferenceError) {
          throw apiError(error.referenceKind === "product" ? 404 : 400, error.message);
        }
        throw error;
      }
    },
  );

  app.post<{ Params: { recipeId: string; version: string } }>(
    "/recipes/:recipeId/versions/:version/preview",
    async (request) => {
      const access = accessFor(request);
      const recipeId = request.params.recipeId.trim();
      const version = Number(request.params.version);
      if (!recipeId || recipeId.length > 200) throw apiError(400, "A recipe id is required");
      if (!Number.isSafeInteger(version) || version <= 0) throw apiError(400, "Recipe version must be a positive integer");
      const parsed = recipePreviewRequestSchema.safeParse(request.body);
      if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid recipe preview request");

      const recipe = await loadRecipeDefinition(db, access.householdId, recipeId, version);
      if (!recipe) throw apiError(404, `Recipe ${recipeId}@${version} was not found`);
      try {
        return { preview: await previewRecipe(db, access.householdId, recipe, parsed.data.servings, parsed.data.overrides) };
      } catch (error) {
        if (error instanceof RecipePreviewProductReferenceError) throw apiError(404, error.message);
        throw error;
      }
    },
  );

  app.post<{ Params: { recipeId: string; version: string } }>(
    "/recipes/:recipeId/versions/:version/cook",
    async (request) => {
      const access = accessFor(request);
      const recipeId = request.params.recipeId.trim();
      const version = Number(request.params.version);
      if (!recipeId || recipeId.length > 200) throw apiError(400, "A recipe id is required");
      if (!Number.isSafeInteger(version) || version <= 0) throw apiError(400, "Recipe version must be a positive integer");
      const parsed = recipeCookRequestSchema.safeParse(request.body);
      if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid recipe cooking request");
      const result = await cookRecipe(db, access, recipeId, version, parsed.data);
      return { result, pantry: await loadPantry(db, access.householdId) };
    },
  );

  app.post<{ Params: { recipeId: string; version: string } }>(
    "/recipes/:recipeId/versions/:version/shopping-intents",
    async (request) => {
      const access = accessFor(request);
      const recipeId = request.params.recipeId.trim();
      const version = Number(request.params.version);
      if (!recipeId || recipeId.length > 200) throw apiError(400, "A recipe id is required");
      if (!Number.isSafeInteger(version) || version <= 0) throw apiError(400, "Recipe version must be a positive integer");
      const parsed = addRecipeShoppingRequestSchema.safeParse(request.body);
      if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid recipe shopping request");
      const recipe = await loadRecipeDefinition(db, access.householdId, recipeId, version);
      if (!recipe) throw apiError(404, `Recipe ${recipeId}@${version} was not found`);
      try {
        return { result: await createRecipeShoppingIntents(db, access, recipe, parsed.data) };
      } catch (error) {
        if (error instanceof RecipePreviewProductReferenceError) throw apiError(404, error.message);
        throw error;
      }
    },
  );

  app.get<{ Querystring: { includeResolved?: string } }>("/shopping/intents", async (request) => {
    const access = accessFor(request);
    const includeResolved = request.query.includeResolved === "true";
    return { intents: await listShoppingIntents(db, access.householdId, includeResolved) };
  });

  app.get<{ Querystring: { asOf?: string } }>("/shopping/recurring-suggestions", async (request) => {
    const access = accessFor(request);
    const asOf = request.query.asOf === undefined ? new Date() : new Date(request.query.asOf);
    if (Number.isNaN(asOf.getTime())) throw apiError(400, "Recurring-shopping asOf must be a valid date-time");
    return { suggestions: await listRecurringShoppingSuggestions(db, access.householdId, asOf) };
  });

  app.get("/household/backup", async (request) => {
    const access = accessFor(request);
    return { backup: await exportHouseholdBackup(db, access.householdId) };
  });

  app.get<{ Querystring: { revision?: string } }>("/household/sync", async (request) => {
    const access = accessFor(request);
    const knownRevision = request.query.revision?.trim();
    if (knownRevision && knownRevision.length > 200) throw apiError(400, "Household sync revision is too long");
    return db.transaction(async (tx) => {
      await tx.exec("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      const pantry = await loadPantry(tx, access.householdId);
      return { sync: householdPantrySyncResult(access.householdId, pantry, knownRevision) };
    });
  });

  app.get<{ Querystring: { revision?: string } }>("/household/snapshot", async (request) => {
    const access = accessFor(request);
    const knownRevision = request.query.revision?.trim();
    if (knownRevision && knownRevision.length > 200) throw apiError(400, "Household snapshot revision is too long");
    return db.transaction(async (tx) => {
      await tx.exec("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      const snapshot = {
        pantry: await loadPantry(tx, access.householdId),
        stocktake: await loadOpenStocktake(tx, access.householdId) ?? null,
        movements: await historyMovements(tx, access.householdId),
        purchases: await historyPurchases(tx, access.householdId),
        prices: await historyPrices(tx, access.householdId),
        products: await loadProducts(tx, access.householdId),
        matchingMetrics: await matchingMetricsSummary(tx, access.householdId),
      };
      return { sync: householdSnapshotSyncResult(access.householdId, snapshot, knownRevision) };
    });
  });

  app.post("/household/backup/validate", async (request) => {
    const access = accessFor(request);
    try {
      return { valid: true, summary: householdBackupSummary(decodeHouseholdBackup(request.body, access.householdId)) };
    } catch (error) {
      throw apiError(400, error instanceof Error ? error.message : "Invalid household backup");
    }
  });

  app.post("/household/backup/import", async (request) => {
    const access = accessFor(request);
    let backup;
    try {
      backup = decodeHouseholdBackup(request.body, access.householdId);
    } catch (error) {
      throw apiError(400, error instanceof Error ? error.message : "Invalid household backup");
    }
    try {
      return { result: await importHouseholdBackup(db, backup) };
    } catch (error) {
      if (error instanceof HouseholdBackupImportConflictError) throw apiError(409, error.message);
      if (error instanceof HouseholdBackupSchemaError) throw apiError(400, error.message);
      throw error;
    }
  });

  app.post("/shopping/intents", async (request) => {
    const access = accessFor(request);
    const parsed = createShoppingIntentRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid shopping intent request");
    return { result: await createExplicitShoppingIntent(db, access, parsed.data) };
  });

  app.post<{ Params: { movementId: string } }>("/movements/:movementId/shopping-intent", async (request) => {
    const access = accessFor(request);
    const movementId = request.params.movementId.trim();
    if (!movementId || movementId.length > 500) throw apiError(400, "A stock movement id is required");
    const parsed = createDepletionShoppingIntentRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid depletion shopping request");
    return { result: await createDepletionShoppingIntent(db, access, movementId, parsed.data) };
  });

  app.post<{ Params: { intentId: string } }>("/shopping/intents/:intentId/resolve", async (request) => {
    const access = accessFor(request);
    const intentId = request.params.intentId.trim();
    if (!intentId || intentId.length > 500) throw apiError(400, "A shopping intent id is required");
    const parsed = resolveShoppingIntentRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid shopping intent resolution");
    return { result: await resolveShoppingIntent(db, access, intentId, parsed.data) };
  });

  app.get("/shopping/minimum-stock-rules", async (request) => {
    const access = accessFor(request);
    return { rules: await listMinimumStockRules(db, access.householdId) };
  });

  app.put<{ Params: { productId: string } }>("/products/:productId/minimum-stock", async (request) => {
    const access = accessFor(request);
    const productId = request.params.productId.trim();
    if (!productId || productId.length > 500) throw apiError(400, "A product id is required");
    const parsed = minimumStockRuleRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid minimum-stock rule");
    return { result: await upsertMinimumStockRule(db, access, productId, parsed.data) };
  });

  app.delete<{ Params: { productId: string } }>("/products/:productId/minimum-stock", async (request) => {
    const access = accessFor(request);
    const productId = request.params.productId.trim();
    if (!productId || productId.length > 500) throw apiError(400, "A product id is required");
    const parsed = deleteMinimumStockRuleRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid minimum-stock rule deletion");
    return { result: await deleteMinimumStockRule(db, access, productId, parsed.data) };
  });

  app.post("/shopping/minimum-stock/refresh", async (request) => {
    const access = accessFor(request);
    const parsed = refreshMinimumStockRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid minimum-stock refresh");
    return { result: await refreshMinimumStockIntents(db, access, parsed.data) };
  });

  app.get("/preparations", async (request) => {
    const access = accessFor(request);
    return { preparations: await listPreparedDishes(db, access.householdId) };
  });

  app.get<{ Params: { preparationId: string } }>("/preparations/:preparationId", async (request) => {
    const access = accessFor(request);
    const preparationId = request.params.preparationId.trim();
    if (!preparationId || preparationId.length > 500) throw apiError(400, "A preparation id is required");
    const preparation = await loadPreparedDish(db, access.householdId, preparationId);
    if (!preparation) throw apiError(404, `Preparation ${preparationId} was not found`);
    return { preparation };
  });

  app.post<{ Params: { preparationId: string } }>("/preparations/:preparationId/eat", async (request) => {
    const access = accessFor(request);
    const preparationId = request.params.preparationId.trim();
    if (!preparationId || preparationId.length > 500) throw apiError(400, "A preparation id is required");
    const parsed = preparedDishEatRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid prepared dish meal request");
    const result = await eatPreparedDish(db, access, preparationId, parsed.data);
    return { result, pantry: await loadPantry(db, access.householdId) };
  });

  app.post<{ Params: { preparationId: string } }>("/preparations/:preparationId/close", async (request) => {
    const access = accessFor(request);
    const preparationId = request.params.preparationId.trim();
    if (!preparationId || preparationId.length > 500) throw apiError(400, "A preparation id is required");
    const parsed = preparedDishCloseRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid prepared dish close request");
    const result = await closePreparedDish(db, access, preparationId, parsed.data);
    return { result, pantry: await loadPantry(db, access.householdId) };
  });

  app.post<{ Params: { productId: string } }>("/products/:productId/open-prices/refresh", async (request) => {
    const access = accessFor(request);
    const productResult = await db.query<{
      id: string;
      barcode: string | null;
    } & Record<string, unknown>>(
      `SELECT id, barcode
         FROM products
        WHERE id=$1
          AND (owner_household_id IS NULL OR owner_household_id=$2)
        LIMIT 1`,
      [request.params.productId, access.householdId],
    );
    const product = productResult.rows[0];
    if (!product) throw apiError(404, `Product ${request.params.productId} was not found`);
    if (!product.barcode) throw apiError(409, "Public product prices require a verified barcode");

    const cached = await readLookupCache<OpenPriceObservation[]>(db, "open_prices", product.barcode);
    let observations = cached?.status === "found" ? cached.response : [];
    if (!cached) {
      try {
        observations = await fetchOpenPrices(product.barcode);
      } catch (error) {
        throw apiError(502, error instanceof Error ? error.message : "Open Prices lookup failed");
      }
      await writeLookupCache(
        db,
        "open_prices",
        product.barcode,
        observations.length > 0 ? "found" : "not_found",
        observations,
        OPEN_PRICES_LOOKUP_TTL_MS,
      );
    }
    await db.transaction((tx) => persistOpenPrices(tx, product.id, product.barcode!, observations));
    return { detail: await loadProductDetail(db, product.id), cacheHit: Boolean(cached) };
  });

  app.post<{ Params: { productId: string } }>("/products/:productId/usda/search", async (request) => {
    const access = accessFor(request);
    const parsed = usdaSearchRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "A generic-food search query is required");
    const productResult = await db.query<{
      id: string;
      kind: "packaged" | "generic";
    } & Record<string, unknown>>(
      `SELECT id, kind
         FROM products
        WHERE id=$1
          AND (owner_household_id IS NULL OR owner_household_id=$2)
        LIMIT 1`,
      [request.params.productId, access.householdId],
    );
    const product = productResult.rows[0];
    if (!product) throw apiError(404, `Product ${request.params.productId} was not found`);
    if (product.kind !== "generic") throw apiError(409, "USDA mapping is intended for generic foods");
    const apiKey = process.env.USDA_FDC_API_KEY?.trim();
    if (!apiKey) throw apiError(503, "USDA_FDC_API_KEY is not configured");

    const query = parsed.data.query.trim();
    const lookupKey = query.toLocaleLowerCase("en-US");
    const cached = await readLookupCache<UsdaFoodCandidate[]>(db, "usda_fooddata_central_search", lookupKey);
    if (cached?.status === "not_found") return { candidates: [], cacheHit: true };
    if (cached?.status === "found") return { candidates: cached.response, cacheHit: true };
    try {
      const candidates = await searchUsdaFoods(query, apiKey);
      await writeLookupCache(
        db,
        "usda_fooddata_central_search",
        lookupKey,
        candidates.length > 0 ? "found" : "not_found",
        candidates,
        USDA_LOOKUP_TTL_MS,
      );
      return { candidates, cacheHit: false };
    } catch (error) {
      throw apiError(502, error instanceof Error ? error.message : "USDA search failed");
    }
  });

  app.post<{ Params: { productId: string } }>("/products/:productId/usda/map", async (request) => {
    const access = accessFor(request);
    const parsed = usdaMapRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "A USDA food ID is required");
    const productResult = await db.query<{
      id: string;
      kind: "packaged" | "generic";
    } & Record<string, unknown>>(
      `SELECT id, kind
         FROM products
        WHERE id=$1
          AND (owner_household_id IS NULL OR owner_household_id=$2)
        LIMIT 1`,
      [request.params.productId, access.householdId],
    );
    const product = productResult.rows[0];
    if (!product) throw apiError(404, `Product ${request.params.productId} was not found`);
    if (product.kind !== "generic") throw apiError(409, "USDA mapping is intended for generic foods");
    const apiKey = process.env.USDA_FDC_API_KEY?.trim();
    if (!apiKey) throw apiError(503, "USDA_FDC_API_KEY is not configured");

    const lookupKey = `fdc:${parsed.data.fdcId}`;
    const cached = await readLookupCache<Record<string, unknown>>(db, "usda_fooddata_central_detail", lookupKey);
    let food = cached?.status === "found" ? cached.response : undefined;
    if (!food) {
      try {
        food = await fetchUsdaFoodDetails(parsed.data.fdcId, apiKey);
      } catch (error) {
        throw apiError(502, error instanceof Error ? error.message : "USDA food details lookup failed");
      }
      await writeLookupCache(db, "usda_fooddata_central_detail", lookupKey, "found", food, USDA_LOOKUP_TTL_MS);
    }
    await persistUsdaFoodMapping(db, product.id, parsed.data.fdcId, food);
    return { detail: await loadProductDetail(db, product.id), cacheHit: Boolean(cached) };
  });

  app.get("/pantry", async (request) => {
    const access = accessFor(request);
    return { pantry: await loadPantry(db, access.householdId) };
  });

  app.post("/stocktakes", async (request) => {
    const access = accessFor(request);
    const body = createStocktakeRequestSchema.parse(request.body);
    const storageSessionId = householdScopedId("stocktake", access.householdId, body.sessionId);
    const householdOpenLockId = householdScopedId("stocktake-open", access.householdId, "household");

    const resolvedSessionId = await db.transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [householdOpenLockId]);
      const existingResult = await tx.query<{
        id: string;
        location_scope: string | null;
      } & Record<string, unknown>>(
        `SELECT id, location_scope
           FROM stocktake_sessions
          WHERE household_id=$1 AND client_session_id=$2`,
        [access.householdId, body.sessionId],
      );
      const existing = existingResult.rows[0];
      if (existing) {
        if ((existing.location_scope ?? undefined) !== body.locationScope) {
          throw apiError(409, `Stocktake ${body.sessionId} already exists with a different location scope`);
        }
        return body.sessionId;
      }

      const openResult = await tx.query<{
        client_session_id: string;
        location_scope: string | null;
      } & Record<string, unknown>>(
        `SELECT client_session_id, location_scope
           FROM stocktake_sessions
          WHERE household_id=$1 AND state='open'
          ORDER BY created_at, id
          LIMIT 1`,
        [access.householdId],
      );
      const open = openResult.rows[0];
      if (open) {
        if ((open.location_scope ?? undefined) !== body.locationScope) {
          throw apiError(409, `An open stocktake already exists with a different location scope`);
        }
        return open.client_session_id;
      }

      await tx.query(
        `INSERT INTO stocktake_sessions
          (id, household_id, client_session_id, location_scope, created_by_member_id)
         VALUES($1,$2,$3,$4,$5)`,
        [storageSessionId, access.householdId, body.sessionId, body.locationScope ?? null, access.memberId],
      );

      const lots = body.locationScope === undefined
        ? await tx.query<{
            id: string;
            product_id: string;
            remaining_quantity: number | string;
            normalized_unit: "piece" | "g" | "ml";
            location: string | null;
          } & Record<string, unknown>>(
            `SELECT id, product_id, remaining_quantity, normalized_unit, location
               FROM stock_lots
              WHERE household_id=$1 AND remaining_quantity > 0
              ORDER BY created_at, id`,
            [access.householdId],
          )
        : await tx.query<{
            id: string;
            product_id: string;
            remaining_quantity: number | string;
            normalized_unit: "piece" | "g" | "ml";
            location: string | null;
          } & Record<string, unknown>>(
            `SELECT id, product_id, remaining_quantity, normalized_unit, location
               FROM stock_lots
              WHERE household_id=$1 AND remaining_quantity > 0 AND location=$2
              ORDER BY created_at, id`,
            [access.householdId, body.locationScope],
          );

      for (const lot of lots.rows) {
        const itemKey = createHash("sha256").update(`${body.sessionId}\0${lot.id}`).digest("hex").slice(0, 32);
        const itemId = householdScopedId("stocktake-item", access.householdId, itemKey);
        await tx.query(
          `INSERT INTO stocktake_items
            (id, session_id, lot_id, product_id, expected_quantity, normalized_unit, location)
           VALUES($1,$2,$3,$4,$5,$6,$7)`,
          [
            itemId,
            storageSessionId,
            lot.id,
            lot.product_id,
            lot.remaining_quantity,
            lot.normalized_unit,
            lot.location,
          ],
        );
      }
      return body.sessionId;
    });

    return { stocktake: await loadStocktake(db, access.householdId, resolvedSessionId) };
  });

  app.get<{ Params: { sessionId: string } }>("/stocktakes/:sessionId", async (request) => {
    const access = accessFor(request);
    return { stocktake: await loadStocktake(db, access.householdId, request.params.sessionId) };
  });

  app.get("/stocktakes/open", async (request) => {
    const access = accessFor(request);
    return { stocktake: await loadOpenStocktake(db, access.householdId) ?? null };
  });

  app.patch<{ Params: { sessionId: string; itemId: string } }>(
    "/stocktakes/:sessionId/items/:itemId",
    async (request) => {
      const access = accessFor(request);
      const body = updateStocktakeItemRequestSchema.parse(request.body);
      const storageOperationId = operationStorageId(access.householdId, body.operationId);
      const hash = payloadHash({
        kind: "stocktake_item_update",
        sessionId: request.params.sessionId,
        itemId: request.params.itemId,
        action: body.action,
        ...(body.action === "count" ? { countedRemaining: body.countedRemaining } : {}),
        expectedState: body.expectedState,
        ...(body.expectedState === "counted" ? { expectedCountedRemaining: body.expectedCountedRemaining } : {}),
      });
      const result = await db.transaction(async (tx) => {
        await lockOperationKey(tx, storageOperationId);
        const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
        if (prior) return prior;

        const sessionResult = await tx.query<{
          id: string;
          state: "open" | "applied" | "cancelled";
        } & Record<string, unknown>>(
          `SELECT id, state
             FROM stocktake_sessions
            WHERE household_id=$1 AND client_session_id=$2
            FOR UPDATE`,
          [access.householdId, request.params.sessionId],
        );
        const session = sessionResult.rows[0];
        if (!session) throw apiError(404, `Stocktake ${request.params.sessionId} was not found`);
        if (session.state !== "open") throw apiError(409, "Applied stocktakes cannot be changed");

        const itemResult = await tx.query<{
          id: string;
          state: "unseen" | "counted" | "skipped";
          counted_quantity: number | string | null;
        } & Record<string, unknown>>(
          `SELECT id, state, counted_quantity
             FROM stocktake_items
            WHERE id=$1 AND session_id=$2`,
          [request.params.itemId, session.id],
        );
        const item = itemResult.rows[0];
        if (!item) throw apiError(404, `Stocktake item ${request.params.itemId} was not found`);
        const currentCountedRemaining = item.counted_quantity === null ? undefined : Number(item.counted_quantity);
        if (
          item.state !== body.expectedState
          || (body.expectedState === "counted" && currentCountedRemaining !== body.expectedCountedRemaining)
        ) {
          const current = item.state === "counted" ? `counted at ${currentCountedRemaining}` : item.state;
          const expected = body.expectedState === "counted" ? `counted at ${body.expectedCountedRemaining}` : body.expectedState;
          throw apiError(409, `Stocktake item changed from expected ${expected} to ${current}`);
        }

        const eventAt = body.eventAt ?? new Date().toISOString();
        await tx.query(
          `INSERT INTO operation_intents
            (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
           VALUES($1,$2,$3,'stocktake_item_update',$4,'started',$5)`,
          [storageOperationId, access.householdId, body.operationId, hash, eventAt],
        );

        if (body.action === "count") {
          await tx.query(
            `UPDATE stocktake_items
                SET state='counted', counted_quantity=$3, reviewed_by_member_id=$4, reviewed_at=$5
              WHERE id=$1 AND session_id=$2`,
            [request.params.itemId, session.id, body.countedRemaining, access.memberId, eventAt],
          );
        } else {
          await tx.query(
            `UPDATE stocktake_items
                SET state='skipped', counted_quantity=NULL, reviewed_by_member_id=$3, reviewed_at=$4
              WHERE id=$1 AND session_id=$2`,
            [request.params.itemId, session.id, access.memberId, eventAt],
          );
        }
        await tx.query("UPDATE stocktake_sessions SET updated_at=now() WHERE id=$1", [session.id]);
        const summary = {
          sessionId: request.params.sessionId,
          itemId: request.params.itemId,
          state: body.action === "count" ? "counted" : "skipped",
          ...(body.action === "count" ? { countedRemaining: body.countedRemaining } : {}),
        };
        await tx.query(
          `UPDATE operation_intents
              SET state='committed', result_json=$3::jsonb, updated_at=now()
            WHERE id=$1 AND household_id=$2`,
          [storageOperationId, access.householdId, JSON.stringify(summary)],
        );
        return summary;
      });
      return {
        result,
        stocktake: await loadStocktake(db, access.householdId, request.params.sessionId),
      };
    },
  );

  app.post<{ Params: { sessionId: string } }>("/stocktakes/:sessionId/cancel", async (request) => {
    const access = accessFor(request);
    await db.transaction(async (tx) => {
      const sessionResult = await tx.query<{
        id: string;
        state: "open" | "applied" | "cancelled";
      } & Record<string, unknown>>(
        `SELECT id, state
           FROM stocktake_sessions
          WHERE household_id=$1 AND client_session_id=$2
          FOR UPDATE`,
        [access.householdId, request.params.sessionId],
      );
      const session = sessionResult.rows[0];
      if (!session) throw apiError(404, `Stocktake ${request.params.sessionId} was not found`);
      if (session.state === "applied") throw apiError(409, "Applied stocktakes cannot be cancelled");
      if (session.state === "cancelled") return;
      await tx.query(
        "UPDATE stocktake_sessions SET state='cancelled', updated_at=now() WHERE id=$1",
        [session.id],
      );
    });
    return { stocktake: await loadStocktake(db, access.householdId, request.params.sessionId) };
  });

  app.post<{ Params: { sessionId: string } }>("/stocktakes/:sessionId/apply", async (request) => {
    const access = accessFor(request);
    const body = applyStocktakeRequestSchema.parse(request.body);
    const storageOperationId = operationStorageId(access.householdId, body.operationId);
    const hash = payloadHash({ kind: "stocktake_apply", sessionId: request.params.sessionId });
    const result = await db.transaction(async (tx) => {
      await lockOperationKey(tx, storageOperationId);
      const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
      if (prior) return prior;

      const sessionResult = await tx.query<{
        id: string;
        state: "open" | "applied" | "cancelled";
      } & Record<string, unknown>>(
        `SELECT id, state
           FROM stocktake_sessions
          WHERE household_id=$1 AND client_session_id=$2
          FOR UPDATE`,
        [access.householdId, request.params.sessionId],
      );
      const session = sessionResult.rows[0];
      if (!session) throw apiError(404, `Stocktake ${request.params.sessionId} was not found`);
      if (session.state !== "open") throw apiError(409, "Stocktake has already been applied");

      const itemResult = await tx.query<{
        id: string;
        lot_id: string;
        expected_quantity: number | string;
        counted_quantity: number | string;
        normalized_unit: "piece" | "g" | "ml";
        remaining_quantity: number | string;
        current_unit: "piece" | "g" | "ml";
      } & Record<string, unknown>>(
        `SELECT i.id, i.lot_id, i.expected_quantity, i.counted_quantity, i.normalized_unit,
                l.remaining_quantity, l.normalized_unit AS current_unit
           FROM stocktake_items i
           JOIN stock_lots l ON l.id=i.lot_id AND l.household_id=$2
          WHERE i.session_id=$1 AND i.state='counted'
          ORDER BY i.id
          FOR UPDATE`,
        [session.id, access.householdId],
      );

      const conflicts = itemResult.rows.filter((item) =>
        item.current_unit !== item.normalized_unit
        || Number(item.remaining_quantity) !== Number(item.expected_quantity));
      if (conflicts.length > 0) {
        const details = conflicts
          .map((item) => `${item.lot_id} expected ${Number(item.expected_quantity)} ${item.normalized_unit}, current ${Number(item.remaining_quantity)} ${item.current_unit}`)
          .join("; ");
        throw apiError(409, `Stocktake snapshot is stale: ${details}`);
      }

      const eventAt = body.eventAt ?? new Date().toISOString();
      await tx.query(
        `INSERT INTO operation_intents
          (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
         VALUES($1,$2,$3,'stocktake_apply',$4,'started',$5)`,
        [storageOperationId, access.householdId, body.operationId, hash, eventAt],
      );

      const corrections: Array<{
        movementId: string;
        lotId: string;
        previousRemaining: number;
        remaining: number;
        unit: "piece" | "g" | "ml";
      }> = [];
      for (const [index, item] of itemResult.rows.entries()) {
        const previousRemaining = Number(item.expected_quantity);
        const correctedRemaining = Number(item.counted_quantity);
        if (correctedRemaining === previousRemaining) continue;
        const delta = correctedRemaining - previousRemaining;
        await tx.query(
          `UPDATE stock_lots SET remaining_quantity=$3 WHERE id=$1 AND household_id=$2`,
          [item.lot_id, access.householdId, correctedRemaining],
        );
        const movementId = `${storageOperationId}:movement:${index + 1}`;
        await tx.query(
          `INSERT INTO stock_movements
            (id, household_id, operation_id, kind, lot_id, quantity, normalized_unit, occurred_at, metadata)
           VALUES($1,$2,$3,'correction',$4,$5,$6,$7,$8::jsonb)`,
          [
            movementId,
            access.householdId,
            storageOperationId,
            item.lot_id,
            Math.abs(delta),
            item.normalized_unit,
            eventAt,
            JSON.stringify({
              delta,
              previousRemaining,
              correctedRemaining,
              stocktakeSessionId: request.params.sessionId,
              stocktakeItemId: item.id,
            }),
          ],
        );
        corrections.push({
          movementId,
          lotId: item.lot_id,
          previousRemaining,
          remaining: correctedRemaining,
          unit: item.normalized_unit,
        });
      }

      const summary = { sessionId: request.params.sessionId, corrections };
      await tx.query(
        `UPDATE stocktake_sessions
            SET state='applied', updated_at=now(), applied_by_member_id=$2, applied_at=now(), apply_operation_id=$3
          WHERE id=$1`,
        [session.id, access.memberId, storageOperationId],
      );
      await tx.query(
        `UPDATE operation_intents
            SET state='committed', result_json=$3::jsonb, updated_at=now()
          WHERE id=$1 AND household_id=$2`,
        [storageOperationId, access.householdId, JSON.stringify(summary)],
      );
      return summary;
    });

    return {
      result,
      stocktake: await loadStocktake(db, access.householdId, request.params.sessionId),
      pantry: await loadPantry(db, access.householdId),
    };
  });

  app.get("/products", async (request) => {
    const access = accessFor(request);
    return { products: await loadProducts(db, access.householdId) };
  });
  app.get("/matching-metrics", async (request) => {
    const access = accessFor(request);
    return matchingMetricsSummary(db, access.householdId);
  });
  app.get("/history/purchases", async (request) => {
    const access = accessFor(request);
    return { purchases: await historyPurchases(db, access.householdId) };
  });
  app.get("/history/movements", async (request) => {
    const access = accessFor(request);
    return { movements: await historyMovements(db, access.householdId) };
  });
  app.get("/history/prices", async (request) => {
    const access = accessFor(request);
    return { prices: await historyPrices(db, access.householdId) };
  });

  app.post<{ Params: { lotId: string } }>("/lots/:lotId/open", async (request) => {
    const access = accessFor(request);
    const body = openLotRequestSchema.parse(request.body);
    const storageOperationId = operationStorageId(access.householdId, body.operationId);
    const hash = payloadHash({ kind: "open_lot", lotId: request.params.lotId });
    const result = await db.transaction(async (tx) => {
      await lockOperationKey(tx, storageOperationId);
      const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
      if (prior) return prior;

      const lotResult = await tx.query<{ id: string } & Record<string, unknown>>(
        `SELECT id
           FROM stock_lots
          WHERE id=$1 AND household_id=$2
          FOR UPDATE`,
        [request.params.lotId, access.householdId],
      );
      if (!lotResult.rows[0]) throw apiError(404, `Lot ${request.params.lotId} was not found`);

      const opened = await tx.query<{ id: string; occurred_at: string | Date } & Record<string, unknown>>(
        `SELECT id, occurred_at
           FROM stock_lot_events
          WHERE household_id=$1 AND lot_id=$2 AND kind='opened'
          LIMIT 1`,
        [access.householdId, request.params.lotId],
      );
      if (opened.rows[0]) {
        throw apiError(409, `Lot ${request.params.lotId} was already opened at ${iso(opened.rows[0].occurred_at)}`);
      }

      const eventAt = body.eventAt ?? new Date().toISOString();
      await tx.query(
        `INSERT INTO operation_intents
          (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
         VALUES($1,$2,$3,'open_lot',$4,'started',$5)`,
        [storageOperationId, access.householdId, body.operationId, hash, eventAt],
      );
      const eventId = `${storageOperationId}:lot-event`;
      await tx.query(
        `INSERT INTO stock_lot_events
          (id, household_id, lot_id, operation_id, kind, occurred_at, created_by_member_id)
         VALUES($1,$2,$3,$4,'opened',$5,$6)`,
        [eventId, access.householdId, request.params.lotId, storageOperationId, eventAt, access.memberId],
      );
      const summary = { eventId, lotId: request.params.lotId, openedAt: eventAt };
      await tx.query(
        `UPDATE operation_intents
            SET state='committed', result_json=$3::jsonb, updated_at=now()
          WHERE id=$1 AND household_id=$2`,
        [storageOperationId, access.householdId, JSON.stringify(summary)],
      );
      return summary;
    });
    return { result, pantry: await loadPantry(db, access.householdId) };
  });

  app.post<{ Params: { lotId: string } }>("/lots/:lotId/printed-expiry", async (request) => {
    const access = accessFor(request);
    const body = recordPrintedExpiryRequestSchema.parse(request.body);
    const storageOperationId = operationStorageId(access.householdId, body.operationId);
    const hash = payloadHash({
      kind: "record_printed_expiry",
      lotId: request.params.lotId,
      date: body.date,
      source: body.source,
    });
    const result = await db.transaction(async (tx) => {
      await lockOperationKey(tx, storageOperationId);
      const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
      if (prior) return prior;

      const lotResult = await tx.query<{ id: string } & Record<string, unknown>>(
        `SELECT id
           FROM stock_lots
          WHERE id=$1 AND household_id=$2
          FOR UPDATE`,
        [request.params.lotId, access.householdId],
      );
      if (!lotResult.rows[0]) throw apiError(404, `Lot ${request.params.lotId} was not found`);

      const existing = await tx.query<{
        source_kind: string;
        value_json: unknown;
      } & Record<string, unknown>>(
        `SELECT source_kind, value_json
           FROM stock_lot_evidence
          WHERE household_id=$1 AND lot_id=$2 AND kind='printed_expiry'
          LIMIT 1`,
        [access.householdId, request.params.lotId],
      );
      if (existing.rows[0]) {
        const value = jsonValue<{ date?: unknown }>(existing.rows[0].value_json as { date?: unknown } | string | null);
        const existingDate = typeof value?.date === "string" ? value.date : "unknown";
        throw apiError(
          409,
          `Lot ${request.params.lotId} already has printed expiry ${existingDate} from ${existing.rows[0].source_kind}`,
        );
      }

      const eventAt = body.eventAt ?? new Date().toISOString();
      await tx.query(
        `INSERT INTO operation_intents
          (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
         VALUES($1,$2,$3,'record_printed_expiry',$4,'started',$5)`,
        [storageOperationId, access.householdId, body.operationId, hash, eventAt],
      );
      const evidenceId = `${storageOperationId}:lot-evidence`;
      await tx.query(
        `INSERT INTO stock_lot_evidence
          (id, household_id, lot_id, operation_id, kind, source_kind, value_json, observed_at, recorded_by_member_id)
         VALUES($1,$2,$3,$4,'printed_expiry',$5,$6::jsonb,$7,$8)`,
        [
          evidenceId,
          access.householdId,
          request.params.lotId,
          storageOperationId,
          body.source,
          JSON.stringify({ date: body.date }),
          eventAt,
          access.memberId,
        ],
      );
      const summary = {
        evidenceId,
        lotId: request.params.lotId,
        date: body.date,
        source: body.source,
        observedAt: eventAt,
      };
      await tx.query(
        `UPDATE operation_intents
            SET state='committed', result_json=$3::jsonb, updated_at=now()
          WHERE id=$1 AND household_id=$2`,
        [storageOperationId, access.householdId, JSON.stringify(summary)],
      );
      return summary;
    });
    return { result, pantry: await loadPantry(db, access.householdId) };
  });

  app.post<{ Params: { lotId: string } }>("/lots/:lotId/freshness-assessment", async (request) => {
    const access = accessFor(request);
    const body = recordFreshnessAssessmentRequestSchema.parse(request.body);
    const storageOperationId = operationStorageId(access.householdId, body.operationId);
    const hash = payloadHash({
      kind: "freshness_assessment",
      lotId: request.params.lotId,
      assessment: body.assessment,
      ...(body.note !== undefined ? { note: body.note } : {}),
    });
    const result = await db.transaction(async (tx) => {
      await lockOperationKey(tx, storageOperationId);
      const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
      if (prior) return prior;

      const lotResult = await tx.query<{ id: string } & Record<string, unknown>>(
        `SELECT id
           FROM stock_lots
          WHERE id=$1 AND household_id=$2
          FOR UPDATE`,
        [request.params.lotId, access.householdId],
      );
      if (!lotResult.rows[0]) throw apiError(404, `Lot ${request.params.lotId} was not found`);

      const eventAt = body.eventAt ?? new Date().toISOString();
      await tx.query(
        `INSERT INTO operation_intents
          (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
         VALUES($1,$2,$3,'freshness_assessment',$4,'started',$5)`,
        [storageOperationId, access.householdId, body.operationId, hash, eventAt],
      );
      const eventId = `${storageOperationId}:lot-event`;
      await tx.query(
        `INSERT INTO stock_lot_events
          (id, household_id, lot_id, operation_id, kind, occurred_at, created_by_member_id, metadata)
         VALUES($1,$2,$3,$4,'freshness_assessment',$5,$6,$7::jsonb)`,
        [
          eventId,
          access.householdId,
          request.params.lotId,
          storageOperationId,
          eventAt,
          access.memberId,
          JSON.stringify({ assessment: body.assessment, ...(body.note !== undefined ? { note: body.note } : {}) }),
        ],
      );
      const summary = {
        eventId,
        lotId: request.params.lotId,
        assessment: body.assessment,
        ...(body.note !== undefined ? { note: body.note } : {}),
        assessedAt: eventAt,
      };
      await tx.query(
        `UPDATE operation_intents
            SET state='committed', result_json=$3::jsonb, updated_at=now()
          WHERE id=$1 AND household_id=$2`,
        [storageOperationId, access.householdId, JSON.stringify(summary)],
      );
      return summary;
    });
    return { result, pantry: await loadPantry(db, access.householdId) };
  });

  app.post<{ Params: { lotId: string } }>("/lots/:lotId/action", async (request) => {
    const access = accessFor(request);
    const body = stockActionRequestSchema.parse(request.body);
    const storageOperationId = operationStorageId(access.householdId, body.operationId);
    const hash = payloadHash({
      kind: body.kind,
      lotId: request.params.lotId,
      ...(body.expectedRemaining !== undefined ? { expectedRemaining: body.expectedRemaining } : {}),
      quantity: body.quantity,
      unit: body.unit,
    });
    const result = await db.transaction(async (tx) => {
      await lockOperationKey(tx, storageOperationId);
      const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
      if (prior) return prior;

      const lotResult = await tx.query<{
        remaining_quantity: number | string;
        normalized_unit: "piece" | "g" | "ml";
      } & Record<string, unknown>>(
        `SELECT remaining_quantity, normalized_unit
           FROM stock_lots
          WHERE id=$1 AND household_id=$2
          FOR UPDATE`,
        [request.params.lotId, access.householdId],
      );
      const lot = lotResult.rows[0];
      if (!lot) throw apiError(404, `Lot ${request.params.lotId} was not found`);
      const remaining = Number(lot.remaining_quantity);
      if (lot.normalized_unit !== body.unit) throw apiError(400, `Lot uses ${lot.normalized_unit}, not ${body.unit}`);
      if (body.expectedRemaining !== undefined && remaining !== body.expectedRemaining) {
        throw apiError(409, `Lot changed from expected ${body.expectedRemaining} to ${remaining} ${body.unit}`);
      }
      if (body.quantity > remaining) throw apiError(409, `Requested ${body.quantity} exceeds remaining ${remaining}`);

      const eventAt = body.eventAt ?? new Date().toISOString();
      await tx.query(
        `INSERT INTO operation_intents
          (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
         VALUES($1,$2,$3,$4,$5,'started',$6)`,
        [storageOperationId, access.householdId, body.operationId, body.kind, hash, eventAt],
      );
      const nextRemaining = remaining - body.quantity;
      await tx.query(
        `UPDATE stock_lots SET remaining_quantity=$3 WHERE id=$1 AND household_id=$2`,
        [request.params.lotId, access.householdId, nextRemaining],
      );
      const movementId = `${storageOperationId}:movement`;
      await tx.query(
        `INSERT INTO stock_movements
          (id, household_id, operation_id, kind, lot_id, quantity, normalized_unit, occurred_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [movementId, access.householdId, storageOperationId, body.kind, request.params.lotId, body.quantity, body.unit, eventAt],
      );
      const summary = { movementId, lotId: request.params.lotId, remaining: nextRemaining, unit: body.unit, kind: body.kind };
      await tx.query(
        `UPDATE operation_intents
            SET state='committed', result_json=$3::jsonb, updated_at=now()
          WHERE id=$1 AND household_id=$2`,
        [storageOperationId, access.householdId, JSON.stringify(summary)],
      );
      return summary;
    });
    return { result, pantry: await loadPantry(db, access.householdId) };
  });

  app.post<{ Params: { lotId: string } }>("/lots/:lotId/correct", async (request) => {
    const access = accessFor(request);
    const body = correctStockRequestSchema.parse(request.body);
    const storageOperationId = operationStorageId(access.householdId, body.operationId);
    const hash = payloadHash({
      kind: "correction",
      lotId: request.params.lotId,
      expectedRemaining: body.expectedRemaining,
      correctedRemaining: body.correctedRemaining,
      unit: body.unit,
    });
    const result = await db.transaction(async (tx) => {
      await lockOperationKey(tx, storageOperationId);
      const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
      if (prior) return prior;

      const lotResult = await tx.query<{
        remaining_quantity: number | string;
        normalized_unit: "piece" | "g" | "ml";
      } & Record<string, unknown>>(
        `SELECT remaining_quantity, normalized_unit
           FROM stock_lots
          WHERE id=$1 AND household_id=$2
          FOR UPDATE`,
        [request.params.lotId, access.householdId],
      );
      const lot = lotResult.rows[0];
      if (!lot) throw apiError(404, `Lot ${request.params.lotId} was not found`);
      if (lot.normalized_unit !== body.unit) throw apiError(400, `Lot uses ${lot.normalized_unit}, not ${body.unit}`);

      const remaining = Number(lot.remaining_quantity);
      if (remaining !== body.expectedRemaining) {
        throw apiError(409, `Lot changed from expected ${body.expectedRemaining} to ${remaining} ${body.unit}`);
      }
      if (body.correctedRemaining === remaining) {
        throw apiError(400, "Corrected remaining quantity must differ from the current quantity");
      }

      const delta = body.correctedRemaining - remaining;
      const eventAt = body.eventAt ?? new Date().toISOString();
      await tx.query(
        `INSERT INTO operation_intents
          (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
         VALUES($1,$2,$3,'correction',$4,'started',$5)`,
        [storageOperationId, access.householdId, body.operationId, hash, eventAt],
      );
      await tx.query(
        `UPDATE stock_lots SET remaining_quantity=$3 WHERE id=$1 AND household_id=$2`,
        [request.params.lotId, access.householdId, body.correctedRemaining],
      );
      const movementId = `${storageOperationId}:movement`;
      await tx.query(
        `INSERT INTO stock_movements
          (id, household_id, operation_id, kind, lot_id, quantity, normalized_unit, occurred_at, metadata)
         VALUES($1,$2,$3,'correction',$4,$5,$6,$7,$8::jsonb)`,
        [
          movementId,
          access.householdId,
          storageOperationId,
          request.params.lotId,
          Math.abs(delta),
          body.unit,
          eventAt,
          JSON.stringify({ delta, previousRemaining: remaining, correctedRemaining: body.correctedRemaining }),
        ],
      );
      const summary = {
        movementId,
        lotId: request.params.lotId,
        previousRemaining: remaining,
        remaining: body.correctedRemaining,
        unit: body.unit,
        kind: "correction",
      };
      await tx.query(
        `UPDATE operation_intents
            SET state='committed', result_json=$3::jsonb, updated_at=now()
          WHERE id=$1 AND household_id=$2`,
        [storageOperationId, access.householdId, JSON.stringify(summary)],
      );
      return summary;
    });
    return { result, pantry: await loadPantry(db, access.householdId) };
  });

  app.post<{ Params: { movementId: string } }>("/movements/:movementId/undo", async (request) => {
    const access = accessFor(request);
    const body = undoMovementRequestSchema.parse(request.body);
    const storageOperationId = operationStorageId(access.householdId, body.operationId);
    const hash = payloadHash({ kind: "undo", movementId: request.params.movementId });
    const result = await db.transaction(async (tx) => {
      await lockOperationKey(tx, storageOperationId);
      const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
      if (prior) return prior;

      const movementResult = await tx.query<{
        id: string;
        kind: string;
        lot_id: string;
        quantity: number | string;
        normalized_unit: "piece" | "g" | "ml";
        metadata: JsonObject | string | null;
      } & Record<string, unknown>>(
        `SELECT id, kind, lot_id, quantity, normalized_unit, metadata
           FROM stock_movements
          WHERE id=$1 AND household_id=$2
          FOR UPDATE`,
        [request.params.movementId, access.householdId],
      );
      const movement = movementResult.rows[0];
      if (!movement) throw apiError(404, `Movement ${request.params.movementId} was not found`);
      if (movement.kind !== "consume" && movement.kind !== "discard" && movement.kind !== "correction") {
        throw apiError(409, `Movement ${movement.id} cannot be undone by this P1 flow`);
      }
      const reversal = await tx.query<{ id: string } & Record<string, unknown>>(
        `SELECT id
           FROM stock_movements
          WHERE reverses_movement_id=$1 AND household_id=$2`,
        [movement.id, access.householdId],
      );
      if (reversal.rows[0]) throw apiError(409, `Movement ${movement.id} is already reversed`);

      const lotResult = await tx.query<{ remaining_quantity: number | string } & Record<string, unknown>>(
        `SELECT remaining_quantity
           FROM stock_lots
          WHERE id=$1 AND household_id=$2
          FOR UPDATE`,
        [movement.lot_id, access.householdId],
      );
      const lot = lotResult.rows[0];
      if (!lot) throw apiError(404, `Lot ${movement.lot_id} was not found`);
      const movementQuantity = Number(movement.quantity);
      const movementMetadata = jsonValue<JsonObject>(movement.metadata) ?? {};
      const preparationId = typeof movementMetadata.preparationId === "string"
        ? movementMetadata.preparationId
        : undefined;
      if (movementMetadata.reason === "prepared_dish_meal" && preparationId) {
        const activeClosure = await tx.query<{ id: string } & Record<string, unknown>>(
          `SELECT id
             FROM recipe_preparation_closures
            WHERE household_id=$1 AND preparation_id=$2 AND reversal_movement_id IS NULL
            LIMIT 1`,
          [access.householdId, preparationId],
        );
        if (activeClosure.rows[0]) {
          throw apiError(409, "Undo the prepared dish closure before undoing an earlier meal");
        }
      }
      if (movementMetadata.reason === "prepared_dish_close" && Number(lot.remaining_quantity) !== 0) {
        throw apiError(409, "Prepared dish stock changed after closure; reconcile the later movement before undoing closure");
      }
      const correctionDelta = movement.kind === "correction" ? Number(movementMetadata.delta) : undefined;
      if (movement.kind === "correction" && (!Number.isFinite(correctionDelta) || correctionDelta === 0)) {
        throw apiError(409, `Correction movement ${movement.id} does not contain a reversible delta`);
      }
      const reversalDelta = movement.kind === "correction" ? -correctionDelta! : movementQuantity;
      const restored = Number(lot.remaining_quantity) + reversalDelta;
      if (restored < 0) {
        throw apiError(409, `Movement ${movement.id} cannot be undone because the lot changed afterward`);
      }
      const eventAt = body.eventAt ?? new Date().toISOString();
      await tx.query(
        `INSERT INTO operation_intents
          (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
         VALUES($1,$2,$3,'undo_movement',$4,'started',$5)`,
        [storageOperationId, access.householdId, body.operationId, hash, eventAt],
      );
      await tx.query(
        `UPDATE stock_lots SET remaining_quantity=$3 WHERE id=$1 AND household_id=$2`,
        [movement.lot_id, access.householdId, restored],
      );
      const reversalId = `${storageOperationId}:movement`;
      await tx.query(
        `INSERT INTO stock_movements
          (id, household_id, operation_id, kind, lot_id, quantity, normalized_unit, occurred_at, reverses_movement_id, metadata)
         VALUES($1,$2,$3,'reversal',$4,$5,$6,$7,$8,$9::jsonb)`,
        [
          reversalId,
          access.householdId,
          storageOperationId,
          movement.lot_id,
          movement.quantity,
          movement.normalized_unit,
          eventAt,
          movement.id,
          JSON.stringify({ delta: reversalDelta }),
        ],
      );
      await tx.query(
        `UPDATE recipe_meals
            SET reversal_movement_id=$3
          WHERE household_id=$1 AND movement_id=$2 AND reversal_movement_id IS NULL`,
        [access.householdId, movement.id, reversalId],
      );
      await tx.query(
        `UPDATE recipe_preparation_closures
            SET reversal_movement_id=$3
          WHERE household_id=$1 AND movement_id=$2 AND reversal_movement_id IS NULL`,
        [access.householdId, movement.id, reversalId],
      );
      const summary = { movementId: reversalId, reversesMovementId: movement.id, lotId: movement.lot_id, remaining: restored };
      await tx.query(
        `UPDATE operation_intents
            SET state='committed', result_json=$3::jsonb, updated_at=now()
          WHERE id=$1 AND household_id=$2`,
        [storageOperationId, access.householdId, JSON.stringify(summary)],
      );
      return summary;
    });
    return { result, pantry: await loadPantry(db, access.householdId) };
  });
}
