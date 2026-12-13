import { confirmDraftRequestSchema } from "@groceries/contracts";
import {
  confirmPurchase,
  confirmPurchaseSubset,
  createLedger,
  evaluateReceiptIntegrity,
  receiptIntegrityAllowsCompletion,
  receiptLineApprovalState,
  type ReceiptDraft,
} from "@groceries/domain";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { operationStorageId, type AccessContext } from "../../household/accessContext.js";
import type { Database, DatabaseSession } from "../../db/client.js";
import { lockOperationKey, payloadHash, readExistingOperation } from "../../operationIntents.js";
import { learnProductAliases } from "../../products/productAliases.js";

type ApiError = (statusCode: number, message: string) => Error & { statusCode: number };
type DraftReader = (
  db: DatabaseSession,
  draftId: string,
  householdId: string,
) => Promise<ReceiptDraft & { status: string }>;
type PantryReader = (db: DatabaseSession, householdId: string) => Promise<unknown[]>;
type ReviewedDraftContent = (draft: ReceiptDraft) => unknown;
type HouseholdOwnedProductId = (productId: string) => boolean;
type ExactProductLookup = typeof import("../../products/productCatalog.js").lookupExactOpenFoodFactsProduct;

interface ReceiptConfirmationRouteDependencies {
  db: Database;
  accessFor(request: FastifyRequest): AccessContext;
  apiError: ApiError;
  loadDraft: DraftReader;
  loadPantry: PantryReader;
  reviewedDraftContent: ReviewedDraftContent;
  isHouseholdOwnedProductId: HouseholdOwnedProductId;
  lookupExactOpenFoodFactsProduct: ExactProductLookup;
}

async function enrichConfirmedReceiptProducts(
  db: Database,
  householdId: string,
  receiptDraftId: string,
  lookupExactProduct: ExactProductLookup,
): Promise<void> {
  const products = await db.query<{ product_id: string } & Record<string, unknown>>(
    `SELECT DISTINCT line.product_id
       FROM purchase_lines line
       JOIN purchases purchase ON purchase.id=line.purchase_id
      WHERE purchase.receipt_draft_id=$1
        AND purchase.household_id=$2
        AND line.product_id LIKE 'gtin:%'
      ORDER BY line.product_id`,
    [receiptDraftId, householdId],
  );
  const attempts = await Promise.allSettled(
    products.rows.map((row) => lookupExactProduct(db, row.product_id.slice("gtin:".length))),
  );
  const failures = attempts
    .filter((attempt): attempt is PromiseRejectedResult => attempt.status === "rejected")
    .map((attempt) => attempt.reason);
  if (failures.length > 0) {
    throw new AggregateError(failures, "One or more confirmed products could not be enriched");
  }
}

export function registerReceiptConfirmationRoutes(
  app: FastifyInstance,
  {
    db,
    accessFor,
    apiError,
    loadDraft,
    loadPantry,
    reviewedDraftContent,
    isHouseholdOwnedProductId,
    lookupExactOpenFoodFactsProduct,
  }: ReceiptConfirmationRouteDependencies,
): void {
  app.post<{ Params: { draftId: string } }>("/receipt-drafts/:draftId/confirm", async (request) => {
    const access = accessFor(request);
    const parsed = confirmDraftRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid receipt confirmation request");
    const body = parsed.data;
    const storageOperationId = operationStorageId(access.householdId, body.operationId);
    const requestedLineIds = body.lineIds ? [...body.lineIds].sort() : undefined;

    const result = await db.transaction(async (tx) => {
      await lockOperationKey(tx, storageOperationId);
      const lockedDraft = await tx.query<{ status: string } & Record<string, unknown>>(
        `SELECT status
           FROM receipt_drafts
          WHERE id=$1 AND household_id=$2
          FOR UPDATE`,
        [request.params.draftId, access.householdId],
      );
      if (!lockedDraft.rows[0]) throw apiError(404, `Receipt draft ${request.params.draftId} was not found`);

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
      const replayHashes = [hash];
      if (requestedLineIds && draft.printedTotal !== null) {
        replayHashes.push(payloadHash({
          kind: "confirm-purchase",
          draftId: request.params.draftId,
          lineIds: requestedLineIds,
          reviewRevision: body.reviewRevision,
          productMatchRevision: body.productMatchRevision,
          eventAt: body.eventAt ?? null,
          reviewedDraft: reviewedDraftContent({ ...draft, printedTotal: null, lines: selectedLines }),
        }));
      }
      const prior = await readExistingOperation(tx, access.householdId, body.operationId, replayHashes);
      if (prior) return prior;

      if (draft.reviewRevision !== body.reviewRevision || draft.productMatchRevision !== body.productMatchRevision) {
        throw apiError(
          409,
          "Receipt draft changed after it was reviewed. Review the updated receipt before confirming.",
        );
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
        throw apiError(
          409,
          `Receipt draft ${request.params.draftId} must resolve duplicate review before confirmation`,
        );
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
        const kind =
          line.productId.startsWith("generic:") || line.productId.includes("unknown") ? "generic" : "packaged";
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
            confirmation.purchase.printedTotal?.currency ?? draft.currency,
            confirmation.purchase.printedTotal?.minor ?? null,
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

    try {
      await enrichConfirmedReceiptProducts(
        db,
        access.householdId,
        request.params.draftId,
        lookupExactOpenFoodFactsProduct,
      );
    } catch (error) {
      request.log.warn({ err: error }, "Confirmed receipt product enrichment failed");
    }

    return { confirmation: result, pantry: await loadPantry(db, access.householdId) };
  });

}
