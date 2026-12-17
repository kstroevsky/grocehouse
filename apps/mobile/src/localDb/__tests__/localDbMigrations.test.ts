import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { LEGACY_HOUSEHOLD_ID, LEGACY_MEMBER_ID } from "../../household/accessContext";
import {
  activeReceiptSessionKey,
  migrateLocalDatabase,
  type LocalMigrationConnection,
  type LocalMigrationDatabase,
} from "../localDbMigrations";
import { payloadDigest, recoveredOutboxState, serializeOutboxPayload, type OutboxState } from "../../offline/outbox";

type SqliteValue = string | number | null;

interface MigrationAdapterOptions {
  interruptAfterTransaction?: number;
  failBeforeCommitAtTransaction?: number;
}

function createLegacyDatabase(filename = ":memory:"): DatabaseSync {
  const database = new DatabaseSync(filename);
  const fixturePath = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/v2-source-history.sql");
  database.exec(readFileSync(fixturePath, "utf8"));
  return database;
}

function temporaryDatabasePath(): { filename: string; cleanup(): void } {
  const directory = mkdtempSync(join(tmpdir(), "groceries-local-migration-"));
  return {
    filename: join(directory, "groceries.db"),
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  };
}

function strandLegacyDatabaseAfterPantryReplacement(
  database: DatabaseSync,
  options: { includeReadCache?: boolean } = {},
): void {
  const legacyActive = database.prepare(
    "SELECT value FROM local_meta WHERE key='active_receipt_session'",
  ).get() as { value: string } | undefined;

  database.exec(`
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
    database.prepare("INSERT OR REPLACE INTO local_meta(key,value) VALUES(?,?)").run(
      activeReceiptSessionKey({ householdId: LEGACY_HOUSEHOLD_ID, memberId: LEGACY_MEMBER_ID }),
      legacyActive.value,
    );
  }
  database.prepare("DELETE FROM local_meta WHERE key='active_receipt_session'").run();

  const legacyOutbox = database.prepare("SELECT * FROM outbox_items").all() as Array<{
    household_id: string;
    member_id: string;
    operation_id: string;
    kind: string;
    payload_json: string;
    event_at: string;
    state: OutboxState;
    attempts: number;
    created_at: string;
  }>;
  database.exec(`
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
  const insertOutbox = database.prepare(`
    INSERT INTO outbox_items(
      household_id,member_id,operation_id,kind,payload_json,payload_hash,
      event_at,state,attempts,last_error,created_at
    ) VALUES(?,?,?,?,?,?,?,?,?,NULL,?)
  `);
  for (const row of legacyOutbox) {
    const payload = serializeOutboxPayload(JSON.parse(row.payload_json) as unknown);
    insertOutbox.run(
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
  database.exec(`
    DROP TABLE outbox_items_v3;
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
  if (options.includeReadCache) {
    database.exec(`
      CREATE TABLE household_read_cache (
        household_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (household_id, member_id)
      );
    `);
  }
}

function createMigrationAdapter(
  database: DatabaseSync,
  options: MigrationAdapterOptions = {},
): LocalMigrationDatabase {
  let transactionNumber = 0;
  const adapter = {
    execAsync: async (sql: string) => {
      database.exec(sql);
    },
    getFirstAsync: async <T>(sql: string, ...params: SqliteValue[]) => {
      const row = database.prepare(sql).get(...params);
      return row === undefined ? null : (row as T);
    },
    getAllAsync: async <T>(sql: string, ...params: SqliteValue[]) => {
      return database.prepare(sql).all(...params) as T[];
    },
    runAsync: async (sql: string, ...params: SqliteValue[]) => {
      const result = database.prepare(sql).run(...params);
      return {
        changes: Number(result.changes),
        lastInsertRowId: Number(result.lastInsertRowid),
      };
    },
    withExclusiveTransactionAsync: async (
      work: (transaction: LocalMigrationConnection) => Promise<void>,
    ) => {
      transactionNumber += 1;
      database.exec("BEGIN");
      try {
        await work(adapter as unknown as LocalMigrationConnection);
        if (transactionNumber === options.failBeforeCommitAtTransaction) {
          throw new Error(`simulated failure before migration ${transactionNumber} commit`);
        }
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
      if (transactionNumber === options.interruptAfterTransaction) {
        throw new Error(`simulated process interruption after migration ${transactionNumber}`);
      }
    },
  };
  return adapter as unknown as LocalMigrationDatabase;
}

function schemaVersion(database: DatabaseSync): string | null {
  const row = database.prepare("SELECT value FROM local_meta WHERE key='schema_version'").get() as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

function assertCommittedMigrationState(database: DatabaseSync, version: string): void {
  assert.equal(schemaVersion(database), version);

  const receiptColumns = database.prepare("PRAGMA table_info(receipt_sessions)").all() as { name: string }[];
  const outboxColumns = database.prepare("PRAGMA table_info(outbox_items)").all() as { name: string }[];
  const pantryColumns = database.prepare("PRAGMA table_info(pantry_cache)").all() as { name: string }[];

  if (version === "2") {
    assert.ok(receiptColumns.every((column) => column.name !== "household_id"));
    assert.ok(outboxColumns.every((column) => column.name !== "household_id"));
    assert.ok(pantryColumns.some((column) => column.name === "product_id"));
    assert.equal(database.prepare("SELECT count(*) AS count FROM pantry_cache").get()?.count, 1);
    assert.equal(
      (database.prepare("SELECT value FROM local_meta WHERE key='active_receipt_session'").get() as { value: string }).value,
      "legacy-session",
    );
    return;
  }

  assert.ok(receiptColumns.some((column) => column.name === "household_id"));
  assert.ok(outboxColumns.some((column) => column.name === "household_id"));
  assert.equal(
    (database.prepare("SELECT value FROM local_meta WHERE key=?").get(
      activeReceiptSessionKey({ householdId: LEGACY_HOUSEHOLD_ID, memberId: LEGACY_MEMBER_ID }),
    ) as { value: string } | undefined)?.value,
    "legacy-session",
  );
  assert.equal(database.prepare("SELECT value FROM local_meta WHERE key='active_receipt_session'").get(), undefined);

  if (version === "3") {
    assert.ok(outboxColumns.every((column) => column.name !== "payload_hash"));
    assert.ok(pantryColumns.some((column) => column.name === "product_id"));
    assert.equal(database.prepare("SELECT count(*) AS count FROM pantry_cache").get()?.count, 1);
    return;
  }

  assert.ok(outboxColumns.some((column) => column.name === "payload_hash"));
  const recoveredOperation = database.prepare(
    "SELECT kind,payload_json,payload_hash,state FROM outbox_items WHERE operation_id='operation-legacy'",
  ).get() as { kind: string; payload_json: string; payload_hash: string; state: string } | undefined;
  assert.ok(recoveredOperation);
  assert.equal(recoveredOperation.kind, "confirm_purchase");
  assert.equal(recoveredOperation.payload_hash, payloadDigest(recoveredOperation.payload_json));
  assert.equal(recoveredOperation.state, "pending");

  if (version === "4") {
    assert.ok(pantryColumns.some((column) => column.name === "product_id"));
    assert.equal(database.prepare("SELECT count(*) AS count FROM pantry_cache").get()?.count, 1);
    return;
  }

  assert.ok(pantryColumns.some((column) => column.name === "lot_id"));
  assert.ok(pantryColumns.some((column) => column.name === "payload_json"));
  assert.ok(pantryColumns.every((column) => column.name !== "product_id"));
  assert.equal(database.prepare("SELECT count(*) AS count FROM pantry_cache").get()?.count, 0);

  const readCache = database.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='household_read_cache'",
  ).get();
  assert.equal(Boolean(readCache), version === "6" || version === "7" || version === "8");
  assert.equal(outboxColumns.some((column) => column.name === "next_retry_at"), version === "7" || version === "8");
  assert.equal(Boolean(database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='receipt_review_cache'").get()), version === "8");
}

function assertCurrentSchemaState(database: DatabaseSync): void {
  assert.equal(schemaVersion(database), "8");

  const receipt = database.prepare(
    "SELECT household_id,member_id,source_uri,server_draft_id,status,confirm_operation_id FROM receipt_sessions WHERE id=?",
  ).get("legacy-session") as {
    household_id: string;
    member_id: string;
    source_uri: string;
    server_draft_id: string;
    status: string;
    confirm_operation_id: string;
  } | undefined;
  assert.ok(receipt);
  assert.deepEqual({ ...receipt }, {
    household_id: LEGACY_HOUSEHOLD_ID,
    member_id: LEGACY_MEMBER_ID,
    source_uri: "file:///legacy-receipt.jpg",
    server_draft_id: "draft:legacy",
    status: "review",
    confirm_operation_id: "confirm:legacy",
  });

  const activeSession = database.prepare("SELECT value FROM local_meta WHERE key=?").get(
    activeReceiptSessionKey({ householdId: LEGACY_HOUSEHOLD_ID, memberId: LEGACY_MEMBER_ID }),
  ) as { value: string } | undefined;
  assert.equal(activeSession?.value, "legacy-session");
  assert.equal(
    database.prepare("SELECT value FROM local_meta WHERE key='active_receipt_session'").get(),
    undefined,
  );

  const outboxRows = database.prepare(
    `SELECT household_id,member_id,operation_id,kind,payload_json,payload_hash,
            event_at,state,attempts,last_error,next_retry_at,created_at
       FROM outbox_items
      ORDER BY created_at`,
  ).all() as {
    household_id: string;
    member_id: string;
    operation_id: string;
    kind: string;
    payload_json: string;
    payload_hash: string;
    event_at: string;
    state: string;
    attempts: number;
    last_error: string | null;
    next_retry_at: string | null;
    created_at: string;
  }[];
  assert.deepEqual(outboxRows.map((row) => ({ ...row })), [
    {
      household_id: LEGACY_HOUSEHOLD_ID,
      member_id: LEGACY_MEMBER_ID,
      operation_id: "operation-legacy",
      kind: "confirm_purchase",
      payload_json: '{"draftId":"draft:legacy"}',
      payload_hash: "fnv1a32:8dc5dfd5",
      event_at: "2026-11-20T10:00:00.000Z",
      state: "pending",
      attempts: 3,
      last_error: null,
      next_retry_at: null,
      created_at: "2026-11-20T10:00:00.000Z",
    },
    {
      household_id: LEGACY_HOUSEHOLD_ID,
      member_id: LEGACY_MEMBER_ID,
      operation_id: "operation-pending",
      kind: "consume",
      payload_json: '{"kind":"consume","lotId":"lot:pending","quantity":1,"unit":"piece"}',
      payload_hash: "fnv1a32:6f8e547d",
      event_at: "2026-11-20T11:00:00.000Z",
      state: "pending",
      attempts: 1,
      last_error: null,
      next_retry_at: null,
      created_at: "2026-11-20T11:00:00.000Z",
    },
    {
      household_id: LEGACY_HOUSEHOLD_ID,
      member_id: LEGACY_MEMBER_ID,
      operation_id: "operation-failed",
      kind: "undo_movement",
      payload_json: '{"movementId":"movement:legacy"}',
      payload_hash: "fnv1a32:71c706bd",
      event_at: "2026-11-20T12:00:00.000Z",
      state: "failed",
      attempts: 4,
      last_error: null,
      next_retry_at: null,
      created_at: "2026-11-20T12:00:00.000Z",
    },
  ]);

  const pantryColumns = database.prepare("PRAGMA table_info(pantry_cache)").all() as { name: string }[];
  assert.ok(pantryColumns.some((column) => column.name === "lot_id"));
  assert.ok(pantryColumns.some((column) => column.name === "payload_json"));
  assert.ok(pantryColumns.every((column) => column.name !== "product_id"));
  assert.equal(database.prepare("SELECT count(*) AS count FROM pantry_cache").get()?.count, 0);
  assert.ok(database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='household_read_cache'").get());
  assert.ok(database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='receipt_review_cache'").get());
}

test("version 2 migration preserves durable records and invalidates the legacy pantry cache", async () => {
  const database = createLegacyDatabase();
  try {
    await migrateLocalDatabase(createMigrationAdapter(database));
    assertCurrentSchemaState(database);

    await migrateLocalDatabase(createMigrationAdapter(database));
    assertCurrentSchemaState(database);
  } finally {
    database.close();
  }
});

test("legacy migration stranded after pantry replacement recovers durable state", async () => {
  for (const includeReadCache of [false, true]) {
    const database = createLegacyDatabase();
    try {
      strandLegacyDatabaseAfterPantryReplacement(database, { includeReadCache });
      assert.equal(schemaVersion(database), "2");

      await migrateLocalDatabase(createMigrationAdapter(database));
      assertCurrentSchemaState(database);

      await migrateLocalDatabase(createMigrationAdapter(database));
      assertCurrentSchemaState(database);
    } finally {
      database.close();
    }
  }
});

test("legacy migration stranded after pantry replacement without a schema marker recovers durable state", async () => {
  const database = createLegacyDatabase();
  try {
    strandLegacyDatabaseAfterPantryReplacement(database, { includeReadCache: true });
    database.prepare("DELETE FROM local_meta WHERE key='schema_version'").run();
    assert.equal(schemaVersion(database), null);

    await migrateLocalDatabase(createMigrationAdapter(database));
    assertCurrentSchemaState(database);

    await migrateLocalDatabase(createMigrationAdapter(database));
    assertCurrentSchemaState(database);
  } finally {
    database.close();
  }
});

test("inconsistent stranded schema is rejected without changing durable data", async () => {
  const database = createLegacyDatabase();
  try {
    strandLegacyDatabaseAfterPantryReplacement(database, { includeReadCache: true });
    database.exec("ALTER TABLE outbox_items RENAME COLUMN last_error TO last_failure");

    const receiptBefore = database.prepare(`
      SELECT household_id,member_id,id,source_uri,source_name,fixture_id,
             server_draft_id,status,confirm_operation_id,updated_at
        FROM receipt_sessions
       ORDER BY household_id,member_id,id
    `).all();
    const outboxBefore = database.prepare(`
      SELECT household_id,member_id,operation_id,kind,payload_json,payload_hash,
             event_at,state,attempts,created_at
        FROM outbox_items
       ORDER BY household_id,member_id,operation_id
    `).all();
    const metaBefore = database.prepare("SELECT key,value FROM local_meta ORDER BY key").all();

    await assert.rejects(
      migrateLocalDatabase(createMigrationAdapter(database)),
      /Unsupported stranded local database durable schema for version 2/,
    );

    assert.equal(schemaVersion(database), "2");
    assert.deepEqual(database.prepare(`
      SELECT household_id,member_id,id,source_uri,source_name,fixture_id,
             server_draft_id,status,confirm_operation_id,updated_at
        FROM receipt_sessions
       ORDER BY household_id,member_id,id
    `).all(), receiptBefore);
    assert.deepEqual(database.prepare(`
      SELECT household_id,member_id,operation_id,kind,payload_json,payload_hash,
             event_at,state,attempts,created_at
        FROM outbox_items
       ORDER BY household_id,member_id,operation_id
    `).all(), outboxBefore);
    assert.deepEqual(database.prepare("SELECT key,value FROM local_meta ORDER BY key").all(), metaBefore);
  } finally {
    database.close();
  }
});

test("a fresh database initializes directly to the current schema", async () => {
  const database = new DatabaseSync(":memory:");
  try {
    await migrateLocalDatabase(createMigrationAdapter(database));

    assert.equal(schemaVersion(database), "8");
    assert.ok(database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='receipt_sessions'").get());
    assert.ok(database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='outbox_items'").get());
    assert.ok(database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='household_read_cache'").get());
    assert.ok(database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='receipt_review_cache'").get());
    assert.equal(database.prepare("SELECT count(*) AS count FROM outbox_items").get()?.count, 0);
  } finally {
    database.close();
  }
});

test("invalid and future schema versions are rejected without rewriting the version", async () => {
  for (const version of ["invalid", "1", "9"]) {
    const database = createLegacyDatabase();
    try {
      database.prepare("UPDATE local_meta SET value=? WHERE key='schema_version'").run(version);

      await assert.rejects(
        migrateLocalDatabase(createMigrationAdapter(database)),
        /Unsupported local database schema version/,
      );

      assert.equal(schemaVersion(database), version);
      assert.equal(database.prepare("SELECT count(*) AS count FROM pantry_cache").get()?.count, 1);
    } finally {
      database.close();
    }
  }
});

test("each failed migration transaction rolls back and resumes on retry", async () => {
  for (const [transaction, committedVersion] of [[1, "2"], [2, "3"], [3, "4"], [4, "5"], [5, "6"], [6, "7"]] as const) {
    const temporary = temporaryDatabasePath();
    try {
      const interrupted = createLegacyDatabase(temporary.filename);
      try {
        await assert.rejects(
          migrateLocalDatabase(createMigrationAdapter(interrupted, { failBeforeCommitAtTransaction: transaction })),
          new RegExp(`simulated failure before migration ${transaction} commit`),
        );
        assertCommittedMigrationState(interrupted, committedVersion);
      } finally {
        interrupted.close();
      }

      const reopened = new DatabaseSync(temporary.filename);
      try {
        assertCommittedMigrationState(reopened, committedVersion);
        await migrateLocalDatabase(createMigrationAdapter(reopened));
        assertCurrentSchemaState(reopened);
      } finally {
        reopened.close();
      }
    } finally {
      temporary.cleanup();
    }
  }
});

test("interrupted migrations resume from each committed schema version", async () => {
  for (const [transaction, committedVersion] of [[1, "3"], [2, "4"], [3, "5"], [4, "6"], [5, "7"], [6, "8"]] as const) {
    const temporary = temporaryDatabasePath();
    try {
      const interrupted = createLegacyDatabase(temporary.filename);
      try {
        await assert.rejects(
          migrateLocalDatabase(createMigrationAdapter(interrupted, { interruptAfterTransaction: transaction })),
          new RegExp(`simulated process interruption after migration ${transaction}`),
        );
        assertCommittedMigrationState(interrupted, committedVersion);
      } finally {
        interrupted.close();
      }

      const reopened = new DatabaseSync(temporary.filename);
      try {
        assertCommittedMigrationState(reopened, committedVersion);
        await migrateLocalDatabase(createMigrationAdapter(reopened));
        assertCurrentSchemaState(reopened);
      } finally {
        reopened.close();
      }
    } finally {
      temporary.cleanup();
    }
  }
});
