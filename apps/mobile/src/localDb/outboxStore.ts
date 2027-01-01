import { printedLabelCommandSchema, receiptPriceCheckCommandSchema, nativeReceiptCommandSchema, parseShoppingCommand, parsePreparationCommand, receiptLineQuantityCommandSchema, receiptPurchaseDateCommandSchema } from "@groceries/contracts";
import type { SQLiteDatabase } from "expo-sqlite";
import type { AccessContext } from "../household/accessContext";
import {
  assertOperationPayloadCompatible,
  manualReceiptDraftPayload,
  manualReceiptRecoveryPayload,
  payloadDigest,
  recoveredOutboxState,
  replayablePendingPrefix,
  serializeOutboxPayload,
  type OutboxRecord,
  type ReceiptDraftCreatePayload,
} from "../offline/outbox";
import { activeReceiptSessionKey } from "./keys";
import { MANUAL_RECEIPT_SOURCE_URI, MANUAL_RECEIPT_SOURCE_NAME } from "./receiptSessionSource";

export interface OutboxRow extends OutboxRecord {
  next_retry_at: string | null;
}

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
  "preparation_command",
  "shopping_command",
  "receipt_draft_create",
  "receipt_native_create",
  "receipt_manual_draft_create",
  "receipt_manual_intake_recover",
  "confirm_purchase",
  "receipt_duplicate_review",
  "receipt_line_amount",
  "receipt_price_check",
  "receipt_line_quantity",
  "receipt_printed_total",
  "receipt_purchase_date",
  "receipt_product_resolution",
  "receipt_barcode_lookup",
  "receipt_external_product_choose",
  "receipt_recovery_assignment",
  "receipt_recovery_rejection",
  "receipt_recovery_photo_upload",
  "receipt_retry_action",
  "receipt_review_control_press",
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
  "printed_label",
  "freshness_assessment",
]);

interface TransferOutboxRow extends OutboxRecord {
  created_at: string;
}

const OUTBOX_RETRY_BASE_DELAY_MS = 5_000;
const OUTBOX_RETRY_MAX_DELAY_MS = 5 * 60_000;

function outboxNextRetryAt(attempts: number, failedAt: Date): string {
  const exponent = Math.max(0, Math.min(attempts - 1, 16));
  const delayMs = Math.min(OUTBOX_RETRY_MAX_DELAY_MS, OUTBOX_RETRY_BASE_DELAY_MS * (2 ** exponent));
  return new Date(failedAt.getTime() + delayMs).toISOString();
}

function validateTransferOperation(operation: HouseholdTransferPendingOperation): void {
  if (!operation.operationId) throw new Error("Pending operation has no operation identity");
  if (!TRANSFERABLE_OUTBOX_KINDS.has(operation.kind)) throw new Error(`Pending operation kind ${operation.kind} cannot be transferred`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(operation.payloadJson);
  } catch {
    throw new Error(`Pending operation ${operation.operationId} has invalid payload JSON`);
  }
  if (operation.kind === "printed_label" && !printedLabelCommandSchema.safeParse(parsed).success) {
    throw new Error("Invalid pending printed label review");
  }
  if (operation.kind === "receipt_native_create") {
    const command = nativeReceiptCommandSchema.safeParse(parsed);
    if (!command.success || operation.operationId !== `receipt-draft:${command.data.sessionId}`) {
      throw new Error("Invalid pending native receipt evidence");
    }
  }
  if (operation.kind === "receipt_draft_create" && parsed && Object.hasOwn(parsed, "nativeSubmission")) {
    throw new Error("Image-only receipt cannot contain native evidence");
  }
  if (operation.kind === "receipt_price_check" && !receiptPriceCheckCommandSchema.safeParse(parsed).success) {
    throw new Error("Invalid pending receipt price check");
  }
  if (operation.kind === "receipt_line_quantity" && !receiptLineQuantityCommandSchema.safeParse(parsed).success) {
    throw new Error(`Pending operation ${operation.operationId} has invalid quantity correction`);
  }
  if (operation.kind === "receipt_purchase_date" && !receiptPurchaseDateCommandSchema.safeParse(parsed).success) {
    throw new Error(`Pending operation ${operation.operationId} has invalid purchase date correction`);
  }
  if (operation.kind === "preparation_command" && !parsePreparationCommand(parsed, operation.operationId, operation.eventAt)) {
    throw new Error(`Pending operation ${operation.operationId} has invalid preparation command`);
  }
  if (operation.kind === "shopping_command" && !parseShoppingCommand(parsed, operation.operationId, operation.eventAt)) {
    throw new Error(`Pending operation ${operation.operationId} has invalid shopping command`);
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

interface TransferredReceiptSession {
  operationId: string;
  sessionId: string;
  uri: string;
  originalName: string;
  updatedAt: string;
}

function transferredReceiptSession(operation: HouseholdTransferPendingOperation): TransferredReceiptSession | null {
  if (operation.kind === "receipt_manual_draft_create") {
    const payload = manualReceiptDraftPayload(JSON.parse(operation.payloadJson), operation.operationId);
    return { operationId: operation.operationId, sessionId: payload.sessionId, uri: MANUAL_RECEIPT_SOURCE_URI,
      originalName: MANUAL_RECEIPT_SOURCE_NAME, updatedAt: operation.createdAt };
  }
  if (operation.kind === "receipt_manual_intake_recover") {
    const payload = manualReceiptRecoveryPayload(JSON.parse(operation.payloadJson), operation.operationId);
    return { operationId: operation.operationId, sessionId: payload.sessionId, uri: payload.uri,
      originalName: payload.originalName, updatedAt: operation.createdAt };
  }
  if (operation.kind !== "receipt_draft_create" && operation.kind !== "receipt_native_create") return null;
  const payload = JSON.parse(operation.payloadJson) as Partial<ReceiptDraftCreatePayload>;
  if (
    typeof payload.sessionId !== "string"
    || !payload.sessionId
    || typeof payload.uri !== "string"
    || !payload.uri
    || typeof payload.originalName !== "string"
    || !payload.originalName
  ) {
    throw new Error(`Pending operation ${operation.operationId} has invalid receipt session data`);
  }
  return {
    operationId: operation.operationId,
    sessionId: payload.sessionId,
    uri: payload.uri,
    originalName: payload.originalName,
    updatedAt: operation.createdAt,
  };
}

export async function snapshotHouseholdTransferPendingOutbox(
  db: SQLiteDatabase,
  access: AccessContext,
): Promise<HouseholdTransferPendingOperation[]> {
  // Retry deadlines are local scheduling state. A transfer starts a new replay opportunity on the destination.
  const rows = await db.getAllAsync<TransferOutboxRow>(
    `SELECT operation_id,kind,payload_json,payload_hash,event_at,state,attempts,last_error,created_at
       FROM outbox_items
      WHERE household_id=? AND member_id=?
      ORDER BY created_at, rowid`,
    access.householdId,
    access.memberId,
  );
  if (rows.filter(row => row.kind === "shopping_command").length > 1) {
    throw new Error("Pending transfer state contains multiple shopping commands");
  }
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
    if (operation.kind === "receipt_manual_draft_create" || operation.kind === "receipt_manual_intake_recover") transferredReceiptSession(operation);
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
  if (pendingState.operations.filter(operation => operation.kind === "shopping_command").length > 1) {
    throw new Error("Pending transfer state contains multiple shopping commands");
  }
  const transferredReceiptSessions = pendingState.operations
    .map(transferredReceiptSession)
    .filter((session): session is TransferredReceiptSession => session !== null);
  if (transferredReceiptSessions.length > 1) {
    throw new Error("Pending transfer state contains multiple active receipt sessions");
  }
  const transferredReceipt = transferredReceiptSessions[0] ?? null;

  let inserted = 0;
  let existing = 0;
  await db.withExclusiveTransactionAsync(async (transaction) => {
    let completedReceiptOperationId: string | null = null;
    if (transferredReceipt) {
      const activeSession = await transaction.getFirstAsync<{ id: string }>(
        `SELECT s.id
           FROM receipt_sessions s
           JOIN local_meta m ON m.key=? AND m.value=s.id
          WHERE s.household_id=? AND s.member_id=?
            AND s.status IN ('selected','review')`,
        activeReceiptSessionKey(access),
        access.householdId,
        access.memberId,
      );
      if (activeSession && activeSession.id !== transferredReceipt.sessionId) {
        throw new Error(`Pending receipt session ${transferredReceipt.sessionId} conflicts with existing local receipt work`);
      }

      const existingSession = await transaction.getFirstAsync<{
        source_uri: string;
        source_name: string;
        status: "selected" | "review" | "confirmed";
      }>(
        `SELECT source_uri,source_name,status
           FROM receipt_sessions
          WHERE household_id=? AND member_id=? AND id=?`,
        access.householdId,
        access.memberId,
        transferredReceipt.sessionId,
      );
      if (existingSession) {
        if (
          existingSession.source_uri !== transferredReceipt.uri
          || existingSession.source_name !== transferredReceipt.originalName
        ) {
          throw new Error(`Pending receipt session ${transferredReceipt.sessionId} conflicts with existing local work`);
        }
        if (existingSession.status === "confirmed") {
          completedReceiptOperationId = transferredReceipt.operationId;
        }
      } else {
        await transaction.runAsync(
          `INSERT INTO receipt_sessions(
            household_id,member_id,id,source_uri,source_name,status,updated_at
          ) VALUES(?,?,?,?,?,'selected',?)`,
          access.householdId,
          access.memberId,
          transferredReceipt.sessionId,
          transferredReceipt.uri,
          transferredReceipt.originalName,
          transferredReceipt.updatedAt,
        );
      }
      if (!completedReceiptOperationId) {
        await transaction.runAsync(
          `INSERT OR REPLACE INTO local_meta(key,value) VALUES(?,?)`,
          activeReceiptSessionKey(access),
          transferredReceipt.sessionId,
        );
      }
    }

    for (const operation of pendingState.operations) {
      if (operation.operationId === completedReceiptOperationId) {
        existing += 1;
        continue;
      }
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
      if (operation.kind === "preparation_command" || operation.kind === "shopping_command") {
        const unresolved = await transaction.getFirstAsync<{ operation_id: string }>(
          `SELECT operation_id FROM outbox_items
            WHERE household_id=? AND member_id=? AND kind=?`,
          access.householdId, access.memberId, operation.kind,
        );
        if (unresolved) throw new Error(`Pending ${operation.kind === "shopping_command" ? "shopping" : "preparation"} command conflicts with existing local work`);
      }
      await transaction.runAsync(
        `INSERT INTO outbox_items(
          household_id,member_id,operation_id,kind,payload_json,payload_hash,event_at,state,attempts,last_error,next_retry_at,created_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,NULL,?)`,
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
  const createdAt = new Date().toISOString();
  const now = args.eventAt ?? createdAt;
  if (args.kind === "printed_label" && !printedLabelCommandSchema.safeParse(args.payload).success) {
    throw new Error("Invalid printed label review");
  }
  if (args.kind === "preparation_command" && !parsePreparationCommand(args.payload, args.operationId, now)) {
    throw new Error("Invalid preparation command");
  }
  if (args.kind === "shopping_command" && !parseShoppingCommand(args.payload, args.operationId, now)) {
    throw new Error("Invalid shopping command");
  }
  const existing = await outboxOperation(db, access, args.operationId);
  if (existing) {
    assertOperationPayloadCompatible(existing, args.kind, serialized.payloadJson);
    return existing;
  }
  const guardedCommand = args.kind === "preparation_command" || args.kind === "shopping_command";
  const commandGuard = guardedCommand ? `
    AND NOT EXISTS (SELECT 1 FROM outbox_items WHERE household_id=? AND member_id=? AND kind=?)` : "";
  // Keep the check in the insert so an unresolved review edit cannot race a new confirmation.
  const confirmationGuard = args.kind === "confirm_purchase" ? `
    AND NOT EXISTS (
      SELECT 1 FROM outbox_items
       WHERE household_id=? AND member_id=?
         AND kind IN ('receipt_duplicate_review', 'receipt_line_amount', 'receipt_price_check', 'receipt_line_quantity',
           'receipt_printed_total', 'receipt_product_resolution', 'receipt_barcode_lookup',
           'receipt_external_product_choose', 'receipt_recovery_assignment', 'receipt_recovery_rejection',
           'receipt_recovery_photo_upload')
         AND json_extract(CASE WHEN json_valid(payload_json) THEN payload_json ELSE '{}' END, '$.draftId')
             = json_extract(?, '$.draftId')
    )` : "";
  await db.runAsync(
    `INSERT INTO outbox_items(
      household_id,member_id,operation_id,kind,payload_json,payload_hash,event_at,state,attempts,last_error,created_at
    ) SELECT ?,?,?,?,?,?,?,'pending',0,NULL,?
       WHERE (? NOT IN ('receipt_draft_create','receipt_native_create') OR (
         NOT EXISTS (SELECT 1 FROM outbox_items WHERE household_id=? AND member_id=? AND operation_id='receipt-manual-recovery:' || substr(?, 15))
         AND NOT EXISTS (SELECT 1 FROM receipt_sessions WHERE household_id=? AND member_id=? AND id=substr(?, 15) AND server_draft_id IS NOT NULL)
       ))${confirmationGuard}${commandGuard}`,
    access.householdId,
    access.memberId,
    args.operationId,
    args.kind,
    serialized.payloadJson,
    serialized.payloadHash,
    now,
    guardedCommand ? createdAt : now,
    args.kind, access.householdId, access.memberId, args.operationId,
    access.householdId, access.memberId, args.operationId,
    ...(args.kind === "confirm_purchase" ? [access.householdId, access.memberId, serialized.payloadJson] : []),
    ...(guardedCommand ? [access.householdId, access.memberId, args.kind] : []),
  );
  const inserted = await outboxOperation(db, access, args.operationId);
  if (!inserted && args.kind === "preparation_command") {
    throw new Error("Resolve the queued cooking or prepared-dish change in Kitchen before submitting another.");
  }
  if (!inserted && args.kind === "shopping_command") {
    throw new Error("Resolve the queued shopping change in Kitchen before submitting another.");
  }
  if (!inserted && args.kind === "confirm_purchase") {
    throw new Error("Resolve queued receipt review changes before confirming. Review the current lines and confirm again.");
  }
  if (!inserted) throw new Error(`Operation ${args.operationId} could not be queued`);
  assertOperationPayloadCompatible(inserted, args.kind, serialized.payloadJson);
  return inserted;
}

export async function outboxOperation(
  db: SQLiteDatabase,
  access: AccessContext,
  operationId: string,
): Promise<OutboxRow | null> {
  return db.getFirstAsync<OutboxRow>(
    `SELECT operation_id,kind,payload_json,payload_hash,event_at,state,attempts,last_error,next_retry_at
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
        SET payload_json=?, payload_hash=?, state='pending', last_error=NULL, next_retry_at=NULL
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
        SET state='sending', attempts=attempts+1, last_error=NULL, next_retry_at=NULL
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
  failedAt = new Date(),
): Promise<void> {
  const sending = await db.getFirstAsync<{ attempts: number }>(
    `SELECT attempts FROM outbox_items
      WHERE household_id=? AND member_id=? AND operation_id=? AND state='sending'`,
    access.householdId,
    access.memberId,
    operationId,
  );
  if (!sending) return;
  const nextRetryAt = outboxNextRetryAt(sending.attempts, failedAt);
  await db.runAsync(
    `UPDATE outbox_items SET state='pending', last_error=?, next_retry_at=?
      WHERE household_id=? AND member_id=? AND operation_id=? AND state='sending'`,
    error,
    nextRetryAt,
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
    `UPDATE outbox_items SET state='failed', last_error=?, next_retry_at=NULL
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
        SET state='pending', last_error=COALESCE(last_error, 'Interrupted while sending'), next_retry_at=NULL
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
  expected?: Pick<OutboxRow, "kind" | "payload_hash" | "attempts">,
): Promise<void> {
  await db.withExclusiveTransactionAsync(async (transaction) => {
    const row = await outboxOperation(transaction, access, operationId);
    if (!row || row.state !== "failed") throw new Error(`Failed operation ${operationId} is no longer available for recovery`);
    if (row.kind === "confirm_purchase") throw new Error("Use receipt confirmation recovery for this change.");
    if (expected && (row.kind !== expected.kind || row.payload_hash !== expected.payload_hash || row.attempts !== expected.attempts)) {
      throw new Error("The queued operation was updated. Review it again before discarding.");
    }
    if (row.kind === "receipt_manual_intake_recover") {
      // A malformed local command can be discarded, but the original intake
      // must remain recoverable in case a previous request committed remotely.
      const prefix = "receipt-manual-recovery:";
      if (!operationId.startsWith(prefix)) throw new Error("The recovery identity is invalid.");
      const sessionId = operationId.slice(prefix.length);
      const session = await transaction.getFirstAsync<{ source_uri: string; source_name: string }>(
        `SELECT source_uri,source_name FROM receipt_sessions WHERE household_id=? AND member_id=? AND id=?
          AND status='selected' AND server_draft_id IS NULL AND source_uri<>?`,
        access.householdId, access.memberId, sessionId, MANUAL_RECEIPT_SOURCE_URI,
      );
      if (!session) throw new Error("The original receipt intake is unavailable for recovery.");
      const source = { sessionId, uri: session.source_uri, originalName: session.source_name };
      // Invalid manual fields may be discarded, but damaged evidence must never become an image-only upload.
      if (payloadDigest(row.payload_json) !== row.payload_hash) throw new Error("The saved recovery data changed.");
      let saved;
      try {
        saved = JSON.parse(row.payload_json);
      } catch {
        throw new Error("The saved recovery data is unreadable.");
      }
      if (saved?.sessionId !== sessionId || saved.uri !== source.uri || saved.originalName !== source.originalName) {
        throw new Error("The original receipt source changed during manual recovery.");
      }
      let nativeSubmission;
      if (saved.nativeSubmission !== undefined) {
        const command = nativeReceiptCommandSchema.safeParse({ ...source, nativeSubmission: saved.nativeSubmission });
        if (!command.success) {
          throw new Error("Cannot restore the saved Android receipt evidence.");
        }
        nativeSubmission = command.data.nativeSubmission;
      }
      const payload = serializeOutboxPayload(nativeSubmission ? { ...source, nativeSubmission } : source);
      const restored = await transaction.runAsync(
        `UPDATE outbox_items SET operation_id=?, kind=?, payload_json=?, payload_hash=?,
          state='pending', attempts=1, last_error=NULL, next_retry_at=NULL
          WHERE household_id=? AND member_id=? AND operation_id=? AND state='failed'`,
        `receipt-draft:${sessionId}`, nativeSubmission ? "receipt_native_create" : "receipt_draft_create",
        payload.payloadJson, payload.payloadHash, access.householdId, access.memberId, operationId,
      );
      if (restored.changes !== 1) throw new Error("The recovery command changed during discard.");
      return;
    }
    if (row.kind === "receipt_manual_draft_create") {
      const { sessionId } = manualReceiptDraftPayload(JSON.parse(row.payload_json), operationId);
      // A rejected creation can be abandoned, but a bound or confirmed draft
      // must retain its local session. Creation alone never commits a purchase.
      const removed = await transaction.runAsync(
        `DELETE FROM receipt_sessions WHERE household_id=? AND member_id=? AND id=?
          AND status='selected' AND server_draft_id IS NULL AND source_uri=?`,
        access.householdId, access.memberId, sessionId, MANUAL_RECEIPT_SOURCE_URI,
      );
      if (removed.changes !== 1) throw new Error("The manual purchase is already bound to review or no longer available.");
      await transaction.runAsync(
        `DELETE FROM local_meta WHERE key=? AND value=?`, activeReceiptSessionKey(access), sessionId,
      );
    }
    const result = await transaction.runAsync(
      `DELETE FROM outbox_items
        WHERE household_id=? AND member_id=? AND operation_id=? AND state='failed'`,
      access.householdId, access.memberId, operationId,
    );
    if (result.changes !== 1) throw new Error(`Failed operation ${operationId} is no longer available for recovery`);
  });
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
  options: { includeScheduled?: boolean; now?: Date } = {},
): Promise<OutboxRow[]> {
  const unresolved = await unresolvedOutbox(db, access);
  // Control-press telemetry is durable, but it must never become an ordering barrier for state-changing work.
  const pending = replayablePendingPrefix([
    ...unresolved.filter((row) => row.kind !== "receipt_review_control_press"),
    ...unresolved.filter((row) => row.kind === "receipt_review_control_press"),
  ]);
  if (options.includeScheduled !== false) return pending;
  const now = (options.now ?? new Date()).toISOString();
  const scheduledIndex = pending.findIndex((row) => row.next_retry_at !== null && row.next_retry_at > now);
  return scheduledIndex < 0 ? pending : pending.slice(0, scheduledIndex);
}

export async function unresolvedOutbox(
  db: SQLiteDatabase,
  access: AccessContext,
): Promise<OutboxRow[]> {
  return db.getAllAsync<OutboxRow>(
    `SELECT operation_id,kind,payload_json,payload_hash,event_at,state,attempts,last_error,next_retry_at
       FROM outbox_items
      WHERE household_id=? AND member_id=?
      ORDER BY created_at, rowid`,
    access.householdId,
    access.memberId,
  );
}
