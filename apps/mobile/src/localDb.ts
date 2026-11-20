import * as SQLite from "expo-sqlite";
import {
  LEGACY_HOUSEHOLD_ID,
  LEGACY_MEMBER_ID,
  type AccessContext,
} from "./accessContext";

const DB_VERSION = 3;

export interface OutboxRow {
  operation_id: string;
  kind: string;
  payload_json: string;
  event_at: string;
  state: "pending" | "sending" | "failed";
}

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

export async function openLocalDatabase(): Promise<SQLite.SQLiteDatabase> {
  const db = await SQLite.openDatabaseAsync("groceries.db");
  await db.execAsync(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS local_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS pantry_cache (
      product_id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      remaining_value REAL NOT NULL,
      remaining_unit TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS outbox_items (
      operation_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      event_at TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','sending','failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS receipt_sessions (
      id TEXT PRIMARY KEY,
      source_uri TEXT NOT NULL,
      source_name TEXT NOT NULL,
      fixture_id TEXT CHECK(fixture_id IN ('edeka','kaufland')),
      server_draft_id TEXT,
      status TEXT NOT NULL CHECK(status IN ('selected','review','confirmed')),
      confirm_operation_id TEXT,
      updated_at TEXT NOT NULL
    );
  `);
  const versionRow = await db.getFirstAsync<{ value: string }>(
    `SELECT value FROM local_meta WHERE key='schema_version'`,
  );
  const currentVersion = Number(versionRow?.value ?? "2");
  if (currentVersion < 3) {
    await db.withTransactionAsync(async () => {
      const legacyActive = await db.getFirstAsync<{ value: string }>(
        `SELECT value FROM local_meta WHERE key='active_receipt_session'`,
      );
      await db.execAsync(`
        ALTER TABLE pantry_cache RENAME TO pantry_cache_v2;
        CREATE TABLE pantry_cache (
          household_id TEXT NOT NULL,
          member_id TEXT NOT NULL,
          product_id TEXT NOT NULL,
          display_name TEXT NOT NULL,
          remaining_value REAL NOT NULL,
          remaining_unit TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (household_id, member_id, product_id)
        );
        INSERT INTO pantry_cache(
          household_id, member_id, product_id, display_name,
          remaining_value, remaining_unit, updated_at
        )
        SELECT '${LEGACY_HOUSEHOLD_ID}', '${LEGACY_MEMBER_ID}', product_id, display_name,
               remaining_value, remaining_unit, updated_at
          FROM pantry_cache_v2;
        DROP TABLE pantry_cache_v2;

        ALTER TABLE outbox_items RENAME TO outbox_items_v2;
        CREATE TABLE outbox_items (
          household_id TEXT NOT NULL,
          member_id TEXT NOT NULL,
          operation_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          event_at TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('pending','sending','failed')),
          attempts INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          PRIMARY KEY (household_id, member_id, operation_id)
        );
        INSERT INTO outbox_items(
          household_id, member_id, operation_id, kind, payload_json,
          event_at, state, attempts, created_at
        )
        SELECT '${LEGACY_HOUSEHOLD_ID}', '${LEGACY_MEMBER_ID}', operation_id, kind, payload_json,
               event_at, state, attempts, created_at
          FROM outbox_items_v2;
        DROP TABLE outbox_items_v2;

        ALTER TABLE receipt_sessions RENAME TO receipt_sessions_v2;
        CREATE TABLE receipt_sessions (
          household_id TEXT NOT NULL,
          member_id TEXT NOT NULL,
          id TEXT NOT NULL,
          source_uri TEXT NOT NULL,
          source_name TEXT NOT NULL,
          fixture_id TEXT CHECK(fixture_id IN ('edeka','kaufland')),
          server_draft_id TEXT,
          status TEXT NOT NULL CHECK(status IN ('selected','review','confirmed')),
          confirm_operation_id TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (household_id, member_id, id)
        );
        INSERT INTO receipt_sessions(
          household_id, member_id, id, source_uri, source_name,
          fixture_id, server_draft_id, status, confirm_operation_id, updated_at
        )
        SELECT '${LEGACY_HOUSEHOLD_ID}', '${LEGACY_MEMBER_ID}', id, source_uri, source_name,
               fixture_id, server_draft_id, status, confirm_operation_id, updated_at
          FROM receipt_sessions_v2;
        DROP TABLE receipt_sessions_v2;
      `);
      if (legacyActive) {
        await db.runAsync(
          `INSERT OR REPLACE INTO local_meta(key,value) VALUES(?,?)`,
          activeReceiptSessionKey({ householdId: LEGACY_HOUSEHOLD_ID, memberId: LEGACY_MEMBER_ID }),
          legacyActive.value,
        );
      }
      await db.runAsync(`DELETE FROM local_meta WHERE key='active_receipt_session'`);
    });
  }
  await db.runAsync(
    `INSERT OR REPLACE INTO local_meta(key,value) VALUES('schema_version',?)`,
    String(DB_VERSION),
  );
  return db;
}

function localId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function activeReceiptSessionKey(access: AccessContext): string {
  return `active_receipt_session:${access.householdId}:${access.memberId}`;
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
): Promise<void> {
  const now = args.eventAt ?? new Date().toISOString();
  await db.runAsync(
    `INSERT INTO outbox_items(household_id,member_id,operation_id,kind,payload_json,event_at,state,created_at)
     VALUES(?,?,?,?,?,?, 'pending', ?)
     ON CONFLICT(household_id,member_id,operation_id) DO NOTHING`,
    access.householdId,
    access.memberId,
    args.operationId,
    args.kind,
    JSON.stringify(args.payload),
    now,
    now,
  );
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

export async function enqueueSampleOperation(db: SQLite.SQLiteDatabase, access: AccessContext): Promise<string> {
  const operationId = `mi-a3-sample-${Date.now()}`;
  const now = new Date().toISOString();
  await db.runAsync(
    `INSERT INTO outbox_items(
      household_id,member_id,operation_id,kind,payload_json,event_at,state,created_at
    ) VALUES (?,?,?,?,?,?,?,?)`,
    access.householdId,
    access.memberId,
    operationId,
    "sample",
    JSON.stringify({ source: "mobile-shell", quantity: 1 }),
    now,
    "pending",
    now,
  );
  return operationId;
}

export async function pendingOutbox(
  db: SQLite.SQLiteDatabase,
  access: AccessContext,
): Promise<OutboxRow[]> {
  return db.getAllAsync<OutboxRow>(
    `SELECT operation_id,kind,payload_json,event_at,state
       FROM outbox_items
      WHERE household_id=? AND member_id=? AND state='pending'
      ORDER BY created_at`,
    access.householdId,
    access.memberId,
  );
}

export async function schemaVersion(db: SQLite.SQLiteDatabase): Promise<string> {
  const row = await db.getFirstAsync<{ value: string }>(`SELECT value FROM local_meta WHERE key='schema_version'`);
  return row?.value ?? "missing";
}
