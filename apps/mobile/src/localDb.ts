import type { SQLiteDatabase } from "expo-sqlite";
import type { AccessContext } from "./accessContext";
import {
  assertOperationPayloadCompatible,
  replayablePendingPrefix,
  serializeOutboxPayload,
  type OutboxRecord,
} from "./outbox";

export {
  readPantryCache,
  replacePantryCache,
  replacePantryCacheFromSync,
} from "./localDb/pantryCache";
export {
  householdSnapshotRevision,
  householdSyncRevision,
  readHouseholdReadCache,
  replaceCachedStocktake,
  replaceHouseholdReadCache,
  replaceHouseholdSnapshotFromSync,
} from "./localDb/householdCache";
export type { HouseholdReadSnapshot } from "./localDb/householdCache";
export {
  activeReceiptSession,
  completeReceiptSession,
  createReceiptSession,
  markReceiptForReview,
  receiptSession,
  recoverFailedReceiptConfirmation,
  renewReceiptConfirmationOperation,
} from "./localDb/receiptSessions";
export type {
  ReceiptSessionRow,
  ReceiptSessionStatus,
} from "./localDb/receiptSessions";

export interface OutboxRow extends OutboxRecord {}

export async function enqueueOperation(
  db: SQLiteDatabase,
  access: AccessContext,
  args: { operationId: string; kind: string; payload: unknown; eventAt?: string },
): Promise<OutboxRow> {
  const serialized = serializeOutboxPayload(args.payload);
  const existing = await outboxOperation(db, access, args.operationId);
  if (existing) {
    assertOperationPayloadCompatible(existing, args.kind, serialized.payloadJson);
    return existing;
  }
  const now = args.eventAt ?? new Date().toISOString();
  await db.runAsync(
    `INSERT INTO outbox_items(
      household_id,member_id,operation_id,kind,payload_json,payload_hash,event_at,state,attempts,last_error,created_at
    ) VALUES(?,?,?,?,?,?,?,'pending',0,NULL,?)`,
    access.householdId,
    access.memberId,
    args.operationId,
    args.kind,
    serialized.payloadJson,
    serialized.payloadHash,
    now,
    now,
  );
  const inserted = await outboxOperation(db, access, args.operationId);
  if (!inserted) throw new Error(`Operation ${args.operationId} could not be queued`);
  return inserted;
}

export async function outboxOperation(
  db: SQLiteDatabase,
  access: AccessContext,
  operationId: string,
): Promise<OutboxRow | null> {
  return db.getFirstAsync<OutboxRow>(
    `SELECT operation_id,kind,payload_json,payload_hash,event_at,state,attempts,last_error
       FROM outbox_items
      WHERE household_id=? AND member_id=? AND operation_id=?`,
    access.householdId,
    access.memberId,
    operationId,
  );
}

export async function markOperationSending(
  db: SQLiteDatabase,
  access: AccessContext,
  operationId: string,
): Promise<boolean> {
  const result = await db.runAsync(
    `UPDATE outbox_items
        SET state='sending', attempts=attempts+1, last_error=NULL
      WHERE household_id=? AND member_id=? AND operation_id=? AND state='pending'`,
    access.householdId,
    access.memberId,
    operationId,
  );
  return result.changes === 1;
}

export async function markOperationPending(
  db: SQLiteDatabase,
  access: AccessContext,
  operationId: string,
  error: string,
): Promise<void> {
  await db.runAsync(
    `UPDATE outbox_items SET state='pending', last_error=?
      WHERE household_id=? AND member_id=? AND operation_id=? AND state='sending'`,
    error,
    access.householdId,
    access.memberId,
    operationId,
  );
}

export async function markOperationFailed(
  db: SQLiteDatabase,
  access: AccessContext,
  operationId: string,
  error: string,
): Promise<void> {
  await db.runAsync(
    `UPDATE outbox_items SET state='failed', last_error=?
      WHERE household_id=? AND member_id=? AND operation_id=? AND state='sending'`,
    error,
    access.householdId,
    access.memberId,
    operationId,
  );
}

export async function recoverInterruptedOperations(
  db: SQLiteDatabase,
  access: AccessContext,
): Promise<void> {
  await db.runAsync(
    `UPDATE outbox_items
        SET state='pending', last_error=COALESCE(last_error, 'Interrupted while sending')
      WHERE household_id=? AND member_id=? AND state='sending'`,
    access.householdId,
    access.memberId,
  );
}

export async function clearOperation(
  db: SQLiteDatabase,
  access: AccessContext,
  operationId: string,
): Promise<void> {
  await db.runAsync(
    `DELETE FROM outbox_items WHERE household_id=? AND member_id=? AND operation_id=?`,
    access.householdId,
    access.memberId,
    operationId,
  );
}

export async function discardFailedOperation(
  db: SQLiteDatabase,
  access: AccessContext,
  operationId: string,
): Promise<void> {
  const result = await db.runAsync(
    `DELETE FROM outbox_items
      WHERE household_id=? AND member_id=? AND operation_id=? AND state='failed'`,
    access.householdId,
    access.memberId,
    operationId,
  );
  if (result.changes !== 1) throw new Error(`Failed operation ${operationId} is no longer available for recovery`);
}

export async function enqueueSampleOperation(db: SQLiteDatabase, access: AccessContext): Promise<string> {
  const operationId = `mi-a3-sample-${Date.now()}`;
  const now = new Date().toISOString();
  const payload = serializeOutboxPayload({ source: "mobile-shell", quantity: 1 });
  await db.runAsync(
    `INSERT INTO outbox_items(
      household_id,member_id,operation_id,kind,payload_json,payload_hash,event_at,state,attempts,last_error,created_at
    ) VALUES (?,?,?,?,?,?,?,'pending',0,NULL,?)`,
    access.householdId,
    access.memberId,
    operationId,
    "sample",
    payload.payloadJson,
    payload.payloadHash,
    now,
    now,
  );
  return operationId;
}

export async function pendingOutbox(
  db: SQLiteDatabase,
  access: AccessContext,
): Promise<OutboxRow[]> {
  return replayablePendingPrefix(await unresolvedOutbox(db, access));
}

export async function unresolvedOutbox(
  db: SQLiteDatabase,
  access: AccessContext,
): Promise<OutboxRow[]> {
  return db.getAllAsync<OutboxRow>(
    `SELECT operation_id,kind,payload_json,payload_hash,event_at,state,attempts,last_error
       FROM outbox_items
      WHERE household_id=? AND member_id=?
      ORDER BY created_at, rowid`,
    access.householdId,
    access.memberId,
  );
}

export async function schemaVersion(db: SQLiteDatabase): Promise<string> {
  const row = await db.getFirstAsync<{ value: string }>(`SELECT value FROM local_meta WHERE key='schema_version'`);
  return row?.value ?? "missing";
}
