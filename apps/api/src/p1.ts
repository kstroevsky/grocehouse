import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  type ReceiptDraft,
} from "@groceries/domain";
import type { Database, DatabaseSession } from "./db/client.js";
import { historyMovements, historyPrices, historyPurchases } from "./historyQueries.js";
import {
  createReceiptExtractionService,
  type ReceiptExtractionStrategy,
  type ReceiptExtractor,
  type ReceiptExtractorIdentity,
} from "./receiptExtraction.js";
import {
  createReceiptRecoveryService,
  type RecoveryPhotoDetectionCandidate,
  type RecoveryPhotoDetector,
  type RecoveryPhotoDetectorIdentity,
} from "./receiptRecovery.js";
import { extractReceiptFromImage, receiptOcrIdentity } from "./ocr/receiptOcr.js";
import {
  createLocalReceiptMediaStore,
  type ReceiptMediaStore,
} from "./receiptMediaStore.js";
import {
  lookupOpenFoodFactsProduct,
  normalizeGtin,
  type OpenFoodFactsProduct,
} from "./productData.js";
import {
  loadProductDetail,
  persistOpenFoodFactsProduct,
  readLookupCache,
  writeLookupCache,
} from "./productCatalog.js";
import { registerProductConversionRoutes } from "./routes/products/conversionRoutes.js";
import {
  registerExternalProductDataRoutes,
  registerProductCatalogRoutes,
  registerProductDetailRoutes,
} from "./routes/products/productRoutes.js";
import { registerRecipeRoutes } from "./routes/recipes/recipeRoutes.js";
import { registerPreparationRoutes } from "./routes/preparations/preparationRoutes.js";
import { registerShoppingRoutes } from "./routes/shopping/shoppingRoutes.js";
import { registerStockMovementRoutes } from "./routes/inventory/stockMovementRoutes.js";
import {
  registerHistoryRoutes,
  registerLotEventRoutes,
  registerPantryRoutes,
} from "./routes/inventory/inventoryRoutes.js";
import { registerHouseholdRoutes } from "./routes/household/householdRoutes.js";
import { registerStocktakeRoutes } from "./routes/inventory/stocktakeRoutes.js";
import { registerReceiptReviewRoutes } from "./routes/receipts/receiptReviewRoutes.js";
import { registerReceiptRecoveryRoutes } from "./routes/receipts/receiptRecoveryRoutes.js";
import { registerReceiptConfirmationRoutes } from "./routes/receipts/receiptConfirmationRoutes.js";
import { registerReceiptIntakeRoutes } from "./routes/receipts/receiptIntakeRoutes.js";
import {
  registerReceiptProductDecisionRoutes,
  registerReceiptProductLookupRoutes,
} from "./routes/receipts/receiptProductMatchingRoutes.js";
import {
  type AccessContext,
  operationStorageId,
  requireRequestAccess,
} from "./accessContext.js";
import { lockOperationKey, payloadHash, readExistingOperation } from "./operationIntents.js";
import {
  createDeterministicFixtureDraft,
  loadDraft,
  persistExtractedImageDraft,
  scopeProvisionalProductId,
} from "./receiptDraftPersistence.js";

const FOUND_LOOKUP_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const NOT_FOUND_LOOKUP_TTL_MS = 6 * 60 * 60 * 1000;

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

export interface P1RouteDependencies {
  receiptExtractor?: ReceiptExtractor;
  receiptExtractorIdentity?: ReceiptExtractorIdentity;
  receiptFallbackExtractors?: ReceiptExtractionStrategy[];
  receiptMediaStore?: ReceiptMediaStore;
  recoveryPhotoDetector?: RecoveryPhotoDetector;
  recoveryPhotoDetectorIdentity?: RecoveryPhotoDetectorIdentity;
  processingOwner?: string;
  fixtureReceipts?: Readonly<Record<"edeka" | "kaufland", ReceiptDraft>>;
}

export type { ReceiptExtractionStrategy } from "./receiptExtraction.js";
export type {
  RecoveryPhotoDetectionCandidate,
  RecoveryPhotoDetector,
  RecoveryPhotoDetectorIdentity,
} from "./receiptRecovery.js";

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
  const receiptExtraction = createReceiptExtractionService({
    db,
    mediaStore: receiptMediaStore,
    strategies: receiptExtractionStrategies,
    processingOwner,
    loadDraft,
    persistExtractedDraft: persistExtractedImageDraft,
  });
  const receiptRecovery = createReceiptRecoveryService({
    db,
    mediaStore: receiptMediaStore,
    detector: recoveryPhotoDetector,
    detectorIdentity: recoveryPhotoDetectorIdentity,
    requireAccessibleProduct,
    isProvisionalProductId,
  });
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

  const fixtureReceipts = dependencies.fixtureReceipts;
  registerReceiptIntakeRoutes(app, {
    accessFor,
    apiError,
    receiptExtraction,
    ...(fixtureReceipts
      ? {
          createFixtureDraft: (access, body) => createDeterministicFixtureDraft(
            db,
            access,
            fixtureReceipts,
            body,
          ),
        }
      : {}),
  });

  registerReceiptRecoveryRoutes(app, {
    db,
    accessFor,
    apiError,
    receiptMediaStore,
    detectRecoveryPhoto: receiptRecovery.detectRecoveryPhoto,
    loadRecoveryPhotos: receiptRecovery.loadRecoveryPhotos,
    requireEditableRecoveryDraft: receiptRecovery.requireEditableRecoveryDraft,
    requireRecoveryPhoto: receiptRecovery.requireRecoveryPhoto,
    persistRecoveryCandidate: receiptRecovery.persistRecoveryCandidate,
    loadDraft,
    requireAccessibleProduct,
    requireUnresolvedProductLine,
  });

  registerReceiptReviewRoutes(app, { db, accessFor, apiError, loadDraft });

  registerReceiptProductDecisionRoutes(app, {
    db,
    accessFor,
    apiError,
    loadDraft,
    scopeProvisionalProductId,
    supersedeRecoveryAssignmentsForLine: receiptRecovery.supersedeRecoveryAssignmentsForLine,
  });

  registerReceiptConfirmationRoutes(app, {
    db,
    accessFor,
    apiError,
    loadDraft,
    loadPantry,
    reviewedDraftContent,
    isHouseholdOwnedProductId,
  });

  registerReceiptProductLookupRoutes(app, {
    db,
    accessFor,
    apiError,
    requireUnresolvedProductLine,
    resolveDraftLineWithBarcode,
  });

  registerProductDetailRoutes(app, { db, accessFor, requireAccessibleProduct, apiError });

  registerProductConversionRoutes(app, { db, accessFor, requireAccessibleProduct, apiError });

  registerRecipeRoutes(app, { db, accessFor, loadPantry, apiError });

  registerShoppingRoutes(app, { db, accessFor, apiError });

  registerHouseholdRoutes(app, {
    db,
    accessFor,
    apiError,
    loadPantry,
    loadOpenStocktake,
    historyMovements,
    historyPurchases,
    historyPrices,
    loadProducts,
    matchingMetricsSummary,
  });

  registerPreparationRoutes(app, { db, accessFor, loadPantry, apiError });

  registerExternalProductDataRoutes(app, { db, accessFor, apiError });

  registerPantryRoutes(app, { db, accessFor, loadPantry });

  registerStocktakeRoutes(app, {
    db,
    accessFor,
    apiError,
    loadStocktake,
    loadOpenStocktake,
    loadPantry,
  });

  registerProductCatalogRoutes(app, { db, accessFor, loadProducts, matchingMetricsSummary });
  registerHistoryRoutes(app, {
    db,
    accessFor,
    historyPurchases,
    historyMovements,
    historyPrices,
  });
  registerLotEventRoutes(app, { db, accessFor, apiError, iso, jsonValue, loadPantry });

  registerStockMovementRoutes(app, { db, accessFor, apiError, jsonValue, loadPantry });
}
