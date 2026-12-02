import type { SQLiteDatabase } from "expo-sqlite";
import type { AccessContext } from "../household/accessContext";
import { activeReceiptSessionKey } from "./keys";
import { enqueueOperation } from "./outboxStore";
import { manualReceiptDraftPayload, type ManualReceiptEvidence } from "../offline/outbox";
import { MANUAL_RECEIPT_SOURCE_URI, MANUAL_RECEIPT_SOURCE_NAME, isManualReceiptSource, manualReceiptOperationId } from "./receiptSessionSource";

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
    if (active && isManualReceiptSource(active.source_uri)) {
      throw new Error("Finish the active manual purchase before selecting a receipt image.");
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
        AND kind IN ('receipt_draft_create','receipt_manual_draft_create') LIMIT 1`,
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

export async function replaceReceiptSessionSource(
  db: SQLiteDatabase,
  access: AccessContext,
  sessionId: string,
  source: { uri: string; name: string },
): Promise<ReceiptSessionRow> {
  const current = await receiptSession(db, access, sessionId);
  if (current && isManualReceiptSource(current.source_uri)) throw new Error("Manual purchase sessions have no receipt image.");
  const updatedAt = new Date().toISOString();
  const updated = await db.runAsync(
    `UPDATE receipt_sessions
        SET source_uri=?, source_name=?, updated_at=?
      WHERE household_id=? AND member_id=? AND id=? AND status IN ('selected','review')`,
    source.uri,
    source.name,
    updatedAt,
    access.householdId,
    access.memberId,
    sessionId,
  );
  if (updated.changes !== 1) {
    throw new Error(`Receipt session ${sessionId} is not available for source recovery`);
  }
  const session = await receiptSession(db, access, sessionId);
  if (!session) throw new Error(`Receipt session ${sessionId} could not be reloaded`);
  return session;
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
  args: { sessionId: string; operationId: string; serverDraftId: string },
): Promise<ReceiptSessionRow> {
  let reconciled: ReceiptSessionRow | null = null;
  await db.withExclusiveTransactionAsync(async (transaction) => {
    const current = await transaction.getFirstAsync<Pick<ReceiptSessionRow, "status" | "server_draft_id">>(
      `SELECT status, server_draft_id
         FROM receipt_sessions
        WHERE household_id=? AND member_id=? AND id=?`,
      access.householdId,
      access.memberId,
      args.sessionId,
    );
    if (!current || current.status !== "selected") {
      throw new Error(`Receipt session ${args.sessionId} is not available for intake reconciliation`);
    }
    if (current.server_draft_id && current.server_draft_id !== args.serverDraftId) {
      throw new Error(`Receipt session ${args.sessionId} is already bound to another server draft`);
    }

    const cleared = await transaction.runAsync(
      `DELETE FROM outbox_items
        WHERE household_id=? AND member_id=? AND operation_id=?
          AND kind='receipt_draft_create' AND state IN ('pending','failed')`,
      access.householdId,
      access.memberId,
      args.operationId,
    );
    if (cleared.changes !== 1) {
      throw new Error(`Receipt draft operation ${args.operationId} changed during intake reconciliation`);
    }

    const updated = await transaction.runAsync(
      `UPDATE receipt_sessions
          SET server_draft_id=?, status='review', confirm_operation_id=?, updated_at=?
        WHERE household_id=? AND member_id=? AND id=? AND status='selected'`,
      args.serverDraftId,
      `confirm:${args.serverDraftId}`,
      new Date().toISOString(),
      access.householdId,
      access.memberId,
      args.sessionId,
    );
    if (updated.changes !== 1) {
      throw new Error(`Receipt session ${args.sessionId} changed during intake reconciliation`);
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
    `SELECT s.*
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
    `SELECT * FROM receipt_sessions WHERE household_id=? AND member_id=? AND id=?`,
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
    const session = await transaction.getFirstAsync<Pick<ReceiptSessionRow, "source_uri">>(
      `SELECT source_uri FROM receipt_sessions WHERE household_id=? AND member_id=? AND id=?`,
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
