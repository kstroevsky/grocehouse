import { createHash } from "node:crypto";
import { ANDROID_TILTED_REVIEW_VERSION, ANDROID_ROLE_REVIEW_VERSION, buildAndroidColumnReview, buildReceiptDraftFromOcrResult, evaluateReceiptIntegrity, isSuspectedReceiptDeposit, type ReceiptDraft } from "@groceries/domain";
import { requiresTaggedEuroColumn, requiresTotalLayout, isKilogramCalculation, isPieceContinuation, reconstructAndroidPriceColumn, canonicalNormalizedReceiptOcrJson, type AndroidReceiptObservationSubmission } from "@groceries/contracts";
import type { AccessContext } from "../household/accessContext.js";
import { householdScopedId } from "../household/accessContext.js";
import type { Database, DatabaseSession } from "../db/client.js";
import type { ReceiptMediaStore } from "./receiptMediaStore.js";

export const RECEIPT_EXTRACTION_MAX_INFERENCE_TIMEOUT_MS = 300_000;
export const RECEIPT_EXTRACTION_STALE_AFTER_MS = RECEIPT_EXTRACTION_MAX_INFERENCE_TIMEOUT_MS + 60_000;

interface ReceiptIntakeRow extends Record<string, unknown> {
  original_sha256?: string | null;
  native_fingerprint?: string | null;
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

export type ReceiptExtractor = (image: Buffer, draftId: string) => Promise<ReceiptDraft>;

export interface ReceiptExtractorIdentity {
  provider: string;
  model?: string;
  parserVersion?: string;
}

export interface ReceiptExtractionStrategy {
  extractor: ReceiptExtractor;
  identity: ReceiptExtractorIdentity;
}

export interface ReceiptImageIntakeInput {
  original?: { buffer: Buffer; sha256: string };
  intakeId: string;
  originalName: string;
  contentType: string;
  buffer: Buffer;
}

export interface ReceiptNativeIntakeInput extends ReceiptImageIntakeInput {
  submission: AndroidReceiptObservationSubmission;
}

export interface ReceiptIntakeStatus {
  originalSha256?: string;
  nativeFingerprint?: string;
  intakeId: string;
  state: "pending" | "processing" | "failed" | "completed";
  attempts: number;
  lastError?: string | undefined;
  draftId?: string | undefined;
  source: {
    originalName: string;
    sha256: string;
    contentType?: string | undefined;
    sizeBytes?: number | undefined;
  };
  createdAt: string;
  updatedAt: string;
  completedAt?: string | undefined;
}

export interface ReceiptIntakeService {
  acceptImageIntake(access: AccessContext, input: ReceiptImageIntakeInput): Promise<void>;
  acceptNativeObservations?(access: AccessContext, input: ReceiptNativeIntakeInput): Promise<ReceiptDraft>;
  readIntake(householdId: string, intakeId: string): Promise<ReceiptIntakeStatus>;
  ensureIntake(householdId: string, intakeId: string): Promise<void>;
  extractAcceptedReceipt(access: AccessContext, intakeId: string): Promise<ReceiptDraft>;
}

type LoadDraft = (
  db: DatabaseSession,
  draftId: string,
  householdId: string,
) => Promise<ReceiptDraft>;

type PersistExtractedDraft = (
  db: DatabaseSession,
  access: AccessContext,
  intakeId: string,
  sourceId: string,
  sourceSha256: string,
  extracted: ReceiptDraft,
) => Promise<void>;

export interface ReceiptExtractionServiceDependencies {
  db: Database;
  mediaStore: ReceiptMediaStore;
  strategies: ReceiptExtractionStrategy[];
  processingOwner: string | (() => string);
  loadDraft: LoadDraft;
  persistExtractedDraft: PersistExtractedDraft;
}

function apiError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function iso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function receiptIntakeResponse(row: ReceiptIntakeRow): ReceiptIntakeStatus {
  return {
    ...(row.original_sha256 ? { originalSha256: row.original_sha256 } : {}),
    ...(row.native_fingerprint ? { nativeFingerprint: row.native_fingerprint } : {}),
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
            s.media_storage_key, s.media_content_type, s.media_size_bytes,
            original.sha256 AS original_sha256,
            (SELECT provider_model FROM receipt_extraction_attempts a
              WHERE a.household_id=i.household_id AND a.intake_id=i.id
                AND a.attempt_number=1 AND a.provider='android-mlkit-latin') AS native_fingerprint
       FROM receipt_intakes i
       JOIN receipt_sources s ON s.id=i.source_id AND s.household_id=i.household_id
       LEFT JOIN receipt_sources original ON original.id='original:' || s.id AND original.household_id=s.household_id
         AND original.kind='heic-original' AND s.kind='image-derivative'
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

export async function readReceiptIntakeStatus(db: DatabaseSession, householdId: string, intakeId: string): Promise<ReceiptIntakeStatus> {
  return receiptIntakeResponse(await requireReceiptIntake(db, householdId, intakeId));
}

async function acceptReceiptImageIntake(
  db: Database,
  mediaStore: ReceiptMediaStore,
  access: AccessContext,
  args: ReceiptImageIntakeInput,
  commitNativeAttempt?: (tx: DatabaseSession) => Promise<boolean>,
): Promise<boolean> {
  const sourceId = householdScopedId("source", access.householdId, args.intakeId);
  const draftId = householdScopedId("draft", access.householdId, args.intakeId);
  const intakeStorageId = householdScopedId("intake", access.householdId, args.intakeId);
  const sourceSha256 = createHash("sha256").update(args.buffer).digest("hex");
  const original = args.original;
  if (original) {
    const bytes = original.buffer;
    const end = bytes.length >= 16 ? bytes.readUInt32BE(0) : 0;
    const brands = ["heic", "heix", "hevc", "hevx", "heim", "heis", "heif"];
    let recognized = false;
    if (end >= 16 && end <= bytes.length && end % 4 === 0 && bytes.toString("latin1", 4, 8) === "ftyp") {
      for (let i = 8; i < Math.min(end, 64); i += 4) {
        if (i !== 12 && brands.includes(bytes.toString("latin1", i, i + 4))) recognized = true;
      }
    }
    if (!recognized || end === bytes.length) throw apiError(415, "Invalid HEIC original");
    if (createHash("sha256").update(bytes).digest("hex") !== original.sha256) {
      throw apiError(422, "Receipt original digest mismatch");
    }
  }
  const existing = await loadReceiptIntake(db, access.householdId, args.intakeId);
  if (existing && (existing.sha256 !== sourceSha256 || (existing.original_sha256 ?? undefined) !== original?.sha256)) {
    throw apiError(409, "intakeId is already bound to a different receipt image");
  }
  const originalMedia = original && await mediaStore.persist(original.buffer, original.sha256);
  const media = await mediaStore.persist(args.buffer, sourceSha256);
  const now = new Date().toISOString();

  return db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO receipt_sources
        (id, household_id, kind, original_name, sha256, media_storage_key, media_content_type, media_size_bytes, created_at)
       VALUES($1,$2,$9,$3,$4,$5,$6,$7,$8)
       ON CONFLICT(id) DO NOTHING`,
      [sourceId, access.householdId, args.originalName, sourceSha256, media.storageKey, args.contentType, media.sizeBytes, now, original ? "image-derivative" : "image-upload"],
    );
    if (original && originalMedia) {
      await tx.query(
        `INSERT INTO receipt_sources
           (id,household_id,kind,original_name,sha256,media_storage_key,media_content_type,media_size_bytes,created_at)
         VALUES($1,$2,'heic-original','original.heic',$3,$4,'image/heic',$5,$6)
         ON CONFLICT(id) DO NOTHING`,
        [`original:${sourceId}`, access.householdId, original.sha256, originalMedia.storageKey, originalMedia.sizeBytes, now],
      );
    }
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
    if (accepted.source_id !== sourceId || accepted.draft_id !== draftId || accepted.sha256 !== sourceSha256
      || (accepted.original_sha256 ?? undefined) !== original?.sha256) {
      throw apiError(409, "intakeId is already bound to a different receipt image");
    }
    if (accepted.media_storage_key !== media.storageKey) {
      throw apiError(409, "intakeId is already bound to different retained source media");
    }
    // Commit the source and immutable attempt together. A concurrent image
    // retry must never see an unclaimed native intake.
    if (commitNativeAttempt) return commitNativeAttempt(tx);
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
    }
    return true;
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
         JOIN receipt_sources s ON s.id=i.source_id AND s.household_id=i.household_id
        WHERE i.household_id=$1 AND i.client_intake_id=$2
        FOR UPDATE OF i`,
      [access.householdId, clientIntakeId],
    );
    const row = locked.rows[0];
    if (!row) throw apiError(404, "Receipt intake was not found");
    if (row.state === "completed") return { row, alreadyCompleted: true };
    if (Number(row.attempt_count) > 0) {
      const last = await tx.query<{ provider: string | null } & Record<string, unknown>>(
        `SELECT provider FROM receipt_extraction_attempts
          WHERE intake_id=$1 ORDER BY attempt_number DESC LIMIT 1`, [row.id],
      );
      if (last.rows[0]?.provider === "android-mlkit-latin") {
        throw apiError(409, "Native intake requires the existing manual recovery flow");
      }
    }
    const now = new Date().toISOString();
    if (row.state === "processing") {
      const startedAt = row.processing_started_at ? new Date(row.processing_started_at).getTime() : Number.NaN;
      if (Number.isFinite(startedAt) && Date.now() - startedAt < RECEIPT_EXTRACTION_STALE_AFTER_MS) {
        throw apiError(503, "Receipt intake extraction is already in progress");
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
): Promise<number | null> {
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
    if (!row || row.state !== "processing" || row.processing_owner !== processingOwner) return null;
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
): Promise<boolean> {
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
      [intakeStorageId, access.householdId],
    );
    const row = locked.rows[0];
    if (!row || row.state !== "processing" || Number(row.attempt_count) !== attemptNumber || row.processing_owner !== processingOwner) return false;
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
      return true;
    }
    await tx.query(
      `UPDATE receipt_extraction_attempts
          SET state='failed', error_text=$1, completed_at=$2
        WHERE intake_id=$3 AND attempt_number=$4 AND state='processing'`,
      [errorText(args.error), now, intakeStorageId, attemptNumber],
    );
    return true;
  });
}

async function markReceiptExtractionFailed(
  db: Database,
  access: AccessContext,
  intakeStorageId: string,
  attemptNumber: number,
  processingOwner: string,
  error: unknown,
): Promise<boolean> {
  const message = errorText(error);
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
      [intakeStorageId, access.householdId],
    );
    const row = locked.rows[0];
    if (!row || row.state !== "processing" || Number(row.attempt_count) !== attemptNumber || row.processing_owner !== processingOwner) return false;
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
    return true;
  });
}

async function completeReceiptExtraction(
  db: Database,
  access: AccessContext,
  intake: ReceiptIntakeRow,
  attemptNumber: number,
  processingOwner: string,
  extracted: ReceiptDraft,
  persistExtractedDraft: PersistExtractedDraft,
): Promise<boolean> {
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
    if (!row || row.state !== "processing" || Number(row.attempt_count) !== attemptNumber || row.processing_owner !== processingOwner) return false;

    await persistExtractedDraft(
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
    return true;
  });
}

async function reconcileSupersededReceiptExtraction(
  db: Database,
  access: AccessContext,
  intakeId: string,
  loadDraft: LoadDraft,
): Promise<ReceiptDraft> {
  const current = await requireReceiptIntake(db, access.householdId, intakeId);
  if (current.state === "completed") {
    return loadDraft(db, current.draft_id, access.householdId);
  }
  throw apiError(503, "Receipt intake extraction ownership changed; retry");
}

async function runReceiptExtraction(
  db: Database,
  mediaStore: ReceiptMediaStore,
  strategies: ReceiptExtractionStrategy[],
  access: AccessContext,
  intakeId: string,
  processingOwner: string,
  loadDraft: LoadDraft,
  persistExtractedDraft: PersistExtractedDraft,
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

  let image: Buffer;
  try {
    image = await mediaStore.read(intake.media_storage_key, intake.sha256);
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
    if (attemptNumber === null) {
      return reconcileSupersededReceiptExtraction(db, access, intakeId, loadDraft);
    }
    let extracted: ReceiptDraft;
    try {
      extracted = await strategy.extractor(image, intake.draft_id);
    } catch (error) {
      lastFailure = error;
      if (index < strategies.length - 1) {
        const finished = await finishReceiptExtractionAttempt(
          db,
          access,
          intake.id,
          attemptNumber,
          processingOwner,
          { error },
        );
        if (!finished) {
          return reconcileSupersededReceiptExtraction(db, access, intakeId, loadDraft);
        }
        continue;
      }
      const failed = await markReceiptExtractionFailed(db, access, intake.id, attemptNumber, processingOwner, error);
      if (!failed) {
        return reconcileSupersededReceiptExtraction(db, access, intakeId, loadDraft);
      }
      throw apiError(422, "Receipt extraction failed; the retained intake can be retried");
    }

    if (extracted.lines.length === 0 && index < strategies.length - 1) {
      lastFailure = new Error("Receipt extraction returned no line candidates");
      const finished = await finishReceiptExtractionAttempt(
        db,
        access,
        intake.id,
        attemptNumber,
        processingOwner,
        { result: extracted },
      );
      if (!finished) {
        return reconcileSupersededReceiptExtraction(db, access, intakeId, loadDraft);
      }
      continue;
    }

    if (extracted.lines.length === 0) {
      const error = new Error("Receipt extraction returned no line candidates");
      const failed = await markReceiptExtractionFailed(db, access, intake.id, attemptNumber, processingOwner, error);
      if (!failed) {
        return reconcileSupersededReceiptExtraction(db, access, intakeId, loadDraft);
      }
      throw apiError(422, "Receipt extraction failed; the retained intake can be retried");
    }

    try {
      const completed = await completeReceiptExtraction(
        db,
        access,
        intake,
        attemptNumber,
        processingOwner,
        extracted,
        persistExtractedDraft,
      );
      if (!completed) {
        return reconcileSupersededReceiptExtraction(db, access, intakeId, loadDraft);
      }
    } catch (error) {
      const failed = await markReceiptExtractionFailed(db, access, intake.id, attemptNumber, processingOwner, error);
      if (!failed) {
        return reconcileSupersededReceiptExtraction(db, access, intakeId, loadDraft);
      }
      throw error;
    }
    return loadDraft(db, intake.draft_id, access.householdId);
  }
  throw lastFailure;
}


export function createReceiptExtractionService({
  db,
  mediaStore,
  strategies,
  processingOwner,
  loadDraft,
  persistExtractedDraft,
}: ReceiptExtractionServiceDependencies): ReceiptIntakeService {
  const activeReceiptExtractions = new Map<string, Promise<ReceiptDraft>>();

  async function acceptImageIntake(access: AccessContext, input: ReceiptImageIntakeInput): Promise<void> {
    await acceptReceiptImageIntake(db, mediaStore, access, input);
  }

  async function acceptNativeObservations(access: AccessContext, input: ReceiptNativeIntakeInput): Promise<ReceiptDraft> {
    const submission = input.submission;
    const sourceSha256 = createHash("sha256").update(input.buffer).digest("hex");
    if (input.intakeId !== submission.intakeId || sourceSha256 !== submission.imageSha256
      || input.buffer.length !== submission.imageSizeBytes) {
      throw apiError(422, "Native receipt source digest or size does not match the retained image");
    }
    // JSON.stringify of the validated schema's field order is the canonical
    // UTF-8 byte stream. Transport retries, filenames and local URIs are absent.
    const normalizedBytes = canonicalNormalizedReceiptOcrJson(submission.normalized);
    const observationSha256 = createHash("sha256").update(normalizedBytes, "utf8").digest("hex");
    if (submission.observationSha256 !== observationSha256) {
      throw apiError(422, "Native receipt observation digest does not match its contents");
    }
    const fingerprint = createHash("sha256").update(JSON.stringify(submission), "utf8").digest("hex");

    const draftId = householdScopedId("draft", access.householdId, input.intakeId);
    let interpreted: ReceiptDraft | undefined;
    const requiresColumn = (submission.version >= 6 && submission.lines.some(isPieceContinuation))
      || (submission.version >= 7 && submission.lines.some(isKilogramCalculation))
      || (submission.version >= 8 && requiresTotalLayout(submission.lines, submission.version))
      || (submission.version >= 9 && requiresTaggedEuroColumn(submission.lines));
    if (!submission.issues.length && !requiresColumn) {
      try {
        interpreted = buildReceiptDraftFromOcrResult(submission.normalized, draftId, submission.purchasedAt);
      } catch {
        // Fall through to guarded reconstruction or retained manual recovery.
      }
    }
    if (!interpreted && (submission.version !== 1 && submission.version !== 2)) {
      try {
        const column = reconstructAndroidPriceColumn({ ...submission, coordinateSystem: "mlkit-image-pixels" }, submission.version);
        if (column?.reviewable && submission.issues.every((issue) =>
          issue.reason !== "missing-bounds" || issue.lineId === column.footerReferenceId)) {
          const candidate = buildAndroidColumnReview(column.result, column.priceColumn, draftId, submission.purchasedAt,
            "storeName" in column && typeof column.storeName === "string" ? column.storeName : undefined);
          if (column.tiltedTotal !== undefined && candidate.printedTotal?.minor !== column.tiltedTotal) {
            throw new Error("Projected total differs from the card payment");
          }
          interpreted = candidate;
          if (submission.version >= 4) {
            const lines = interpreted.lines;
            const suspects = lines.filter((line) => isSuspectedReceiptDeposit(line, lines));
            if (suspects.length === 1) {
              // No product, alias, quantity or stock effect until explicit classification.
              const suspect = suspects[0]!;
              interpreted.parser.version = ANDROID_ROLE_REVIEW_VERSION;
              interpreted.lines = lines.map((line) => line !== suspect ? line : {
                id: line.id, sequence: line.sequence, rawText: line.rawText, role: "other",
                paidAmount: line.paidAmount, sourceRegion: line.sourceRegion, confidence: 0,
              });
            }
          }
          if (column.tiltedTotal !== undefined) interpreted.parser.version = ANDROID_TILTED_REVIEW_VERSION;
        }
      } catch {
        // Inconsistent columns, quantities or totals require manual recovery.
      }
    }
    if (interpreted) {
      // Client confidence alone never authorizes stock.
      interpreted.lines = interpreted.lines.map((line) => ({
        ...line, confidence: Math.min(line.confidence ?? 0, 0.2),
      }));
      const lines = interpreted.lines;
      if (!lines.length || lines.some((line) => isSuspectedReceiptDeposit(line, lines))) interpreted = undefined;
    }

    const accepted = await acceptReceiptImageIntake(db, mediaStore, access, input, async (tx) => {
      const locked = await tx.query<ReceiptIntakeRow>(
        `SELECT i.id, i.client_intake_id, i.source_id, i.draft_id, i.state, i.attempt_count,
                i.last_error, i.processing_owner, i.processing_started_at, i.created_at,
                i.updated_at, i.completed_at, s.original_name, s.sha256,
                s.media_storage_key, s.media_content_type, s.media_size_bytes
           FROM receipt_intakes i
           JOIN receipt_sources s ON s.id=i.source_id AND s.household_id=i.household_id
          WHERE i.household_id=$1 AND i.client_intake_id=$2
          FOR UPDATE OF i`,
        [access.householdId, input.intakeId],
      );
      const row = locked.rows[0];
      if (!row || row.sha256 !== sourceSha256) throw apiError(409, "Receipt intake source identity changed");
      const attempts = await tx.query<{
        provider: string | null;
        provider_model: string | null;
        state: string;
      } & Record<string, unknown>>(
        `SELECT provider, provider_model, state FROM receipt_extraction_attempts
          WHERE household_id=$1 AND intake_id=$2 ORDER BY attempt_number DESC LIMIT 1`,
        [access.householdId, row.id],
      );
      const prior = attempts.rows[0];
      if (prior) {
        if (Number(row.attempt_count) === 1 && prior.provider === "android-mlkit-latin"
          && prior.provider_model === fingerprint) {
          if (prior.state === "completed" && row.state === "completed") return true;
          if (prior.state === "failed") throw apiError(422, "Native receipt needs manual recovery");
        }
        throw apiError(409, "Receipt intake already has a different recognition attempt");
      }
      if (row.state !== "pending" || Number(row.attempt_count) !== 0) {
        throw apiError(409, "Receipt intake is already being reviewed or processed");
      }
      const now = new Date().toISOString();
      const successful = interpreted !== undefined;
      if (interpreted) {
        await persistExtractedDraft(tx, access, input.intakeId, row.source_id, row.sha256, interpreted);
      }
      await tx.query(
        `INSERT INTO receipt_extraction_attempts
          (id, household_id, intake_id, attempt_number, triggered_by_member_id,
           state, provider, provider_model, parser_version, result_json, integrity_checks_json,
           error_text, started_at, completed_at)
         VALUES($1,$2,$3,1,$4,$5,'android-mlkit-latin',$6,$7,$8::jsonb,$9::jsonb,$10,$11,$11)`,
        [
          `${row.id}:attempt:1`, access.householdId, row.id, access.memberId,
          successful ? "completed" : "failed", fingerprint,
          interpreted?.parser.version ?? null,
          JSON.stringify({ kind: `android-receipt-observations-v${submission.version}`, submission }),
          interpreted ? JSON.stringify(evaluateReceiptIntegrity(interpreted)) : null,
          successful ? null : "Native OCR requires manual recovery", now,
        ],
      );
      await tx.query(
        `UPDATE receipt_intakes
            SET state=$1, attempt_count=1, last_error=$2,
                updated_at=$3, completed_at=$4
          WHERE id=$5 AND household_id=$6`,
        [successful ? "completed" : "failed", successful ? null : "Native OCR requires manual recovery",
          now, successful ? now : null, row.id, access.householdId],
      );
      return successful;
    });
    if (!accepted) throw apiError(422, "Native receipt needs manual recovery");
    return loadDraft(db, draftId, access.householdId);
  }

  async function readIntake(householdId: string, intakeId: string) {
    return readReceiptIntakeStatus(db, householdId, intakeId);
  }

  async function ensureIntake(householdId: string, intakeId: string): Promise<void> {
    await requireReceiptIntake(db, householdId, intakeId);
  }

  function extractAcceptedReceipt(access: AccessContext, intakeId: string): Promise<ReceiptDraft> {
    const key = `${access.householdId}\0${intakeId}`;
    const active = activeReceiptExtractions.get(key);
    if (active) return active;

    const running = runReceiptExtraction(
      db,
      mediaStore,
      strategies,
      access,
      intakeId,
      typeof processingOwner === "function" ? processingOwner() : processingOwner,
      loadDraft,
      persistExtractedDraft,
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
  }

  return {
    acceptImageIntake,
    acceptNativeObservations,
    readIntake,
    ensureIntake,
    extractAcceptedReceipt,
  };
}
