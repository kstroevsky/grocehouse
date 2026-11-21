import * as SQLite from "expo-sqlite";
import type { StocktakeSession } from "@groceries/domain";
import type {
  MatchingMetrics,
  MovementItem,
  PantryItem,
  PriceHistoryItem,
  ProductOption,
  PurchaseItem,
} from "./api";
import type { AccessContext } from "./accessContext";
import {
  assertOperationPayloadCompatible,
  replayablePendingPrefix,
  serializeOutboxPayload,
  type OutboxRecord,
} from "./outbox";
import { parseCachedPantryItem } from "./pantryCache";
import { activeReceiptSessionKey, migrateLocalDatabase } from "./localDbMigrations";

export interface OutboxRow extends OutboxRecord {}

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

export interface HouseholdReadSnapshot {
  stocktake: StocktakeSession | null;
  movements: MovementItem[];
  purchases: PurchaseItem[];
  prices: PriceHistoryItem[];
  products: ProductOption[];
  matchingMetrics: MatchingMetrics | null;
}

export async function openLocalDatabase(): Promise<SQLite.SQLiteDatabase> {
  const db = await SQLite.openDatabaseAsync("groceries.db");
  await migrateLocalDatabase(db);
  return db;
}

function localId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function householdSyncRevisionKey(access: AccessContext): string {
  return `household_sync_revision:${access.householdId}:${access.memberId}`;
}

function householdSnapshotRevisionKey(access: AccessContext): string {
  return `household_snapshot_revision:${access.householdId}:${access.memberId}`;
}

async function replacePantryCacheRows(
  db: SQLite.SQLiteDatabase,
  access: AccessContext,
  items: PantryItem[],
): Promise<void> {
  const updatedAt = new Date().toISOString();
  await db.runAsync(
    `DELETE FROM pantry_cache WHERE household_id=? AND member_id=?`,
    access.householdId,
    access.memberId,
  );
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    await db.runAsync(
      `INSERT INTO pantry_cache(household_id,member_id,lot_id,sort_index,payload_json,updated_at)
       VALUES(?,?,?,?,?,?)`,
      access.householdId,
      access.memberId,
      item.lotId,
      index,
      JSON.stringify(item),
      updatedAt,
    );
  }
}

export async function replacePantryCache(
  db: SQLite.SQLiteDatabase,
  access: AccessContext,
  items: PantryItem[],
): Promise<void> {
  await db.withTransactionAsync(async () => {
    await replacePantryCacheRows(db, access, items);
    await db.runAsync(`DELETE FROM local_meta WHERE key=?`, householdSnapshotRevisionKey(access));
  });
}

export async function householdSyncRevision(
  db: SQLite.SQLiteDatabase,
  access: AccessContext,
): Promise<string | undefined> {
  const row = await db.getFirstAsync<{ value: string }>(
    `SELECT value FROM local_meta WHERE key=?`,
    householdSyncRevisionKey(access),
  );
  return row?.value;
}

export async function householdSnapshotRevision(
  db: SQLite.SQLiteDatabase,
  access: AccessContext,
): Promise<string | undefined> {
  const row = await db.getFirstAsync<{ value: string }>(
    `SELECT value FROM local_meta WHERE key=?`,
    householdSnapshotRevisionKey(access),
  );
  return row?.value;
}

export async function replacePantryCacheFromSync(
  db: SQLite.SQLiteDatabase,
  access: AccessContext,
  items: PantryItem[],
  revision: string,
): Promise<void> {
  await db.withTransactionAsync(async () => {
    await replacePantryCacheRows(db, access, items);
    await db.runAsync(
      `INSERT OR REPLACE INTO local_meta(key,value) VALUES(?,?)`,
      householdSyncRevisionKey(access),
      revision,
    );
    await db.runAsync(`DELETE FROM local_meta WHERE key=?`, householdSnapshotRevisionKey(access));
  });
}

export async function readPantryCache(
  db: SQLite.SQLiteDatabase,
  access: AccessContext,
): Promise<PantryItem[]> {
  const rows = await db.getAllAsync<{ payload_json: string }>(
    `SELECT payload_json
       FROM pantry_cache
      WHERE household_id=? AND member_id=?
      ORDER BY sort_index`,
    access.householdId,
    access.memberId,
  );
  return rows.flatMap((row) => {
    const item = parseCachedPantryItem(row.payload_json);
    return item ? [item] : [];
  });
}

function parseHouseholdReadSnapshot(payloadJson: string): HouseholdReadSnapshot | null {
  try {
    const parsed = JSON.parse(payloadJson) as Partial<HouseholdReadSnapshot> | null;
    if (!parsed || typeof parsed !== "object") return null;
    if (!Array.isArray(parsed.movements)) return null;
    if (!Array.isArray(parsed.purchases)) return null;
    if (!Array.isArray(parsed.prices)) return null;
    if (!Array.isArray(parsed.products)) return null;
    if (parsed.stocktake !== null && typeof parsed.stocktake !== "object") return null;
    if (parsed.matchingMetrics !== null && typeof parsed.matchingMetrics !== "object") return null;
    return parsed as HouseholdReadSnapshot;
  } catch {
    return null;
  }
}

export async function replaceHouseholdReadCache(
  db: SQLite.SQLiteDatabase,
  access: AccessContext,
  snapshot: HouseholdReadSnapshot,
): Promise<void> {
  await db.withTransactionAsync(async () => {
    await db.runAsync(
      `INSERT OR REPLACE INTO household_read_cache(household_id,member_id,payload_json,updated_at)
       VALUES(?,?,?,?)`,
      access.householdId,
      access.memberId,
      JSON.stringify(snapshot),
      new Date().toISOString(),
    );
    await db.runAsync(`DELETE FROM local_meta WHERE key=?`, householdSnapshotRevisionKey(access));
  });
}

export async function replaceHouseholdSnapshotFromSync(
  db: SQLite.SQLiteDatabase,
  access: AccessContext,
  pantry: PantryItem[],
  snapshot: HouseholdReadSnapshot,
  revision: string,
): Promise<void> {
  await db.withTransactionAsync(async () => {
    await replacePantryCacheRows(db, access, pantry);
    await db.runAsync(
      `INSERT OR REPLACE INTO household_read_cache(household_id,member_id,payload_json,updated_at)
       VALUES(?,?,?,?)`,
      access.householdId,
      access.memberId,
      JSON.stringify(snapshot),
      new Date().toISOString(),
    );
    await db.runAsync(
      `INSERT OR REPLACE INTO local_meta(key,value) VALUES(?,?)`,
      householdSnapshotRevisionKey(access),
      revision,
    );
  });
}

export async function readHouseholdReadCache(
  db: SQLite.SQLiteDatabase,
  access: AccessContext,
): Promise<HouseholdReadSnapshot | null> {
  const row = await db.getFirstAsync<{ payload_json: string }>(
    `SELECT payload_json
       FROM household_read_cache
      WHERE household_id=? AND member_id=?`,
    access.householdId,
    access.memberId,
  );
  return row ? parseHouseholdReadSnapshot(row.payload_json) : null;
}

export async function replaceCachedStocktake(
  db: SQLite.SQLiteDatabase,
  access: AccessContext,
  stocktake: StocktakeSession | null,
): Promise<void> {
  const cached = await readHouseholdReadCache(db, access) ?? {
    stocktake: null,
    movements: [],
    purchases: [],
    prices: [],
    products: [],
    matchingMetrics: null,
  };
  await replaceHouseholdReadCache(db, access, { ...cached, stocktake });
}

export async function createReceiptSession(
  db: SQLite.SQLiteDatabase,
  access: AccessContext,
  source: { uri: string; name: string },
): Promise<ReceiptSessionRow> {
  const id = localId("intake");
  const now = new Date().toISOString();
  await db.withTransactionAsync(async () => {
    await db.runAsync(
      `INSERT INTO receipt_sessions(household_id,member_id,id,source_uri,source_name,status,updated_at)
       VALUES(?,?,?,?,?,'selected',?)`,
      access.householdId,
      access.memberId,
      id,
      source.uri,
      source.name,
      now,
    );
    await db.runAsync(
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
  db: SQLite.SQLiteDatabase,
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
  db: SQLite.SQLiteDatabase,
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
  db: SQLite.SQLiteDatabase,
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
  db: SQLite.SQLiteDatabase,
  access: AccessContext,
  sessionId: string,
): Promise<string> {
  const nextOperationId = localId("confirm");
  const result = await db.runAsync(
    `UPDATE receipt_sessions
        SET confirm_operation_id=?, updated_at=?
      WHERE household_id=? AND member_id=? AND id=? AND status='review'`,
    nextOperationId,
    new Date().toISOString(),
    access.householdId,
    access.memberId,
    sessionId,
  );
  if (result.changes !== 1) throw new Error(`Receipt session ${sessionId} is not available for confirmation`);
  return nextOperationId;
}

export async function completeReceiptSession(
  db: SQLite.SQLiteDatabase,
  access: AccessContext,
  sessionId: string,
): Promise<void> {
  await db.withTransactionAsync(async () => {
    await db.runAsync(
      `UPDATE receipt_sessions
          SET status='confirmed', updated_at=?
        WHERE household_id=? AND member_id=? AND id=?`,
      new Date().toISOString(),
      access.householdId,
      access.memberId,
      sessionId,
    );
    await db.runAsync(
      `DELETE FROM local_meta WHERE key=? AND value=?`,
      activeReceiptSessionKey(access),
      sessionId,
    );
  });
}

export async function enqueueOperation(
  db: SQLite.SQLiteDatabase,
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
  db: SQLite.SQLiteDatabase,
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
  db: SQLite.SQLiteDatabase,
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
  db: SQLite.SQLiteDatabase,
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
  db: SQLite.SQLiteDatabase,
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
  db: SQLite.SQLiteDatabase,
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

export async function recoverFailedReceiptConfirmation(
  db: SQLite.SQLiteDatabase,
  access: AccessContext,
  sessionId: string,
): Promise<string> {
  const session = await receiptSession(db, access, sessionId);
  if (!session || session.status !== "review" || !session.confirm_operation_id) {
    throw new Error(`Receipt session ${sessionId} is not available for recovery`);
  }

  const previousOperationId = session.confirm_operation_id;
  const nextOperationId = localId("confirm");
  await db.withTransactionAsync(async () => {
    const removed = await db.runAsync(
      `DELETE FROM outbox_items
        WHERE household_id=? AND member_id=? AND operation_id=? AND state='failed'`,
      access.householdId,
      access.memberId,
      previousOperationId,
    );
    if (removed.changes !== 1) {
      throw new Error(`Confirmation operation ${previousOperationId} no longer requires recovery`);
    }

    const updated = await db.runAsync(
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

export async function clearOperation(
  db: SQLite.SQLiteDatabase,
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
  db: SQLite.SQLiteDatabase,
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

export async function enqueueSampleOperation(db: SQLite.SQLiteDatabase, access: AccessContext): Promise<string> {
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
  db: SQLite.SQLiteDatabase,
  access: AccessContext,
): Promise<OutboxRow[]> {
  return replayablePendingPrefix(await unresolvedOutbox(db, access));
}

export async function unresolvedOutbox(
  db: SQLite.SQLiteDatabase,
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

export async function schemaVersion(db: SQLite.SQLiteDatabase): Promise<string> {
  const row = await db.getFirstAsync<{ value: string }>(`SELECT value FROM local_meta WHERE key='schema_version'`);
  return row?.value ?? "missing";
}
