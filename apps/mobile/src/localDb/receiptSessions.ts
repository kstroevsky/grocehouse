import type { SQLiteDatabase } from "expo-sqlite";
import { androidReceiptObservationSubmissionSchema, nativeReceiptCommandSchema, receiptOriginalDigest } from "@groceries/contracts";
import type { AccessContext } from "../household/accessContext";
import { activeReceiptSessionKey } from "./keys";
import { enqueueOperation, outboxOperation } from "./outboxStore";
import { manualReceiptDraftPayload, manualReceiptRecoveryPayload, serializeOutboxPayload, type ManualReceiptEvidence } from "../offline/outbox";
import { MANUAL_RECEIPT_SOURCE_URI, MANUAL_RECEIPT_SOURCE_NAME, isManualReceiptSource, manualReceiptOperationId, manualReceiptRecoveryOperationId } from "./receiptSessionSource";

export type ReceiptSessionStatus = "selected" | "review" | "confirmed";

export interface ReceiptSessionRow {
  id: string;
  source_uri: string;
  source_name: string;
  fixture_id: "edeka" | "kaufland" | null;
  server_draft_id: string | null;
  status: ReceiptSessionStatus;
  confirm_operation_id: string | null;
  updated_at: string;
  pending_manual_recovery?: number;
}

function localId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export async function createReceiptSession(
  db: SQLiteDatabase,
  access: AccessContext,
  source: { uri: string; name: string },
): Promise<ReceiptSessionRow> {
  const id = localId("intake");
  const now = new Date().toISOString();
  await db.withExclusiveTransactionAsync(async (transaction) => {
    const active = await activeReceiptSession(transaction, access);
    if (active && (isManualReceiptSource(active.source_uri) || active.pending_manual_recovery)) {
      throw new Error("Finish the active manual purchase or receipt recovery before selecting a receipt image.");
    }
    await transaction.runAsync(
      `INSERT INTO receipt_sessions(household_id,member_id,id,source_uri,source_name,status,updated_at)
       VALUES(?,?,?,?,?,'selected',?)`,
      access.householdId,
      access.memberId,
      id,
      source.uri,
      source.name,
      now,
    );
    await transaction.runAsync(
      `INSERT OR REPLACE INTO local_meta(key,value) VALUES(?,?)`,
      activeReceiptSessionKey(access),
      id,
    );
  });
  return {
    id,
    source_uri: source.uri,
    source_name: source.name,
    fixture_id: null,
    server_draft_id: null,
    status: "selected",
    confirm_operation_id: null,
    updated_at: now,
  };
}

export async function createManualReceiptSession(
  db: SQLiteDatabase,
  access: AccessContext,
  evidence: ManualReceiptEvidence,
): Promise<ReceiptSessionRow> {
  const id = localId("intake");
  const now = new Date().toISOString();
  const operationId = manualReceiptOperationId(id);
  const payload = manualReceiptDraftPayload({ sessionId: id, evidence }, operationId);
  await db.withExclusiveTransactionAsync(async (transaction) => {
    if (await activeReceiptSession(transaction, access)) {
      throw new Error("Finish the active receipt before starting a manual purchase.");
    }
    const unresolvedIntake = await transaction.getFirstAsync<{ operation_id: string }>(
      `SELECT operation_id FROM outbox_items WHERE household_id=? AND member_id=?
        AND kind IN ('receipt_native_create','receipt_draft_create','receipt_manual_draft_create','receipt_manual_intake_recover') LIMIT 1`,
      access.householdId, access.memberId,
    );
    if (unresolvedIntake) throw new Error("Resolve the queued receipt before starting a manual purchase.");
    await transaction.runAsync(
      `INSERT INTO receipt_sessions(household_id,member_id,id,source_uri,source_name,status,updated_at)
       VALUES(?,?,?,?,?,'selected',?)`,
      access.householdId, access.memberId, id, MANUAL_RECEIPT_SOURCE_URI, MANUAL_RECEIPT_SOURCE_NAME, now,
    );
    await enqueueOperation(transaction, access, { operationId, kind: "receipt_manual_draft_create", payload, eventAt: now });
    await transaction.runAsync(
      `INSERT OR REPLACE INTO local_meta(key,value) VALUES(?,?)`, activeReceiptSessionKey(access), id,
    );
  });
  return {
    id, source_uri: MANUAL_RECEIPT_SOURCE_URI, source_name: MANUAL_RECEIPT_SOURCE_NAME,
    fixture_id: null, server_draft_id: null, status: "selected", confirm_operation_id: null, updated_at: now,
  };
}

export async function queueManualReceiptRecovery(
  db: SQLiteDatabase,
  access: AccessContext,
  sessionId: string,
  evidence: ManualReceiptEvidence,
  expectedSource: { uri: string; name: string },
): Promise<ReceiptSessionRow> {
  const operationId = manualReceiptRecoveryOperationId(sessionId);
  await db.withExclusiveTransactionAsync(async (transaction) => {
    const session = await activeReceiptSession(transaction, access);
    if (!session || session.id !== sessionId || session.status !== "selected" || session.server_draft_id || isManualReceiptSource(session.source_uri)) {
      throw new Error("The selected receipt is no longer available for manual recovery.");
    }
    if (session.source_uri !== expectedSource.uri || session.source_name !== expectedSource.name) {
      throw new Error("The selected receipt changed during manual recovery.");
    }
    const payload = manualReceiptRecoveryPayload({ sessionId, uri: session.source_uri, originalName: session.source_name, evidence }, operationId);
    const existing = await outboxOperation(transaction, access, operationId);
    if (existing) {
      const saved = manualReceiptRecoveryPayload(JSON.parse(existing.payload_json), operationId);
      const serialized = serializeOutboxPayload({ ...payload, nativeSubmission: saved.nativeSubmission });
      if (existing.kind !== "receipt_manual_intake_recover" || existing.payload_json !== serialized.payloadJson || existing.payload_hash !== serialized.payloadHash) {
        throw new Error("The queued manual recovery already has different purchase evidence.");
      }
      return;
    }
    const imageId = `receipt-draft:${sessionId}`;
    const image = await outboxOperation(transaction, access, imageId);
    if (!image || (image.kind !== "receipt_draft_create" && image.kind !== "receipt_native_create") || image.state === "sending") {
      throw new Error("Receipt analysis must finish before manual recovery can be queued.");
    }
    let originalPayload: unknown;
    try {
      originalPayload = JSON.parse(image.payload_json) as unknown;
    } catch {
      throw new Error("The selected receipt image differs from the original analysis source. Retry the original analysis before manual recovery.");
    }
    if (!originalPayload || typeof originalPayload !== "object" || Array.isArray(originalPayload)) {
      throw new Error("The selected receipt image differs from the original analysis source. Retry the original analysis before manual recovery.");
    }
    const originalRecord = originalPayload as Record<string, unknown>;
    const hasNativeSubmission = Object.prototype.hasOwnProperty.call(originalRecord, "nativeSubmission");
    const nativeSubmission = hasNativeSubmission
      ? androidReceiptObservationSubmissionSchema.safeParse(originalRecord.nativeSubmission)
      : null;
    const imageFields = { ...originalRecord };
    delete imageFields.nativeSubmission;
    const original = serializeOutboxPayload(imageFields);
    const expectedOriginal = serializeOutboxPayload({ sessionId, uri: session.source_uri, originalName: session.source_name });
    if (hasNativeSubmission !== (image.kind === "receipt_native_create")
      || original.payloadJson !== expectedOriginal.payloadJson
      || original.payloadHash !== expectedOriginal.payloadHash
      || (hasNativeSubmission && (!nativeSubmission?.success || nativeSubmission.data.intakeId !== sessionId))) {
      throw new Error("The selected receipt image differs from the original analysis source. Retry the original analysis before manual recovery.");
    }
    const serialized = serializeOutboxPayload(nativeSubmission?.success
      ? { ...payload, nativeSubmission: nativeSubmission.data } : payload);
    // Replace the command in place so later queued work cannot overtake the recovery.
    const updated = await transaction.runAsync(
      `UPDATE outbox_items SET operation_id=?, kind='receipt_manual_intake_recover', payload_json=?, payload_hash=?,
        event_at=?, state='pending', attempts=0, last_error=NULL, next_retry_at=NULL
        WHERE household_id=? AND member_id=? AND operation_id=? AND kind IN ('receipt_draft_create','receipt_native_create') AND state IN ('pending','failed')`,
      operationId, serialized.payloadJson, serialized.payloadHash, new Date().toISOString(), access.householdId, access.memberId, imageId,
    );
    if (updated.changes !== 1) throw new Error("Receipt analysis changed during manual recovery.");
  });
  const session = await receiptSession(db, access, sessionId);
  if (!session) throw new Error("The recovered receipt session could not be loaded.");
  return session;
}

export async function replaceReceiptSessionSource(
  db: SQLiteDatabase,
  access: AccessContext,
  sessionId: string,
  source: { uri: string; name: string; digest?: { sha256: string; sizeBytes: number; contentType: string } },
): Promise<ReceiptSessionRow> {
  let restored: ReceiptSessionRow | null = null;
  await db.withExclusiveTransactionAsync(async tx => {
    const current = await receiptSession(tx, access, sessionId);
    if (!current || current.status === "confirmed") throw new Error("Receipt session unavailable for source recovery.");
    if (isManualReceiptSource(current.source_uri)) throw new Error("Manual purchase sessions have no receipt image.");
    if (current.pending_manual_recovery) throw new Error("Finish the queued manual recovery before replacing its source.");
    const operationId = `receipt-draft:${sessionId}`;
    const queued = await outboxOperation(tx, access, operationId);
    if (queued?.state === "sending") throw new Error("Receipt analysis is already being sent.");
    let name = source.name;
    if (source.digest && queued?.kind !== "receipt_native_create") {
      throw new Error("Receipt analysis changed during source recovery.");
    }
    if (queued?.kind === "receipt_native_create") {
      // The OCR envelope and original filename are immutable. Only the private path can move.
      const saved = nativeReceiptCommandSchema.parse(JSON.parse(queued.payload_json));
      const submission = saved.nativeSubmission;
      const previous = serializeOutboxPayload(saved);
      if (saved.sessionId !== sessionId || saved.uri !== current.source_uri || saved.originalName !== current.source_name
        || previous.payloadJson !== queued.payload_json || previous.payloadHash !== queued.payload_hash
        || receiptOriginalDigest(saved.uri) !== receiptOriginalDigest(source.uri)
        || source.digest?.sha256 !== submission.imageSha256 || source.digest.sizeBytes !== submission.imageSizeBytes
        || source.digest.contentType !== submission.imageContentType) {
        throw new Error("The replacement must match the saved receipt image and any retained HEIC original.");
      }
      name = saved.originalName;
      const updated = serializeOutboxPayload({ ...saved, uri: source.uri });
      const rebound = await tx.runAsync(
        `UPDATE outbox_items SET payload_json=?, payload_hash=?, state='pending', last_error=NULL, next_retry_at=NULL
          WHERE household_id=? AND member_id=? AND operation_id=? AND state IN ('pending','failed')`,
        updated.payloadJson, updated.payloadHash, access.householdId, access.memberId, operationId,
      );
      if (rebound.changes !== 1) throw new Error("Receipt analysis changed during source recovery.");
    }
    const updated = await tx.runAsync(
      `UPDATE receipt_sessions SET source_uri=?, source_name=?, updated_at=?
        WHERE household_id=? AND member_id=? AND id=? AND status IN ('selected','review')`,
      source.uri, name, new Date().toISOString(), access.householdId, access.memberId, sessionId,
    );
    if (updated.changes !== 1) throw new Error("Receipt session unavailable for source recovery.");
    restored = await receiptSession(tx, access, sessionId);
    if (!restored) throw new Error("Restored receipt session could not be reloaded.");
  });
  return restored!;
}

export async function markReceiptForReview(
  db: SQLiteDatabase,
  access: AccessContext,
  args: { sessionId: string; fixtureId?: "edeka" | "kaufland" | null; serverDraftId: string },
): Promise<void> {
  const operationId = `confirm:${args.serverDraftId}`;
  await db.withExclusiveTransactionAsync(async (transaction) => {
    const current = await receiptSession(transaction, access, args.sessionId);
    if (!current) throw new Error(`Receipt session ${args.sessionId} is unavailable`);
    if (current.server_draft_id && current.server_draft_id !== args.serverDraftId) {
      throw new Error(`Receipt session ${args.sessionId} is already bound to another server draft`);
    }
    if (current.status !== "selected") return;
    await transaction.runAsync(
      `UPDATE receipt_sessions
          SET fixture_id=?, server_draft_id=?, status='review', confirm_operation_id=?, updated_at=?
        WHERE household_id=? AND member_id=? AND id=? AND status='selected'`,
      args.fixtureId ?? null,
      args.serverDraftId,
      operationId,
      new Date().toISOString(),
      access.householdId,
      access.memberId,
      args.sessionId,
    );
  });
}

export async function reconcileReceiptDraftSession(
  db: SQLiteDatabase,
  access: AccessContext,
  args: {
    sessionId: string;
    operationId: string;
    serverDraftId: string;
    confirmed?: boolean;
    expected: { source_uri: string; source_name: string; payload_json: string; payload_hash: string };
  },
): Promise<ReceiptSessionRow> {
  let reconciled: ReceiptSessionRow | null = null;
  await db.withExclusiveTransactionAsync(async (transaction) => {
    const current = await activeReceiptSession(transaction, access);
    if (!current || current.id !== args.sessionId || current.status !== "selected") {
      throw new Error(`Receipt session ${args.sessionId} is not available for intake reconciliation`);
    }
    if (current.source_uri !== args.expected.source_uri || current.source_name !== args.expected.source_name) {
      throw new Error(`Receipt session ${args.sessionId} source changed during intake reconciliation`);
    }
    if (current.server_draft_id && current.server_draft_id !== args.serverDraftId) {
      throw new Error(`Receipt session ${args.sessionId} is already bound to another server draft`);
    }

    const cleared = await transaction.runAsync(
      `DELETE FROM outbox_items
        WHERE household_id=? AND member_id=? AND operation_id=?
          AND kind IN ('receipt_draft_create','receipt_native_create') AND state IN ('pending','failed')
          AND payload_json=? AND payload_hash=?`,
      access.householdId,
      access.memberId,
      args.operationId,
      args.expected.payload_json,
      args.expected.payload_hash,
    );
    if (cleared.changes !== 1) {
      throw new Error(`Receipt draft operation ${args.operationId} changed during intake reconciliation`);
    }

    const updated = await transaction.runAsync(
      `UPDATE receipt_sessions
          SET server_draft_id=?, status=?, confirm_operation_id=?, updated_at=?
        WHERE household_id=? AND member_id=? AND id=? AND status='selected'`,
      args.serverDraftId,
      args.confirmed ? "confirmed" : "review",
      `confirm:${args.serverDraftId}`,
      new Date().toISOString(),
      access.householdId,
      access.memberId,
      args.sessionId,
    );
    if (updated.changes !== 1) {
      throw new Error(`Receipt session ${args.sessionId} changed during intake reconciliation`);
    }
    if (args.confirmed) {
      await transaction.runAsync(
        `DELETE FROM local_meta WHERE key=? AND value=?`,
        activeReceiptSessionKey(access), args.sessionId,
      );
    }
    reconciled = await transaction.getFirstAsync<ReceiptSessionRow>(
      `SELECT * FROM receipt_sessions WHERE household_id=? AND member_id=? AND id=?`,
      access.householdId,
      access.memberId,
      args.sessionId,
    ) ?? null;
  });
  if (!reconciled) throw new Error(`Receipt session ${args.sessionId} could not be reloaded`);
  return reconciled;
}

export async function activeReceiptSession(
  db: SQLiteDatabase,
  access: AccessContext,
): Promise<ReceiptSessionRow | null> {
  return db.getFirstAsync<ReceiptSessionRow>(
    `SELECT s.*, EXISTS (SELECT 1 FROM outbox_items o WHERE o.household_id=s.household_id
        AND o.member_id=s.member_id AND o.operation_id='receipt-manual-recovery:' || s.id) AS pending_manual_recovery
       FROM receipt_sessions s
       JOIN local_meta m ON m.key=? AND m.value=s.id
      WHERE s.household_id=? AND s.member_id=?
        AND s.status IN ('selected','review')`,
    activeReceiptSessionKey(access),
    access.householdId,
    access.memberId,
  );
}

export async function receiptSession(
  db: SQLiteDatabase,
  access: AccessContext,
  id: string,
): Promise<ReceiptSessionRow | null> {
  return db.getFirstAsync<ReceiptSessionRow>(
    `SELECT s.*, EXISTS (SELECT 1 FROM outbox_items o WHERE o.household_id=s.household_id
        AND o.member_id=s.member_id AND o.operation_id='receipt-manual-recovery:' || s.id) AS pending_manual_recovery
      FROM receipt_sessions s WHERE s.household_id=? AND s.member_id=? AND s.id=?`,
    access.householdId,
    access.memberId,
    id,
  );
}

export async function receiptSourceOwned(
  db: SQLiteDatabase,
  access: AccessContext,
  sourceUri: string,
): Promise<boolean> {
  const owner = await db.getFirstAsync<{ owned: number }>(
    `SELECT 1 AS owned
       FROM receipt_sessions
      WHERE household_id=? AND member_id=? AND source_uri=? AND status IN ('selected','review')
      LIMIT 1`,
    access.householdId,
    access.memberId,
    sourceUri,
  );
  return owner?.owned === 1;
}

export async function renewReceiptConfirmationOperation(
  db: SQLiteDatabase,
  access: AccessContext,
  sessionId: string,
  expectedOperationId: string,
): Promise<string> {
  let confirmedOperationId = "";
  await db.withExclusiveTransactionAsync(async (transaction) => {
    const session = await transaction.getFirstAsync<Pick<ReceiptSessionRow, "status" | "confirm_operation_id">>(
      `SELECT status, confirm_operation_id
         FROM receipt_sessions
        WHERE household_id=? AND member_id=? AND id=?`,
      access.householdId,
      access.memberId,
      sessionId,
    );
    if (!session || session.status !== "review" || !session.confirm_operation_id) {
      throw new Error(`Receipt session ${sessionId} is not available for confirmation`);
    }
    if (session.confirm_operation_id !== expectedOperationId) {
      confirmedOperationId = session.confirm_operation_id;
      return;
    }

    const nextOperationId = localId("confirm");
    const updated = await transaction.runAsync(
      `UPDATE receipt_sessions
          SET confirm_operation_id=?, updated_at=?
        WHERE household_id=? AND member_id=? AND id=? AND status='review' AND confirm_operation_id=?`,
      nextOperationId,
      new Date().toISOString(),
      access.householdId,
      access.memberId,
      sessionId,
      expectedOperationId,
    );
    if (updated.changes !== 1) {
      throw new Error(`Receipt session ${sessionId} changed while renewing confirmation`);
    }
    confirmedOperationId = nextOperationId;
  });
  return confirmedOperationId;
}

export async function completeReceiptSession(
  db: SQLiteDatabase,
  access: AccessContext,
  sessionId: string,
): Promise<string | null> {
  let sourceUri: string | null = null;
  await db.withExclusiveTransactionAsync(async (transaction) => {
    const session = await transaction.getFirstAsync<Pick<ReceiptSessionRow, "source_uri" | "server_draft_id">>(
      `SELECT source_uri,server_draft_id FROM receipt_sessions WHERE household_id=? AND member_id=? AND id=?`,
      access.householdId,
      access.memberId,
      sessionId,
    );
    sourceUri = session?.source_uri ?? null;
    await transaction.runAsync(
      `UPDATE receipt_sessions
          SET status='confirmed', updated_at=?
        WHERE household_id=? AND member_id=? AND id=?`,
      new Date().toISOString(),
      access.householdId,
      access.memberId,
      sessionId,
    );
    await transaction.runAsync(
      `DELETE FROM local_meta WHERE key=? AND value=?`,
      activeReceiptSessionKey(access),
      sessionId,
    );
    if (session?.server_draft_id) {
      await transaction.runAsync(
        `DELETE FROM receipt_review_cache WHERE household_id=? AND member_id=? AND draft_id=?`,
        access.householdId,
        access.memberId,
        session.server_draft_id,
      );
    }
  });
  return sourceUri;
}

export async function recoverFailedReceiptConfirmation(
  db: SQLiteDatabase,
  access: AccessContext,
  sessionId: string,
): Promise<string> {
  const session = await receiptSession(db, access, sessionId);
  if (!session || session.status !== "review" || !session.confirm_operation_id) {
    throw new Error(`Receipt session ${sessionId} is not available for recovery`);
  }

  const previousOperationId = session.confirm_operation_id;
  const nextOperationId = localId("confirm");
  await db.withExclusiveTransactionAsync(async (transaction) => {
    const removed = await transaction.runAsync(
      `DELETE FROM outbox_items
        WHERE household_id=? AND member_id=? AND operation_id=? AND state='failed'`,
      access.householdId,
      access.memberId,
      previousOperationId,
    );
    if (removed.changes !== 1) {
      throw new Error(`Confirmation operation ${previousOperationId} no longer requires recovery`);
    }

    const updated = await transaction.runAsync(
      `UPDATE receipt_sessions
          SET confirm_operation_id=?, updated_at=?
        WHERE household_id=? AND member_id=? AND id=? AND status='review' AND confirm_operation_id=?`,
      nextOperationId,
      new Date().toISOString(),
      access.householdId,
      access.memberId,
      sessionId,
      previousOperationId,
    );
    if (updated.changes !== 1) {
      throw new Error(`Receipt session ${sessionId} changed while recovering confirmation`);
    }
  });
  return nextOperationId;
}
