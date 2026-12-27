import {
  receiptPriceCheckRequestSchema,
  receiptReviewControlPressRequestSchema,
  receiptRetryActionRequestSchema,
  resolveDuplicateReviewRequestSchema,
  updateDraftLineRequestSchema,
  updateDraftLineQuantityRequestSchema,
  updateDraftPurchaseDateRequestSchema,
  updateDraftPrintedTotalRequestSchema,
} from "@groceries/contracts";
import { repeatPriceCandidates, allowsReceiptRoleReview, canVerifySingleReceiptItem, quantityDimension, type PriceBasis, type ReceiptDraft } from "@groceries/domain";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { operationStorageId, type AccessContext } from "../../household/accessContext.js";
import type { Database, DatabaseSession } from "../../db/client.js";
import { lockOperationKey, payloadHash, readExistingOperation } from "../../operationIntents.js";
import { productPackageSignature } from "../../products/productAliases.js";
import { refreshReceiptImportIdentityAfterDateEdit } from "../../receipts/receiptDraftPersistence.js";

type ApiError = (statusCode: number, message: string) => Error & { statusCode: number };
type DraftReader = (
  db: DatabaseSession,
  draftId: string,
  householdId: string,
) => Promise<ReceiptDraft & { status: string }>;
type RecoveryPhotoReader = (
  db: DatabaseSession,
  householdId: string,
  draftId: string,
  photoId: string,
) => Promise<unknown>;
interface ReceiptReviewRouteDependencies {
  db: Database;
  accessFor(request: FastifyRequest): AccessContext;
  apiError: ApiError;
  loadDraft: DraftReader;
  requireRecoveryPhoto: RecoveryPhotoReader;
  supersedeRecoveryAssignmentsForLine(tx: DatabaseSession, lineId: string, candidateState: "proposed" | "rejected"): Promise<void>;
}

export function registerReceiptReviewRoutes(
  app: FastifyInstance,
  { db, accessFor, apiError, loadDraft, requireRecoveryPhoto, supersedeRecoveryAssignmentsForLine }: ReceiptReviewRouteDependencies,
): void {
  app.get<{ Params: { draftId: string } }>("/receipt-drafts/:draftId", async (request) => {
    const access = accessFor(request);
    return { draft: await loadDraft(db, request.params.draftId, access.householdId) };
  });

  app.post("/receipt-effort/retry-actions", async (request) => {
    const access = accessFor(request);
    const parsed = receiptRetryActionRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid receipt retry action");
    const body = parsed.data;
    return db.transaction(async (tx) => {
      const storageOperationId = operationStorageId(access.householdId, body.operationId);
      const hash = payloadHash({
        kind: "receipt-retry-action",
        action: body.action,
        receiptDraftId: body.action === "recovery_photo_detection" ? body.draftId : null,
        photoId: body.action === "recovery_photo_detection" ? body.photoId : null,
        eventAt: body.eventAt ?? null,
      });
      await lockOperationKey(tx, storageOperationId);
      const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
      if (prior) return prior;
      if (body.action === "recovery_photo_detection") {
        await requireRecoveryPhoto(tx, access.householdId, body.draftId, body.photoId);
      }
      await tx.query(
        `INSERT INTO operation_intents
          (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
         VALUES($1,$2,$3,'receipt_retry_action',$4,'started',$5)`,
        [storageOperationId, access.householdId, body.operationId, hash, body.eventAt ?? new Date().toISOString()],
      );
      const result = {
        recorded: true,
        action: body.action,
        ...(body.action === "recovery_photo_detection"
          ? { receiptDraftId: body.draftId, photoId: body.photoId }
          : {}),
      };
      await tx.query(
        `UPDATE operation_intents
            SET state='committed', result_json=$3::jsonb, updated_at=now()
          WHERE id=$1 AND household_id=$2`,
        [storageOperationId, access.householdId, JSON.stringify(result)],
      );
      return result;
    });
  });

  app.post("/receipt-effort/review-control-presses", async (request) => {
    const access = accessFor(request);
    const parsed = receiptReviewControlPressRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid receipt review control press");
    const body = parsed.data;
    return db.transaction(async (tx) => {
      const storageOperationId = operationStorageId(access.householdId, body.operationId);
      const hash = payloadHash({
        kind: "receipt-review-control-press",
        receiptDraftId: body.draftId,
        action: body.action,
        eventAt: body.eventAt ?? null,
      });
      await lockOperationKey(tx, storageOperationId);
      const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
      if (prior) return prior;
      await loadDraft(tx, body.draftId, access.householdId);
      await tx.query(
        `INSERT INTO operation_intents
          (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
         VALUES($1,$2,$3,'receipt_review_control_press',$4,'started',$5)`,
        [storageOperationId, access.householdId, body.operationId, hash, body.eventAt ?? new Date().toISOString()],
      );
      const result = {
        recorded: true,
        action: body.action,
        receiptDraftId: body.draftId,
      };
      await tx.query(
        `UPDATE operation_intents
            SET state='committed', result_json=$3::jsonb, updated_at=now()
          WHERE id=$1 AND household_id=$2`,
        [storageOperationId, access.householdId, JSON.stringify(result)],
      );
      return result;
    });
  });

  app.patch<{ Params: { draftId: string } }>("/receipt-drafts/:draftId/duplicate-review", async (request) => {
    const access = accessFor(request);
    const parsed = resolveDuplicateReviewRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid duplicate review request");
    const body = parsed.data;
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
    return db.transaction(async (tx) => {
      if (guarded) {
        await lockOperationKey(tx, storageOperationId!);
        const prior = await readExistingOperation(tx, access.householdId, body.operationId!, hash!);
        if (prior) return prior;
      }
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
      if (guarded) {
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

  app.patch<{ Params: { draftId: string } }>("/receipt-drafts/:draftId/verified-prices", async (request) => {
    const access = accessFor(request);
    const parsed = receiptPriceCheckRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, "Invalid receipt price check");
    const { draftId } = request.params;
    const { operationId, lineIds, paidMinor, role, reviewRevision, eventAt } = parsed.data;
    const storageId = operationStorageId(access.householdId, operationId);
    const hash = payloadHash({ kind: "receipt_price_check", draftId, lineIds, role, paidMinor, reviewRevision, eventAt: eventAt ?? null });
    return db.transaction(async (tx) => {
      await lockOperationKey(tx, storageId);
      const prior = await readExistingOperation(tx, access.householdId, operationId, hash);
      if (prior) return prior;
      const locked = await tx.query<{ id: string }>(
        "SELECT id FROM receipt_drafts WHERE id=$1 AND household_id=$2 FOR UPDATE", [draftId, access.householdId],
      );
      if (!locked.rows.length) throw apiError(404, "Receipt draft was not found");
      const draft = await loadDraft(tx, draftId, access.householdId);
      if (draft.status === "confirmed" || draft.reviewRevision !== reviewRevision) {
        throw apiError(409, "Receipt changed. Check the prices again.");
      }
      const eligible = repeatPriceCandidates(draft).filter((line) => line.role === role
        && line.paidAmount.minor === paidMinor && lineIds.includes(line.id));
      if (eligible.length !== lineIds.length) throw apiError(409, "Selected prices no longer match the receipt");
      const updated = await tx.query<{ id: string }>(
        `UPDATE receipt_line_candidates SET confidence=1
           WHERE draft_id=$1 AND id=ANY($2::text[]) AND paid_minor=$3 AND role=$4
             AND confirmation_state='pending' AND confidence < 0.4 RETURNING id`,
        [draftId, lineIds, paidMinor, role],
      );
      if (updated.rows.length !== lineIds.length) throw apiError(409, "Receipt rows changed during verification");
      await tx.query("UPDATE receipt_drafts SET review_revision=review_revision+1 WHERE id=$1 AND household_id=$2",
        [draftId, access.householdId]);
      const result = { draft: await loadDraft(tx, draftId, access.householdId), verifiedLineIds: lineIds };
      await tx.query(
        `INSERT INTO operation_intents
          (id,household_id,client_operation_id,kind,payload_hash,state,original_event_at,result_json)
         VALUES($1,$2,$3,'receipt_price_check',$4,'committed',$5,$6::jsonb)`,
        [storageId, access.householdId, operationId, hash, eventAt ?? new Date().toISOString(), JSON.stringify(result)],
      );
      return result;
    });
  });

  app.patch<{ Params: { draftId: string; lineId: string } }>("/receipt-drafts/:draftId/lines/:lineId", async (request) => {
    const access = accessFor(request);
    const parsed = updateDraftLineRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid receipt line update request");
    const body = parsed.data;
    const guarded = body.operationId !== undefined && body.reviewRevision !== undefined;
    const storageOperationId = guarded ? operationStorageId(access.householdId, body.operationId!) : undefined;
    const hash = guarded
      ? payloadHash({
          kind: "receipt-line-amount",
          draftId: request.params.draftId,
          lineId: request.params.lineId,
          paidMinor: body.paidMinor,
          ...(body.reviewedRole ? { reviewedRole: body.reviewedRole } : {}),
          ...(body.textEntryCharacters !== undefined ? { textEntryCharacters: body.textEntryCharacters } : {}),
          reviewRevision: body.reviewRevision,
          eventAt: body.eventAt ?? null,
        })
      : undefined;
    return db.transaction(async (tx) => {
      if (guarded) {
        await lockOperationKey(tx, storageOperationId!);
        const prior = await readExistingOperation(tx, access.householdId, body.operationId!, hash!);
        if (prior) return prior;
      }
      const draft = await tx.query<{ status: string; parser_version: string; review_revision: number | string } & Record<string, unknown>>(
        `SELECT status, parser_version, review_revision FROM receipt_drafts WHERE id=$1 AND household_id=$2 FOR UPDATE`,
        [request.params.draftId, access.householdId],
      );
      if (!draft.rows[0]) throw apiError(404, `Receipt draft ${request.params.draftId} was not found`);
      if (guarded) {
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
      const line = await tx.query<{ role: string; confirmation_state: "pending" | "confirmed" } & Record<string, unknown>>(
        `SELECT role, confirmation_state FROM receipt_line_candidates WHERE id=$1 AND draft_id=$2`,
        [request.params.lineId, request.params.draftId],
      );
      if (!line.rows[0]) throw apiError(404, `Receipt line ${request.params.lineId} was not found`);
      if (line.rows[0].confirmation_state === "confirmed") {
        throw apiError(409, "Confirmed receipt lines cannot be edited");
      }
      const needsRole = line.rows[0].role === "other" && allowsReceiptRoleReview(draft.rows[0].parser_version);
      if (needsRole !== Boolean(body.reviewedRole) || (needsRole && !guarded)) {
        throw apiError(409, "Choose deposit or stock for an unresolved receipt role using the current review revision.");
      }
      const updated = await tx.query<{ id: string } & Record<string, unknown>>(
        `UPDATE receipt_line_candidates
            SET paid_minor=$1, role=coalesce($4,role),
                confidence=1,
                price_basis_json=CASE
                  WHEN price_basis_json IS NULL THEN NULL
                  ELSE jsonb_set(price_basis_json, '{paid,minor}', to_jsonb($1::int), true)
                END
          WHERE id=$2 AND draft_id=$3
          RETURNING id`,
        [body.paidMinor, request.params.lineId, request.params.draftId, body.reviewedRole ?? null],
      );
      if (!updated.rows[0]) throw apiError(404, `Receipt line ${request.params.lineId} was not found`);
      await tx.query(
        `UPDATE receipt_drafts SET review_revision=review_revision+1, product_match_revision=product_match_revision+$3 WHERE id=$1 AND household_id=$2`,
        [request.params.draftId, access.householdId, needsRole ? 1 : 0],
      );
      const result = {
        draft: await loadDraft(tx, request.params.draftId, access.householdId),
        ...(guarded ? { textEntryCharacters: body.textEntryCharacters ?? 0 } : {}),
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
  });

  app.patch<{ Params: { draftId: string; lineId: string } }>("/receipt-drafts/:draftId/lines/:lineId/quantity", async (request) => {
    const access = accessFor(request);
    const parsed = updateDraftLineQuantityRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid receipt quantity correction");
    const { draftId, lineId } = request.params;
    const { acquisitionQuantity, packageQuantity, verifiedPaidMinor, operationId, reviewRevision, eventAt } = parsed.data;
    const storageOperationId = operationStorageId(access.householdId, operationId);
    const hash = payloadHash({
      kind: "receipt-line-quantity", draftId, lineId, acquisitionQuantity, packageQuantity,
      ...(verifiedPaidMinor !== undefined ? { verifiedPaidMinor } : {}),
      reviewRevision, eventAt: eventAt ?? null,
    });
    return db.transaction(async (tx) => {
      await lockOperationKey(tx, storageOperationId);
      const prior = await readExistingOperation(tx, access.householdId, operationId, hash);
      if (prior) return prior;
      const locked = await tx.query<{ status: string; review_revision: number | string } & Record<string, unknown>>(
        `SELECT status, review_revision FROM receipt_drafts WHERE id=$1 AND household_id=$2 FOR UPDATE`,
        [draftId, access.householdId],
      );
      if (!locked.rows[0]) throw apiError(404, `Receipt draft ${draftId} was not found`);
      if (Number(locked.rows[0].review_revision) !== reviewRevision) {
        throw apiError(409, "Receipt draft changed after this quantity correction was made. Review the updated receipt before retrying.");
      }
      if (locked.rows[0].status === "confirmed") throw apiError(409, "Confirmed receipt lines cannot be edited");
      const draft = await loadDraft(tx, draftId, access.householdId);
      const line = draft.lines.find((candidate) => candidate.id === lineId);
      if (!line) throw apiError(404, `Receipt line ${lineId} was not found`);
      if (line.confirmationState === "confirmed") throw apiError(409, "Confirmed receipt lines cannot be edited");
      if (line.role !== "stock") throw apiError(400, "Only stock lines can have acquisition quantities corrected");

      if (verifiedPaidMinor !== undefined && (!canVerifySingleReceiptItem(draft.parser.version, line)
        || verifiedPaidMinor !== line.paidAmount.minor)) {
        throw apiError(409, "Check the current receipt amount and quantity before saving one item.");
      }

      const dimension = quantityDimension(acquisitionQuantity.unit);
      const paid = line.paidAmount;
      const priceBasis: PriceBasis = dimension === "count"
        ? packageQuantity
          ? { kind: "package", paid, packages: acquisitionQuantity.value }
          : { kind: "piece", paid, pieces: acquisitionQuantity.value }
        : { kind: dimension, paid, quantity: acquisitionQuantity };
      const quantityUnchanged = line.acquisitionQuantity?.value === acquisitionQuantity.value
        && line.acquisitionQuantity?.unit === acquisitionQuantity.unit
        && line.packageQuantity?.value === packageQuantity?.value
        && line.packageQuantity?.unit === packageQuantity?.unit;
      const changedMatchingEvidence = productPackageSignature(line.packageQuantity) !== productPackageSignature(packageQuantity)
        || (line.acquisitionQuantity ? quantityDimension(line.acquisitionQuantity.unit) : null) !== dimension;
      const invalidateMatch = changedMatchingEvidence && (
        line.productResolution === "retailer_alias" || line.productResolution === "receipt_history"
        || line.productResolution === "recovery_photo"
      );
      await tx.query(
        `INSERT INTO operation_intents
          (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
         VALUES($1,$2,$3,'receipt_line_quantity',$4,'started',$5)`,
        [storageOperationId, access.householdId, operationId, hash, eventAt ?? new Date().toISOString()],
      );
      if (!quantityUnchanged) {
        if (invalidateMatch) await supersedeRecoveryAssignmentsForLine(tx, lineId, "proposed");
        await tx.query(
          `UPDATE receipt_line_candidates
              SET acquisition_quantity=$1, acquisition_unit=$2,
                  package_quantity=$3, package_unit=$4, explicit_count=$5,
                  price_basis_json=$6::jsonb,
                  confidence=CASE WHEN $10 THEN 1 ELSE confidence END,
                  product_id=CASE WHEN $7 THEN NULL ELSE product_id END,
                  product_resolution=CASE WHEN $7 THEN NULL ELSE product_resolution END
            WHERE id=$8 AND draft_id=$9`,
          [acquisitionQuantity.value, acquisitionQuantity.unit, packageQuantity?.value ?? null,
            packageQuantity?.unit ?? null, dimension === "count" ? acquisitionQuantity.value : null,
            JSON.stringify(priceBasis), Boolean(invalidateMatch), lineId, draftId, verifiedPaidMinor !== undefined],
        );
        await tx.query(
          `UPDATE receipt_drafts SET review_revision=review_revision+1, product_match_revision=product_match_revision+1
            WHERE id=$1 AND household_id=$2`,
          [draftId, access.householdId],
        );
      }
      const result = {
        draft: await loadDraft(tx, draftId, access.householdId),
        previousQuantityEvidence: {
          lineId, acquisitionQuantity: line.acquisitionQuantity ?? null, packageQuantity: line.packageQuantity ?? null,
          explicitCount: line.explicitCount ?? null, priceBasis: line.priceBasis ?? null,
          productId: line.productId ?? null, productResolution: line.productResolution ?? null,
        },
      };
      await tx.query(
        `UPDATE operation_intents SET state='committed', result_json=$3::jsonb, updated_at=now()
          WHERE id=$1 AND household_id=$2`,
        [storageOperationId, access.householdId, JSON.stringify(result)],
      );
      return result;
    });
  });

  app.patch<{ Params: { draftId: string } }>("/receipt-drafts/:draftId/purchased-at", async (request) => {
    const access = accessFor(request);
    const parsed = updateDraftPurchaseDateRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid purchase date update");
    const body = parsed.data;
    const storageOperationId = operationStorageId(access.householdId, body.operationId);
    const hash = payloadHash({
      kind: "receipt-purchase-date",
      draftId: request.params.draftId,
      purchasedAt: body.purchasedAt,
      reviewRevision: body.reviewRevision,
      eventAt: body.eventAt ?? null,
    });
    return db.transaction(async (tx) => {
      await lockOperationKey(tx, storageOperationId);
      const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
      if (prior) return prior;
      // Date corrections can also lock drafts that reference this one as a duplicate.
      // Serialize date corrections before locking their individual draft rows.
      await lockOperationKey(tx, `receipt-purchase-date:${access.householdId}`);
      const draft = await tx.query<{ status: string; review_revision: number | string }>(
        `SELECT status, review_revision FROM receipt_drafts WHERE id=$1 AND household_id=$2 FOR UPDATE`,
        [request.params.draftId, access.householdId],
      );
      if (!draft.rows[0]) throw apiError(404, `Receipt draft ${request.params.draftId} was not found`);
      if (Number(draft.rows[0].review_revision) !== body.reviewRevision) {
        throw apiError(409, "Receipt draft changed after this purchase date edit was made. Review the updated receipt before retrying.");
      }
      if (draft.rows[0].status === "confirmed") throw apiError(409, "Confirmed receipt purchase dates cannot be edited");
      await tx.query(
        `INSERT INTO operation_intents
          (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
         VALUES($1,$2,$3,'receipt_purchase_date',$4,'started',$5)`,
        [storageOperationId, access.householdId, body.operationId, hash, body.eventAt ?? new Date().toISOString()],
      );
      const changed = await tx.query(
        `UPDATE receipt_drafts SET purchased_at=$1, review_revision=review_revision+1
         WHERE id=$2 AND household_id=$3 AND purchased_at IS DISTINCT FROM $1::timestamptz
         RETURNING id`,
        [body.purchasedAt, request.params.draftId, access.householdId],
      );
      if (changed.rows.length > 0) {
        await tx.query(
          `UPDATE purchases SET purchased_at=$1 WHERE receipt_draft_id=$2 AND household_id=$3`,
          [body.purchasedAt, request.params.draftId, access.householdId],
        );
        await refreshReceiptImportIdentityAfterDateEdit(tx, access.householdId, request.params.draftId);
      }
      const result = { draft: await loadDraft(tx, request.params.draftId, access.householdId) };
      await tx.query(
        `UPDATE operation_intents SET state='committed', result_json=$3::jsonb, updated_at=now()
         WHERE id=$1 AND household_id=$2`,
        [storageOperationId, access.householdId, JSON.stringify(result)],
      );
      return result;
    });
  });

  app.patch<{ Params: { draftId: string } }>("/receipt-drafts/:draftId/printed-total", async (request) => {
    const access = accessFor(request);
    const parsed = updateDraftPrintedTotalRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid printed total update request");
    const body = parsed.data;
    const guarded = body.operationId !== undefined && body.reviewRevision !== undefined;
    const storageOperationId = guarded ? operationStorageId(access.householdId, body.operationId!) : undefined;
    const hash = guarded
      ? payloadHash({
          kind: "receipt-printed-total",
          draftId: request.params.draftId,
          printedTotalMinor: body.printedTotalMinor,
          ...(body.textEntryCharacters !== undefined ? { textEntryCharacters: body.textEntryCharacters } : {}),
          reviewRevision: body.reviewRevision,
          eventAt: body.eventAt ?? null,
        })
      : undefined;
    return db.transaction(async (tx) => {
      if (guarded) {
        await lockOperationKey(tx, storageOperationId!);
        const prior = await readExistingOperation(tx, access.householdId, body.operationId!, hash!);
        if (prior) return prior;
      }
      const draft = await tx.query<{ status: string; review_revision: number | string } & Record<string, unknown>>(
        `SELECT status, review_revision FROM receipt_drafts WHERE id=$1 AND household_id=$2 FOR UPDATE`,
        [request.params.draftId, access.householdId],
      );
      if (!draft.rows[0]) throw apiError(404, `Receipt draft ${request.params.draftId} was not found`);
      if (guarded) {
        if (Number(draft.rows[0].review_revision) !== body.reviewRevision) {
          throw apiError(409, "Receipt draft changed after this printed total edit was made. Review the updated receipt before retrying.");
        }
        await tx.query(
          `INSERT INTO operation_intents
            (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
           VALUES($1,$2,$3,'receipt_printed_total',$4,'started',$5)`,
          [storageOperationId, access.householdId, body.operationId, hash, body.eventAt ?? new Date().toISOString()],
        );
      }
      if (draft.rows[0].status === "confirmed") throw apiError(409, "Confirmed receipt totals cannot be edited");
      await tx.query(
        `UPDATE receipt_drafts
            SET printed_total_minor=$1,
                review_revision=review_revision+1
          WHERE id=$2 AND household_id=$3`,
        [body.printedTotalMinor, request.params.draftId, access.householdId],
      );
      await tx.query(
        `UPDATE purchases
            SET printed_total_minor=$1
          WHERE receipt_draft_id=$2 AND household_id=$3`,
        [body.printedTotalMinor, request.params.draftId, access.householdId],
      );
      const result = {
        draft: await loadDraft(tx, request.params.draftId, access.householdId),
        ...(guarded ? { textEntryCharacters: body.textEntryCharacters ?? 0 } : {}),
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
  });
}
