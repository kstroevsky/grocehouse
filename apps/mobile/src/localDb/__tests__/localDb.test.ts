import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { SQLiteDatabase } from "expo-sqlite";
import type { StocktakeSession } from "@groceries/domain";
import { eur } from "@groceries/domain";
import { createNativeReceiptSubmission } from "../../receipts/intake/createNativeReceiptSubmission";
import { dispatchOutboxOperation, serializeOutboxPayload } from "../../offline/outbox";
import { createMobileReplayTransport } from "../../offline/outboxReplay";
import type { NativeReceiptOcrResult } from "../../../modules/receipt-ocr/src/ReceiptOcr.types";
import type { ReviewDraft } from "../../api";
import type { PantryItem } from "../../api";
import type { AccessContext } from "../../household/accessContext";
import {
  activeReceiptSession,
  clearHouseholdTransferImportAttempt,
  clearOperation,
  completeReceiptSession,
  createReceiptSession,
  createManualReceiptSession,
  queueManualReceiptRecovery,
  discardFailedOperation,
  enqueueOperation,
  householdSnapshotRevision,
  householdSyncRevision,
  markOperationFailed,
  markOperationPending,
  markOperationSending,
  markReceiptForReview,
  outboxOperation,
  pendingOutbox,
  readHouseholdReadCache,
  readHouseholdTransferExportAttempt,
  readHouseholdTransferImportAttempt,
  readPantryCache,
  readReceiptReviewSnapshot,
  receiptSourceOwned,
  receiptSession,
  reconcileReceiptDraftSession,
  recoverFailedReceiptConfirmation,
  recoverInterruptedOperations,
  renewReceiptConfirmationOperation,
  replaceCachedStocktake,
  replaceReceiptDraftCreatePayload,
  replaceReceiptSessionSource,
  replaceHouseholdReadCache,
  replaceHouseholdSnapshotFromSync,
  replacePantryCache,
  replacePantryCacheFromSync,
  saveHouseholdTransferImportAttempt,
  saveHouseholdTransferExportAttempt,
  saveReceiptReviewSnapshot,
  schemaVersion,
  snapshotHouseholdTransferPendingOutbox,
  restoreHouseholdTransferPendingOutbox,
  unresolvedOutbox,
  type HouseholdReadSnapshot,
} from "../../localDb";
import { migrateLocalDatabase, type LocalMigrationDatabase } from "../localDbMigrations";

type SqliteValue = string | number | null;

interface TestDatabase {
  database: SQLiteDatabase & LocalMigrationDatabase;
  close(): void;
  failNextRunContaining(fragment: string): void;
}

const householdA: AccessContext = { householdId: "household-a", memberId: "member-a" };
const householdAOtherMember: AccessContext = { householdId: "household-a", memberId: "member-b" };
const householdB: AccessContext = { householdId: "household-b", memberId: "member-a" };

const apple: PantryItem = {
  lotId: "lot-apple",
  productId: "product-apple",
  displayName: "Apple",
  remaining: 5,
  acquired: 5,
  unit: "piece",
};

const householdSnapshot: HouseholdReadSnapshot = {
  stocktake: null,
  movements: [],
  purchases: [],
  prices: [],
  products: [],
  matchingMetrics: null,
};

function createTestDatabase(filename = ":memory:"): TestDatabase {
  const native = new DatabaseSync(filename);
  let nextRunFailure: string | null = null;
  let exclusiveTransactionActive = false;

  function createConnection(isTransactionConnection: boolean) {
    function assertConnectionAvailable(): void {
      if (exclusiveTransactionActive && !isTransactionConnection) {
        throw new Error("The base SQLite connection cannot be used during an exclusive transaction");
      }
    }

    return {
      execAsync: async (sql: string) => {
        assertConnectionAvailable();
        native.exec(sql);
      },
      getFirstAsync: async <T>(sql: string, ...params: SqliteValue[]) => {
        assertConnectionAvailable();
        const row = native.prepare(sql).get(...params);
        return row === undefined ? null : row as T;
      },
      getAllAsync: async <T>(sql: string, ...params: SqliteValue[]) => {
        assertConnectionAvailable();
        return native.prepare(sql).all(...params) as T[];
      },
      runAsync: async (sql: string, ...params: SqliteValue[]) => {
        assertConnectionAvailable();
        if (nextRunFailure && sql.includes(nextRunFailure)) {
          const fragment = nextRunFailure;
          nextRunFailure = null;
          throw new Error(`Injected SQLite failure for ${fragment}`);
        }
        const result = native.prepare(sql).run(...params);
        return {
          changes: Number(result.changes),
          lastInsertRowId: Number(result.lastInsertRowid),
        };
      },
    };
  }

  const connection = createConnection(false);
  const transactionConnection = createConnection(true);

  async function inTransaction(work: () => Promise<void>): Promise<void> {
    native.exec("BEGIN");
    try {
      await work();
      native.exec("COMMIT");
    } catch (error) {
      native.exec("ROLLBACK");
      throw error;
    }
  }

  const database = {
    ...connection,
    withTransactionAsync: async (work: () => Promise<void>) => inTransaction(work),
    withExclusiveTransactionAsync: async (
      work: (transaction: typeof transactionConnection) => Promise<void>,
    ) => {
      exclusiveTransactionActive = true;
      try {
        await inTransaction(() => work(transactionConnection));
      } finally {
        exclusiveTransactionActive = false;
      }
    },
  } as unknown as SQLiteDatabase & LocalMigrationDatabase;

  return {
    database,
    close: () => native.close(),
    failNextRunContaining: (fragment: string) => {
      nextRunFailure = fragment;
    },
  };
}

async function openMigratedDatabase(filename = ":memory:"): Promise<TestDatabase> {
  const testDatabase = createTestDatabase(filename);
  await migrateLocalDatabase(testDatabase.database);
  return testDatabase;
}

test("database facade reports the persisted schema version", async () => {
  const testDatabase = await openMigratedDatabase();
  try {
    assert.equal(await schemaVersion(testDatabase.database), "9");
  } finally {
    testDatabase.close();
  }
});

test("receipt review snapshot survives a cold start, enforces identity, and keeps newer revisions", async () => {
  const path = temporaryDatabasePath();
  const draft: ReviewDraft = {
    id: "draft-review-cache",
    storeName: "Cache Market",
    purchasedAt: "2026-12-10T12:00:00.000Z",
    currency: "EUR",
    printedTotal: eur(310),
    parser: { provider: "test", version: "1" },
    lines: [{ id: "line-1", sequence: 1, rawText: "BANANAS", role: "stock", paidAmount: eur(310) }],
    status: "review",
    reviewRevision: 4,
    productMatchRevision: 2,
  };
  let first: TestDatabase | null = null;
  let reopened: TestDatabase | null = null;

  try {
    first = await openMigratedDatabase(path.filename);
    await saveReceiptReviewSnapshot(first.database, householdA, draft);
    await saveReceiptReviewSnapshot(first.database, householdA, { ...draft, reviewRevision: 3 });
    await saveReceiptReviewSnapshot(first.database, householdA, { ...draft, reviewRevision: 5, productMatchRevision: 1 });
    assert.deepEqual(await readReceiptReviewSnapshot(first.database, householdA, draft.id), draft);
    assert.equal(await readReceiptReviewSnapshot(first.database, householdAOtherMember, draft.id), null);
    assert.equal(await readReceiptReviewSnapshot(first.database, householdB, draft.id), null);
    assert.equal(await readReceiptReviewSnapshot(first.database, householdA, "other-draft"), null);
    first.close();
    first = null;

    reopened = await openMigratedDatabase(path.filename);
    assert.deepEqual(await readReceiptReviewSnapshot(reopened.database, householdA, draft.id), draft);
    await saveReceiptReviewSnapshot(reopened.database, householdA, { ...draft, reviewRevision: 5 });
    assert.equal((await readReceiptReviewSnapshot(reopened.database, householdA, draft.id))?.reviewRevision, 5);
    await reopened.database.runAsync(
      `UPDATE receipt_review_cache SET payload_json=? WHERE household_id=? AND member_id=? AND draft_id=?`,
      "{malformed", householdA.householdId, householdA.memberId, draft.id,
    );
    assert.equal(await readReceiptReviewSnapshot(reopened.database, householdA, draft.id), null);
    await saveReceiptReviewSnapshot(reopened.database, householdA, { ...draft, status: "confirmed", reviewRevision: 6 });
    assert.equal(await readReceiptReviewSnapshot(reopened.database, householdA, draft.id), null);
  } finally {
    first?.close();
    reopened?.close();
    path.cleanup();
  }
});

test("household transfer import attempt survives restart and stays scoped to the active member", async () => {
  const path = temporaryDatabasePath();
  let first: TestDatabase | null = null;
  let reopened: TestDatabase | null = null;
  const attempt = {
    fileUri: "file:///documents/household-transfer-imports/import-1.json",
    sizeBytes: 1_024,
    sha256: "a".repeat(64),
    sessionId: "transfer-import-1",
  };
  try {
    first = await openMigratedDatabase(path.filename);
    await saveHouseholdTransferImportAttempt(first.database, householdA, attempt);
    assert.deepEqual(await readHouseholdTransferImportAttempt(first.database, householdA), attempt);
    assert.equal(await readHouseholdTransferImportAttempt(first.database, householdAOtherMember), null);
    assert.equal(await readHouseholdTransferImportAttempt(first.database, householdB), null);
    await saveHouseholdTransferImportAttempt(first.database, householdA, { ...attempt, sessionId: null });
    const exportAttempt = { ...attempt, fileUri: "file:///documents/household-transfer-exports/export-1.json", sessionId: null };
    await saveHouseholdTransferExportAttempt(first.database, householdA, exportAttempt);
    assert.equal(await readHouseholdTransferExportAttempt(first.database, householdAOtherMember), null);
    assert.equal(await readHouseholdTransferExportAttempt(first.database, householdB), null);
    first.close();
    first = null;

    reopened = await openMigratedDatabase(path.filename);
    assert.deepEqual(await readHouseholdTransferExportAttempt(reopened.database, householdA), exportAttempt);
    await saveHouseholdTransferExportAttempt(reopened.database, householdA, null);
    assert.equal(await readHouseholdTransferExportAttempt(reopened.database, householdA), null);
    assert.deepEqual(await readHouseholdTransferImportAttempt(reopened.database, householdA), { ...attempt, sessionId: null });
    await saveHouseholdTransferImportAttempt(reopened.database, householdA, attempt);
    assert.deepEqual(await readHouseholdTransferImportAttempt(reopened.database, householdA), attempt);
    await clearHouseholdTransferImportAttempt(reopened.database, householdA);
    assert.equal(await readHouseholdTransferImportAttempt(reopened.database, householdA), null);
  } finally {
    first?.close();
    reopened?.close();
    path.cleanup();
  }
});

test("colons in household and member IDs cannot alias transfers, active receipts or sync revisions", async () => {
  const path = temporaryDatabasePath();
  const first = { householdId: "home:a", memberId: "sam" };
  const second = { householdId: "home", memberId: "a:sam" };
  const attempt = { fileUri: "file:///private/first.json", sizeBytes: 123, sha256: "a".repeat(64), sessionId: null };
  let h = await openMigratedDatabase(path.filename);
  try {
    await saveHouseholdTransferImportAttempt(h.database, first, attempt);
    await saveHouseholdTransferExportAttempt(h.database, first, attempt);
    const receipt = await createReceiptSession(h.database, first, { uri: "file:///first.jpg", name: "first.jpg" });
    await replacePantryCacheFromSync(h.database, first, [apple], "pantry-first");
    await replaceHouseholdSnapshotFromSync(h.database, first, [apple], householdSnapshot, "snapshot-first");
    h.close();
    h = await openMigratedDatabase(path.filename);
    const db = h.database;
    assert.equal(await readHouseholdTransferImportAttempt(db, second), null);
    assert.equal(await readHouseholdTransferExportAttempt(db, second), null);
    assert.equal(await householdSnapshotRevision(db, second), undefined);
    assert.equal(await householdSyncRevision(db, second), undefined);
    await clearHouseholdTransferImportAttempt(db, second);
    await saveHouseholdTransferExportAttempt(db, second, null);
    await createReceiptSession(db, second, { uri: "file:///second.jpg", name: "second.jpg" });
    await replacePantryCacheFromSync(db, second, [], "pantry-second");
    assert.deepEqual(await readHouseholdTransferImportAttempt(db, first), attempt);
    assert.deepEqual(await readHouseholdTransferExportAttempt(db, first), attempt);
    assert.equal((await activeReceiptSession(db, first))?.id, receipt.id);
    assert.equal(await householdSnapshotRevision(db, first), "snapshot-first");
    assert.equal(await householdSyncRevision(db, first), "pantry-first");
  } finally { h.close(); path.cleanup(); }
});

test("v9 migrates only provable receipt ownership and never assigns an ambiguous transfer", async () => {
  const h = await openMigratedDatabase();
  const db = h.database;
  try {
    const first = { householdId: "home:a", memberId: "sam" };
    const second = { householdId: "home", memberId: "a:sam" };
    const attempt = { fileUri: "file:///private/old.json", sizeBytes: 123, sha256: "a".repeat(64), sessionId: null };
    await saveHouseholdTransferImportAttempt(db, householdA, attempt);
    const old = JSON.stringify({ version: 1, ...attempt });
    await db.execAsync(`
      UPDATE local_meta SET value='8' WHERE key='schema_version';
      INSERT INTO receipt_sessions(household_id,member_id,id,source_uri,source_name,status,updated_at)
      VALUES ('home:a','sam','saved','file:///saved.jpg','saved.jpg','selected','2026-12-01'),
             ('home','a:sam','other','file:///other.jpg','other.jpg','selected','2026-12-01'),
             ('home:b','sam','same','file:///left.jpg','left.jpg','selected','2026-12-01'),
             ('home','b:sam','same','file:///right.jpg','right.jpg','selected','2026-12-01');
      INSERT INTO local_meta(key,value) VALUES ('active_receipt_session:home:a:sam','saved'),
        ('active_receipt_session:home:b:sam','same');
    `);
    const key = "household_transfer_import_attempt:home:a:sam";
    await db.runAsync("INSERT INTO local_meta(key,value) VALUES(?,?)", key, old);
    h.failNextRunContaining("INSERT OR REPLACE INTO local_meta");
    await assert.rejects(migrateLocalDatabase(db), /Injected SQLite failure/);
    assert.equal(await schemaVersion(db), "8");
    assert.equal(await activeReceiptSession(db, first), null);
    await migrateLocalDatabase(db);
    assert.equal(await schemaVersion(db), "9");
    assert.equal((await activeReceiptSession(db, first))?.id, "saved");
    assert.equal(await activeReceiptSession(db, second), null);
    assert.equal(await activeReceiptSession(db, { ...first, householdId: "home:b" }), null);
    assert.equal(await activeReceiptSession(db, { ...second, memberId: "b:sam" }), null);
    assert.equal(await readHouseholdTransferImportAttempt(db, first), null);
    assert.equal(await readHouseholdTransferImportAttempt(db, second), null);
    assert.equal((await db.getFirstAsync<{ value: string }>("SELECT value FROM local_meta WHERE key=?", key))?.value, old);
    assert.deepEqual(await readHouseholdTransferImportAttempt(db, householdA), attempt);
  } finally { h.close(); }
});

function temporaryDatabasePath(): { filename: string; cleanup(): void } {
  const directory = mkdtempSync(join(tmpdir(), "groceries-local-db-"));
  return {
    filename: join(directory, "groceries.db"),
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  };
}

test("household snapshots persist atomically with scoped pantry and revision data", async () => {
  const testDatabase = await openMigratedDatabase();
  try {
    await replaceHouseholdSnapshotFromSync(testDatabase.database, householdA, [apple], householdSnapshot, "snapshot-1");

    assert.deepEqual(await readPantryCache(testDatabase.database, householdA), [apple]);
    assert.deepEqual(await readHouseholdReadCache(testDatabase.database, householdA), householdSnapshot);
    assert.equal(await householdSnapshotRevision(testDatabase.database, householdA), "snapshot-1");
    assert.equal(await householdSyncRevision(testDatabase.database, householdA), undefined);
    assert.deepEqual(await readPantryCache(testDatabase.database, householdAOtherMember), []);
    assert.deepEqual(await readPantryCache(testDatabase.database, householdB), []);
    assert.equal(await readHouseholdReadCache(testDatabase.database, householdAOtherMember), null);

    const replacement: PantryItem = { ...apple, remaining: 3, acquired: 5 };
    testDatabase.failNextRunContaining("INSERT OR REPLACE INTO household_read_cache");
    await assert.rejects(
      replaceHouseholdSnapshotFromSync(testDatabase.database, householdA, [replacement], householdSnapshot, "snapshot-2"),
      /Injected SQLite failure/,
    );
    assert.deepEqual(await readPantryCache(testDatabase.database, householdA), [apple]);
    assert.equal(await householdSnapshotRevision(testDatabase.database, householdA), "snapshot-1");

    await replaceHouseholdReadCache(testDatabase.database, householdA, householdSnapshot);
    assert.deepEqual(await readHouseholdReadCache(testDatabase.database, householdA), householdSnapshot);
    assert.equal(await householdSnapshotRevision(testDatabase.database, householdA), undefined);

    await replaceHouseholdSnapshotFromSync(testDatabase.database, householdA, [apple], householdSnapshot, "snapshot-3");
    await replacePantryCache(testDatabase.database, householdA, [replacement]);
    assert.deepEqual(await readPantryCache(testDatabase.database, householdA), [replacement]);
    assert.equal(await householdSnapshotRevision(testDatabase.database, householdA), undefined);

    await replacePantryCacheFromSync(testDatabase.database, householdA, [replacement], "pantry-2");
    assert.deepEqual(await readPantryCache(testDatabase.database, householdA), [replacement]);
    assert.equal(await householdSyncRevision(testDatabase.database, householdA), "pantry-2");
    assert.equal(await householdSnapshotRevision(testDatabase.database, householdA), undefined);
  } finally {
    testDatabase.close();
  }
});

test("failed household snapshot replacement preserves the prior scoped snapshot across restart", async () => {
  const path = temporaryDatabasePath();
  let first: TestDatabase | null = null;
  let reopened: TestDatabase | null = null;
  try {
    first = await openMigratedDatabase(path.filename);
    await replaceHouseholdSnapshotFromSync(first.database, householdA, [apple], householdSnapshot, "snapshot-1");

    const replacement: PantryItem = { ...apple, remaining: 2, acquired: 5 };
    first.failNextRunContaining("INSERT OR REPLACE INTO household_read_cache");
    await assert.rejects(
      replaceHouseholdSnapshotFromSync(first.database, householdA, [replacement], householdSnapshot, "snapshot-2"),
      /Injected SQLite failure/,
    );
    first.close();
    first = null;

    reopened = await openMigratedDatabase(path.filename);
    assert.deepEqual(await readPantryCache(reopened.database, householdA), [apple]);
    assert.deepEqual(await readHouseholdReadCache(reopened.database, householdA), householdSnapshot);
    assert.equal(await householdSnapshotRevision(reopened.database, householdA), "snapshot-1");
    assert.deepEqual(await readPantryCache(reopened.database, householdAOtherMember), []);
    assert.equal(await readHouseholdReadCache(reopened.database, householdAOtherMember), null);
    assert.deepEqual(await readPantryCache(reopened.database, householdB), []);
    assert.equal(await readHouseholdReadCache(reopened.database, householdB), null);
  } finally {
    first?.close();
    reopened?.close();
    path.cleanup();
  }
});

test("stocktake cache updates preserve the other household snapshot fields", async () => {
  const testDatabase = await openMigratedDatabase();
  const stocktake: StocktakeSession = {
    id: "stocktake-1",
    state: "open",
    createdAt: "2026-11-22T00:00:00.000Z",
    items: [
      {
        id: "stocktake-item-1",
        lotId: "lot-apple",
        productId: "product-apple",
        displayName: "Apple",
        expectedRemaining: 5,
        unit: "piece",
        state: "unseen",
      },
    ],
  };

  try {
    await replaceHouseholdReadCache(testDatabase.database, householdA, householdSnapshot);
    await replaceCachedStocktake(testDatabase.database, householdA, stocktake);
    assert.deepEqual(await readHouseholdReadCache(testDatabase.database, householdA), {
      ...householdSnapshot,
      stocktake,
    });

    await replaceCachedStocktake(testDatabase.database, householdA, null);
    assert.deepEqual(await readHouseholdReadCache(testDatabase.database, householdA), householdSnapshot);
  } finally {
    testDatabase.close();
  }
});

test("stocktake cache updates read the latest snapshot inside their write transaction", async () => {
  const testDatabase = await openMigratedDatabase();
  const initialSnapshot: HouseholdReadSnapshot = {
    ...householdSnapshot,
    movements: [{
      id: "movement-before-sync",
      kind: "consume",
      operationId: "operation-before-sync",
      lotId: "lot-apple",
      productId: "product-apple",
      displayName: "Apple",
      quantity: 1,
      unit: "piece",
      occurredAt: "2026-11-21T10:00:00.000Z",
    }],
  };
  const latestSnapshot: HouseholdReadSnapshot = {
    ...householdSnapshot,
    movements: [{
      id: "movement-after-sync",
      kind: "consume",
      operationId: "operation-after-sync",
      lotId: "lot-apple",
      productId: "product-apple",
      displayName: "Apple",
      quantity: 2,
      unit: "piece",
      occurredAt: "2026-11-21T11:00:00.000Z",
    }],
  };
  const stocktake: StocktakeSession = {
    id: "stocktake-concurrent-1",
    state: "open",
    createdAt: "2026-11-22T00:00:00.000Z",
    items: [],
  };

  try {
    await replaceHouseholdSnapshotFromSync(testDatabase.database, householdA, [apple], initialSnapshot, "snapshot-1");

    const interleavingDatabase = {
      ...testDatabase.database,
      withExclusiveTransactionAsync: async (
        work: (transaction: SQLiteDatabase) => Promise<void>,
      ) => {
        await replaceHouseholdSnapshotFromSync(
          testDatabase.database,
          householdA,
          [apple],
          latestSnapshot,
          "snapshot-2",
        );
        await testDatabase.database.withExclusiveTransactionAsync(work);
      },
    } as SQLiteDatabase;

    await replaceCachedStocktake(interleavingDatabase, householdA, stocktake);

    assert.deepEqual(await readHouseholdReadCache(testDatabase.database, householdA), {
      ...latestSnapshot,
      stocktake,
    });
    assert.equal(await householdSnapshotRevision(testDatabase.database, householdA), undefined);
  } finally {
    testDatabase.close();
  }
});

test("receipt review sessions survive closing and reopening the SQLite database", async () => {
  const temporary = temporaryDatabasePath();
  let testDatabase = await openMigratedDatabase(temporary.filename);
  let sessionId = "";

  try {
    const session = await createReceiptSession(testDatabase.database, householdA, {
      uri: "file:///receipts/receipt-1.jpg",
      name: "receipt-1.jpg",
    });
    sessionId = session.id;
    await markReceiptForReview(testDatabase.database, householdA, {
      sessionId,
      fixtureId: "edeka",
      serverDraftId: "draft-1",
    });
  } finally {
    testDatabase.close();
  }

  try {
    testDatabase = await openMigratedDatabase(temporary.filename);
    const active = await activeReceiptSession(testDatabase.database, householdA);
    assert.ok(active);
    assert.equal(active.id, sessionId);
    assert.equal(active.source_uri, "file:///receipts/receipt-1.jpg");
    assert.equal(active.source_name, "receipt-1.jpg");
    assert.equal(active.fixture_id, "edeka");
    assert.equal(active.server_draft_id, "draft-1");
    assert.equal(active.status, "review");
    assert.equal(active.confirm_operation_id, "confirm:draft-1");
    assert.equal(await activeReceiptSession(testDatabase.database, householdAOtherMember), null);
    assert.equal((await receiptSession(testDatabase.database, householdA, sessionId))?.id, sessionId);
  } finally {
    testDatabase.close();
    temporary.cleanup();
  }
});

test("receipt source ownership follows the durable selected and review session lifecycle", async () => {
  const testDatabase = await openMigratedDatabase();
  try {
    const sourceUri = "file:///receipts/owned-source.jpg";
    const session = await createReceiptSession(testDatabase.database, householdA, {
      uri: sourceUri,
      name: "owned-source.jpg",
    });

    assert.equal(await receiptSourceOwned(testDatabase.database, householdA, sourceUri), true);
    assert.equal(await receiptSourceOwned(testDatabase.database, householdAOtherMember, sourceUri), false);

    await markReceiptForReview(testDatabase.database, householdA, {
      sessionId: session.id,
      serverDraftId: "draft-owned-source",
    });
    assert.equal(await receiptSourceOwned(testDatabase.database, householdA, sourceUri), true);

    const releasedUri = await completeReceiptSession(testDatabase.database, householdA, session.id);
    assert.equal(releasedUri, sourceUri);
    assert.equal(await receiptSourceOwned(testDatabase.database, householdA, sourceUri), false);
  } finally {
    testDatabase.close();
  }
});

test("receipt draft source recovery rewrites only a local pending or failed operation", async () => {
  const testDatabase = await openMigratedDatabase();
  try {
    const session = await createReceiptSession(testDatabase.database, householdA, {
      uri: "file:///receipts/new-source.jpg",
      name: "new-source.jpg",
    });
    const operationId = `receipt-draft:${session.id}`;
    await enqueueOperation(testDatabase.database, householdA, {
      operationId,
      kind: "receipt_draft_create",
      payload: {
        sessionId: session.id,
        uri: "file:///receipts/old-source.jpg",
        originalName: "old-source.jpg",
      },
    });
    await markOperationSending(testDatabase.database, householdA, operationId);
    await markOperationFailed(testDatabase.database, householdA, operationId, "old upload failed");

    const replaced = await replaceReceiptDraftCreatePayload(testDatabase.database, householdA, {
      operationId,
      sessionId: session.id,
      uri: "file:///receipts/new-source.jpg",
      originalName: "new-source.jpg",
    });

    assert.equal(replaced.state, "pending");
    assert.equal(replaced.last_error, null);
    assert.deepEqual(JSON.parse(replaced.payload_json), {
      originalName: "new-source.jpg",
      sessionId: session.id,
      uri: "file:///receipts/new-source.jpg",
    });

    await markOperationSending(testDatabase.database, householdA, operationId);
    await assert.rejects(
      replaceReceiptDraftCreatePayload(testDatabase.database, householdA, {
        operationId,
        sessionId: session.id,
        uri: "file:///receipts/another-source.jpg",
        originalName: "another-source.jpg",
      }),
      /already being sent/,
    );
    assert.equal((await outboxOperation(testDatabase.database, householdA, operationId))?.state, "sending");
  } finally {
    testDatabase.close();
  }
});

test("server intake reconciliation atomically removes the stale local draft operation and opens review", async () => {
  const testDatabase = await openMigratedDatabase();
  try {
    const session = await createReceiptSession(testDatabase.database, householdA, {
      uri: "file:///receipts/reconciled-source.jpg",
      name: "reconciled-source.jpg",
    });
    const operationId = `receipt-draft:${session.id}`;
    await enqueueOperation(testDatabase.database, householdA, {
      operationId,
      kind: "receipt_draft_create",
      payload: {
        sessionId: session.id,
        uri: session.source_uri,
        originalName: session.source_name,
      },
    });
    await markOperationSending(testDatabase.database, householdA, operationId);
    await markOperationFailed(testDatabase.database, householdA, operationId, "response was lost");

    const reconciled = await reconcileReceiptDraftSession(testDatabase.database, householdA, {
      sessionId: session.id,
      operationId,
      serverDraftId: "draft-reconciled",
      expected: { ...session, ...(await outboxOperation(testDatabase.database, householdA, operationId))! },
    });

    assert.equal(await outboxOperation(testDatabase.database, householdA, operationId), null);
    assert.equal(reconciled.status, "review");
    assert.equal(reconciled.server_draft_id, "draft-reconciled");
    assert.equal(reconciled.confirm_operation_id, "confirm:draft-reconciled");
    assert.equal(reconciled.source_uri, session.source_uri);
    assert.equal((await activeReceiptSession(testDatabase.database, householdA))?.id, session.id);
  } finally {
    testDatabase.close();
  }
});

test("server intake reconciliation refuses to consume an operation that is actively sending", async () => {
  const testDatabase = await openMigratedDatabase();
  try {
    const session = await createReceiptSession(testDatabase.database, householdA, {
      uri: "file:///receipts/sending-source.jpg",
      name: "sending-source.jpg",
    });
    const operationId = `receipt-draft:${session.id}`;
    await enqueueOperation(testDatabase.database, householdA, {
      operationId,
      kind: "receipt_draft_create",
      payload: {
        sessionId: session.id,
        uri: session.source_uri,
        originalName: session.source_name,
      },
    });
    await markOperationSending(testDatabase.database, householdA, operationId);

    await assert.rejects(
      reconcileReceiptDraftSession(testDatabase.database, householdA, {
        sessionId: session.id,
        operationId,
        serverDraftId: "draft-should-not-bind",
        expected: { ...session, ...(await outboxOperation(testDatabase.database, householdA, operationId))! },
      }),
      /changed during intake reconciliation/,
    );
    assert.equal((await outboxOperation(testDatabase.database, householdA, operationId))?.state, "sending");
    assert.equal((await receiptSession(testDatabase.database, householdA, session.id))?.status, "selected");
  } finally {
    testDatabase.close();
  }
});

test("receipt confirmation renewal rotates only a review session in its household scope", async () => {
  const testDatabase = await openMigratedDatabase();
  try {
    const session = await createReceiptSession(testDatabase.database, householdA, {
      uri: "file:///receipts/receipt-renewal.jpg",
      name: "receipt-renewal.jpg",
    });

    await assert.rejects(
      renewReceiptConfirmationOperation(testDatabase.database, householdA, session.id, "confirm:draft-renewal"),
      /not available for confirmation/,
    );

    await markReceiptForReview(testDatabase.database, householdA, {
      sessionId: session.id,
      serverDraftId: "draft-renewal",
    });
    const originalOperationId = (await receiptSession(testDatabase.database, householdA, session.id))?.confirm_operation_id;
    assert.equal(originalOperationId, "confirm:draft-renewal");

    await assert.rejects(
      renewReceiptConfirmationOperation(
        testDatabase.database,
        householdAOtherMember,
        session.id,
        originalOperationId ?? "",
      ),
      /not available for confirmation/,
    );
    assert.equal(
      (await receiptSession(testDatabase.database, householdA, session.id))?.confirm_operation_id,
      originalOperationId,
    );

    assert.ok(originalOperationId);
    const nextOperationId = await renewReceiptConfirmationOperation(
      testDatabase.database,
      householdA,
      session.id,
      originalOperationId,
    );
    assert.notEqual(nextOperationId, originalOperationId);
    assert.equal(
      (await receiptSession(testDatabase.database, householdA, session.id))?.confirm_operation_id,
      nextOperationId,
    );
    assert.equal(
      await renewReceiptConfirmationOperation(testDatabase.database, householdA, session.id, originalOperationId),
      nextOperationId,
    );
    assert.equal(
      (await receiptSession(testDatabase.database, householdA, session.id))?.confirm_operation_id,
      nextOperationId,
    );
    assert.equal((await activeReceiptSession(testDatabase.database, householdA))?.id, session.id);
  } finally {
    testDatabase.close();
  }
});

test("outbox restart recovery preserves cross-operation order and household isolation", async () => {
  const temporary = temporaryDatabasePath();
  let testDatabase = await openMigratedDatabase(temporary.filename);
  const originalPayloads = [
    { lotId: "lot-apple", kind: "consume", quantity: 1, unit: "piece" },
    { sessionId: "session-1", uri: "file:///receipt.jpg", originalName: "receipt.jpg" },
    { sessionId: "session-1", draftId: "draft-1", reviewRevision: 1, productMatchRevision: 1, lineIds: ["line-1"] },
  ];

  try {
    await enqueueOperation(testDatabase.database, householdA, {
      operationId: "stock-action-1",
      kind: "stock_action",
      payload: originalPayloads[0],
      eventAt: "2026-11-21T08:00:00.000Z",
    });
    await enqueueOperation(testDatabase.database, householdA, {
      operationId: "receipt-create-1",
      kind: "receipt_draft_create",
      payload: originalPayloads[1],
      eventAt: "2026-11-21T08:00:00.000Z",
    });
    await enqueueOperation(testDatabase.database, householdA, {
      operationId: "confirm-purchase-1",
      kind: "confirm_purchase",
      payload: originalPayloads[2],
      eventAt: "2026-11-21T08:02:00.000Z",
    });
    await enqueueOperation(testDatabase.database, householdB, {
      operationId: "other-household-operation",
      kind: "stock_action",
      payload: originalPayloads[0],
      eventAt: "2026-11-21T08:00:00.000Z",
    });
    assert.equal(await markOperationSending(testDatabase.database, householdA, "stock-action-1"), true);
    assert.equal(await markOperationSending(testDatabase.database, householdA, "receipt-create-1"), true);
    assert.equal(await markOperationSending(testDatabase.database, householdB, "other-household-operation"), true);
  } finally {
    testDatabase.close();
  }

  try {
    testDatabase = await openMigratedDatabase(temporary.filename);
    assert.deepEqual(await pendingOutbox(testDatabase.database, householdA), []);
    await recoverInterruptedOperations(testDatabase.database, householdA);

    const pending = await pendingOutbox(testDatabase.database, householdA);
    assert.deepEqual(pending.map((row) => row.operation_id), [
      "stock-action-1",
      "receipt-create-1",
      "confirm-purchase-1",
    ]);
    assert.deepEqual(pending.map((row) => row.kind), ["stock_action", "receipt_draft_create", "confirm_purchase"]);
    assert.equal(pending[0]?.attempts, 1);
    assert.equal(pending[0]?.last_error, "Interrupted while sending");
    assert.equal(pending[1]?.attempts, 1);
    assert.equal(pending[1]?.last_error, "Interrupted while sending");
    assert.equal((await outboxOperation(testDatabase.database, householdB, "other-household-operation"))?.state, "sending");
    assert.deepEqual(await pendingOutbox(testDatabase.database, householdB), []);
  } finally {
    testDatabase.close();
    temporary.cleanup();
  }
});

test("outbox persistence preserves scoped identity, retry transitions, and failed-operation barriers", async () => {
  const testDatabase = await openMigratedDatabase();
  try {
    const first = await enqueueOperation(testDatabase.database, householdA, {
      operationId: "stock-action-first",
      kind: "stock_action",
      payload: { lotId: "lot-apple", quantity: 1, unit: "piece" },
      eventAt: "2026-11-21T09:00:00.000Z",
    });
    const duplicate = await enqueueOperation(testDatabase.database, householdA, {
      operationId: "stock-action-first",
      kind: "stock_action",
      payload: { unit: "piece", quantity: 1, lotId: "lot-apple" },
      eventAt: "2026-11-21T09:05:00.000Z",
    });

    assert.equal(duplicate.payload_json, first.payload_json);
    assert.equal(duplicate.event_at, first.event_at);
    await assert.rejects(
      enqueueOperation(testDatabase.database, householdA, {
        operationId: "stock-action-first",
        kind: "stock_action",
        payload: { lotId: "lot-apple", quantity: 2, unit: "piece" },
      }),
      /already queued with a different payload/,
    );

    await enqueueOperation(testDatabase.database, householdAOtherMember, {
      operationId: "stock-action-first",
      kind: "stock_action",
      payload: { lotId: "lot-apple", quantity: 1, unit: "piece" },
    });
    await enqueueOperation(testDatabase.database, householdB, {
      operationId: "stock-action-first",
      kind: "stock_action",
      payload: { lotId: "lot-apple", quantity: 1, unit: "piece" },
    });
    await enqueueOperation(testDatabase.database, householdA, {
      operationId: "stock-action-second",
      kind: "stock_action",
      payload: { lotId: "lot-banana", quantity: 1, unit: "piece" },
      eventAt: "2026-11-21T09:01:00.000Z",
    });
    await enqueueOperation(testDatabase.database, householdA, {
      operationId: "stock-action-third",
      kind: "stock_action",
      payload: { lotId: "lot-orange", quantity: 1, unit: "piece" },
      eventAt: "2026-11-21T09:02:00.000Z",
    });

    assert.equal(await markOperationSending(testDatabase.database, householdA, "stock-action-first"), true);
    assert.equal(await markOperationSending(testDatabase.database, householdA, "stock-action-first"), false);
    await markOperationPending(
      testDatabase.database,
      householdA,
      "stock-action-first",
      "Temporary network error",
      new Date("2026-11-21T09:10:00.000Z"),
    );
    await markOperationPending(
      testDatabase.database,
      householdA,
      "stock-action-first",
      "Must not replace current error",
      new Date("2026-11-21T09:20:00.000Z"),
    );

    const retried = await outboxOperation(testDatabase.database, householdA, "stock-action-first");
    assert.equal(retried?.state, "pending");
    assert.equal(retried?.attempts, 1);
    assert.equal(retried?.last_error, "Temporary network error");
    assert.equal(retried?.next_retry_at, "2026-11-21T09:10:05.000Z");
    assert.deepEqual(
      await pendingOutbox(testDatabase.database, householdA, {
        includeScheduled: false,
        now: new Date("2026-11-21T09:10:04.999Z"),
      }),
      [],
    );
    assert.deepEqual(
      (await pendingOutbox(testDatabase.database, householdA, {
        includeScheduled: false,
        now: new Date("2026-11-21T09:10:05.000Z"),
      })).map((row) => row.operation_id),
      ["stock-action-first", "stock-action-second", "stock-action-third"],
    );

    assert.equal(await markOperationSending(testDatabase.database, householdA, "stock-action-second"), true);
    await markOperationFailed(testDatabase.database, householdA, "stock-action-second", "Revision conflict");
    assert.equal(await markOperationSending(testDatabase.database, householdA, "stock-action-second"), false);

    assert.equal(await markOperationSending(testDatabase.database, householdA, "stock-action-third"), true);
    await recoverInterruptedOperations(testDatabase.database, householdA);

    const unresolved = await unresolvedOutbox(testDatabase.database, householdA);
    assert.deepEqual(unresolved.map((row) => [row.operation_id, row.state, row.attempts, row.last_error, row.next_retry_at]), [
      ["stock-action-first", "pending", 1, "Temporary network error", "2026-11-21T09:10:05.000Z"],
      ["stock-action-second", "failed", 1, "Revision conflict", null],
      ["stock-action-third", "pending", 1, "Interrupted while sending", null],
    ]);
    assert.deepEqual((await pendingOutbox(testDatabase.database, householdA)).map((row) => row.operation_id), [
      "stock-action-first",
    ]);
    assert.equal((await outboxOperation(testDatabase.database, householdAOtherMember, "stock-action-first"))?.state, "pending");
    assert.equal((await outboxOperation(testDatabase.database, householdB, "stock-action-first"))?.state, "pending");

    await assert.rejects(
      discardFailedOperation(testDatabase.database, householdA, "stock-action-first"),
      /no longer available for recovery/,
    );
    await clearOperation(testDatabase.database, householdA, "stock-action-first");
    assert.deepEqual(await pendingOutbox(testDatabase.database, householdA), []);
    const reviewed = await outboxOperation(testDatabase.database, householdA, "stock-action-second");
    assert.ok(reviewed);
    for (const changed of [{ payload_hash: "stale" }, { kind: "discard" }, { attempts: reviewed.attempts + 1 }]) {
      await assert.rejects(discardFailedOperation(testDatabase.database, householdA, "stock-action-second",
        { ...reviewed, ...changed }), /Review it again/);
    }
    await discardFailedOperation(testDatabase.database, householdA, "stock-action-second", reviewed);
    assert.deepEqual((await pendingOutbox(testDatabase.database, householdA)).map((row) => row.operation_id), [
      "stock-action-third",
    ]);
    assert.equal(await outboxOperation(testDatabase.database, householdA, "stock-action-second"), null);

    await clearOperation(testDatabase.database, householdA, "stock-action-third");
    assert.equal(await outboxOperation(testDatabase.database, householdA, "stock-action-third"), null);
  } finally {
    testDatabase.close();
  }
});

test("review control telemetry never blocks later state-changing outbox work", async () => {
  const testDatabase = await openMigratedDatabase();
  try {
    await enqueueOperation(testDatabase.database, householdA, {
      operationId: "review-control-first",
      kind: "receipt_review_control_press",
      payload: { draftId: "draft-a", action: "save_reviewed_amount" },
      eventAt: "2026-11-21T09:30:00.000Z",
    });
    await enqueueOperation(testDatabase.database, householdA, {
      operationId: "stock-action-after-control",
      kind: "stock_action",
      payload: { lotId: "lot-apple", quantity: 1, unit: "piece" },
      eventAt: "2026-11-21T09:31:00.000Z",
    });

    assert.deepEqual((await pendingOutbox(testDatabase.database, householdA)).map((row) => row.operation_id), [
      "stock-action-after-control",
      "review-control-first",
    ]);

    assert.equal(await markOperationSending(testDatabase.database, householdA, "review-control-first"), true);
    await markOperationFailed(testDatabase.database, householdA, "review-control-first", "Telemetry rejected");

    assert.deepEqual((await pendingOutbox(testDatabase.database, householdA)).map((row) => row.operation_id), [
      "stock-action-after-control",
    ]);
  } finally {
    testDatabase.close();
  }
});

test("household transfer snapshots unresolved outbox work in replay order without leaking other scopes", async () => {
  const testDatabase = await openMigratedDatabase();
  try {
    await enqueueOperation(testDatabase.database, householdA, {
      operationId: "transfer-consume-1",
      kind: "consume",
      payload: { lotId: "lot-apple", quantity: 1, unit: "piece" },
      eventAt: "2026-11-29T10:00:00.000Z",
    });
    await enqueueOperation(testDatabase.database, householdA, {
      operationId: "transfer-discard-1",
      kind: "discard",
      payload: { lotId: "lot-banana", quantity: 1, unit: "piece" },
      eventAt: "2026-11-29T10:01:00.000Z",
    });
    await enqueueOperation(testDatabase.database, householdA, {
      operationId: "transfer-correction-1",
      kind: "correction",
      payload: { lotId: "lot-orange", correctedRemaining: 3, unit: "piece" },
      eventAt: "2026-11-29T10:02:00.000Z",
    });
    await enqueueOperation(testDatabase.database, householdAOtherMember, {
      operationId: "other-member-transfer-work",
      kind: "consume",
      payload: { lotId: "lot-pear", quantity: 1, unit: "piece" },
      eventAt: "2026-11-29T09:59:00.000Z",
    });
    await enqueueOperation(testDatabase.database, householdB, {
      operationId: "other-household-transfer-work",
      kind: "consume",
      payload: { lotId: "lot-grape", quantity: 1, unit: "piece" },
      eventAt: "2026-11-29T09:58:00.000Z",
    });

    assert.equal(await markOperationSending(testDatabase.database, householdA, "transfer-consume-1"), true);
    assert.equal(await markOperationSending(testDatabase.database, householdA, "transfer-discard-1"), true);
    await markOperationFailed(testDatabase.database, householdA, "transfer-discard-1", "Revision conflict");

    const snapshot = await snapshotHouseholdTransferPendingOutbox(testDatabase.database, householdA);
    assert.deepEqual(
      snapshot.map((operation) => [
        operation.operationId,
        operation.kind,
        operation.state,
        operation.attempts,
        operation.lastError,
        operation.createdAt,
      ]),
      [
        ["transfer-consume-1", "consume", "pending", 1, "Interrupted while sending", "2026-11-29T10:00:00.000Z"],
        ["transfer-discard-1", "discard", "failed", 1, "Revision conflict", "2026-11-29T10:01:00.000Z"],
        ["transfer-correction-1", "correction", "pending", 0, null, "2026-11-29T10:02:00.000Z"],
      ],
    );
  } finally {
    testDatabase.close();
  }
});

test("household transfer snapshots both media-backed pending receipt operations", async () => {
  const testDatabase = await openMigratedDatabase();
  try {
    await enqueueOperation(testDatabase.database, householdA, {
      operationId: "transfer-receipt-media-1",
      kind: "receipt_draft_create",
      payload: {
        sessionId: "session-transfer-media-1",
        uri: "file:///receipts/transfer-media-1.jpg",
        originalName: "transfer-media-1.jpg",
      },
      eventAt: "2026-11-29T10:03:00.000Z",
    });
    await enqueueOperation(testDatabase.database, householdA, {
      operationId: "transfer-recovery-media-1",
      kind: "receipt_recovery_photo_upload",
      payload: {
        draftId: "draft-transfer-media-1",
        photoId: "photo-transfer-media-1",
        uri: "file:///receipts/recovery-transfer-media-1.jpg",
        originalName: "recovery-transfer-media-1.jpg",
      },
      eventAt: "2026-11-29T10:04:00.000Z",
    });

    const snapshot = await snapshotHouseholdTransferPendingOutbox(testDatabase.database, householdA);
    assert.equal(snapshot.length, 2);
    assert.deepEqual(snapshot.map((operation) => [operation.operationId, operation.kind]), [
      ["transfer-receipt-media-1", "receipt_draft_create"],
      ["transfer-recovery-media-1", "receipt_recovery_photo_upload"],
    ]);
    assert.equal(JSON.parse(snapshot[0]!.payloadJson).uri, "file:///receipts/transfer-media-1.jpg");
    assert.equal(JSON.parse(snapshot[1]!.payloadJson).uri, "file:///receipts/recovery-transfer-media-1.jpg");
  } finally {
    testDatabase.close();
  }
});

test("household transfer round-trips receipt telemetry as non-media pending work", async () => {
  const source = await openMigratedDatabase();
  const destinationPath = temporaryDatabasePath();
  let destination: TestDatabase | null = null;
  try {
    await enqueueOperation(source.database, householdA, {
      operationId: "transfer-receipt-retry-1",
      kind: "receipt_retry_action",
      payload: { action: "queued_changes" },
      eventAt: "2026-12-02T09:00:00.000Z",
    });
    await enqueueOperation(source.database, householdA, {
      operationId: "transfer-receipt-review-control-1",
      kind: "receipt_review_control_press",
      payload: { draftId: "draft-transfer-review-control-1", action: "save_printed_total" },
      eventAt: "2026-12-02T09:01:00.000Z",
    });

    const operations = await snapshotHouseholdTransferPendingOutbox(source.database, householdA);
    assert.deepEqual(operations.map((operation) => [operation.operationId, operation.kind]), [
      ["transfer-receipt-retry-1", "receipt_retry_action"],
      ["transfer-receipt-review-control-1", "receipt_review_control_press"],
    ]);
    const pendingState = { content: "mobile_outbox_v1" as const, memberId: householdA.memberId, operations };

    destination = await openMigratedDatabase(destinationPath.filename);
    assert.deepEqual(
      await restoreHouseholdTransferPendingOutbox(destination.database, householdA, pendingState),
      { inserted: 2, existing: 0 },
    );
    const restored = await outboxOperation(destination.database, householdA, "transfer-receipt-retry-1");
    assert.equal(restored?.kind, "receipt_retry_action");
    assert.deepEqual(JSON.parse(restored!.payload_json), { action: "queued_changes" });
    assert.equal(restored?.event_at, "2026-12-02T09:00:00.000Z");
    const restoredControl = await outboxOperation(destination.database, householdA, "transfer-receipt-review-control-1");
    assert.equal(restoredControl?.kind, "receipt_review_control_press");
    assert.deepEqual(JSON.parse(restoredControl!.payload_json), {
      action: "save_printed_total",
      draftId: "draft-transfer-review-control-1",
    });
    assert.equal(restoredControl?.event_at, "2026-12-02T09:01:00.000Z");
  } finally {
    source.close();
    destination?.close();
    destinationPath.cleanup();
  }
});

test("household transfer restore is restart-durable, idempotent, scoped, and rejects identity conflicts", async () => {
  const source = await openMigratedDatabase();
  const destinationPath = temporaryDatabasePath();
  let destination: TestDatabase | null = null;
  let reopened: TestDatabase | null = null;
  try {
    await enqueueOperation(source.database, householdA, {
      operationId: "restore-consume-1",
      kind: "consume",
      payload: { lotId: "lot-apple", quantity: 1, unit: "piece" },
      eventAt: "2026-11-29T11:00:00.000Z",
    });
    await enqueueOperation(source.database, householdA, {
      operationId: "restore-discard-1",
      kind: "discard",
      payload: { lotId: "lot-banana", quantity: 1, unit: "piece" },
      eventAt: "2026-11-29T11:01:00.000Z",
    });
    assert.equal(await markOperationSending(source.database, householdA, "restore-consume-1"), true);
    await markOperationPending(
      source.database,
      householdA,
      "restore-consume-1",
      "Temporary network error",
      new Date("2026-11-29T11:02:00.000Z"),
    );
    assert.equal(await markOperationSending(source.database, householdA, "restore-discard-1"), true);
    await markOperationFailed(source.database, householdA, "restore-discard-1", "Needs review");
    const operations = await snapshotHouseholdTransferPendingOutbox(source.database, householdA);
    const pendingState = { content: "mobile_outbox_v1" as const, memberId: householdA.memberId, operations };

    destination = await openMigratedDatabase(destinationPath.filename);
    assert.deepEqual(
      await restoreHouseholdTransferPendingOutbox(destination.database, householdA, pendingState),
      { inserted: 2, existing: 0 },
    );
    assert.deepEqual(
      await restoreHouseholdTransferPendingOutbox(destination.database, householdA, pendingState),
      { inserted: 0, existing: 2 },
    );
    await assert.rejects(
      restoreHouseholdTransferPendingOutbox(destination.database, householdAOtherMember, pendingState),
      /belongs to another member/,
    );

    destination.close();
    destination = null;
    reopened = await openMigratedDatabase(destinationPath.filename);
    assert.deepEqual(
      (await unresolvedOutbox(reopened.database, householdA)).map((row) => [
        row.operation_id,
        row.state,
        row.attempts,
        row.last_error,
        row.next_retry_at,
      ]),
      [
        ["restore-consume-1", "pending", 1, "Temporary network error", null],
        ["restore-discard-1", "failed", 1, "Needs review", null],
      ],
    );

    await reopened.database.runAsync(
      "UPDATE outbox_items SET payload_json='{}' WHERE household_id=? AND member_id=? AND operation_id=?",
      householdA.householdId,
      householdA.memberId,
      "restore-consume-1",
    );
    await assert.rejects(
      restoreHouseholdTransferPendingOutbox(reopened.database, householdA, pendingState),
      /conflicts with existing local work/,
    );
  } finally {
    source.close();
    destination?.close();
    reopened?.close();
    destinationPath.cleanup();
  }
});

test("household transfer restore reconstructs the active pending receipt session", async () => {
  const source = await openMigratedDatabase();
  const destinationPath = temporaryDatabasePath();
  let destination: TestDatabase | null = null;
  let reopened: TestDatabase | null = null;
  try {
    const sourceSession = await createReceiptSession(source.database, householdA, {
      uri: "file:///receipts/transferred-incomplete.jpg",
      name: "transferred-incomplete.jpg",
    });
    const operationId = `receipt-draft:${sourceSession.id}`;
    await enqueueOperation(source.database, householdA, {
      operationId,
      kind: "receipt_draft_create",
      payload: {
        sessionId: sourceSession.id,
        uri: sourceSession.source_uri,
        originalName: sourceSession.source_name,
      },
      eventAt: "2026-11-30T23:00:00.000Z",
    });
    const pendingState = {
      content: "mobile_outbox_v1" as const,
      memberId: householdA.memberId,
      operations: await snapshotHouseholdTransferPendingOutbox(source.database, householdA),
    };

    destination = await openMigratedDatabase(destinationPath.filename);
    assert.deepEqual(
      await restoreHouseholdTransferPendingOutbox(destination.database, householdA, pendingState),
      { inserted: 1, existing: 0 },
    );
    const restoredSession = await activeReceiptSession(destination.database, householdA);
    assert.equal(restoredSession?.id, sourceSession.id);
    assert.equal(restoredSession?.source_uri, sourceSession.source_uri);
    assert.equal(restoredSession?.source_name, sourceSession.source_name);
    assert.equal(restoredSession?.status, "selected");
    assert.equal(restoredSession?.server_draft_id, null);
    assert.equal(restoredSession?.updated_at, pendingState.operations[0]!.createdAt);
    assert.deepEqual(
      await restoreHouseholdTransferPendingOutbox(destination.database, householdA, pendingState),
      { inserted: 0, existing: 1 },
    );

    destination.close();
    destination = null;
    reopened = await openMigratedDatabase(destinationPath.filename);
    assert.equal((await activeReceiptSession(reopened.database, householdA))?.id, sourceSession.id);

    await clearOperation(reopened.database, householdA, operationId);
    await completeReceiptSession(reopened.database, householdA, sourceSession.id);
    assert.equal(await activeReceiptSession(reopened.database, householdA), null);
    assert.deepEqual(
      await restoreHouseholdTransferPendingOutbox(reopened.database, householdA, pendingState),
      { inserted: 0, existing: 1 },
    );
    assert.equal(await outboxOperation(reopened.database, householdA, operationId), null);
    assert.equal(await activeReceiptSession(reopened.database, householdA), null);
  } finally {
    source.close();
    destination?.close();
    reopened?.close();
    destinationPath.cleanup();
  }
});

test("failed receipt confirmation recovery is atomic and rotates only the reviewed session operation", async () => {
  const testDatabase = await openMigratedDatabase();
  try {
    const session = await createReceiptSession(testDatabase.database, householdA, {
      uri: "file:///receipts/receipt-2.jpg",
      name: "receipt-2.jpg",
    });
    await markReceiptForReview(testDatabase.database, householdA, {
      sessionId: session.id,
      serverDraftId: "draft-2",
    });
    await enqueueOperation(testDatabase.database, householdA, {
      operationId: "confirm:draft-2",
      kind: "confirm_purchase",
      payload: {
        sessionId: session.id,
        draftId: "draft-2",
        reviewRevision: 1,
        productMatchRevision: 1,
        lineIds: ["line-2"],
      },
    });
    await markOperationSending(testDatabase.database, householdA, "confirm:draft-2");
    await markOperationFailed(testDatabase.database, householdA, "confirm:draft-2", "Revision conflict");

    await assert.rejects(discardFailedOperation(testDatabase.database, householdA, "confirm:draft-2"), /confirmation/i);
    assert.equal((await outboxOperation(testDatabase.database, householdA, "confirm:draft-2"))?.state, "failed");

    testDatabase.failNextRunContaining("UPDATE receipt_sessions");
    await assert.rejects(
      recoverFailedReceiptConfirmation(testDatabase.database, householdA, session.id),
      /Injected SQLite failure/,
    );
    assert.equal((await outboxOperation(testDatabase.database, householdA, "confirm:draft-2"))?.state, "failed");
    assert.equal((await receiptSession(testDatabase.database, householdA, session.id))?.confirm_operation_id, "confirm:draft-2");

    const replacementOperationId = await recoverFailedReceiptConfirmation(testDatabase.database, householdA, session.id);
    assert.notEqual(replacementOperationId, "confirm:draft-2");
    assert.equal(await outboxOperation(testDatabase.database, householdA, "confirm:draft-2"), null);
    assert.equal((await receiptSession(testDatabase.database, householdA, session.id))?.confirm_operation_id, replacementOperationId);
  } finally {
    testDatabase.close();
  }
});

test("completing receipt sessions preserves history and does not clear a newer active session", async () => {
  const testDatabase = await openMigratedDatabase();
  try {
    const snapshot: ReviewDraft = {
      id: "first-draft", storeName: "Cache Market", purchasedAt: "2026-12-10T12:00:00.000Z",
      currency: "EUR", printedTotal: eur(310), parser: { provider: "test", version: "1" },
      lines: [{ id: "line-1", sequence: 1, rawText: "BANANAS", role: "stock", paidAmount: eur(310) }],
      status: "review", reviewRevision: 4, productMatchRevision: 2,
    };
    const first = await createReceiptSession(testDatabase.database, householdA, {
      uri: "file:///receipts/first.jpg",
      name: "first.jpg",
    });
    const second = await createReceiptSession(testDatabase.database, householdA, {
      uri: "file:///receipts/second.jpg",
      name: "second.jpg",
    });
    await markReceiptForReview(testDatabase.database, householdA, { sessionId: first.id, serverDraftId: snapshot.id });
    await markReceiptForReview(testDatabase.database, householdA, { sessionId: second.id, serverDraftId: "second-draft" });
    await saveReceiptReviewSnapshot(testDatabase.database, householdA, snapshot);
    await saveReceiptReviewSnapshot(testDatabase.database, householdA, { ...snapshot, id: "second-draft" });
    await saveReceiptReviewSnapshot(testDatabase.database, householdAOtherMember, snapshot);

    await completeReceiptSession(testDatabase.database, householdA, first.id);
    assert.equal((await activeReceiptSession(testDatabase.database, householdA))?.id, second.id);
    assert.equal((await receiptSession(testDatabase.database, householdA, first.id))?.status, "confirmed");
    assert.equal((await receiptSession(testDatabase.database, householdA, second.id))?.status, "review");
    assert.equal(await readReceiptReviewSnapshot(testDatabase.database, householdA, snapshot.id), null);
    assert.equal((await readReceiptReviewSnapshot(testDatabase.database, householdA, "second-draft"))?.id, "second-draft");
    assert.equal((await readReceiptReviewSnapshot(testDatabase.database, householdAOtherMember, snapshot.id))?.id, snapshot.id);

    await completeReceiptSession(testDatabase.database, householdA, second.id);
    assert.equal(await readReceiptReviewSnapshot(testDatabase.database, householdA, "second-draft"), null);
    assert.equal(await activeReceiptSession(testDatabase.database, householdA), null);
    assert.equal((await receiptSession(testDatabase.database, householdA, first.id))?.source_name, "first.jpg");
    assert.equal((await receiptSession(testDatabase.database, householdA, second.id))?.source_name, "second.jpg");
  } finally {
    testDatabase.close();
  }
});

const manualEvidence = {
  storeName: "Local market", purchasedAt: "2026-12-02T10:00:00.000Z", printedTotalMinor: 399,
  lines: [{ label: "Apples", quantity: { value: 0.75, unit: "kg" as const }, paidMinor: 399 }],
};

test("manual purchase creation is atomic, scoped, and transferable across restarts", async () => {
  const source = await openMigratedDatabase();
  const destinationPath = temporaryDatabasePath();
  let destination = await openMigratedDatabase(destinationPath.filename);
  try {
    source.failNextRunContaining("INSERT OR REPLACE INTO local_meta");
    await assert.rejects(createManualReceiptSession(source.database, householdA, manualEvidence));
    assert.equal(await activeReceiptSession(source.database, householdA), null);
    assert.equal((await unresolvedOutbox(source.database, householdA)).length, 0);
    const session = await createManualReceiptSession(source.database, householdA, manualEvidence);
    const operationId = `receipt-manual:${session.id}`;
    await assert.rejects(createManualReceiptSession(source.database, householdA, manualEvidence));
    await assert.rejects(createReceiptSession(source.database, householdA, { uri: "file:///image.jpg", name: "image.jpg" }));
    assert.equal(await activeReceiptSession(source.database, householdAOtherMember), null);
    const operations = await snapshotHouseholdTransferPendingOutbox(source.database, householdA);
    assert.equal(operations.length, 1);
    assert.equal(operations[0]?.operationId, operationId);
    assert.deepEqual(JSON.parse(operations[0]!.payloadJson), { sessionId: session.id, evidence: manualEvidence });
    const pending = { content: "mobile_outbox_v1" as const, memberId: householdA.memberId, operations };
    assert.deepEqual(await restoreHouseholdTransferPendingOutbox(destination.database, householdA, pending), { inserted: 1, existing: 0 });
    destination.close();
    destination = await openMigratedDatabase(destinationPath.filename);
    assert.equal((await activeReceiptSession(destination.database, householdA))?.source_uri, "manual:purchase");
    assert.deepEqual(await restoreHouseholdTransferPendingOutbox(destination.database, householdA, pending), { inserted: 0, existing: 1 });
    await markReceiptForReview(destination.database, householdA, { sessionId: session.id, serverDraftId: "draft-manual" });
    await assert.rejects(markReceiptForReview(destination.database, householdA, { sessionId: session.id, serverDraftId: "different-draft" }));
    await completeReceiptSession(destination.database, householdA, session.id);
    await clearOperation(destination.database, householdA, operationId);
    assert.deepEqual(await restoreHouseholdTransferPendingOutbox(destination.database, householdA, pending), { inserted: 0, existing: 1 });
    assert.equal(await activeReceiptSession(destination.database, householdA), null);
    assert.equal((await unresolvedOutbox(destination.database, householdA)).length, 0);
  } finally {
    source.close();
    destination.close();
    destinationPath.cleanup();
  }
});


test("discarding a rejected manual purchase is atomic and protects bound sessions", async () => {
  const db = await openMigratedDatabase();
  try {
    const session = await createManualReceiptSession(db.database, householdA, manualEvidence);
    const id = `receipt-manual:${session.id}`;
    assert.equal(await markOperationSending(db.database, householdA, id), true);
    await markOperationFailed(db.database, householdA, id, "Invalid evidence");
    await assert.rejects(discardFailedOperation(db.database, householdAOtherMember, id));
    db.failNextRunContaining("DELETE FROM outbox_items");
    await assert.rejects(discardFailedOperation(db.database, householdA, id));
    assert.equal((await activeReceiptSession(db.database, householdA))?.id, session.id);
    assert.equal((await outboxOperation(db.database, householdA, id))?.state, "failed");
    await discardFailedOperation(db.database, householdA, id);
    assert.equal(await activeReceiptSession(db.database, householdA), null);
    assert.equal((await unresolvedOutbox(db.database, householdA)).length, 0);
    const bound = await createManualReceiptSession(db.database, householdA, manualEvidence);
    const boundId = `receipt-manual:${bound.id}`;
    await markReceiptForReview(db.database, householdA, { sessionId: bound.id, serverDraftId: "bound-draft" });
    assert.equal(await markOperationSending(db.database, householdA, boundId), true);
    await markOperationFailed(db.database, householdA, boundId, "Rejected");
    await assert.rejects(discardFailedOperation(db.database, householdA, boundId));
    assert.equal((await activeReceiptSession(db.database, householdA))?.server_draft_id, "bound-draft");
  } finally { db.close(); }
});


test("failed image recovery atomically replaces its command and survives restart and transfer", async () => {
  const dbPath = temporaryDatabasePath();
  let source = await openMigratedDatabase(dbPath.filename);
  const target = await openMigratedDatabase();
  try {
    const session = await createReceiptSession(source.database, householdA, { uri: "file:///receipt.jpg", name: "receipt.jpg" });
    const imageId = `receipt-draft:${session.id}`;
    const recoveryId = `receipt-manual-recovery:${session.id}`;
    const expectedSource = { uri: session.source_uri, name: session.source_name };
    const image = {
      operationId: imageId,
      kind: "receipt_draft_create",
      payload: { sessionId: session.id, uri: session.source_uri, originalName: session.source_name },
      eventAt: "2026-12-02T10:00:00.000Z",
    };
    await enqueueOperation(source.database, householdA, image);
    await enqueueOperation(source.database, householdA, { operationId: "later", kind: "consume", payload: {}, eventAt: "2026-12-02T10:01:00.000Z" });
    await assert.rejects(queueManualReceiptRecovery(source.database, householdAOtherMember, session.id, manualEvidence, expectedSource));
    await markOperationSending(source.database, householdA, imageId);
    await assert.rejects(queueManualReceiptRecovery(source.database, householdA, session.id, manualEvidence, expectedSource), /analysis must finish/);
    await markOperationFailed(source.database, householdA, imageId, "OCR failed");
    await replaceReceiptDraftCreatePayload(source.database, householdA, { operationId: imageId, sessionId: session.id, uri: "file:///wrong.jpg", originalName: "wrong.jpg" });
    await assert.rejects(queueManualReceiptRecovery(source.database, householdA, session.id, manualEvidence, expectedSource), /differs from the original/);
    await replaceReceiptDraftCreatePayload(source.database, householdA, { operationId: imageId, sessionId: session.id, uri: session.source_uri, originalName: session.source_name });
    await markOperationSending(source.database, householdA, imageId);
    await markOperationFailed(source.database, householdA, imageId, "OCR failed");
    const before = await outboxOperation(source.database, householdA, imageId);
    await assert.rejects(queueManualReceiptRecovery(source.database, householdA, session.id, manualEvidence, { ...expectedSource, uri: "file:///stale.jpg" }), /source|changed/i);
    assert.deepEqual(await outboxOperation(source.database, householdA, imageId), before);
    assert.equal((await activeReceiptSession(source.database, householdA))?.id, session.id);
    assert.equal(await outboxOperation(source.database, householdA, recoveryId), null);
    source.failNextRunContaining("UPDATE outbox_items SET operation_id");
    await assert.rejects(queueManualReceiptRecovery(source.database, householdA, session.id, manualEvidence, expectedSource));
    assert.equal((await outboxOperation(source.database, householdA, imageId))?.state, "failed");
    assert.equal(await outboxOperation(source.database, householdA, recoveryId), null);
    const recovery = await queueManualReceiptRecovery(source.database, householdA, session.id, manualEvidence, expectedSource);
    assert.equal(recovery.pending_manual_recovery, 1);
    await queueManualReceiptRecovery(source.database, householdA, session.id, manualEvidence, expectedSource);
    await assert.rejects(queueManualReceiptRecovery(source.database, householdA, session.id, { ...manualEvidence, storeName: "Changed" }, expectedSource), /different purchase evidence/);
    await assert.rejects(enqueueOperation(source.database, householdA, image));
    await assert.rejects(createReceiptSession(source.database, householdA, { uri: "file:///other.jpg", name: "other.jpg" }));
    source.close();
    source = await openMigratedDatabase(dbPath.filename);
    assert.equal((await activeReceiptSession(source.database, householdA))?.pending_manual_recovery, 1);
    const operations = await snapshotHouseholdTransferPendingOutbox(source.database, householdA);
    assert.deepEqual(operations.map((operation) => operation.operationId), [recoveryId, "later"]);
    assert.equal(operations[0]?.createdAt, image.eventAt);
    const pending = { content: "mobile_outbox_v1" as const, memberId: householdA.memberId, operations };
    assert.deepEqual(await restoreHouseholdTransferPendingOutbox(target.database, householdA, pending), { inserted: 2, existing: 0 });
    assert.equal((await activeReceiptSession(target.database, householdA))?.pending_manual_recovery, 1);
    assert.deepEqual(await restoreHouseholdTransferPendingOutbox(target.database, householdA, pending), { inserted: 0, existing: 2 });
    await markOperationSending(target.database, householdA, recoveryId);
    await markOperationFailed(target.database, householdA, recoveryId, "Invalid recovery payload");
    await discardFailedOperation(target.database, householdA, recoveryId);
    assert.equal(await outboxOperation(target.database, householdA, recoveryId), null);
    const restored = await outboxOperation(target.database, householdA, imageId);
    assert.equal(restored?.state, "pending");
    assert.equal(restored?.attempts, 1);
    assert.deepEqual(JSON.parse(restored!.payload_json), image.payload);
    assert.deepEqual((await snapshotHouseholdTransferPendingOutbox(target.database, householdA)).map((operation) => operation.operationId), [imageId, "later"]);
    await clearOperation(target.database, householdA, imageId);
    await markReceiptForReview(target.database, householdA, { sessionId: session.id, serverDraftId: "draft:canonical" });
    await assert.rejects(enqueueOperation(target.database, householdA, image));
  } finally { source.close(); target.close(); dbPath.cleanup(); }
});


function queuedNativeSubmission(sessionId: string) {
  return createNativeReceiptSubmission({
    intakeId: sessionId,
    purchaseDay: "2026-12-02",
    sourceSha256: "a".repeat(64),
    sourceContentType: "image/jpeg",
    sourceSizeBytes: 123,
    native: {
      engine: "mlkit-latin-bundled",
      imageWidth: 1000,
      imageHeight: 2000,
      rotationDegrees: 0,
      coordinateSystem: "mlkit-image-pixels",
      lines: [{
        id: "line-1",
        text: "SUMME",
        bounds: { left: 100, top: 1700, right: 400, bottom: 1800 },
        corners: null,
        confidence: null,
        elements: [],
      }],
    } satisfies NativeReceiptOcrResult,
  });
}

test("restoring native media rebinds only matching bytes and preserves the queued OCR attempt", async () => {
  const h = await openMigratedDatabase();
  try {
    const db = h.database;
    const suffix = ".heic-" + "c".repeat(64) + ".jpg";
    const session = await createReceiptSession(db, householdA, {
      uri: "file:///receipt-sources/receipt-old" + suffix, name: "original.jpg",
    });
    const operationId = `receipt-draft:${session.id}`;
    const nativeSubmission = queuedNativeSubmission(session.id);
    const payload = { sessionId: session.id, uri: session.source_uri, originalName: session.source_name, nativeSubmission };
    await enqueueOperation(db, householdA, { operationId, kind: "receipt_native_create", payload });
    await markOperationSending(db, householdA, operationId);
    const digest = { sha256: nativeSubmission.imageSha256, sizeBytes: 123, contentType: "image/jpeg" as const };
    const source = { uri: "file:///receipt-sources/receipt-new" + suffix, name: "renamed.jpg", digest };
    const restore = (replacement = source) => replaceReceiptSessionSource(db, householdA, session.id, replacement);
    await assert.rejects(restore(), /being sent/);
    await markOperationFailed(db, householdA, operationId, "missing media");
    const before = (await outboxOperation(db, householdA, operationId))!;
    await assert.rejects(restore({ ...source, uri: "file:///other.jpg" }), /match/);
    await assert.rejects(restore({ ...source, uri: source.uri.replace("c".repeat(64), "d".repeat(64)) }), /match/);
    await assert.rejects(replaceReceiptSessionSource(db, householdA, session.id, {
      ...source, digest: { ...digest, contentType: "image/png" },
    }), /match/);
    await assert.rejects(restore({ ...source, digest: { ...digest, sha256: "b".repeat(64) } }), /match/);
    await assert.rejects(restore({ ...source, digest: { ...digest, sizeBytes: 124 } }), /match/);
    h.failNextRunContaining("UPDATE receipt_sessions");
    await assert.rejects(restore(), /Injected SQLite failure/);
    assert.equal((await activeReceiptSession(db, householdA))?.source_uri, session.source_uri);
    assert.deepEqual(await outboxOperation(db, householdA, operationId), before);

    const restored = await restore();
    assert.equal(restored.source_uri, source.uri);
    assert.equal(restored.source_name, session.source_name);
    const expected = serializeOutboxPayload({ ...payload, uri: source.uri });
    assert.deepEqual({ ...await outboxOperation(db, householdA, operationId) }, {
      ...before, state: "pending", last_error: null, next_retry_at: null,
      payload_json: expected.payloadJson, payload_hash: expected.payloadHash,
    });
  } finally { h.close(); }
});

test("failed native receipt recovery replaces its durable evidence atomically", async () => {
  const h = await openMigratedDatabase();
  try {
    const session = await createReceiptSession(h.database, householdA, { uri: "file:///native.jpg", name: "native.jpg" });
    const nativeSubmission = queuedNativeSubmission(session.id);
    const imageId = `receipt-draft:${session.id}`;
    await enqueueOperation(h.database, householdA, {
      operationId: imageId,
      kind: "receipt_native_create",
      payload: { sessionId: session.id, uri: session.source_uri, originalName: session.source_name, nativeSubmission },
      eventAt: "2026-12-02T10:00:00.000Z",
    });
    const operations = await snapshotHouseholdTransferPendingOutbox(h.database, householdA);
    const original = operations[0]!;
    const restored = await openMigratedDatabase();
    try {
      const uri = "file:///restored/native.jpg";
      const rewritten = serializeOutboxPayload({ ...JSON.parse(original.payloadJson), uri });
      const pending = { content: "mobile_outbox_v1" as const, memberId: householdA.memberId,
        operations: [{ ...original, ...rewritten }] };
      await assert.rejects(restoreHouseholdTransferPendingOutbox(restored.database, householdA, {
        ...pending, operations: [{ ...original, kind: "receipt_draft_create" }],
      }), /Image-only/);
      assert.equal(await activeReceiptSession(restored.database, householdA), null);
      await restoreHouseholdTransferPendingOutbox(restored.database, householdA, pending);
      assert.equal((await activeReceiptSession(restored.database, householdA))?.source_uri, uri);
      const row = (await outboxOperation(restored.database, householdA, imageId))!;
      assert.equal(row.kind, "receipt_native_create");
      let sends = 0;
      const transport = createMobileReplayTransport({
        fetchReceiptIntakeStatus: async () => ({
          intakeId: session.id, state: "completed", draftId: "native-draft",
          nativeFingerprint: createHash("sha256").update(JSON.stringify(nativeSubmission)).digest("hex"),
          source: {
            originalName: "native.jpg", sha256: nativeSubmission.imageSha256,
            contentType: nativeSubmission.imageContentType, sizeBytes: nativeSubmission.imageSizeBytes,
          },
        }),
        fetchDraft: async (id) => ({ id } as ReviewDraft),
        retryAcceptedReceiptIntake: async () => assert.fail("must not retry remote extraction"),
        createImageDraft: async () => assert.fail("must not dispatch image-only"),
        createNativeImageDraft: async (args) => {
          assert.equal(args.uri, uri);
          assert.deepEqual(args.submission, nativeSubmission);
          if (++sends === 1) throw new Error("lost reply");
          return { id: "native-draft" };
        },
      });
      await assert.rejects(dispatchOutboxOperation(row, transport), /lost reply/);
      const replay = await dispatchOutboxOperation({ ...row, attempts: 1 }, transport);
      assert.equal(replay.kind, "receipt_draft_create");
      assert.deepEqual(replay.result, { id: "native-draft" });
      assert.equal(sends, 1);
    } finally { restored.close(); }
    await markOperationFailed(h.database, householdA, imageId, "Native OCR unresolved");
    await assert.rejects(queueManualReceiptRecovery(h.database, householdA, session.id, manualEvidence, {
      uri: "file:///other.jpg", name: session.source_name,
    }), /changed/);
    assert.ok(await outboxOperation(h.database, householdA, imageId));
    await queueManualReceiptRecovery(h.database, householdA, session.id, manualEvidence, {
      uri: session.source_uri, name: session.source_name,
    });
    assert.equal(await outboxOperation(h.database, householdA, imageId), null);
    const recovery = await outboxOperation(h.database, householdA, `receipt-manual-recovery:${session.id}`);
    assert.equal(recovery?.kind, "receipt_manual_intake_recover");
    assert.equal((await activeReceiptSession(h.database, householdA))?.pending_manual_recovery, 1);
    await queueManualReceiptRecovery(h.database, householdA, session.id, manualEvidence, {
      uri: session.source_uri, name: session.source_name,
    });
    const recoveryId = recovery!.operation_id;
    await dispatchOutboxOperation(recovery!, createMobileReplayTransport({
      fetchReceiptIntakeStatus: async () => ({
        intakeId: session.id, state: "failed",
        nativeFingerprint: createHash("sha256").update(JSON.stringify(nativeSubmission)).digest("hex"),
        source: { originalName: session.source_name, sha256: nativeSubmission.imageSha256,
          contentType: nativeSubmission.imageContentType, sizeBytes: nativeSubmission.imageSizeBytes },
      }),
      fetchDraft: async id => ({ id } as ReviewDraft),
      recoverFailedReceiptIntake: async (id, body) => {
        assert.equal(id, session.id);
        assert.deepEqual(body, { ...manualEvidence, operationId: recoveryId });
        return { id: "manual-draft" } as ReviewDraft;
      },
    }));
    const destination = await openMigratedDatabase();
    try {
      const [pending] = await snapshotHouseholdTransferPendingOutbox(h.database, householdA);
      const uri = "file:///restored/recovery.jpg";
      const rewritten = serializeOutboxPayload({ ...JSON.parse(pending!.payloadJson), uri });
      await restoreHouseholdTransferPendingOutbox(destination.database, householdA, {
        content: "mobile_outbox_v1", memberId: householdA.memberId, operations: [{ ...pending!, ...rewritten }],
      });
      await markOperationSending(destination.database, householdA, recoveryId);
      await markOperationFailed(destination.database, householdA, recoveryId, "Invalid manual entry");
      const replacePayload = async (data: unknown) => {
        const serialized = serializeOutboxPayload(data);
        await destination.database.runAsync(
          "UPDATE outbox_items SET payload_json=?,payload_hash=? WHERE operation_id=?",
          serialized.payloadJson, serialized.payloadHash, recoveryId,
        );
      };
      const saved = JSON.parse(rewritten.payloadJson);
      await replacePayload({ ...saved, nativeSubmission: { ...nativeSubmission, intakeId: "another-intake" } });
      await assert.rejects(discardFailedOperation(destination.database, householdA, recoveryId), /Android receipt evidence/);
      assert.equal(await outboxOperation(destination.database, householdA, imageId), null);
      await replacePayload({ ...saved, evidence: {} });
      await discardFailedOperation(destination.database, householdA, recoveryId);
      const retry = (await outboxOperation(destination.database, householdA, imageId))!;
      assert.equal(retry.kind, "receipt_native_create");
      assert.deepEqual(JSON.parse(retry.payload_json), {
        sessionId: session.id, originalName: session.source_name, uri, nativeSubmission,
      });
      assert.equal(retry.attempts, 1);
      assert.equal(await outboxOperation(destination.database, householdA, recoveryId), null);
    } finally { destination.close(); }
  } finally { h.close(); }
});


test("confirmed intake reconciliation rolls back queue and active session together before retry", async () => {
  const h = await openMigratedDatabase();
  try {
    const session = await createReceiptSession(h.database, householdA, { uri: "file:///confirmed.jpg", name: "confirmed.jpg" });
    const operationId = `receipt-draft:${session.id}`;
    await enqueueOperation(h.database, householdA, { operationId, kind: "receipt_draft_create", payload: { sessionId: session.id, uri: session.source_uri, originalName: session.source_name } });
    const args = { sessionId: session.id, operationId, serverDraftId: "draft-confirmed", confirmed: true, expected: { ...session, ...(await outboxOperation(h.database, householdA, operationId))! } };
    h.failNextRunContaining("DELETE FROM local_meta");
    await assert.rejects(reconcileReceiptDraftSession(h.database, householdA, args));
    assert.equal((await activeReceiptSession(h.database, householdA))?.status, "selected");
    assert.equal((await outboxOperation(h.database, householdA, operationId))?.state, "pending");
    const reconciled = await reconcileReceiptDraftSession(h.database, householdA, args);
    assert.equal(reconciled.status, "confirmed");
    assert.equal(reconciled.server_draft_id, "draft-confirmed");
    assert.equal(await outboxOperation(h.database, householdA, operationId), null);
    assert.equal(await activeReceiptSession(h.database, householdA), null);
  } finally { h.close(); }
});


test("intake reconciliation preserves a changed source or changed queued payload", async () => {
  const h = await openMigratedDatabase();
  try {
    const session = await createReceiptSession(h.database, householdA, { uri: "file:///original.jpg", name: "original.jpg" });
    const operationId = `receipt-draft:${session.id}`;
    const image = await enqueueOperation(h.database, householdA, {
      operationId, kind: "receipt_draft_create",
      payload: { sessionId: session.id, uri: session.source_uri, originalName: session.source_name },
    });
    const args = { sessionId: session.id, operationId, serverDraftId: "draft-canonical", expected: { ...session, ...image } };
    const replacement = { uri: "file:///replacement.jpg", name: "replacement.jpg" };
    const changed = await replaceReceiptSessionSource(h.database, householdA, session.id, replacement);
    await assert.rejects(reconcileReceiptDraftSession(h.database, householdA, args), /source changed/);
    assert.equal((await outboxOperation(h.database, householdA, operationId))?.payload_json, image.payload_json);
    const updated = await replaceReceiptDraftCreatePayload(h.database, householdA, {
      operationId, sessionId: session.id, uri: replacement.uri, originalName: replacement.name,
    });
    await assert.rejects(reconcileReceiptDraftSession(h.database, householdA, {
      ...args, expected: { ...changed, ...image },
    }), /operation .* changed during intake reconciliation/);
    assert.equal((await outboxOperation(h.database, householdA, operationId))?.payload_json, updated.payload_json);
    assert.equal((await activeReceiptSession(h.database, householdA))?.status, "selected");
    const reconciled = await reconcileReceiptDraftSession(h.database, householdA, {
      ...args, expected: { ...changed, ...updated },
    });
    assert.equal(reconciled.status, "review");
    assert.equal(await outboxOperation(h.database, householdA, operationId), null);
  } finally { h.close(); }
});
