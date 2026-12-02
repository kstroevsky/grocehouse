import {
  receiptReviewControlPressRequestSchema,
  receiptRetryActionRequestSchema,
  resolveDuplicateReviewRequestSchema,
  updateDraftLineRequestSchema,
  updateDraftPrintedTotalRequestSchema,
} from "@groceries/contracts";
import type { ReceiptDraft } from "@groceries/domain";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { operationStorageId, type AccessContext } from "../../household/accessContext.js";
import type { Database, DatabaseSession } from "../../db/client.js";
import { lockOperationKey, payloadHash, readExistingOperation } from "../../operationIntents.js";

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
}

export function registerReceiptReviewRoutes(
  app: FastifyInstance,
  { db, accessFor, apiError, loadDraft, requireRecoveryPhoto }: ReceiptReviewRouteDependencies,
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
    const parsed = updateDraftLineRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid receipt line update request");
    const body = parsed.data;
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
            ...(body.textEntryCharacters !== undefined ? { textEntryCharacters: body.textEntryCharacters } : {}),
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

  app.patch<{ Params: { draftId: string } }>("/receipt-drafts/:draftId/printed-total", async (request) => {
    const access = accessFor(request);
    const parsed = updateDraftPrintedTotalRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid printed total update request");
    const body = parsed.data;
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
            kind: "receipt-printed-total",
            draftId: request.params.draftId,
            printedTotalMinor: body.printedTotalMinor,
            ...(body.textEntryCharacters !== undefined ? { textEntryCharacters: body.textEntryCharacters } : {}),
            reviewRevision: body.reviewRevision,
            eventAt: body.eventAt ?? null,
          })
        : undefined;
      if (guarded) {
        await lockOperationKey(tx, storageOperationId!);
        const prior = await readExistingOperation(tx, access.householdId, body.operationId!, hash!);
        if (prior) return prior;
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
