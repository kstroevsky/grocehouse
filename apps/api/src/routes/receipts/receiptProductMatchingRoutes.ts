import {
  barcodeLookupRequestSchema,
  externalProductSearchRequestSchema,
  resolveDraftLineProductRequestSchema,
} from "@groceries/contracts";
import type { ReceiptDraft, ReceiptLineCandidate } from "@groceries/domain";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { operationStorageId, type AccessContext } from "../../household/accessContext.js";
import type { Database, DatabaseSession } from "../../db/client.js";
import { lockOperationKey, payloadHash, readExistingOperation } from "../../operationIntents.js";
import { provisionalProductId, recordProductAliasRejection } from "../../products/productAliases.js";
import { searchOpenFoodFactsProducts, type OpenFoodFactsProduct } from "../../products/productData.js";
import { readLookupCache, writeLookupCache } from "../../products/productCatalog.js";

const SEARCH_FOUND_LOOKUP_TTL_MS = 24 * 60 * 60 * 1000;
const SEARCH_NOT_FOUND_LOOKUP_TTL_MS = 6 * 60 * 60 * 1000;
const OPEN_FOOD_FACTS_SEARCH_CACHE_PROVIDER = "openfoodfacts_search_v2";

type ApiError = (statusCode: number, message: string) => Error & { statusCode: number };
type DraftReader = (
  db: DatabaseSession,
  draftId: string,
  householdId: string,
) => Promise<ReceiptDraft & { status: string }>;
type ProductLineResolver = (
  tx: DatabaseSession,
  householdId: string,
  draftId: string,
  lineId: string,
) => Promise<unknown>;
type BarcodeResolver = (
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
) => Promise<unknown>;
type RecoveryAssignmentSuperseder = (
  tx: DatabaseSession,
  lineId: string,
  candidateState: "proposed" | "rejected",
) => Promise<void>;

interface ReceiptProductDecisionDependencies {
  db: Database;
  accessFor(request: FastifyRequest): AccessContext;
  apiError: ApiError;
  loadDraft: DraftReader;
  scopeProvisionalProductId(householdId: string, productId: string | undefined): string | undefined;
  supersedeRecoveryAssignmentsForLine: RecoveryAssignmentSuperseder;
}

interface ReceiptProductLookupDependencies {
  db: Database;
  accessFor(request: FastifyRequest): AccessContext;
  apiError: ApiError;
  requireUnresolvedProductLine: ProductLineResolver;
  resolveDraftLineWithBarcode: BarcodeResolver;
}

export function registerReceiptProductDecisionRoutes(
  app: FastifyInstance,
  {
    db,
    accessFor,
    apiError,
    loadDraft,
    scopeProvisionalProductId,
    supersedeRecoveryAssignmentsForLine,
  }: ReceiptProductDecisionDependencies,
): void {
  app.patch<{ Params: { draftId: string; lineId: string } }>("/receipt-drafts/:draftId/lines/:lineId/product", async (request) => {
    const access = accessFor(request);
    const parsed = resolveDraftLineProductRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid receipt product resolution request");
    }
    const body = parsed.data;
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
          "proposed",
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
}

export function registerReceiptProductLookupRoutes(
  app: FastifyInstance,
  {
    db,
    accessFor,
    apiError,
    requireUnresolvedProductLine,
    resolveDraftLineWithBarcode,
  }: ReceiptProductLookupDependencies,
): void {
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
      const cached = await readLookupCache<OpenFoodFactsProduct[]>(
        db,
        OPEN_FOOD_FACTS_SEARCH_CACHE_PROVIDER,
        lookupKey,
      );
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
          products.length > 0 ? SEARCH_FOUND_LOOKUP_TTL_MS : SEARCH_NOT_FOUND_LOOKUP_TTL_MS,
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
}
