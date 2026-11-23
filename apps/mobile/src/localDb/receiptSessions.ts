import type { SQLiteDatabase } from "expo-sqlite";
import type { AccessContext } from "../household/accessContext";
import { activeReceiptSessionKey } from "./keys";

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

export async function markReceiptForReview(
  db: SQLiteDatabase,
  access: AccessContext,
  args: { sessionId: string; fixtureId?: "edeka" | "kaufland" | null; serverDraftId: string },
): Promise<void> {
  const operationId = `confirm:${args.serverDraftId}`;
  await db.runAsync(
    `UPDATE receipt_sessions
        SET fixture_id=?, server_draft_id=?, status='review', confirm_operation_id=?, updated_at=?
      WHERE household_id=? AND member_id=? AND id=?`,
    args.fixtureId ?? null,
    args.serverDraftId,
    operationId,
    new Date().toISOString(),
    access.householdId,
    access.memberId,
    args.sessionId,
  );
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
): Promise<void> {
  await db.withExclusiveTransactionAsync(async (transaction) => {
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
