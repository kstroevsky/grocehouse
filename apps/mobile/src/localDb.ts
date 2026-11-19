import * as SQLite from "expo-sqlite";

const DB_VERSION = 2;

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
    INSERT OR REPLACE INTO local_meta(key,value) VALUES ('schema_version','${DB_VERSION}');
  `);
  return db;
}

function localId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export async function createReceiptSession(
  db: SQLite.SQLiteDatabase,
  source: { uri: string; name: string },
): Promise<ReceiptSessionRow> {
  const id = localId("intake");
  const now = new Date().toISOString();
  await db.withTransactionAsync(async () => {
    await db.runAsync(
      `INSERT INTO receipt_sessions(id,source_uri,source_name,status,updated_at) VALUES(?,?,?,'selected',?)`,
      id,
      source.uri,
      source.name,
      now,
    );
    await db.runAsync(`INSERT OR REPLACE INTO local_meta(key,value) VALUES('active_receipt_session',?)`, id);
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
  args: { sessionId: string; fixtureId?: "edeka" | "kaufland" | null; serverDraftId: string },
): Promise<void> {
  const operationId = `confirm:${args.serverDraftId}`;
  await db.runAsync(
    `UPDATE receipt_sessions
        SET fixture_id=?, server_draft_id=?, status='review', confirm_operation_id=?, updated_at=?
      WHERE id=?`,
    args.fixtureId ?? null,
    args.serverDraftId,
    operationId,
    new Date().toISOString(),
    args.sessionId,
  );
}

export async function activeReceiptSession(db: SQLite.SQLiteDatabase): Promise<ReceiptSessionRow | null> {
  return db.getFirstAsync<ReceiptSessionRow>(
    `SELECT s.*
       FROM receipt_sessions s
       JOIN local_meta m ON m.key='active_receipt_session' AND m.value=s.id
      WHERE s.status IN ('selected','review')`,
  );
}

export async function receiptSession(db: SQLite.SQLiteDatabase, id: string): Promise<ReceiptSessionRow | null> {
  return db.getFirstAsync<ReceiptSessionRow>(`SELECT * FROM receipt_sessions WHERE id=?`, id);
}

export async function completeReceiptSession(db: SQLite.SQLiteDatabase, sessionId: string): Promise<void> {
  await db.withTransactionAsync(async () => {
    await db.runAsync(
      `UPDATE receipt_sessions SET status='confirmed', updated_at=? WHERE id=?`,
      new Date().toISOString(),
      sessionId,
    );
    await db.runAsync(`DELETE FROM local_meta WHERE key='active_receipt_session' AND value=?`, sessionId);
  });
}

export async function enqueueOperation(
  db: SQLite.SQLiteDatabase,
  args: { operationId: string; kind: string; payload: unknown; eventAt?: string },
): Promise<void> {
  const now = args.eventAt ?? new Date().toISOString();
  await db.runAsync(
    `INSERT INTO outbox_items(operation_id,kind,payload_json,event_at,state,created_at)
     VALUES(?,?,?,?, 'pending', ?)
     ON CONFLICT(operation_id) DO NOTHING`,
    args.operationId,
    args.kind,
    JSON.stringify(args.payload),
    now,
    now,
  );
}

export async function clearOperation(db: SQLite.SQLiteDatabase, operationId: string): Promise<void> {
  await db.runAsync(`DELETE FROM outbox_items WHERE operation_id=?`, operationId);
}

export async function enqueueSampleOperation(db: SQLite.SQLiteDatabase): Promise<string> {
  const operationId = `mi-a3-sample-${Date.now()}`;
  const now = new Date().toISOString();
  await db.runAsync(
    `INSERT INTO outbox_items(operation_id,kind,payload_json,event_at,state,created_at) VALUES (?,?,?,?,?,?)`,
    operationId,
    "sample",
    JSON.stringify({ source: "mobile-shell", quantity: 1 }),
    now,
    "pending",
    now,
  );
  return operationId;
}

export async function pendingOutbox(db: SQLite.SQLiteDatabase): Promise<OutboxRow[]> {
  return db.getAllAsync<OutboxRow>(`SELECT operation_id,kind,payload_json,event_at,state FROM outbox_items WHERE state='pending' ORDER BY created_at`);
}

export async function schemaVersion(db: SQLite.SQLiteDatabase): Promise<string> {
  const row = await db.getFirstAsync<{ value: string }>(`SELECT value FROM local_meta WHERE key='schema_version'`);
  return row?.value ?? "missing";
}
