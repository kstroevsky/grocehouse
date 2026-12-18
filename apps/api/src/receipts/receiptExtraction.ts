import { createHash } from "node:crypto";
import { evaluateReceiptIntegrity, type ReceiptDraft } from "@groceries/domain";
import type { AccessContext } from "../household/accessContext.js";
import { householdScopedId } from "../household/accessContext.js";
import type { Database, DatabaseSession } from "../db/client.js";
import type { ReceiptMediaStore } from "./receiptMediaStore.js";

export const RECEIPT_EXTRACTION_MAX_INFERENCE_TIMEOUT_MS = 300_000;
export const RECEIPT_EXTRACTION_STALE_AFTER_MS = RECEIPT_EXTRACTION_MAX_INFERENCE_TIMEOUT_MS + 60_000;

interface ReceiptIntakeRow extends Record<string, unknown> {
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
  intakeId: string;
  originalName: string;
  contentType: string;
  buffer: Buffer;
}

export interface ReceiptIntakeStatus {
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
  processingOwner: string;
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
            s.media_storage_key, s.media_content_type, s.media_size_bytes
       FROM receipt_intakes i
       JOIN receipt_sources s ON s.id=i.source_id AND s.household_id=i.household_id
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
  args: { intakeId: string; originalName: string; contentType: string; buffer: Buffer },
): Promise<ReceiptIntakeRow> {
  const sourceId = householdScopedId("source", access.householdId, args.intakeId);
  const draftId = householdScopedId("draft", access.householdId, args.intakeId);
  const intakeStorageId = householdScopedId("intake", access.householdId, args.intakeId);
  const sourceSha256 = createHash("sha256").update(args.buffer).digest("hex");
  const existing = await loadReceiptIntake(db, access.householdId, args.intakeId);
  if (existing && existing.sha256 !== sourceSha256) {
    throw apiError(409, "intakeId is already bound to a different receipt image");
  }
  const media = await mediaStore.persist(args.buffer, sourceSha256);
  const now = new Date().toISOString();

  return db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO receipt_sources
        (id, household_id, kind, original_name, sha256, media_storage_key, media_content_type, media_size_bytes, created_at)
       VALUES($1,$2,'image-upload',$3,$4,$5,$6,$7,$8)
       ON CONFLICT(id) DO NOTHING`,
      [sourceId, access.householdId, args.originalName, sourceSha256, media.storageKey, args.contentType, media.sizeBytes, now],
    );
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
    if (accepted.source_id !== sourceId || accepted.draft_id !== draftId || accepted.sha256 !== sourceSha256) {
      throw apiError(409, "intakeId is already bound to a different receipt image");
    }
    if (accepted.media_storage_key !== media.storageKey) {
      throw apiError(409, "intakeId is already bound to different retained source media");
    }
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
      return requireReceiptIntake(tx, access.householdId, args.intakeId);
    }
    return accepted;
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
      processingOwner,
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
    readIntake,
    ensureIntake,
    extractAcceptedReceipt,
  };
}
