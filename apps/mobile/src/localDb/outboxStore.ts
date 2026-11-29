import type { SQLiteDatabase } from "expo-sqlite";
import type { AccessContext } from "../household/accessContext";
import {
  assertOperationPayloadCompatible,
  recoveredOutboxState,
  replayablePendingPrefix,
  serializeOutboxPayload,
  type OutboxRecord,
} from "../offline/outbox";

export interface OutboxRow extends OutboxRecord {}

export const HOUSEHOLD_TRANSFER_PENDING_STATE_CONTENT = "mobile_outbox_v1" as const;

export interface HouseholdTransferPendingOperation {
  operationId: string;
  kind: string;
  payloadJson: string;
  payloadHash: string;
  eventAt: string;
  state: "pending" | "failed";
  attempts: number;
  lastError: string | null;
  createdAt: string;
}

export interface HouseholdTransferPendingState {
  content: typeof HOUSEHOLD_TRANSFER_PENDING_STATE_CONTENT;
  memberId: string;
  operations: HouseholdTransferPendingOperation[];
}

const TRANSFERABLE_OUTBOX_KINDS = new Set([
  "confirm_purchase",
  "receipt_duplicate_review",
  "receipt_line_amount",
  "receipt_printed_total",
  "receipt_product_resolution",
  "receipt_barcode_lookup",
  "receipt_external_product_choose",
  "receipt_recovery_assignment",
  "receipt_recovery_rejection",
  "stocktake_create",
  "stocktake_apply",
  "stocktake_cancel",
  "stocktake_item_update",
  "consume",
  "discard",
  "correction",
  "undo_movement",
  "open_lot",
  "printed_expiry",
  "freshness_assessment",
]);

const LOCAL_MEDIA_OUTBOX_KINDS = new Set([
  "receipt_draft_create",
  "receipt_recovery_photo_upload",
]);

interface TransferOutboxRow extends OutboxRow {
  created_at: string;
}

function validateTransferOperation(operation: HouseholdTransferPendingOperation): void {
  if (!operation.operationId) throw new Error("Pending operation has no operation identity");
  if (LOCAL_MEDIA_OUTBOX_KINDS.has(operation.kind)) {
    throw new Error(`Pending ${operation.kind} work uses retained local media and cannot be transferred yet`);
  }
  if (!TRANSFERABLE_OUTBOX_KINDS.has(operation.kind)) throw new Error(`Pending operation kind ${operation.kind} cannot be transferred`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(operation.payloadJson);
  } catch {
    throw new Error(`Pending operation ${operation.operationId} has invalid payload JSON`);
  }
  const serialized = serializeOutboxPayload(parsed);
  if (serialized.payloadJson !== operation.payloadJson || serialized.payloadHash !== operation.payloadHash) {
    throw new Error(`Pending operation ${operation.operationId} has an invalid payload digest`);
  }
  if (!operation.eventAt || !operation.createdAt) throw new Error(`Pending operation ${operation.operationId} has incomplete timing data`);
  if (operation.state !== "pending" && operation.state !== "failed") {
    throw new Error(`Pending operation ${operation.operationId} has unsupported state ${operation.state}`);
  }
  if (!Number.isSafeInteger(operation.attempts) || operation.attempts < 0) {
    throw new Error(`Pending operation ${operation.operationId} has invalid attempts`);
  }
  if (operation.lastError !== null && typeof operation.lastError !== "string") {
    throw new Error(`Pending operation ${operation.operationId} has invalid failure detail`);
  }
}

export async function snapshotHouseholdTransferPendingOutbox(
  db: SQLiteDatabase,
  access: AccessContext,
): Promise<HouseholdTransferPendingOperation[]> {
  const rows = await db.getAllAsync<TransferOutboxRow>(
    `SELECT operation_id,kind,payload_json,payload_hash,event_at,state,attempts,last_error,created_at
       FROM outbox_items
      WHERE household_id=? AND member_id=?
      ORDER BY created_at, rowid`,
    access.householdId,
    access.memberId,
  );
  return rows.map((row) => {
    const operation: HouseholdTransferPendingOperation = {
      operationId: row.operation_id,
      kind: row.kind,
      payloadJson: row.payload_json,
      payloadHash: row.payload_hash,
      eventAt: row.event_at,
      state: recoveredOutboxState(row.state),
      attempts: row.attempts,
      lastError: row.state === "sending" ? row.last_error ?? "Interrupted while sending" : row.last_error,
      createdAt: row.created_at,
    };
    validateTransferOperation(operation);
    return operation;
  });
}

export async function restoreHouseholdTransferPendingOutbox(
  db: SQLiteDatabase,
  access: AccessContext,
  pendingState: HouseholdTransferPendingState,
): Promise<{ inserted: number; existing: number }> {
  if (pendingState.content !== HOUSEHOLD_TRANSFER_PENDING_STATE_CONTENT) throw new Error("Pending transfer state is unsupported");
  if (pendingState.memberId !== access.memberId) throw new Error("Pending transfer state belongs to another member");
  const seen = new Set<string>();
  for (const operation of pendingState.operations) {
    validateTransferOperation(operation);
    if (seen.has(operation.operationId)) throw new Error(`Pending operation ${operation.operationId} is duplicated`);
    seen.add(operation.operationId);
  }

  let inserted = 0;
  let existing = 0;
  await db.withExclusiveTransactionAsync(async (transaction) => {
    for (const operation of pendingState.operations) {
      const current = await transaction.getFirstAsync<OutboxRow>(
        `SELECT operation_id,kind,payload_json,payload_hash,event_at,state,attempts,last_error
           FROM outbox_items
          WHERE household_id=? AND member_id=? AND operation_id=?`,
        access.householdId,
        access.memberId,
        operation.operationId,
      );
      if (current) {
        if (
          current.kind !== operation.kind
          || current.payload_json !== operation.payloadJson
          || current.payload_hash !== operation.payloadHash
          || current.event_at !== operation.eventAt
        ) {
          throw new Error(`Pending operation ${operation.operationId} conflicts with existing local work`);
        }
        existing += 1;
        continue;
      }
      await transaction.runAsync(
        `INSERT INTO outbox_items(
          household_id,member_id,operation_id,kind,payload_json,payload_hash,event_at,state,attempts,last_error,created_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        access.householdId,
        access.memberId,
        operation.operationId,
        operation.kind,
        operation.payloadJson,
        operation.payloadHash,
        operation.eventAt,
        operation.state,
        operation.attempts,
        operation.lastError,
        operation.createdAt,
      );
      inserted += 1;
    }
  });
  return { inserted, existing };
}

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

export async function replaceReceiptDraftCreatePayload(
  db: SQLiteDatabase,
  access: AccessContext,
  args: { operationId: string; sessionId: string; uri: string; originalName: string },
): Promise<OutboxRow> {
  const existing = await outboxOperation(db, access, args.operationId);
  if (!existing || existing.kind !== "receipt_draft_create") {
    throw new Error(`Receipt draft operation ${args.operationId} is not available for source recovery`);
  }
  if (existing.state !== "pending" && existing.state !== "failed") {
    throw new Error(`Receipt draft operation ${args.operationId} is already being sent`);
  }
  let existingPayload: Record<string, unknown>;
  try {
    existingPayload = JSON.parse(existing.payload_json) as Record<string, unknown>;
  } catch {
    throw new Error(`Receipt draft operation ${args.operationId} has invalid payload JSON`);
  }
  if (existingPayload.sessionId !== args.sessionId) {
    throw new Error(`Receipt draft operation ${args.operationId} belongs to another receipt session`);
  }

  const serialized = serializeOutboxPayload({
    sessionId: args.sessionId,
    uri: args.uri,
    originalName: args.originalName,
  });
  const updated = await db.runAsync(
    `UPDATE outbox_items
        SET payload_json=?, payload_hash=?, state='pending', last_error=NULL
      WHERE household_id=? AND member_id=? AND operation_id=?
        AND kind='receipt_draft_create' AND state IN ('pending','failed')`,
    serialized.payloadJson,
    serialized.payloadHash,
    access.householdId,
    access.memberId,
    args.operationId,
  );
  if (updated.changes !== 1) {
    throw new Error(`Receipt draft operation ${args.operationId} changed during source recovery`);
  }
  const row = await outboxOperation(db, access, args.operationId);
  if (!row) throw new Error(`Receipt draft operation ${args.operationId} could not be reloaded`);
  return row;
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
