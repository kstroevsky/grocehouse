import type { SQLiteDatabase } from "expo-sqlite";
import { LEGACY_HOUSEHOLD_ID, LEGACY_MEMBER_ID } from "../household/accessContext";
import { activeReceiptSessionKey } from "./keys";
import { recoveredOutboxState, serializeOutboxPayload, type OutboxState } from "../offline/outbox";

const DB_VERSION = 9;

export type LocalMigrationConnection = Pick<
  SQLiteDatabase,
  "execAsync" | "getFirstAsync" | "getAllAsync" | "runAsync"
>;

export interface LocalMigrationDatabase extends LocalMigrationConnection {
  withExclusiveTransactionAsync(
    task: (transaction: LocalMigrationConnection) => Promise<void>,
  ): Promise<void>;
}

export { activeReceiptSessionKey } from "./keys";

async function writeSchemaVersion(db: LocalMigrationConnection, version: number): Promise<void> {
  await db.runAsync(
    `INSERT OR REPLACE INTO local_meta(key,value) VALUES('schema_version',?)`,
    String(version),
  );
}

async function tableColumns(db: LocalMigrationConnection, table: string): Promise<Set<string>> {
  const rows = await db.getAllAsync<{ name: string }>(`PRAGMA table_info(${table})`);
  return new Set(rows.map((row) => row.name));
}

function hasColumns(columns: Set<string>, required: readonly string[]): boolean {
  return required.every((column) => columns.has(column));
}

async function recoverStrandedLegacySchemaVersion(
  db: LocalMigrationDatabase,
  currentVersion: number,
): Promise<number> {
  if (currentVersion !== 2) return currentVersion;

  const pantryColumns = await tableColumns(db, "pantry_cache");
  if (pantryColumns.has("product_id")) return currentVersion;
  if (!hasColumns(pantryColumns, ["household_id", "member_id", "lot_id", "sort_index", "payload_json", "updated_at"])) {
    throw new Error("Unsupported stranded local database pantry schema for version 2");
  }

  const [outboxColumns, receiptColumns] = await Promise.all([
    tableColumns(db, "outbox_items"),
    tableColumns(db, "receipt_sessions"),
  ]);
  if (!hasColumns(outboxColumns, [
    "household_id",
    "member_id",
    "operation_id",
    "kind",
    "payload_json",
    "payload_hash",
    "event_at",
    "state",
    "attempts",
    "last_error",
    "created_at",
  ]) || !hasColumns(receiptColumns, [
    "household_id",
    "member_id",
    "id",
    "source_uri",
    "source_name",
    "fixture_id",
    "server_draft_id",
    "status",
    "confirm_operation_id",
    "updated_at",
  ])) {
    throw new Error("Unsupported stranded local database durable schema for version 2");
  }

  const readCache = await db.getFirstAsync<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='household_read_cache'`,
  );
  let recoveredVersion = 5;
  if (readCache) {
    const readCacheColumns = await tableColumns(db, "household_read_cache");
    if (!hasColumns(readCacheColumns, ["household_id", "member_id", "payload_json", "updated_at"])) {
      throw new Error("Unsupported stranded local database read-cache schema for version 2");
    }
    recoveredVersion = 6;
  }

  await db.withExclusiveTransactionAsync(async (transaction) => {
    await writeSchemaVersion(transaction, recoveredVersion);
  });
  return recoveredVersion;
}

export async function migrateLocalDatabase(db: LocalMigrationDatabase): Promise<void> {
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
  let currentVersion = Number(versionRow?.value ?? "2");
  if (!Number.isInteger(currentVersion) || currentVersion < 2 || currentVersion > DB_VERSION) {
    throw new Error(
      `Unsupported local database schema version '${versionRow?.value ?? "2"}' (expected 2-${DB_VERSION})`,
    );
  }
  currentVersion = await recoverStrandedLegacySchemaVersion(db, currentVersion);

  if (currentVersion < 3) {
    await db.withExclusiveTransactionAsync(async (transaction) => {
      const legacyActive = await transaction.getFirstAsync<{ value: string }>(
        `SELECT value FROM local_meta WHERE key='active_receipt_session'`,
      );
      await transaction.execAsync(`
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
        await transaction.runAsync(
          `INSERT OR REPLACE INTO local_meta(key,value) VALUES(?,?)`,
          activeReceiptSessionKey({ householdId: LEGACY_HOUSEHOLD_ID, memberId: LEGACY_MEMBER_ID }),
          legacyActive.value,
        );
      }
      await transaction.runAsync(`DELETE FROM local_meta WHERE key='active_receipt_session'`);
      await writeSchemaVersion(transaction, 3);
    });
  }

  if (currentVersion < 4) {
    await db.withExclusiveTransactionAsync(async (transaction) => {
      const legacyRows = await transaction.getAllAsync<{
        household_id: string;
        member_id: string;
        operation_id: string;
        kind: string;
        payload_json: string;
        event_at: string;
        state: OutboxState;
        attempts: number;
        created_at: string;
      }>(`SELECT * FROM outbox_items`);
      await transaction.execAsync(`
        ALTER TABLE outbox_items RENAME TO outbox_items_v3;
        CREATE TABLE outbox_items (
          household_id TEXT NOT NULL,
          member_id TEXT NOT NULL,
          operation_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          payload_hash TEXT NOT NULL,
          event_at TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('pending','sending','failed')),
          attempts INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY (household_id, member_id, operation_id)
        );
      `);
      for (const row of legacyRows) {
        const payload = serializeOutboxPayload(JSON.parse(row.payload_json) as unknown);
        await transaction.runAsync(
          `INSERT INTO outbox_items(
            household_id,member_id,operation_id,kind,payload_json,payload_hash,
            event_at,state,attempts,last_error,created_at
          ) VALUES(?,?,?,?,?,?,?,?,?,NULL,?)`,
          row.household_id,
          row.member_id,
          row.operation_id,
          row.kind,
          payload.payloadJson,
          payload.payloadHash,
          row.event_at,
          recoveredOutboxState(row.state),
          row.attempts,
          row.created_at,
        );
      }
      await transaction.execAsync(`DROP TABLE outbox_items_v3`);
      await writeSchemaVersion(transaction, 4);
    });
  }

  if (currentVersion < 5) {
    await db.withExclusiveTransactionAsync(async (transaction) => {
      await transaction.execAsync(`
        DROP TABLE pantry_cache;
        CREATE TABLE pantry_cache (
          household_id TEXT NOT NULL,
          member_id TEXT NOT NULL,
          lot_id TEXT NOT NULL,
          sort_index INTEGER NOT NULL,
          payload_json TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (household_id, member_id, lot_id)
        );
      `);
      await writeSchemaVersion(transaction, 5);
    });
  }

  if (currentVersion < 6) {
    await db.withExclusiveTransactionAsync(async (transaction) => {
      await transaction.execAsync(`
        CREATE TABLE IF NOT EXISTS household_read_cache (
          household_id TEXT NOT NULL,
          member_id TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (household_id, member_id)
        );
      `);
      await writeSchemaVersion(transaction, 6);
    });
  }

  if (currentVersion < 7) {
    await db.withExclusiveTransactionAsync(async (transaction) => {
      await transaction.execAsync(`
        ALTER TABLE outbox_items ADD COLUMN next_retry_at TEXT;
      `);
      await writeSchemaVersion(transaction, 7);
    });
  }

  if (currentVersion < 8) {
    await db.withExclusiveTransactionAsync(async (transaction) => {
      await transaction.execAsync(`
        CREATE TABLE receipt_review_cache (
          household_id TEXT NOT NULL,
          member_id TEXT NOT NULL,
          draft_id TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          review_revision INTEGER NOT NULL,
          product_match_revision INTEGER NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (household_id, member_id, draft_id)
        );
      `);
      await writeSchemaVersion(transaction, 8);
    });
  }
  if (currentVersion < 9) {
    await db.withExclusiveTransactionAsync(async transaction => {
      // Only a matching receipt row can prove who owns an ambiguous old pointer.
      // Transfer markers contain no such identity. Leave those files and rows
      // untouched, and let affected devices refresh their sync revisions.
      const pointers = await transaction.getAllAsync<{ key: string; household_id: string; member_id: string }>(
        `SELECT m.key, s.household_id, s.member_id
           FROM receipt_sessions s JOIN local_meta m
             ON m.key='active_receipt_session:' || s.household_id || ':' || s.member_id AND m.value=s.id
          WHERE instr(s.household_id, ':') OR instr(s.member_id, ':')
          GROUP BY m.key HAVING count(*)=1`,
      );
      for (const row of pointers) {
        const key = activeReceiptSessionKey({ householdId: row.household_id, memberId: row.member_id });
        await transaction.runAsync("UPDATE local_meta SET key=? WHERE key=?", key, row.key);
      }
      await writeSchemaVersion(transaction, 9);
    });
  }
}
