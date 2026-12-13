import { createHash, randomUUID } from "node:crypto";
import {
  receiptRecoveryCandidateRequestSchema,
  type ReceiptRecoveryCandidateRequest,
} from "@groceries/contracts";
import type { ReceiptLineCandidate } from "@groceries/domain";
import type { AccessContext } from "../household/accessContext.js";
import { householdScopedId, operationStorageId } from "../household/accessContext.js";
import type { Database, DatabaseSession } from "../db/client.js";
import { lockOperationKey, payloadHash } from "../operationIntents.js";
import { lookupExactOpenFoodFactsProduct } from "../products/productCatalog.js";
import type { ReceiptMediaStore } from "./receiptMediaStore.js";
import { suggestRecoveryReceiptLines } from "./recoveryMatching.js";

const RECOVERY_PHOTO_DETECTION_STALE_AFTER_MS = 60_000;
const RECOVERY_PHOTO_DETECTION_DEFAULT_RETRY_AFTER_MS = 150_000;

export function recoveryPhotoDetectionRetryAvailable(
  updatedAt: string | Date | null | undefined,
  now = Date.now(),
  retryAfterMs = RECOVERY_PHOTO_DETECTION_DEFAULT_RETRY_AFTER_MS,
): boolean {
  const updatedAtMs = updatedAt == null ? Number.NaN : new Date(updatedAt).getTime();
  const staleAfterMs = Number.isSafeInteger(retryAfterMs) && retryAfterMs > 0
    ? Math.max(RECOVERY_PHOTO_DETECTION_STALE_AFTER_MS, retryAfterMs)
    : RECOVERY_PHOTO_DETECTION_DEFAULT_RETRY_AFTER_MS;
  return !Number.isFinite(updatedAtMs) || now - updatedAtMs >= staleAfterMs;
}

type JsonObject = Record<string, unknown>;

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

interface RecoveryPhotoDetectionOperationRow extends Record<string, unknown> {
  id: string;
  state: "started" | "committed" | "failed";
  result_json: JsonObject | string | null;
  updated_at: string | Date;
}

export type RecoveryPhotoDetectionCandidate = Omit<
  ReceiptRecoveryCandidateRequest,
  "candidateId" | "provider" | "providerVersion"
>;

/** Detector regions use normalized [0, 1] coordinates in the EXIF-oriented image, with a top-left origin. */
export type RecoveryPhotoDetector = (
  image: Buffer,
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
  retryAfterMs?: number;
}

type RequireAccessibleProduct = (
  db: DatabaseSession,
  householdId: string,
  productId: string,
) => Promise<void>;

type IsProvisionalProductId = (productId: string | null | undefined) => boolean;

export interface ReceiptRecoveryServiceDependencies {
  db: Database;
  mediaStore: ReceiptMediaStore;
  detector?: RecoveryPhotoDetector;
  detectorIdentity?: RecoveryPhotoDetectorIdentity;
  requireAccessibleProduct: RequireAccessibleProduct;
  isProvisionalProductId: IsProvisionalProductId;
}

function apiError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function iso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 4000);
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

function recoveryPhotoDetectionStatus(
  householdId: string,
  photo: RecoveryPhotoRow,
  identity: RecoveryPhotoDetectorIdentity | undefined,
  operationsById: ReadonlyMap<string, RecoveryPhotoDetectionOperationRow>,
) {
  if (!identity) return { state: "unavailable" as const };
  const operationId = operationStorageId(
    householdId,
    recoveryPhotoDetectionClientOperationId(photo, identity),
  );
  const operation = operationsById.get(operationId);
  if (!operation) return { state: "not_started" as const };
  if (operation.state === "started") {
    return {
      state: "in_progress" as const,
      retryAvailable: recoveryPhotoDetectionRetryAvailable(operation.updated_at, Date.now(), identity.retryAfterMs),
    };
  }
  if (operation.state === "committed") return { state: "completed" as const };
  const result = jsonValue<{ error?: unknown }>(operation.result_json);
  return typeof result?.error === "string"
    ? { state: "failed" as const, error: result.error }
    : { state: "failed" as const };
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

async function enrichDetectedRecoveryCandidates(
  db: Database,
  candidates: ReceiptRecoveryCandidateRequest[],
): Promise<ReceiptRecoveryCandidateRequest[]> {
  const enriched: ReceiptRecoveryCandidateRequest[] = [];
  for (const candidate of candidates) {
    if (candidate.productId || !candidate.barcode) {
      enriched.push(candidate);
      continue;
    }
    try {
      const lookup = await lookupExactOpenFoodFactsProduct(db, candidate.barcode);
      enriched.push(
        lookup.persistedProduct
          ? { ...candidate, productId: lookup.persistedProduct.id }
          : candidate,
      );
    } catch {
      enriched.push(candidate);
    }
  }
  return enriched;
}

async function persistRecoveryCandidate(
  tx: DatabaseSession,
  householdId: string,
  photo: Pick<RecoveryPhotoRow, "id">,
  body: ReceiptRecoveryCandidateRequest,
  requireAccessibleProduct: RequireAccessibleProduct,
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
      if (row.state === "started" && !recoveryPhotoDetectionRetryAvailable(row.updated_at, Date.now(), identity.retryAfterMs)) {
        throw apiError(503, "Recovery photo detection is already in progress");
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
  requireAccessibleProduct: RequireAccessibleProduct,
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
      throw apiError(503, "Recovery photo detection attempt was superseded");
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
      await persistRecoveryCandidate(tx, access.householdId, currentPhoto, candidate, requireAccessibleProduct);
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
  claim: { storageOperationId: string; operationHash: string; runToken: string },
  error: unknown,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    await lockOperationKey(tx, claim.storageOperationId);
    const current = await tx.query<{
      payload_hash: string;
      state: string;
      result_json: JsonObject | string | null;
    } & Record<string, unknown>>(
      `SELECT payload_hash, state, result_json
         FROM operation_intents
        WHERE id=$1 AND household_id=$2`,
      [claim.storageOperationId, access.householdId],
    );
    const operation = current.rows[0];
    const started = operation ? jsonValue<{ runToken?: string }>(operation.result_json) : undefined;
    if (
      !operation
      || operation.payload_hash !== claim.operationHash
      || operation.state !== "started"
      || started?.runToken !== claim.runToken
    ) return false;
    await tx.query(
      `UPDATE operation_intents
          SET state='failed', result_json=$3::jsonb, updated_at=now()
        WHERE id=$1 AND household_id=$2`,
      [claim.storageOperationId, access.householdId, JSON.stringify({ error: errorText(error) })],
    );
    return true;
  });
}

async function continueRecoveryPhotoDetection(
  db: Database,
  mediaStore: ReceiptMediaStore,
  detector: RecoveryPhotoDetector,
  identity: RecoveryPhotoDetectorIdentity,
  access: AccessContext,
  photo: RecoveryPhotoRow,
  claim: {
    storageOperationId: string;
    operationHash: string;
    runToken: string;
  },
  requireAccessibleProduct: RequireAccessibleProduct,
): Promise<void> {
  try {
    const image = await mediaStore.read(photo.media_storage_key, photo.sha256);
    const detected = await detector(image, {
      draftId: photo.receipt_draft_id,
      photoId: photo.client_photo_id,
      sha256: photo.sha256,
      originalName: photo.original_name,
      contentType: photo.content_type,
    });
    const candidates = await enrichDetectedRecoveryCandidates(
      db,
      normalizeDetectedRecoveryCandidates(detected, identity),
    );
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
      requireAccessibleProduct,
    );
  } catch (error) {
    const failedCurrentAttempt = await failRecoveryPhotoDetection(
      db,
      access,
      claim,
      error,
    );
    if (!failedCurrentAttempt) {
      throw apiError(503, "Recovery photo detection attempt was superseded");
    }
  }
}

async function startRecoveryPhotoDetection(
  db: Database,
  mediaStore: ReceiptMediaStore,
  detector: RecoveryPhotoDetector,
  identity: RecoveryPhotoDetectorIdentity,
  access: AccessContext,
  draftId: string,
  clientPhotoId: string,
  requireAccessibleProduct: RequireAccessibleProduct,
): Promise<{ completion?: Promise<void> }> {
  const photo = await requireRecoveryPhoto(db, access.householdId, draftId, clientPhotoId);
  const claim = await claimRecoveryPhotoDetection(db, access, photo, identity);
  if (claim.alreadyCompleted) return {};
  if (!claim.runToken) throw new Error("Recovery photo detection claim did not allocate an attempt token");

  return {
    completion: continueRecoveryPhotoDetection(
      db,
      mediaStore,
      detector,
      identity,
      access,
      photo,
      {
        storageOperationId: claim.storageOperationId,
        operationHash: claim.operationHash,
        runToken: claim.runToken,
      },
      requireAccessibleProduct,
    ),
  };
}

async function loadRecoveryPhotos(
  db: DatabaseSession,
  householdId: string,
  draftId: string,
  isProvisionalProductId: IsProvisionalProductId,
  detectorIdentity?: RecoveryPhotoDetectorIdentity,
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

  const detectionOperationIds = detectorIdentity
    ? photos.rows.map((photo) => operationStorageId(
        householdId,
        recoveryPhotoDetectionClientOperationId(photo, detectorIdentity),
      ))
    : [];
  const detectionOperations = detectionOperationIds.length === 0
    ? []
    : (await db.query<RecoveryPhotoDetectionOperationRow>(
        `SELECT id, state, result_json, updated_at
           FROM operation_intents
          WHERE household_id=$1
            AND kind='receipt-recovery-photo-detection'
            AND id = ANY($2::text[])`,
        [householdId, detectionOperationIds],
      )).rows;
  const detectionOperationsById = new Map(
    detectionOperations.map((operation) => [operation.id, operation]),
  );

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
    detection: recoveryPhotoDetectionStatus(
      householdId,
      photo,
      detectorIdentity,
      detectionOperationsById,
    ),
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

export function createReceiptRecoveryService({
  db,
  mediaStore,
  detector,
  detectorIdentity,
  requireAccessibleProduct,
  isProvisionalProductId,
}: ReceiptRecoveryServiceDependencies) {
  const activeRecoveryPhotoDetections = new Map<string, {
    started: Promise<void>;
    completion: Promise<void>;
  }>();

  function trackedRecoveryPhotoDetection(
    access: AccessContext,
    draftId: string,
    clientPhotoId: string,
    reuseActive = true,
  ) {
    if (!detector || !detectorIdentity) return undefined;
    const key = `${access.householdId}\0${draftId}\0${clientPhotoId}\0${detectorIdentity.provider}\0${detectorIdentity.providerVersion ?? ""}`;
    const active = activeRecoveryPhotoDetections.get(key);
    if (active && reuseActive) return active;

    const starting = startRecoveryPhotoDetection(
      db,
      mediaStore,
      detector,
      detectorIdentity,
      access,
      draftId,
      clientPhotoId,
      requireAccessibleProduct,
    );
    const tracked = {
      started: starting.then(() => undefined),
      completion: starting.then(async ({ completion }) => {
        if (completion) await completion;
      }),
    };
    void tracked.started.catch(() => undefined);
    if (active && !reuseActive) {
      void tracked.started.then(() => {
        const current = activeRecoveryPhotoDetections.get(key);
        if (current === active || current === undefined) {
          activeRecoveryPhotoDetections.set(key, tracked);
        }
      }).catch(() => undefined);
    } else {
      activeRecoveryPhotoDetections.set(key, tracked);
    }
    tracked.completion.then(
      () => {
        if (activeRecoveryPhotoDetections.get(key) === tracked) activeRecoveryPhotoDetections.delete(key);
      },
      () => {
        if (activeRecoveryPhotoDetections.get(key) === tracked) activeRecoveryPhotoDetections.delete(key);
      },
    );
    return tracked;
  }

  function detectRecoveryPhoto(
    access: AccessContext,
    draftId: string,
    clientPhotoId: string,
  ): Promise<void> | undefined {
    return trackedRecoveryPhotoDetection(access, draftId, clientPhotoId)?.completion;
  }

  function startRecoveryPhotoDetectionRetry(
    access: AccessContext,
    draftId: string,
    clientPhotoId: string,
  ): Promise<void> | undefined {
    return trackedRecoveryPhotoDetection(access, draftId, clientPhotoId, false)?.started;
  }

  return {
    detectRecoveryPhoto,
    startRecoveryPhotoDetectionRetry,
    loadRecoveryPhotos: (session: DatabaseSession, householdId: string, draftId: string) =>
      loadRecoveryPhotos(session, householdId, draftId, isProvisionalProductId, detectorIdentity),
    requireEditableRecoveryDraft,
    requireRecoveryPhoto,
    persistRecoveryCandidate: (
      session: DatabaseSession,
      householdId: string,
      photo: Pick<RecoveryPhotoRow, "id">,
      body: ReceiptRecoveryCandidateRequest,
    ) => persistRecoveryCandidate(session, householdId, photo, body, requireAccessibleProduct),
    supersedeRecoveryAssignmentsForLine,
  };
}
