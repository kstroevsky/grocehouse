import { productPackageSignature } from "../products/productAliases.js";
import { packageDeclarations, parsePackageLabel, type Quantity, type ReceiptDraft } from "@groceries/domain";
import { operationStorageId } from "../household/accessContext.js";
import type { Database, DatabaseSession } from "../db/client.js";
import { lockOperationKey, payloadHash, readExistingOperation } from "../operationIntents.js";
import {
  fetchCatalogCandidate,
  loadProductDetail,
  persistOpenFoodFactsProduct,
} from "../products/productCatalog.js";
import { globalGtin, normalizeGtin, ProductIdentityError } from "../products/productData.js";
import { loadDraft } from "./receiptDraftPersistence.js";

function apiError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

interface UnresolvedProductLineRow extends Record<string, unknown> {
  id: string;
  status: string;
  confirmation_state: "pending" | "confirmed";
  store_name: string;
  raw_text: string;
  role: string;
  product_id: string | null;
  package_quantity: number | string | null;
  package_unit: Quantity["unit"] | null;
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
    `SELECT l.id, d.status, l.confirmation_state, d.store_name, l.raw_text, l.role, l.product_id, l.package_quantity, l.package_unit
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

  // Check scope after replaying any already-committed operation.
  try {
    barcode = globalGtin(barcode);
  } catch (error) {
    throw apiError(422, error instanceof Error ? error.message : "Check the package manually.");
  }
  let lookup: Awaited<ReturnType<typeof fetchCatalogCandidate>>;
  try {
    lookup = await fetchCatalogCandidate(db, barcode);
  } catch (error) {
    if (error instanceof ProductIdentityError) throw error;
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

    const line = await requireUnresolvedProductLine(tx, householdId, draftId, lineId);
    if (lookup.product) {
      const expected = line.package_unit && line.package_quantity != null
        ? productPackageSignature({ value: Number(line.package_quantity), unit: line.package_unit }) : "";
      const actual = productPackageSignature(lookup.product.packageQuantity);
      const receiptPack = parsePackageLabel(line.raw_text, "receipt");
      const catalogPack = packageDeclarations(lookup.product.quantityText ?? "").net;
      // A corrected total supersedes printed evidence. A plain total alone
      // does not establish that the package contains exactly one item.
      const conflictingCounts = receiptPack?.count && catalogPack?.count
        && productPackageSignature(receiptPack.total) === expected && receiptPack.count !== catalogPack.count;
      if (expected && actual && (expected !== actual || conflictingCounts)) {
        throw apiError(409, "The catalog package differs from the receipt. Check the quantity or select a product manually.");
      }
      const markets = lookup.product.marketTags;
      if (source === "barcode" && markets?.length && !markets.includes("en:germany")) {
        throw apiError(409, "German market unconfirmed. Verify the package and explicitly choose the product from search.");
      }
    }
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
      const persisted = await persistOpenFoodFactsProduct(tx, lookup.product, lookup.fetchedAt);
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
      product = await loadProductDetail(tx, householdId, persisted.id) ?? undefined;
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
