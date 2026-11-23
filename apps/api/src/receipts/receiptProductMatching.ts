import type { ReceiptDraft } from "@groceries/domain";
import { operationStorageId } from "../household/accessContext.js";
import type { Database, DatabaseSession } from "../db/client.js";
import { lockOperationKey, payloadHash, readExistingOperation } from "../operationIntents.js";
import {
  loadProductDetail,
  persistOpenFoodFactsProduct,
  readLookupCache,
  writeLookupCache,
} from "../products/productCatalog.js";
import {
  lookupOpenFoodFactsProduct,
  normalizeGtin,
  type OpenFoodFactsProduct,
} from "../products/productData.js";
import { loadDraft } from "./receiptDraftPersistence.js";

const FOUND_LOOKUP_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const NOT_FOUND_LOOKUP_TTL_MS = 6 * 60 * 60 * 1000;

function apiError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

interface UnresolvedProductLineRow extends Record<string, unknown> {
  id: string;
  status: string;
  confirmation_state: "pending" | "confirmed";
  store_name: string;
  role: string;
  product_id: string | null;
}

export function isProvisionalProductId(productId: string | null | undefined): boolean {
  return !productId || productId.startsWith("ocr:") || productId.startsWith("fixture:");
}

export async function requireUnresolvedProductLine(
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

export async function resolveDraftLineWithBarcode(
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
