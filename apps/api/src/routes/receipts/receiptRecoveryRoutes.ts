import { createHash } from "node:crypto";
import {
  receiptRecoveryAssignmentRequestSchema,
  receiptRecoveryCandidateRequestSchema,
  type ReceiptRecoveryCandidateRequest,
} from "@groceries/contracts";
import type { ReceiptDraft, ReceiptLineCandidate } from "@groceries/domain";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AccessContext } from "../../household/accessContext.js";
import { householdScopedId, operationStorageId } from "../../household/accessContext.js";
import type { Database, DatabaseSession } from "../../db/client.js";
import { lockOperationKey, payloadHash, readExistingOperation } from "../../operationIntents.js";
import type { ReceiptMediaStore } from "../../receipts/receiptMediaStore.js";
import { validateReceiptImageUpload } from "./receiptImageUpload.js";

type ApiError = (statusCode: number, message: string) => Error & { statusCode: number };
type DraftReader = (
  db: DatabaseSession,
  draftId: string,
  householdId: string,
) => Promise<ReceiptDraft & { status: string }>;

interface RecoveryPhotoReference {
  id: string;
  media_storage_key: string;
  content_type: string;
  sha256: string;
}

export interface RecoveryCandidateRow extends Record<string, unknown> {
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

export interface RecoveryAssignmentRow extends Record<string, unknown> {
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

interface ReceiptRecoveryRouteDependencies {
  db: Database;
  accessFor(request: FastifyRequest): AccessContext;
  apiError: ApiError;
  receiptMediaStore: ReceiptMediaStore;
  detectRecoveryPhoto(access: AccessContext, draftId: string, clientPhotoId: string): Promise<void> | undefined;
  startRecoveryPhotoDetectionRetry(
    access: AccessContext,
    draftId: string,
    clientPhotoId: string,
  ): Promise<void> | undefined;
  loadRecoveryPhotos(
    db: DatabaseSession,
    householdId: string,
    draftId: string,
  ): Promise<Array<{ clientPhotoId: string }>>;
  requireEditableRecoveryDraft(db: DatabaseSession, householdId: string, draftId: string): Promise<void>;
  requireRecoveryPhoto(
    db: DatabaseSession,
    householdId: string,
    draftId: string,
    clientPhotoId: string,
  ): Promise<RecoveryPhotoReference>;
  persistRecoveryCandidate(
    tx: DatabaseSession,
    householdId: string,
    photo: Pick<RecoveryPhotoReference, "id">,
    body: ReceiptRecoveryCandidateRequest,
  ): Promise<void>;
  loadDraft: DraftReader;
  requireAccessibleProduct(db: DatabaseSession, householdId: string, productId: string): Promise<void>;
  requireUnresolvedProductLine(
    tx: DatabaseSession,
    householdId: string,
    draftId: string,
    lineId: string,
  ): Promise<unknown>;
}

async function existingRecoveryPhotoSha(
  db: DatabaseSession,
  householdId: string,
  draftId: string,
  clientPhotoId: string,
): Promise<string | undefined> {
  const existing = await db.query<{ sha256: string } & Record<string, unknown>>(
    `SELECT sha256
       FROM receipt_recovery_photos
      WHERE household_id=$1 AND receipt_draft_id=$2 AND client_photo_id=$3`,
    [householdId, draftId, clientPhotoId],
  );
  return existing.rows[0]?.sha256;
}

export function registerReceiptRecoveryRoutes(
  app: FastifyInstance,
  {
    db,
    accessFor,
    apiError,
    receiptMediaStore,
    detectRecoveryPhoto,
    startRecoveryPhotoDetectionRetry,
    loadRecoveryPhotos,
    requireEditableRecoveryDraft,
    requireRecoveryPhoto,
    persistRecoveryCandidate,
    loadDraft,
    requireAccessibleProduct,
    requireUnresolvedProductLine,
  }: ReceiptRecoveryRouteDependencies,
): void {
  app.post<{ Params: { draftId: string }; Querystring: { photoId?: string | string[] } }>(
    "/receipt-drafts/:draftId/recovery-photos",
    async (request) => {
      const access = accessFor(request);
      const clientPhotoId = typeof request.query.photoId === "string" ? request.query.photoId.trim() : undefined;
      if (!clientPhotoId || clientPhotoId.length < 8 || clientPhotoId.length > 200) {
        throw apiError(400, "A stable photoId is required");
      }
      const upload = await request.file();
      if (!upload) throw apiError(400, "A grouped recovery image is required");
      const buffer = await upload.toBuffer();
      if (buffer.length === 0) throw apiError(400, "Recovery image is empty");
      const imageValidation = validateReceiptImageUpload(upload.mimetype, buffer);
      if (imageValidation === "unsupported_type") {
        throw apiError(415, "Recovery upload must be a PNG or JPEG image");
      }
      if (imageValidation === "content_mismatch") {
        throw apiError(415, "Recovery image bytes do not match the declared image type");
      }

      const sha256 = createHash("sha256").update(buffer).digest("hex");
      await requireEditableRecoveryDraft(db, access.householdId, request.params.draftId);
      const existingBeforePersist = await existingRecoveryPhotoSha(
        db,
        access.householdId,
        request.params.draftId,
        clientPhotoId,
      );
      if (existingBeforePersist !== undefined && existingBeforePersist !== sha256) {
        throw apiError(409, `Recovery photo ${clientPhotoId} was already used for different image evidence`);
      }
      const persisted = await receiptMediaStore.persist(buffer, sha256);
      const photoStorageId = householdScopedId(
        "recovery-photo",
        access.householdId,
        `${request.params.draftId}:${clientPhotoId}`,
      );

      await db.transaction(async (tx) => {
        await requireEditableRecoveryDraft(tx, access.householdId, request.params.draftId);
        const existingSha = await existingRecoveryPhotoSha(
          tx,
          access.householdId,
          request.params.draftId,
          clientPhotoId,
        );
        if (existingSha !== undefined) {
          if (existingSha !== sha256) {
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

  app.post<{ Params: { draftId: string; photoId: string } }>(
    "/receipt-drafts/:draftId/recovery-photos/:photoId/detection",
    async (request) => {
      const access = accessFor(request);
      await requireEditableRecoveryDraft(db, access.householdId, request.params.draftId);
      await requireRecoveryPhoto(db, access.householdId, request.params.draftId, request.params.photoId);
      const detection = startRecoveryPhotoDetectionRetry(access, request.params.draftId, request.params.photoId);
      if (!detection) throw apiError(503, "Recovery photo detection is unavailable");
      await detection;
      const recoveryPhotos = await loadRecoveryPhotos(db, access.householdId, request.params.draftId);
      const recoveryPhoto = recoveryPhotos.find((photo) => photo.clientPhotoId === request.params.photoId);
      if (!recoveryPhoto) throw apiError(404, `Recovery photo ${request.params.photoId} was not found`);
      return { recoveryPhoto };
    },
  );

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
      const buffer = await receiptMediaStore.read(photo.media_storage_key, photo.sha256);
      return reply.type(photo.content_type).send(buffer);
    },
  );

  app.post<{ Params: { draftId: string; photoId: string } }>(
    "/receipt-drafts/:draftId/recovery-photos/:photoId/candidates",
    async (request) => {
      const access = accessFor(request);
      const parsed = receiptRecoveryCandidateRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid recovery candidate request");
      }
      const body = parsed.data;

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
      const parsed = receiptRecoveryAssignmentRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid recovery assignment request");
      }
      const body = parsed.data;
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
}
