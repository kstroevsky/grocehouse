import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { eur, type ReceiptDraft, type StocktakeSession } from "@groceries/domain";
import type { SQLiteDatabase } from "expo-sqlite";
import type { ConfirmDraftResult, PantryItem, RecoveryPhoto, ReviewDraft } from "../../api";
import type { AccessContext } from "../../household/accessContext";
import {
  activeReceiptSession,
  clearOperation,
  completeReceiptSession,
  createReceiptSession,
  createManualReceiptSession,
  discardFailedOperation,
  enqueueOperation,
  markOperationFailed,
  markOperationPending,
  markOperationSending,
  markReceiptForReview,
  outboxOperation,
  pendingOutbox,
  queueManualReceiptRecovery,
  readHouseholdReadCache,
  readPantryCache,
  receiptSession,
  receiptSourceOwned,
  recoverInterruptedOperations,
  readReceiptReviewSnapshot,
  renewReceiptConfirmationOperation,
  saveReceiptReviewSnapshot,
  replaceCachedStocktake,
  replacePantryCache,
  restoreHouseholdTransferPendingOutbox,
  snapshotHouseholdTransferPendingOutbox,
  type ReceiptSessionRow,
} from "../../localDb";
import { migrateLocalDatabase, type LocalMigrationDatabase } from "../../localDb/localDbMigrations";
import {
  createMobileOutboxReplayCoordinator,
  createMobileOutboxReplayCoordinatorFromBindings,
  type MobileOutboxReplayBindings,
} from "../../offline/mobileOutboxReplay";
import { createMobileQueuedChangesActionsFromBindings } from "../../offline/mobileQueuedChanges";
import {
  createMobileReplayTransport,
  createOutboxReplayCoordinator,
  dispatchMobileOutboxOperation,
} from "../../offline/outboxReplay";
import { dispatchOutboxOperation, serializeOutboxPayload, type ManualReceiptEvidence, type ReplayDispatchResult } from "../../offline/outbox";
import { manualReceiptOperationId } from "../../localDb/receiptSessionSource";
import { createReceiptIntakeWorkflow, type PendingRecoveryUpload } from "../../receipts/intake/receiptIntakeWorkflow";
import { createReceiptMediaActions } from "../../receipts/intake/receiptMediaActions";
import { createReceiptConfirmationWorkflow } from "../../receipts/review/receiptConfirmationWorkflow";
import { createMobileActionFeedbackActions } from "../../ui/mobileActionFeedback";

type SqliteValue = string | number | null;

interface TestDatabase {
  database: SQLiteDatabase & LocalMigrationDatabase;
  close(): void;
  failNextRunContaining(fragment: string): void;
}

const access: AccessContext = { householdId: "household-r07", memberId: "member-r07" };
const accessHeaders = {
  "x-groceries-household-id": access.householdId,
  "x-groceries-member-id": access.memberId,
};

function multipartPayload(bytes: Buffer, filename: string) {
  const boundary = "----groceries-r07-recovery";
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/jpeg\r\n\r\n`,
      ),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  };
}

function jpegUploadBytes(label: string): Buffer {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    Buffer.from(label),
    Buffer.from([0xff, 0xd9]),
  ]);
}

interface ApiInjectResponse {
  statusCode: number;
  body: string;
  json<T>(): T;
}

interface ApiTestServer {
  app: {
    inject(args: {
      method: string;
      url: string;
      headers?: Record<string, string>;
      payload?: unknown;
    }): Promise<ApiInjectResponse>;
    close(): Promise<void>;
  };
  db: {
    query<T extends Record<string, unknown>>(
      sql: string,
      params?: unknown[],
    ): Promise<{ rows: T[] }>;
  };
}

type ReceiptExtractor = (imagePath: string, draftId: string) => Promise<ReceiptDraft>;

async function createApiTestServer(receiptExtractor?: ReceiptExtractor, transferRoot?: string): Promise<ApiTestServer> {
  const moduleUrl = new URL("../../../../api/src/testing/testServer.ts", import.meta.url).href;
  const module = await import(moduleUrl) as {
    createTestServer(options?: {
      routeDependencies?: {
        receiptExtractor?: ReceiptExtractor;
        receiptExtractorIdentity?: { provider: string; model?: string; parserVersion?: string };
        householdTransferStore?: unknown;
      };
    }): Promise<ApiTestServer>;
  };
  const transferStore = transferRoot ? (await import(new URL(
    "../../../../api/src/household/householdTransferStore.ts", import.meta.url,
  ).href) as { createLocalHouseholdTransferStore(root: string): unknown }).createLocalHouseholdTransferStore(transferRoot) : undefined;
  const server = await module.createTestServer(receiptExtractor || transferStore ? {
    routeDependencies: {
      ...(receiptExtractor ? { receiptExtractor, receiptExtractorIdentity: { provider: "mobile-integration-test", parserVersion: "test-v1" } } : {}),
      ...(transferStore ? { householdTransferStore: transferStore } : {}),
    },
  } : undefined);
  const transferSeededAt = transferRoot ? "2026-11-26T01:00:00.000Z" : null;
  await server.db.query(
    "INSERT INTO households(id, display_name, created_at) VALUES($1,$2,COALESCE($3,CURRENT_TIMESTAMP))",
    [access.householdId, "R07 durable outbox", transferSeededAt],
  );
  await server.db.query(
    "INSERT INTO members(id, display_name, created_at) VALUES($1,$2,COALESCE($3,CURRENT_TIMESTAMP))",
    [access.memberId, "R07 durable outbox member", transferSeededAt],
  );
  await server.db.query(
    "INSERT INTO household_memberships(household_id, member_id, joined_at) VALUES($1,$2,COALESCE($3,CURRENT_TIMESTAMP))",
    [access.householdId, access.memberId, transferSeededAt],
  );
  return server;
}

function createTestDatabase(filename: string): TestDatabase {
  const native = new DatabaseSync(filename);
  let exclusiveTransactionActive = false;
  let nextRunFailure: string | null = null;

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
    failNextRunContaining: (fragment) => { nextRunFailure = fragment; },
  };
}

async function openMigratedDatabase(filename: string): Promise<TestDatabase> {
  const testDatabase = createTestDatabase(filename);
  await migrateLocalDatabase(testDatabase.database);
  return testDatabase;
}

function temporaryDatabasePath(): { filename: string; cleanup(): void } {
  const directory = mkdtempSync(join(tmpdir(), "groceries-r07-outbox-"));
  return {
    filename: join(directory, "groceries.db"),
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  };
}

function createForegroundReceiptHarness(
  database: SQLiteDatabase,
  initialSession: ReceiptSessionRow,
) {
  let currentSession: ReceiptSessionRow | null = initialSession;
  let currentDraft: ReviewDraft | null = null;
  let activeSessionId: string | null = initialSession.id;
  let activeDraftId: string | null = null;
  let busy = false;
  let error: string | null = null;
  let message: string | null = null;
  let screen: "intake" | "review" | "kitchen" = "intake";
  let replayThroughOperation: ((operationId: string) => Promise<ReplayDispatchResult | null>) | null = null;

  const state = {
    activeSessionId: () => activeSessionId,
    activeDraftId: () => activeDraftId,
    setActiveDraft: (draft: ReviewDraft | null) => {
      currentDraft = draft;
      activeDraftId = draft?.id ?? null;
    },
    setActiveSession: (session: ReceiptSessionRow | null) => {
      currentSession = session;
      activeSessionId = session?.id ?? null;
    },
    updateActiveDraft: (draft: ReviewDraft) => {
      if (activeDraftId === draft.id) currentDraft = draft;
    },
    updateRecoveryPhotos: () => undefined,
    updateRecoveryUpload: () => undefined,
    receiptSourceAvailable: () => true,
    recoveryPhotoSourceAvailable: () => true,
    releaseReceiptSource: () => undefined,
    releaseRecoveryPhotoSource: () => undefined,
    setMessage: (next: string | null) => {
      message = next;
    },
    setScreen: (next: "intake" | "review" | "kitchen") => {
      screen = next;
    },
  };

  const feedback = createMobileActionFeedbackActions({
    setBusy: (next) => {
      busy = next;
    },
    setMessage: state.setMessage,
    setError: (next) => {
      error = next;
    },
  });
  const intake = createReceiptIntakeWorkflow({
    currentSession: () => currentSession,
    currentDraft: () => currentDraft,
    activeSessionId: state.activeSessionId,
    activeDraftId: state.activeDraftId,
    isIntakeCurrent: () => screen === "intake",
    beginSessionTransition: () => ({ sessionId: activeSessionId, draftId: activeDraftId }),
    restoreSessionTransition: () => undefined,
    activateSession: (session) => state.setActiveSession(session),
    setActiveSession: (session) => state.setActiveSession(session),
    setActiveDraft: (draft) => state.setActiveDraft(draft),
    createManualSession: async () => { throw new Error("Unexpected manual session"); },
    fetchIntakeStatus: async () => { throw new Error("Unexpected intake status lookup"); },
    receiptSourceAvailable: () => true,
    matchesAcceptedReceiptSource: () => false,
    fetchDraft: async () => { throw new Error("Unexpected receipt review lookup"); },
    clearConfirmedReceipt: () => { throw new Error("Unexpected confirmed receipt"); },
    refreshRemote: async () => undefined,
    queueManualRecovery: async () => { throw new Error("Unexpected manual recovery"); },
    createSession: async () => {
      throw new Error("Unexpected receipt-session creation during replay regression test");
    },
    replaceSessionSource: async () => {
      throw new Error("Unexpected receipt-source replacement during replay regression test");
    },
    normalizeReceiptImage: async (source) => ({ uri: source.uri, originalName: source.originalName }),
    releaseNormalizedReceiptImage: () => undefined,
    retainReceiptSource: (source) => source,
    releaseReceiptSource: () => undefined,
    retainRecoveryPhotoSource: (source) => source,
    releaseRecoveryPhotoSource: () => undefined,
    nextClientId: () => "unused-photo",
    now: () => Date.parse("2026-11-24T14:30:00.000Z"),
    enqueueOperation: (operation) => enqueueOperation(database, access, operation),
    replaceQueuedReceiptDraftSource: async () => {
      throw new Error("Unexpected receipt-source queue replacement during replay regression test");
    },
    retryAcceptedReceiptIntake: async () => null,
    reconcileReceiptDraft: async () => {
      throw new Error("Unexpected receipt reconciliation during replay regression test");
    },
    replayThroughOperation: (operationId) => {
      if (!replayThroughOperation) throw new Error("Replay coordinator is not bound");
      return replayThroughOperation(operationId);
    },
    outboxOperation: (operationId) => outboxOperation(database, access, operationId),
    refreshLocal: async () => {
      currentSession = await receiptSession(database, access, initialSession.id);
    },
    setRecoveryUpload: () => undefined,
    setMessage: (next) => state.setMessage(next),
    setScreen: (next) => state.setScreen(next),
  });
  const mediaActions = createReceiptMediaActions({
    runBusy: feedback.runBusy,
    hasDraft: () => Boolean(currentDraft),
    requestCameraPermission: async () => ({ granted: true }),
    chooseImage: async () => ({ canceled: true }),
    takeImage: async () => ({ canceled: true }),
    intake,
  });

  return {
    replayState: state,
    bindReplay(replay: (operationId: string) => Promise<ReplayDispatchResult | null>) {
      replayThroughOperation = replay;
    },
    analyzeReceipt: mediaActions.analyzeReceipt,
    busy: () => busy,
    error: () => error,
    message: () => message,
    screen: () => screen,
    currentDraft: () => currentDraft,
  };
}

function partialConfirmation(operationId: string): ReplayDispatchResult {
  return {
    kind: "confirm_purchase",
    payload: {
      sessionId: "session-placeholder",
      draftId: "draft-r07",
      reviewRevision: 2,
      productMatchRevision: 3,
      lineIds: ["line-r07"],
    },
    result: {
      confirmation: {
        purchaseId: "purchase-r07",
        receiptDraftId: "draft-r07",
        lotCount: 1,
        movementCount: 1,
        priceCount: 1,
        confirmedLineIds: ["line-r07"],
        remainingLineCount: 1,
        fullyConfirmed: false,
      },
      pantry: [],
      operationId,
    },
  };
}

function replayApplication(database: SQLiteDatabase): MobileOutboxReplayBindings["application"] {
  let recoveryPhotos: RecoveryPhoto[] = [];
  let recoveryUpload: PendingRecoveryUpload | null = null;

  return {
    markReceiptForReview: (args) => markReceiptForReview(database, access, args),
    receiptSession: (id) => receiptSession(database, access, id),
    activeReceiptSession: () => activeReceiptSession(database, access),
    isActiveReceiptSession: () => false,
    replacePantryCache: (pantry) => replacePantryCache(database, access, pantry),
    renewReceiptConfirmationOperation: (id, expectedOperationId) => renewReceiptConfirmationOperation(
      database,
      access,
      id,
      expectedOperationId,
    ),
    completeReceiptSession: (id) => completeReceiptSession(database, access, id),
    releaseReceiptSource: () => undefined,
    isActiveReceiptDraft: () => false,
    replaceCachedStocktake: (stocktake) => replaceCachedStocktake(database, access, stocktake),
    activeDraftId: () => null,
    persistReceiptReviewDraft: (draft) => saveReceiptReviewSnapshot(database, access, draft),
    setActiveDraft: () => undefined,
    setActiveSession: () => undefined,
    updateActiveDraft: () => undefined,
    updateRecoveryPhotos: (update) => {
      recoveryPhotos = update(recoveryPhotos);
    },
    updateRecoveryUpload: (update) => {
      recoveryUpload = update(recoveryUpload);
    },
    setMessage: () => undefined,
    setScreen: () => undefined,
  };
}

function replayBindings(
  database: SQLiteDatabase,
  sessionId: string,
  dispatched: ReplayDispatchResult,
  options: { failClearOnce?: boolean } = {},
): MobileOutboxReplayBindings {
  let failClear = options.failClearOnce ?? false;

  if (dispatched.kind === "confirm_purchase") {
    dispatched.payload.sessionId = sessionId;
  }

  return {
    application: replayApplication(database),
    replay: {
      pendingRows: () => pendingOutbox(database, access),
      claim: (operationId) => markOperationSending(database, access, operationId),
      dispatch: async () => dispatched,
      clear: async (operationId) => {
        if (failClear) {
          failClear = false;
          throw new Error("Injected queue clear failure");
        }
        await clearOperation(database, access, operationId);
      },
      markFailed: (operationId, error) => markOperationFailed(database, access, operationId, error),
      markPending: (operationId, error) => markOperationPending(database, access, operationId, error),
      releaseRecoveryPhotoSource: () => undefined,
    },
  };
}

async function createConfirmedLot(server: ApiTestServer, intakeId: string) {
  const created = await server.app.inject({
    method: "POST",
    url: "/receipt-drafts/from-fixture",
    headers: accessHeaders,
    payload: { intakeId, fixtureId: "edeka", originalName: `${intakeId}.jpg` },
  });
  assert.equal(created.statusCode, 200, created.body);
  const draft = created.json<{
    draft: { id: string; reviewRevision: number; productMatchRevision: number };
  }>().draft;

  const confirmed = await server.app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`,
    headers: accessHeaders,
    payload: {
      operationId: `confirm-${intakeId}`,
      reviewRevision: draft.reviewRevision,
      productMatchRevision: draft.productMatchRevision,
    },
  });
  assert.equal(confirmed.statusCode, 200, confirmed.body);

  const pantry = await server.app.inject({
    method: "GET",
    url: "/pantry",
    headers: accessHeaders,
  });
  assert.equal(pantry.statusCode, 200, pantry.body);
  const lot = pantry.json<{
    pantry: Array<{ lotId: string; remaining: number; unit: "piece" | "g" | "ml" }>;
  }>().pantry.find((candidate) => candidate.remaining > 0);
  assert.ok(lot, "The receipt fixture should create at least one positive stock lot");
  return lot;
}

function transferredStockActionCoordinator(server: ApiTestServer, database: SQLiteDatabase) {
  return createMobileOutboxReplayCoordinatorFromBindings({
    application: replayApplication(database),
    replay: {
      pendingRows: () => pendingOutbox(database, access),
      claim: (id) => markOperationSending(database, access, id),
      dispatch: async (row) => {
        const payload = JSON.parse(row.payload_json) as {
          lotId: string;
          kind: "consume" | "discard";
          expectedRemaining?: number;
          quantity: number;
          unit: "piece" | "g" | "ml";
        };
        assert.equal(row.kind, payload.kind);
        const response = await server.app.inject({
          method: "POST",
          url: `/lots/${encodeURIComponent(payload.lotId)}/action`,
          headers: accessHeaders,
          payload: {
            operationId: row.operation_id,
            kind: payload.kind,
            ...(payload.expectedRemaining !== undefined ? { expectedRemaining: payload.expectedRemaining } : {}),
            quantity: payload.quantity,
            unit: payload.unit,
            eventAt: row.event_at,
          },
        });
        assert.equal(response.statusCode, 200, response.body);
        return { kind: "stock_action" as const, payload, result: response.json() };
      },
      clear: (id) => clearOperation(database, access, id),
      markFailed: (id, error) => markOperationFailed(database, access, id, error),
      markPending: (id, error) => markOperationPending(database, access, id, error),
      releaseRecoveryPhotoSource: () => undefined,
    },
  });
}

test("partial confirmation replay keeps one successor operation after queue clear failure and restart", async () => {
  const temporary = temporaryDatabasePath();
  let testDatabase = await openMigratedDatabase(temporary.filename);
  let sessionId = "";
  const operationId = "confirm:draft-r07";
  const dispatched = partialConfirmation(operationId);
  let successorOperationId = "";

  try {
    const session = await createReceiptSession(testDatabase.database, access, {
      uri: "file:///receipts/r07.jpg",
      name: "r07.jpg",
    });
    sessionId = session.id;
    await markReceiptForReview(testDatabase.database, access, {
      sessionId,
      serverDraftId: "draft-r07",
    });
    assert.equal((await receiptSession(testDatabase.database, access, sessionId))?.confirm_operation_id, operationId);

    await enqueueOperation(testDatabase.database, access, {
      operationId,
      kind: "confirm_purchase",
      payload: {
        sessionId,
        draftId: "draft-r07",
        reviewRevision: 2,
        productMatchRevision: 3,
        lineIds: ["line-r07"],
      },
      eventAt: "2026-11-23T12:00:00.000Z",
    });

    const firstReplay = createMobileOutboxReplayCoordinatorFromBindings(
      replayBindings(testDatabase.database, sessionId, dispatched, { failClearOnce: true }),
    );
    assert.equal(await firstReplay.replayThroughOperation(operationId), null);

    successorOperationId = (await receiptSession(testDatabase.database, access, sessionId))?.confirm_operation_id ?? "";
    assert.notEqual(successorOperationId, operationId);
    assert.equal((await outboxOperation(testDatabase.database, access, operationId))?.state, "pending");
  } finally {
    testDatabase.close();
  }

  try {
    testDatabase = await openMigratedDatabase(temporary.filename);
    await recoverInterruptedOperations(testDatabase.database, access);

    const replayed = await createMobileOutboxReplayCoordinatorFromBindings(
      replayBindings(testDatabase.database, sessionId, dispatched),
    ).replayThroughOperation(operationId);

    assert.ok(replayed);
    assert.equal(
      (await receiptSession(testDatabase.database, access, sessionId))?.confirm_operation_id,
      successorOperationId,
    );
    assert.equal(await outboxOperation(testDatabase.database, access, operationId), null);
  } finally {
    testDatabase.close();
    temporary.cleanup();
  }
});

test("confirmed manual receipt recovery retains its source until the command clears across restart", async () => {
  const temporary = temporaryDatabasePath();
  let testDatabase = await openMigratedDatabase(temporary.filename);
  const source = { uri: "file:///receipt-sources/recovery.jpg", name: "recovery.jpg" };
  const evidence = {
    storeName: "Market",
    purchasedAt: "2026-12-03T06:00:00.000Z",
    printedTotalMinor: 199,
    lines: [{ label: "Apple", paidMinor: 199, quantity: { value: 1, unit: "piece" as const } }],
  };
  let sessionId = "";
  let operationId = "";
  let dispatched: ReplayDispatchResult;
  const released: string[] = [];

  try {
    const session = await createReceiptSession(testDatabase.database, access, source);
    sessionId = session.id;
    operationId = `receipt-manual-recovery:${sessionId}`;
    await enqueueOperation(testDatabase.database, access, {
      operationId: `receipt-draft:${sessionId}`,
      kind: "receipt_draft_create",
      payload: { sessionId, uri: source.uri, originalName: source.name },
      eventAt: evidence.purchasedAt,
    });
    await queueManualReceiptRecovery(testDatabase.database, access, sessionId, evidence, source);
    dispatched = {
      kind: "receipt_manual_intake_recover",
      payload: { sessionId, uri: source.uri, originalName: source.name, evidence },
      result: { id: "draft-recovered", status: "confirmed" },
    };
    const bindings = replayBindings(testDatabase.database, sessionId, dispatched, { failClearOnce: true });
    bindings.application.releaseReceiptSource = (uri) => { released.push(uri); };
    assert.equal(await createMobileOutboxReplayCoordinatorFromBindings(bindings).replayThroughOperation(operationId), null);
    assert.equal((await receiptSession(testDatabase.database, access, sessionId))?.status, "confirmed");
    assert.equal(await activeReceiptSession(testDatabase.database, access), null);
    assert.equal((await outboxOperation(testDatabase.database, access, operationId))?.state, "pending");
    assert.equal(released.length, 0);
  } finally {
    testDatabase.close();
  }

  try {
    testDatabase = await openMigratedDatabase(temporary.filename);
    await recoverInterruptedOperations(testDatabase.database, access);
    const bindings = replayBindings(testDatabase.database, sessionId, dispatched!);
    bindings.application.releaseReceiptSource = (uri) => { released.push(uri); };
    assert.equal((await createMobileOutboxReplayCoordinatorFromBindings(bindings).replayThroughOperation(operationId))?.kind, "receipt_manual_intake_recover");
    assert.equal(await outboxOperation(testDatabase.database, access, operationId), null);
    assert.equal((await receiptSession(testDatabase.database, access, sessionId))?.status, "confirmed");
    assert.equal(await activeReceiptSession(testDatabase.database, access), null);
    assert.deepEqual(released, [source.uri]);
  } finally {
    testDatabase.close();
    temporary.cleanup();
  }
});

test("manual purchase creation survives committed response loss, restart and pending transfer without duplicate effects", async (context) => {
  const server = await createApiTestServer();
  context.after(() => server.app.close());
  const temporary = temporaryDatabasePath();
  let testDatabase = await openMigratedDatabase(temporary.filename);
  const transferPath = temporaryDatabasePath();
  let destination = await openMigratedDatabase(transferPath.filename);
  const evidence: ManualReceiptEvidence = {
    storeName: "R07 manual restart market",
    purchasedAt: "2026-12-03T08:30:00.000Z",
    printedTotalMinor: 299,
    lines: [{ label: "Apples", quantity: { value: 0.75, unit: "kg" }, paidMinor: 299 }],
  };
  let dispatchCount = 0;
  let loseCommittedResponse = true;
  let committedDraft: ReviewDraft | null = null;

  const session = await createManualReceiptSession(testDatabase.database, access, evidence);
  const operationId = manualReceiptOperationId(session.id);
  const originalOperation = await outboxOperation(testDatabase.database, access, operationId);
  assert.ok(originalOperation);
  assert.equal(originalOperation.kind, "receipt_manual_draft_create");
  assert.equal(originalOperation.state, "pending");
  assert.deepEqual(JSON.parse(originalOperation.payload_json), { sessionId: session.id, evidence });

  async function fetchDraft(draftId: string): Promise<ReviewDraft> {
    const response = await server.app.inject({
      method: "GET",
      url: `/receipt-drafts/${encodeURIComponent(draftId)}`,
      headers: accessHeaders,
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json<{ draft: ReviewDraft }>().draft;
  }

  async function readServerCounts() {
    const result = await server.db.query<{
      receiptSources: number;
      receiptDrafts: number;
      operationIntents: number;
      purchases: number;
      stockLots: number;
      stockMovements: number;
      priceObservations: number;
      matchingSessionMetrics: number;
    }>(
      `SELECT
         (SELECT count(*)::int FROM receipt_sources WHERE household_id=$1) AS "receiptSources",
         (SELECT count(*)::int FROM receipt_drafts WHERE household_id=$1) AS "receiptDrafts",
         (SELECT count(*)::int FROM operation_intents WHERE household_id=$1 AND client_operation_id=$2) AS "operationIntents",
         (SELECT count(*)::int FROM purchases) AS purchases,
         (SELECT count(*)::int FROM stock_lots) AS "stockLots",
         (SELECT count(*)::int FROM stock_movements) AS "stockMovements",
         (SELECT count(*)::int FROM price_observations) AS "priceObservations",
         (SELECT count(*)::int FROM matching_session_metrics) AS "matchingSessionMetrics"`,
      [access.householdId, operationId],
    );
    return result.rows[0];
  }

  function coordinator(database: SQLiteDatabase) {
    const transport = createMobileReplayTransport({
      createManualReceiptDraft: async (args) => {
        const row = await outboxOperation(database, access, operationId);
        assert.ok(row);
        assert.equal(row.state, "sending");
        assert.equal(row.operation_id, operationId);
        assert.deepEqual(JSON.parse(row.payload_json), { sessionId: session.id, evidence });
        assert.deepEqual(args, { ...evidence, operationId });
        dispatchCount += 1;
        const response = await server.app.inject({
          method: "POST",
          url: "/receipt-drafts/manual",
          headers: accessHeaders,
          payload: args,
        });
        assert.equal(response.statusCode, 200, response.body);
        if (loseCommittedResponse) {
          loseCommittedResponse = false;
          throw new Error("Injected lost manual draft response after server commit");
        }
        const result = response.json<{ draft: ReviewDraft }>().draft;
        assert.ok(committedDraft);
        assert.deepEqual(result, committedDraft);
        return result;
      },
      fetchDraft,
    });
    return createMobileOutboxReplayCoordinatorFromBindings({
      application: replayApplication(database),
      replay: {
        pendingRows: () => pendingOutbox(database, access),
        claim: (id) => markOperationSending(database, access, id),
        dispatch: (row) => dispatchMobileOutboxOperation(row, transport),
        clear: (id) => clearOperation(database, access, id),
        markFailed: (id, error) => markOperationFailed(database, access, id, error),
        markPending: (id, error) => markOperationPending(database, access, id, error),
        releaseRecoveryPhotoSource: () => undefined,
      },
    });
  }

  try {
    assert.equal(await coordinator(testDatabase.database).replayThroughOperation(operationId), null);
    assert.equal(dispatchCount, 1);
    const pending = await outboxOperation(testDatabase.database, access, operationId);
    assert.equal(pending?.state, "pending");
    assert.equal(pending?.payload_json, originalOperation.payload_json);
    assert.equal((await receiptSession(testDatabase.database, access, session.id))?.status, "selected");
    assert.deepEqual(await readServerCounts(), {
      receiptSources: 1,
      receiptDrafts: 1,
      operationIntents: 1,
      purchases: 0,
      stockLots: 0,
      stockMovements: 0,
      priceObservations: 0,
      matchingSessionMetrics: 0,
    });

    const draftRows = await server.db.query<{ id: string }>(
      "SELECT id FROM receipt_drafts WHERE household_id=$1",
      [access.householdId],
    );
    assert.equal(draftRows.rows.length, 1);
    const draftId = draftRows.rows[0]?.id;
    assert.ok(draftId);
    committedDraft = await fetchDraft(draftId);
    assert.equal(committedDraft.parser.provider, "manual-entry");
    assert.equal(committedDraft.lines.length, 1);
    assert.deepEqual(committedDraft.lines[0]?.acquisitionQuantity, evidence.lines[0]?.quantity);

    testDatabase.close();
    testDatabase = await openMigratedDatabase(temporary.filename);
    await recoverInterruptedOperations(testDatabase.database, access);

    const reopenedOperation = await outboxOperation(testDatabase.database, access, operationId);
    assert.equal(reopenedOperation?.operation_id, operationId);
    assert.equal(reopenedOperation?.state, "pending");
    assert.equal(reopenedOperation?.payload_json, originalOperation.payload_json);
    assert.deepEqual(JSON.parse(reopenedOperation?.payload_json ?? "{}"), { sessionId: session.id, evidence });
    const reopenedSession = await receiptSession(testDatabase.database, access, session.id);
    assert.ok(reopenedSession);
    assert.equal(reopenedSession.status, "selected");
    assert.equal(reopenedSession.server_draft_id, null);
    assert.equal(manualReceiptOperationId(reopenedSession.id), operationId);
    assert.equal((await activeReceiptSession(testDatabase.database, access))?.id, session.id);

    const operations = await snapshotHouseholdTransferPendingOutbox(testDatabase.database, access);
    assert.equal(operations.length, 1);
    assert.equal(operations[0]?.operationId, operationId);
    assert.equal(operations[0]?.payloadJson, originalOperation.payload_json);
    assert.equal(operations[0]?.payloadHash, originalOperation.payload_hash);
    const transfer = { content: "mobile_outbox_v1" as const, memberId: access.memberId, operations };
    assert.deepEqual(await restoreHouseholdTransferPendingOutbox(destination.database, access, transfer), { inserted: 1, existing: 0 });
    assert.deepEqual(await restoreHouseholdTransferPendingOutbox(destination.database, access, transfer), { inserted: 0, existing: 1 });
    destination.close();
    destination = await openMigratedDatabase(transferPath.filename);
    await recoverInterruptedOperations(destination.database, access);
    assert.deepEqual(await snapshotHouseholdTransferPendingOutbox(destination.database, access), operations);
    assert.equal((await activeReceiptSession(destination.database, access))?.source_uri, "manual:purchase");

    const replayed = await coordinator(testDatabase.database).replayThroughOperation(operationId);
    assert.equal(replayed?.kind, "receipt_manual_draft_create", (await outboxOperation(testDatabase.database, access, operationId))?.last_error ?? "Missing replay result");
    assert.deepEqual(replayed?.result, committedDraft);
    assert.equal(dispatchCount, 2);
    assert.equal(await outboxOperation(testDatabase.database, access, operationId), null);
    assert.deepEqual(await pendingOutbox(testDatabase.database, access), []);
    const reconciledSession = await receiptSession(testDatabase.database, access, session.id);
    assert.equal(reconciledSession?.status, "review");
    assert.equal(reconciledSession?.server_draft_id, committedDraft.id);
    assert.equal((await activeReceiptSession(testDatabase.database, access))?.id, session.id);

    assert.equal(await coordinator(testDatabase.database).replayThroughOperation(operationId), null);
    assert.equal(dispatchCount, 2);
    const transferredReplay = await coordinator(destination.database).replayThroughOperation(operationId);
    assert.equal(transferredReplay?.kind, "receipt_manual_draft_create");
    assert.deepEqual(transferredReplay?.result, committedDraft);
    assert.equal(dispatchCount, 3);
    assert.equal(await outboxOperation(destination.database, access, operationId), null);
    assert.equal((await activeReceiptSession(destination.database, access))?.server_draft_id, committedDraft.id);
    assert.equal((await receiptSession(destination.database, access, session.id))?.status, "review");
    assert.equal(await coordinator(destination.database).replayThroughOperation(operationId), null);
    assert.equal(dispatchCount, 3);
    const conflict = await server.app.inject({
      method: "POST",
      url: "/receipt-drafts/manual",
      headers: accessHeaders,
      payload: { ...evidence, storeName: "Changed manual market", operationId },
    });
    assert.equal(conflict.statusCode, 409, conflict.body);
    assert.deepEqual(await readServerCounts(), {
      receiptSources: 1,
      receiptDrafts: 1,
      operationIntents: 1,
      purchases: 0,
      stockLots: 0,
      stockMovements: 0,
      priceObservations: 0,
      matchingSessionMetrics: 0,
    });
  } finally {
    testDatabase.close();
    temporary.cleanup();
    destination.close();
    transferPath.cleanup();
  }
});

test("incomplete OCR receipt survives lost response and restart without duplicating stock or price effects", async (context) => {
  let extractionCount = 0;
  const server = await createApiTestServer(async (_imagePath, draftId) => {
    extractionCount += 1;
    return {
      id: draftId,
      storeName: "R08 OCR market",
      purchasedAt: "2026-11-24T12:00:00.000Z",
      currency: "EUR",
      printedTotal: eur(300),
      parser: { provider: "mobile-integration-test", version: "test-v1" },
      lines: [
        {
          id: "ready-item",
          sequence: 1,
          rawText: "READY ITEM",
          role: "stock",
          paidAmount: eur(100),
          acquisitionQuantity: { value: 1, unit: "piece" },
          productId: "ocr:r08-ready-item",
          priceBasis: { kind: "line", paid: eur(100) },
          confidence: 0.99,
        },
        {
          id: "missing-evidence-item",
          sequence: 2,
          rawText: "MISSING EVIDENCE ITEM",
          role: "stock",
          paidAmount: eur(200),
          acquisitionQuantity: { value: 1, unit: "piece" },
          productId: "ocr:r08-missing-evidence-item",
          priceBasis: { kind: "line", paid: eur(200) },
          confidence: 0.2,
        },
      ],
    };
  });
  context.after(() => server.app.close());

  const temporary = temporaryDatabasePath();
  let testDatabase = await openMigratedDatabase(temporary.filename);
  let currentSession!: ReceiptSessionRow;
  let currentDraft!: ReviewDraft;
  let operationId = "";
  let blockedLineId = "";
  let selectedLineIds: string[] = [];
  let pendingAfterCommit: string[] = [];
  const committedResult = { value: null as ConfirmDraftResult | null };
  let dispatchCount = 0;
  let loseCommittedResponse = true;

  async function fetchDraft(draftId: string): Promise<ReviewDraft> {
    const response = await server.app.inject({
      method: "GET",
      url: `/receipt-drafts/${encodeURIComponent(draftId)}`,
      headers: accessHeaders,
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json<{ draft: ReviewDraft }>().draft;
  }

  async function dispatch(row: Awaited<ReturnType<typeof pendingOutbox>>[number]): Promise<ReplayDispatchResult> {
    dispatchCount += 1;
    const payload = JSON.parse(row.payload_json) as {
      sessionId: string;
      draftId: string;
      reviewRevision: number;
      productMatchRevision: number;
      lineIds: string[];
    };
    const response = await server.app.inject({
      method: "POST",
      url: `/receipt-drafts/${encodeURIComponent(payload.draftId)}/confirm`,
      headers: accessHeaders,
      payload: {
        operationId: row.operation_id,
        reviewRevision: payload.reviewRevision,
        productMatchRevision: payload.productMatchRevision,
        lineIds: payload.lineIds,
        eventAt: row.event_at,
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    const result = response.json<ConfirmDraftResult>();
    if (committedResult.value) assert.deepEqual(result, committedResult.value);
    else committedResult.value = result;
    if (loseCommittedResponse) {
      loseCommittedResponse = false;
      throw new Error("Injected lost confirmation response after server commit");
    }
    return { kind: "confirm_purchase", payload, result };
  }

  function coordinator(database: SQLiteDatabase, failClearOnce = false) {
    let failClear = failClearOnce;
    return createMobileOutboxReplayCoordinatorFromBindings({
      application: replayApplication(database),
      replay: {
        pendingRows: () => pendingOutbox(database, access),
        claim: (id) => markOperationSending(database, access, id),
        dispatch,
        clear: async (id) => {
          if (failClear) {
            failClear = false;
            throw new Error("Injected confirmation acknowledgement failure after local application");
          }
          await clearOperation(database, access, id);
        },
        markFailed: (id, error) => markOperationFailed(database, access, id, error),
        markPending: (id, error) => markOperationPending(database, access, id, error),
        releaseRecoveryPhotoSource: () => undefined,
      },
    });
  }

  try {
    const session = await createReceiptSession(testDatabase.database, access, {
      uri: "file:///receipt-sources/r08-incomplete-ocr.jpg",
      name: "r08-incomplete-ocr.jpg",
    });
    const draftOperationId = `receipt-draft:${session.id}`;
    await enqueueOperation(testDatabase.database, access, {
      operationId: draftOperationId,
      kind: "receipt_draft_create",
      payload: {
        sessionId: session.id,
        uri: session.source_uri,
        originalName: session.source_name,
      },
      eventAt: "2026-11-24T12:00:00.000Z",
    });
    const receiptBytes = jpegUploadBytes("r08 incomplete OCR receipt");
    const intakeTransport = createMobileReplayTransport({
      receiptSourceAvailable: (uri) => uri === session.source_uri,
      prepareReceiptUpload: async (source) => {
        assert.equal(source.uri, session.source_uri);
        assert.equal(source.originalName, session.source_name);
        return {
          uri: source.uri,
          originalName: source.originalName,
          contentType: "image/jpeg",
          release: () => undefined,
        };
      },
      retryAcceptedReceiptIntake: async () => null,
      createImageDraft: async ({ intakeId, originalName }) => {
        const multipart = multipartPayload(receiptBytes, originalName);
        const response = await server.app.inject({
          method: "POST",
          url: `/receipt-drafts/from-image?intakeId=${encodeURIComponent(intakeId)}`,
          headers: { ...accessHeaders, "content-type": multipart.contentType },
          payload: multipart.body,
        });
        assert.equal(response.statusCode, 200, response.body);
        return response.json<{ draft: ReviewDraft }>().draft;
      },
    });
    const intakeReplay = createMobileOutboxReplayCoordinatorFromBindings({
      application: replayApplication(testDatabase.database),
      replay: {
        pendingRows: () => pendingOutbox(testDatabase.database, access),
        claim: (id) => markOperationSending(testDatabase.database, access, id),
        dispatch: (row) => dispatchMobileOutboxOperation(row, intakeTransport),
        clear: (id) => clearOperation(testDatabase.database, access, id),
        markFailed: (id, error) => markOperationFailed(testDatabase.database, access, id, error),
        markPending: (id, error) => markOperationPending(testDatabase.database, access, id, error),
        releaseRecoveryPhotoSource: () => undefined,
      },
    });
    const intakeResult = await intakeReplay.replayThroughOperation(draftOperationId);
    assert.equal(intakeResult?.kind, "receipt_draft_create");
    assert.equal(extractionCount, 1);
    currentDraft = intakeResult?.result as ReviewDraft;
    assert.equal(currentDraft.lines.length, 2);
    blockedLineId = currentDraft.lines.find((line) => line.confidence === 0.2)?.id ?? "";
    assert.ok(blockedLineId);
    assert.equal(await outboxOperation(testDatabase.database, access, draftOperationId), null);

    const reviewedSession = await receiptSession(testDatabase.database, access, session.id);
    assert.ok(reviewedSession?.confirm_operation_id);
    assert.equal(reviewedSession.server_draft_id, currentDraft.id);
    assert.equal(reviewedSession.status, "review");
    currentSession = reviewedSession;
    operationId = reviewedSession.confirm_operation_id;

    const workflow = createReceiptConfirmationWorkflow({
      currentSession: () => currentSession,
      currentDraft: () => currentDraft,
      isCurrentSession: (sessionId) => currentSession.id === sessionId,
      isCurrentDraft: (sessionId, draftId) => currentSession.id === sessionId && currentDraft.id === draftId,
      activeReceiptSession: () => activeReceiptSession(testDatabase.database, access),
      receiptSession: (sessionId) => receiptSession(testDatabase.database, access, sessionId),
      fetchDraft,
      enqueueOperation: (operation) => enqueueOperation(testDatabase.database, access, operation),
      replayThrough: (id) => coordinator(testDatabase.database).replayThroughOperation(id),
      getOperation: (id) => outboxOperation(testDatabase.database, access, id),
      recoverFailedConfirmation: async () => {
        throw new Error("Recovery is not expected in this durability path");
      },
      refreshLocal: async () => undefined,
      refreshRemote: async () => undefined,
      setActiveSession: (next) => { currentSession = next; },
      setActiveDraft: (next) => { currentDraft = next; },
      updateActiveDraft: (next) => { currentDraft = next; },
      setPantry: () => undefined,
      setMessage: () => undefined,
      setScreen: () => undefined,
    });
    await workflow.confirmPurchase();

    const queued = await outboxOperation(testDatabase.database, access, operationId);
    assert.equal(queued?.state, "pending");
    selectedLineIds = JSON.parse(queued!.payload_json).lineIds as string[];
    assert.ok(selectedLineIds.length > 0);
    assert.ok(selectedLineIds.length < currentDraft.lines.filter((line) => line.confirmationState !== "confirmed").length);
    assert.equal(selectedLineIds.includes(blockedLineId), false);
    assert.equal((await receiptSession(testDatabase.database, access, currentSession.id))?.confirm_operation_id, operationId);
    assert.equal(committedResult.value?.confirmation.fullyConfirmed, false);

    const committedDraft = await fetchDraft(currentDraft.id);
    pendingAfterCommit = committedDraft.lines
      .filter((line) => line.confirmationState !== "confirmed")
      .map((line) => line.id)
      .sort();
    assert.ok(pendingAfterCommit.length > 0);
    assert.equal(pendingAfterCommit.includes(blockedLineId), true);
    assert.deepEqual(
      committedDraft.lines.filter((line) => line.confirmationState === "confirmed").map((line) => line.id).sort(),
      [...selectedLineIds].sort(),
    );
    currentDraft = committedDraft;
  } finally {
    testDatabase.close();
  }

  let successorOperationId = "";
  try {
    testDatabase = await openMigratedDatabase(temporary.filename);
    await recoverInterruptedOperations(testDatabase.database, access);
    assert.equal(await coordinator(testDatabase.database, true).replayThroughOperation(operationId), null);

    const replayedSession = await receiptSession(testDatabase.database, access, currentSession.id);
    assert.ok(replayedSession?.confirm_operation_id);
    successorOperationId = replayedSession.confirm_operation_id;
    assert.notEqual(successorOperationId, operationId);
    assert.equal((await outboxOperation(testDatabase.database, access, operationId))?.state, "pending");

    const activeIncompleteSession = await activeReceiptSession(testDatabase.database, access);
    assert.equal(activeIncompleteSession?.id, currentSession.id);
    assert.equal(activeIncompleteSession?.status, "review");
    assert.equal(activeIncompleteSession?.server_draft_id, currentDraft.id);
    assert.equal(activeIncompleteSession?.confirm_operation_id, successorOperationId);
    const resumedDraft = await fetchDraft(currentDraft.id);
    assert.deepEqual(
      resumedDraft.lines.filter((line) => line.confirmationState !== "confirmed").map((line) => line.id).sort(),
      pendingAfterCommit,
    );
    assert.deepEqual(
      resumedDraft.lines.filter((line) => line.confirmationState === "confirmed").map((line) => line.id).sort(),
      [...selectedLineIds].sort(),
    );

    const newerSession = await createReceiptSession(testDatabase.database, access, {
      uri: "file:///receipts/r08-newer.jpg",
      name: "r08-newer.jpg",
    });
    assert.equal((await activeReceiptSession(testDatabase.database, access))?.id, newerSession.id);
  } finally {
    testDatabase.close();
  }

  try {
    testDatabase = await openMigratedDatabase(temporary.filename);
    await recoverInterruptedOperations(testDatabase.database, access);
    const activeBeforeReplay = await activeReceiptSession(testDatabase.database, access);
    assert.ok(activeBeforeReplay);

    const replayed = await coordinator(testDatabase.database).replayThroughOperation(operationId);
    assert.ok(replayed);
    assert.equal(
      (await receiptSession(testDatabase.database, access, currentSession.id))?.confirm_operation_id,
      successorOperationId,
    );
    assert.equal((await activeReceiptSession(testDatabase.database, access))?.id, activeBeforeReplay.id);
    assert.equal(await outboxOperation(testDatabase.database, access, operationId), null);
    assert.deepEqual(await readPantryCache(testDatabase.database, access), committedResult.value?.pantry);

    const finalDraft = await fetchDraft(currentDraft.id);
    assert.deepEqual(
      finalDraft.lines.filter((line) => line.confirmationState !== "confirmed").map((line) => line.id).sort(),
      pendingAfterCommit,
    );
    assert.equal(finalDraft.reviewRevision, currentDraft.reviewRevision);
    assert.equal(finalDraft.productMatchRevision, currentDraft.productMatchRevision);

    const purchaseId = committedResult.value?.confirmation.purchaseId;
    assert.ok(purchaseId);
    const purchases = await server.db.query<{ count: number | string } & Record<string, unknown>>(
      "SELECT count(*) AS count FROM purchases WHERE id=$1",
      [purchaseId],
    );
    const purchaseLines = await server.db.query<{ count: number | string } & Record<string, unknown>>(
      "SELECT count(*) AS count FROM purchase_lines WHERE purchase_id=$1",
      [purchaseId],
    );
    const purchaseMovements = await server.db.query<{ count: number | string } & Record<string, unknown>>(
      `SELECT count(*) AS count
         FROM stock_movements movement
         JOIN purchase_lines line ON line.id=movement.purchase_line_id
        WHERE line.purchase_id=$1 AND movement.kind='purchase'`,
      [purchaseId],
    );
    const stockLots = await server.db.query<{ count: number | string } & Record<string, unknown>>(
      `SELECT count(*) AS count
         FROM stock_lots lot
         JOIN purchase_lines line ON line.id=lot.purchase_line_id
        WHERE line.purchase_id=$1`,
      [purchaseId],
    );
    const priceObservations = await server.db.query<{ count: number | string } & Record<string, unknown>>(
      `SELECT count(*) AS count
         FROM price_observations price
         JOIN purchase_lines line ON line.id=price.purchase_line_id
        WHERE line.purchase_id=$1`,
      [purchaseId],
    );
    const selectedStockCount = currentDraft.lines.filter(
      (line) => selectedLineIds.includes(line.id) && line.role === "stock",
    ).length;
    assert.equal(Number(purchases.rows[0]?.count), 1);
    assert.equal(Number(purchaseLines.rows[0]?.count), selectedLineIds.length);
    assert.equal(Number(purchaseMovements.rows[0]?.count), selectedStockCount);
    assert.equal(Number(stockLots.rows[0]?.count), selectedStockCount);
    assert.equal(Number(priceObservations.rows[0]?.count), selectedStockCount);
    assert.equal(dispatchCount, 3);
  } finally {
    testDatabase.close();
    temporary.cleanup();
  }
});

test("lost stock-action response replays one server effect from the reopened durable queue", async (context) => {
  const server = await createApiTestServer();
  context.after(() => server.app.close());
  const lot = await createConfirmedLot(server, "r07-lost-response");
  const quantity = lot.remaining / 4;
  const operationId = "r07-stock-action-lost-response";
  const temporary = temporaryDatabasePath();
  let testDatabase = await openMigratedDatabase(temporary.filename);
  let loseNextResponse = true;
  let firstCommittedResult: { movementId: string; remaining: number } | null = null;
  let dispatchCount = 0;

  async function dispatch(row: Awaited<ReturnType<typeof pendingOutbox>>[number]): Promise<ReplayDispatchResult> {
    dispatchCount += 1;
    const payload = JSON.parse(row.payload_json) as {
      lotId: string;
      kind: "consume" | "discard";
      expectedRemaining?: number;
      quantity: number;
      unit: "piece" | "g" | "ml";
    };
    const response = await server.app.inject({
      method: "POST",
      url: `/lots/${encodeURIComponent(payload.lotId)}/action`,
      headers: accessHeaders,
      payload: {
        operationId: row.operation_id,
        kind: payload.kind,
        ...(payload.expectedRemaining !== undefined ? { expectedRemaining: payload.expectedRemaining } : {}),
        quantity: payload.quantity,
        unit: payload.unit,
        eventAt: row.event_at,
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    const result = response.json<{
      result: { movementId: string; remaining: number };
      pantry: Array<{
        lotId: string;
        productId: string;
        displayName: string;
        remaining: number;
        acquired: number;
        unit: "piece" | "g" | "ml";
      }>;
    }>();
    if (loseNextResponse) {
      loseNextResponse = false;
      firstCommittedResult = result.result;
      throw new Error("Injected lost response after server commit");
    }
    assert.deepEqual(result.result, firstCommittedResult);
    return { kind: "stock_action", payload, result };
  }

  function coordinator(database: SQLiteDatabase) {
    return createMobileOutboxReplayCoordinatorFromBindings({
      application: replayApplication(database),
      replay: {
        pendingRows: () => pendingOutbox(database, access),
        claim: (id) => markOperationSending(database, access, id),
        dispatch,
        clear: (id) => clearOperation(database, access, id),
        markFailed: (id, error) => markOperationFailed(database, access, id, error),
        markPending: (id, error) => markOperationPending(database, access, id, error),
        releaseRecoveryPhotoSource: () => undefined,
      },
    });
  }

  try {
    await enqueueOperation(testDatabase.database, access, {
      operationId,
      kind: "stock_action",
      payload: {
        lotId: lot.lotId,
        kind: "consume",
        expectedRemaining: lot.remaining,
        quantity,
        unit: lot.unit,
      },
      eventAt: "2026-11-23T12:30:00.000Z",
    });

    assert.equal(await coordinator(testDatabase.database).replayThroughOperation(operationId), null);
    assert.equal((await outboxOperation(testDatabase.database, access, operationId))?.state, "pending");
  } finally {
    testDatabase.close();
  }

  try {
    testDatabase = await openMigratedDatabase(temporary.filename);
    await recoverInterruptedOperations(testDatabase.database, access);
    const replayed = await coordinator(testDatabase.database).replayThroughOperation(operationId);
    assert.ok(replayed);

    const movements = await server.db.query<{ movement_count: number | string } & Record<string, unknown>>(
      `SELECT count(*) AS movement_count
         FROM stock_movements
        WHERE lot_id=$1 AND kind='consume'`,
      [lot.lotId],
    );
    assert.equal(Number(movements.rows[0]?.movement_count), 1);
    assert.equal(dispatchCount, 2);
    assert.equal(await outboxOperation(testDatabase.database, access, operationId), null);
    const localLot = (await readPantryCache(testDatabase.database, access))
      .find((candidate) => candidate.lotId === lot.lotId);
    assert.equal(localLot?.remaining, lot.remaining - quantity);
  } finally {
    testDatabase.close();
  }

  try {
    testDatabase = await openMigratedDatabase(temporary.filename);
    assert.deepEqual(await pendingOutbox(testDatabase.database, access), []);
    assert.deepEqual(await coordinator(testDatabase.database).replayQueuedOperations(), { succeeded: 0, failed: 0 });
    assert.equal(dispatchCount, 2);
  } finally {
    testDatabase.close();
    temporary.cleanup();
  }
});

test("transferred uncommitted stock action replays once and stays cleared after destination restart", async (context) => {
  const server = await createApiTestServer();
  context.after(() => server.app.close());
  const lot = await createConfirmedLot(server, "r07-tu01");
  const quantity = lot.remaining / 4;
  const operationId = "r07-transfer-uncommitted-consume";
  const eventAt = "2026-11-26T02:00:00.000Z";
  const sourceTemporary = temporaryDatabasePath();
  const destinationTemporary = temporaryDatabasePath();
  const sourceDatabase = await openMigratedDatabase(sourceTemporary.filename);
  let destinationDatabase = await openMigratedDatabase(destinationTemporary.filename);

  try {
    await enqueueOperation(sourceDatabase.database, access, {
      operationId,
      kind: "consume",
      payload: {
        lotId: lot.lotId,
        kind: "consume",
        expectedRemaining: lot.remaining,
        quantity,
        unit: lot.unit,
      },
      eventAt,
    });
    const operations = await snapshotHouseholdTransferPendingOutbox(sourceDatabase.database, access);
    assert.deepEqual(
      await restoreHouseholdTransferPendingOutbox(destinationDatabase.database, access, {
        content: "mobile_outbox_v1",
        memberId: access.memberId,
        operations,
      }),
      { inserted: 1, existing: 0 },
    );
    assert.deepEqual(
      (await pendingOutbox(destinationDatabase.database, access)).map((row) => row.operation_id),
      [operationId],
    );

    const replayed = await transferredStockActionCoordinator(server, destinationDatabase.database)
      .replayThroughOperation(operationId);
    assert.ok(
      replayed,
      (await outboxOperation(destinationDatabase.database, access, operationId))?.last_error
        ?? "Transferred operation did not replay",
    );
    assert.equal(replayed?.kind, "stock_action");
    assert.equal(await outboxOperation(destinationDatabase.database, access, operationId), null);

    const movementCount = await server.db.query<{ count: number | string } & Record<string, unknown>>(
      `SELECT count(*) AS count
         FROM stock_movements movement
         JOIN operation_intents intent
           ON intent.id=movement.operation_id
          AND intent.household_id=movement.household_id
        WHERE intent.household_id=$1
          AND intent.client_operation_id=$2`,
      [access.householdId, operationId],
    );
    assert.equal(Number(movementCount.rows[0]?.count), 1);
    const restoredLot = await server.db.query<{ remaining_quantity: number | string } & Record<string, unknown>>(
      "SELECT remaining_quantity FROM stock_lots WHERE household_id=$1 AND id=$2",
      [access.householdId, lot.lotId],
    );
    assert.equal(Number(restoredLot.rows[0]?.remaining_quantity), lot.remaining - quantity);

    destinationDatabase.close();
    destinationDatabase = await openMigratedDatabase(destinationTemporary.filename);
    await recoverInterruptedOperations(destinationDatabase.database, access);
    assert.deepEqual(await pendingOutbox(destinationDatabase.database, access), []);
    assert.equal(await outboxOperation(destinationDatabase.database, access, operationId), null);
  } finally {
    sourceDatabase.close();
    destinationDatabase.close();
    sourceTemporary.cleanup();
    destinationTemporary.cleanup();
  }
});

test("transferred pending stock action clears after replaying an already committed server intent", async (context) => {
  const server = await createApiTestServer();
  context.after(() => server.app.close());
  const lot = await createConfirmedLot(server, "r07-tc01");
  const quantity = lot.remaining / 4;
  const operationId = "r07-transfer-committed-consume";
  const eventAt = "2026-11-26T02:05:00.000Z";
  const sourceTemporary = temporaryDatabasePath();
  const destinationTemporary = temporaryDatabasePath();
  const sourceDatabase = await openMigratedDatabase(sourceTemporary.filename);
  let destinationDatabase = await openMigratedDatabase(destinationTemporary.filename);

  try {
    await enqueueOperation(sourceDatabase.database, access, {
      operationId,
      kind: "consume",
      payload: {
        lotId: lot.lotId,
        kind: "consume",
        expectedRemaining: lot.remaining,
        quantity,
        unit: lot.unit,
      },
      eventAt,
    });
    const operations = await snapshotHouseholdTransferPendingOutbox(sourceDatabase.database, access);

    const committed = await server.app.inject({
      method: "POST",
      url: `/lots/${encodeURIComponent(lot.lotId)}/action`,
      headers: accessHeaders,
      payload: {
        operationId,
        kind: "consume",
        expectedRemaining: lot.remaining,
        quantity,
        unit: lot.unit,
        eventAt,
      },
    });
    assert.equal(committed.statusCode, 200, committed.body);
    const committedBody = committed.json();

    await restoreHouseholdTransferPendingOutbox(destinationDatabase.database, access, {
      content: "mobile_outbox_v1",
      memberId: access.memberId,
      operations,
    });
    const replayed = await transferredStockActionCoordinator(server, destinationDatabase.database)
      .replayThroughOperation(operationId);
    assert.equal(replayed?.kind, "stock_action");
    assert.deepEqual(replayed?.result, committedBody);
    assert.equal(await outboxOperation(destinationDatabase.database, access, operationId), null);

    const movementCount = await server.db.query<{ count: number | string } & Record<string, unknown>>(
      `SELECT count(*) AS count
         FROM stock_movements movement
         JOIN operation_intents intent
           ON intent.id=movement.operation_id
          AND intent.household_id=movement.household_id
        WHERE intent.household_id=$1
          AND intent.client_operation_id=$2`,
      [access.householdId, operationId],
    );
    assert.equal(Number(movementCount.rows[0]?.count), 1);
    const restoredLot = await server.db.query<{ remaining_quantity: number | string } & Record<string, unknown>>(
      "SELECT remaining_quantity FROM stock_lots WHERE household_id=$1 AND id=$2",
      [access.householdId, lot.lotId],
    );
    assert.equal(Number(restoredLot.rows[0]?.remaining_quantity), lot.remaining - quantity);

    destinationDatabase.close();
    destinationDatabase = await openMigratedDatabase(destinationTemporary.filename);
    await recoverInterruptedOperations(destinationDatabase.database, access);
    assert.deepEqual(await pendingOutbox(destinationDatabase.database, access), []);
  } finally {
    sourceDatabase.close();
    destinationDatabase.close();
    sourceTemporary.cleanup();
    destinationTemporary.cleanup();
  }
});

test("lost stocktake Apply response replays one correction and clears the reopened durable stocktake", async (context) => {
  const server = await createApiTestServer();
  context.after(() => server.app.close());
  const lot = await createConfirmedLot(server, "r13-stocktake-lost-response");
  const locationScope = "r13-stocktake-lost-response";
  await server.db.query("UPDATE stock_lots SET location=$2 WHERE id=$1", [lot.lotId, locationScope]);

  const created = await server.app.inject({
    method: "POST",
    url: "/stocktakes",
    headers: accessHeaders,
    payload: { sessionId: "r13-stocktake-session-lost-response", locationScope },
  });
  assert.equal(created.statusCode, 200, created.body);
  const stocktake = created.json<{ stocktake: StocktakeSession }>().stocktake;
  assert.equal(stocktake.items.length, 1);
  const item = stocktake.items[0];
  assert.ok(item);
  assert.equal(item.lotId, lot.lotId);

  const countedRemaining = lot.remaining + 1;
  const reviewed = await server.app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/items/${encodeURIComponent(item.id)}`,
    headers: accessHeaders,
    payload: {
      action: "count",
      countedRemaining,
      expectedState: item.state,
      operationId: "r13-stocktake-item-lost-response",
    },
  });
  assert.equal(reviewed.statusCode, 200, reviewed.body);
  const reviewedStocktake = reviewed.json<{ stocktake: StocktakeSession }>().stocktake;

  const pantryBeforeApplyResponse = await server.app.inject({ method: "GET", url: "/pantry", headers: accessHeaders });
  assert.equal(pantryBeforeApplyResponse.statusCode, 200, pantryBeforeApplyResponse.body);
  const pantryBeforeApply = pantryBeforeApplyResponse.json<{ pantry: PantryItem[] }>().pantry;

  const operationId = "r13-stocktake-apply-lost-response";
  const temporary = temporaryDatabasePath();
  let testDatabase = await openMigratedDatabase(temporary.filename);
  let loseNextResponse = true;
  let firstCommittedResult: {
    sessionId: string;
    corrections: Array<{
      movementId: string;
      lotId: string;
      previousRemaining: number;
      remaining: number;
      unit: "piece" | "g" | "ml";
    }>;
  } | null = null;
  let dispatchCount = 0;

  async function dispatch(row: Awaited<ReturnType<typeof pendingOutbox>>[number]): Promise<ReplayDispatchResult> {
    dispatchCount += 1;
    const payload = JSON.parse(row.payload_json) as { sessionId: string };
    const response = await server.app.inject({
      method: "POST",
      url: `/stocktakes/${encodeURIComponent(payload.sessionId)}/apply`,
      headers: accessHeaders,
      payload: { operationId: row.operation_id, eventAt: row.event_at },
    });
    assert.equal(response.statusCode, 200, response.body);
    const result = response.json<{
      result: NonNullable<typeof firstCommittedResult>;
      stocktake: StocktakeSession;
      pantry: PantryItem[];
    }>();
    if (loseNextResponse) {
      loseNextResponse = false;
      firstCommittedResult = result.result;
      throw new Error("Injected lost stocktake Apply response after server commit");
    }
    assert.deepEqual(result.result, firstCommittedResult);
    return { kind: "stocktake_apply", payload, result };
  }

  function coordinator(database: SQLiteDatabase) {
    return createMobileOutboxReplayCoordinatorFromBindings({
      application: replayApplication(database),
      replay: {
        pendingRows: () => pendingOutbox(database, access),
        claim: (id) => markOperationSending(database, access, id),
        dispatch,
        clear: (id) => clearOperation(database, access, id),
        markFailed: (id, error) => markOperationFailed(database, access, id, error),
        markPending: (id, error) => markOperationPending(database, access, id, error),
        releaseRecoveryPhotoSource: () => undefined,
      },
    });
  }

  try {
    await replacePantryCache(testDatabase.database, access, pantryBeforeApply);
    await replaceCachedStocktake(testDatabase.database, access, reviewedStocktake);
    await enqueueOperation(testDatabase.database, access, {
      operationId,
      kind: "stocktake_apply",
      payload: { sessionId: stocktake.id },
      eventAt: "2026-11-23T12:45:00.000Z",
    });

    assert.equal(await coordinator(testDatabase.database).replayThroughOperation(operationId), null);
    assert.equal((await outboxOperation(testDatabase.database, access, operationId))?.state, "pending");
    assert.equal(
      (await readPantryCache(testDatabase.database, access)).find((candidate) => candidate.lotId === lot.lotId)?.remaining,
      lot.remaining,
    );
    assert.equal((await readHouseholdReadCache(testDatabase.database, access))?.stocktake?.id, stocktake.id);
  } finally {
    testDatabase.close();
  }

  try {
    testDatabase = await openMigratedDatabase(temporary.filename);
    await recoverInterruptedOperations(testDatabase.database, access);
    const replayed = await coordinator(testDatabase.database).replayThroughOperation(operationId);
    assert.equal(replayed?.kind, "stocktake_apply");

    const corrections = await server.db.query<{ correction_count: number | string } & Record<string, unknown>>(
      `SELECT count(*) AS correction_count
         FROM stock_movements
        WHERE lot_id=$1
          AND kind='correction'
          AND metadata->>'stocktakeSessionId'=$2`,
      [lot.lotId, stocktake.id],
    );
    assert.equal(Number(corrections.rows[0]?.correction_count), 1);
    const intents = await server.db.query<{ intent_count: number | string } & Record<string, unknown>>(
      `SELECT count(*) AS intent_count
         FROM operation_intents
        WHERE client_operation_id=$1 AND kind='stocktake_apply' AND state='committed'`,
      [operationId],
    );
    assert.equal(Number(intents.rows[0]?.intent_count), 1);
    assert.equal(dispatchCount, 2);
    assert.equal(await outboxOperation(testDatabase.database, access, operationId), null);
    assert.equal(
      (await readPantryCache(testDatabase.database, access)).find((candidate) => candidate.lotId === lot.lotId)?.remaining,
      countedRemaining,
    );
    assert.equal((await readHouseholdReadCache(testDatabase.database, access))?.stocktake, null);
  } finally {
    testDatabase.close();
  }

  try {
    testDatabase = await openMigratedDatabase(temporary.filename);
    assert.deepEqual(await pendingOutbox(testDatabase.database, access), []);
    assert.deepEqual(await coordinator(testDatabase.database).replayQueuedOperations(), { succeeded: 0, failed: 0 });
    assert.equal(dispatchCount, 2);
  } finally {
    testDatabase.close();
    temporary.cleanup();
  }
});

test("clear completed before recovery cleanup interruption retains server media without resend after restart", async (context) => {
  const server = await createApiTestServer();
  context.after(() => server.app.close());
  const created = await server.app.inject({
    method: "POST",
    url: "/receipt-drafts/from-fixture",
    headers: accessHeaders,
    payload: {
      intakeId: "r07-recovery-clear-before-cleanup",
      fixtureId: "kaufland",
      originalName: "r07-recovery-source.jpg",
    },
  });
  assert.equal(created.statusCode, 200, created.body);
  const draftId = created.json<{ draft: { id: string } }>().draft.id;
  const temporary = temporaryDatabasePath();
  let testDatabase = await openMigratedDatabase(temporary.filename);
  const operationId = "r07-recovery-clear-before-cleanup";
  const mediaBytes = jpegUploadBytes("r07 durable recovery media");
  const payload = {
    draftId,
    photoId: "photo-r07-recovery",
    uri: "file:///retained/r07-recovery.jpg",
    originalName: "r07-recovery.jpg",
  };
  let dispatchCount = 0;
  let releaseCount = 0;

  function coordinator(database: SQLiteDatabase, interruptAfterClear: boolean) {
    return createMobileOutboxReplayCoordinatorFromBindings({
      application: replayApplication(database),
      replay: {
        pendingRows: () => pendingOutbox(database, access),
        claim: (id) => markOperationSending(database, access, id),
        dispatch: async () => {
          dispatchCount += 1;
          const multipart = multipartPayload(mediaBytes, payload.originalName);
          const response = await server.app.inject({
            method: "POST",
            url: `/receipt-drafts/${encodeURIComponent(payload.draftId)}/recovery-photos?photoId=${encodeURIComponent(payload.photoId)}`,
            headers: { ...accessHeaders, "content-type": multipart.contentType },
            payload: multipart.body,
          });
          assert.equal(response.statusCode, 200, response.body);
          const photo = response.json<{ recoveryPhoto?: RecoveryPhoto }>().recoveryPhoto;
          assert.ok(photo);
          return { kind: "receipt_recovery_photo_upload", payload, result: photo };
        },
        clear: async (id) => {
          await clearOperation(database, access, id);
          if (interruptAfterClear) throw new Error("Injected interruption after queue clear");
        },
        markFailed: (id, error) => markOperationFailed(database, access, id, error),
        markPending: (id, error) => markOperationPending(database, access, id, error),
        releaseRecoveryPhotoSource: () => {
          releaseCount += 1;
        },
      },
    });
  }

  try {
    await enqueueOperation(testDatabase.database, access, {
      operationId,
      kind: "receipt_recovery_photo_upload",
      payload,
      eventAt: "2026-11-23T12:45:00.000Z",
    });

    assert.equal(await coordinator(testDatabase.database, true).replayThroughOperation(operationId), null);
    assert.equal(await outboxOperation(testDatabase.database, access, operationId), null);
    assert.equal(dispatchCount, 1);
    assert.equal(releaseCount, 0);

    const media = await server.app.inject({
      method: "GET",
      url: `/receipt-drafts/${encodeURIComponent(payload.draftId)}/recovery-photos/${encodeURIComponent(payload.photoId)}/media`,
      headers: accessHeaders,
    });
    assert.equal(media.statusCode, 200, media.body);
    assert.equal(media.body, mediaBytes.toString());
  } finally {
    testDatabase.close();
  }

  try {
    testDatabase = await openMigratedDatabase(temporary.filename);
    await recoverInterruptedOperations(testDatabase.database, access);
    assert.deepEqual(await pendingOutbox(testDatabase.database, access), []);
    assert.deepEqual(await coordinator(testDatabase.database, false).replayQueuedOperations(), {
      succeeded: 0,
      failed: 0,
    });
    assert.equal(dispatchCount, 1);
    assert.equal(releaseCount, 0);
  } finally {
    testDatabase.close();
    temporary.cleanup();
  }
});

test("stale recovery assignment becomes a durable failed row through the real mobile replay transport", async (context) => {
  const server = await createApiTestServer();
  context.after(() => server.app.close());
  const originalFetch = globalThis.fetch;
  const originalHouseholdId = process.env.EXPO_PUBLIC_GROCERIES_HOUSEHOLD_ID;
  const originalMemberId = process.env.EXPO_PUBLIC_GROCERIES_MEMBER_ID;
  const productId = "gtin:0400000000711";
  const photoId = "photo-r11-stale-assignment";
  const candidateId = "candidate-r11-stale-assignment";
  const operationId = "r11-stale-recovery-assignment";

  await server.db.query(
    `INSERT INTO products(id, kind, display_name, owner_household_id)
     VALUES($1,'packaged','R11 recovery product',NULL)`,
    [productId],
  );
  const created = await server.app.inject({
    method: "POST",
    url: "/receipt-drafts/from-fixture",
    headers: accessHeaders,
    payload: {
      intakeId: "r11-stale-recovery-assignment",
      fixtureId: "kaufland",
      originalName: "r11-stale-recovery-assignment.jpg",
    },
  });
  assert.equal(created.statusCode, 200, created.body);
  const draft = created.json<{ draft: ReviewDraft }>().draft;
  const line = draft.lines.find((candidate) => candidate.role === "stock");
  assert.ok(line);

  const multipart = multipartPayload(jpegUploadBytes("r11 durable recovery evidence"), "r11-recovery.jpg");
  const uploaded = await server.app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/recovery-photos?photoId=${encodeURIComponent(photoId)}`,
    headers: { ...accessHeaders, "content-type": multipart.contentType },
    payload: multipart.body,
  });
  assert.equal(uploaded.statusCode, 200, uploaded.body);
  const proposed = await server.app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/recovery-photos/${encodeURIComponent(photoId)}/candidates`,
    headers: accessHeaders,
    payload: {
      candidateId,
      provider: "r11-test-provider",
      label: "R11 recovery evidence",
      confidence: 0.9,
    },
  });
  assert.equal(proposed.statusCode, 200, proposed.body);

  const temporary = temporaryDatabasePath();
  let testDatabase: TestDatabase | undefined = await openMigratedDatabase(temporary.filename);
  try {
    await enqueueOperation(testDatabase.database, access, {
      operationId,
      kind: "receipt_recovery_assignment",
      payload: {
        draftId: draft.id,
        photoId,
        candidateId,
        assignmentId: "assignment-r11-stale",
        lineId: line.id,
        productId,
        reviewRevision: draft.reviewRevision,
        productMatchRevision: draft.productMatchRevision,
      },
      eventAt: "2026-11-24T00:30:00.000Z",
    });

    const edit = await server.app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${encodeURIComponent(draft.id)}/lines/${encodeURIComponent(line.id)}`,
      headers: accessHeaders,
      payload: { paidMinor: 123 },
    });
    assert.equal(edit.statusCode, 200, edit.body);

    process.env.EXPO_PUBLIC_GROCERIES_HOUSEHOLD_ID = access.householdId;
    process.env.EXPO_PUBLIC_GROCERIES_MEMBER_ID = access.memberId;
    globalThis.fetch = (async (input, init) => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url,
      );
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      const payload = typeof init?.body === "string" && init.body.length > 0
        ? JSON.parse(init.body) as unknown
        : undefined;
      const response = await server.app.inject({
        method: init?.method ?? "GET",
        url: `${url.pathname}${url.search}`,
        headers,
        payload,
      });
      return new Response(response.body, {
        status: response.statusCode,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const replayDatabase = testDatabase.database;
    const coordinator = createMobileOutboxReplayCoordinatorFromBindings({
      application: replayApplication(replayDatabase),
      replay: {
        pendingRows: () => pendingOutbox(replayDatabase, access),
        claim: (id) => markOperationSending(replayDatabase, access, id),
        dispatch: dispatchMobileOutboxOperation,
        clear: (id) => clearOperation(replayDatabase, access, id),
        markFailed: (id, error) => markOperationFailed(replayDatabase, access, id, error),
        markPending: (id, error) => markOperationPending(replayDatabase, access, id, error),
        releaseRecoveryPhotoSource: () => undefined,
      },
    });
    assert.equal(await coordinator.replayThroughOperation(operationId), null);
    const failed = await outboxOperation(replayDatabase, access, operationId);
    assert.equal(failed?.state, "failed");
    assert.match(failed?.last_error ?? "", /Receipt draft changed/);
    testDatabase.close();
    testDatabase = undefined;

    testDatabase = await openMigratedDatabase(temporary.filename);
    await recoverInterruptedOperations(testDatabase.database, access);
    const failedAfterRestart = await outboxOperation(testDatabase.database, access, operationId);
    assert.equal(failedAfterRestart?.state, "failed");
    assert.match(failedAfterRestart?.last_error ?? "", /Receipt draft changed/);
    assert.deepEqual(await pendingOutbox(testDatabase.database, access), []);
  } finally {
    testDatabase?.close();
    temporary.cleanup();
    globalThis.fetch = originalFetch;
    if (originalHouseholdId === undefined) delete process.env.EXPO_PUBLIC_GROCERIES_HOUSEHOLD_ID;
    else process.env.EXPO_PUBLIC_GROCERIES_HOUSEHOLD_ID = originalHouseholdId;
    if (originalMemberId === undefined) delete process.env.EXPO_PUBLIC_GROCERIES_MEMBER_ID;
    else process.env.EXPO_PUBLIC_GROCERIES_MEMBER_ID = originalMemberId;
  }
});

test("two replayers compete for one durable claim and dispatch it once", async () => {
  const temporary = temporaryDatabasePath();
  const testDatabase = await openMigratedDatabase(temporary.filename);
  const operationId = "r07-competing-replayers";
  let pendingReaders = 0;
  let releasePendingReaders!: () => void;
  const bothReadersReady = new Promise<void>((resolve) => {
    releasePendingReaders = resolve;
  });
  let dispatchCount = 0;

  async function synchronizedPendingRows() {
    const rows = await pendingOutbox(testDatabase.database, access);
    pendingReaders += 1;
    if (pendingReaders === 2) releasePendingReaders();
    await bothReadersReady;
    return rows;
  }

  function coordinator() {
    return createMobileOutboxReplayCoordinatorFromBindings({
      application: replayApplication(testDatabase.database),
      replay: {
        pendingRows: synchronizedPendingRows,
        claim: (id) => markOperationSending(testDatabase.database, access, id),
        dispatch: async () => {
          dispatchCount += 1;
          return {
            kind: "stock_action",
            payload: {
              lotId: "lot-r07-race",
              kind: "consume",
              quantity: 1,
              unit: "piece",
            },
            result: { pantry: [] },
          };
        },
        clear: (id) => clearOperation(testDatabase.database, access, id),
        markFailed: (id, error) => markOperationFailed(testDatabase.database, access, id, error),
        markPending: (id, error) => markOperationPending(testDatabase.database, access, id, error),
        releaseRecoveryPhotoSource: () => undefined,
      },
    });
  }

  try {
    await enqueueOperation(testDatabase.database, access, {
      operationId,
      kind: "stock_action",
      payload: {
        lotId: "lot-r07-race",
        kind: "consume",
        quantity: 1,
        unit: "piece",
      },
      eventAt: "2026-11-23T13:00:00.000Z",
    });

    const results = await Promise.all([
      coordinator().replayQueuedOperations(),
      coordinator().replayQueuedOperations(),
    ]);

    assert.equal(results.reduce((sum, result) => sum + result.succeeded, 0), 1);
    assert.equal(results.reduce((sum, result) => sum + result.failed, 0), 1);
    assert.equal(dispatchCount, 1);
    assert.equal(await outboxOperation(testDatabase.database, access, operationId), null);
  } finally {
    testDatabase.close();
    temporary.cleanup();
  }
});

test("receipt draft lost response reconciles persisted attempt before re-upload after restart", async () => {
  const temporary = temporaryDatabasePath();
  let testDatabase = await openMigratedDatabase(temporary.filename);
  const sessionId = "r07-receipt-lost-response";
  const operationId = `receipt-draft:${sessionId}`;
  let acceptedDraft: { id: string } | null = null;
  let prepareCount = 0;
  let uploadCount = 0;
  let retryCount = 0;
  const transport = createMobileReplayTransport({
    retryAcceptedReceiptIntake: async (candidateSessionId) => {
      retryCount += 1;
      assert.equal(candidateSessionId, sessionId);
      return acceptedDraft;
    },
    prepareReceiptUpload: async () => {
      prepareCount += 1;
      return {
        uri: "file:///normalized/r07-receipt.jpg",
        originalName: "r07-receipt.jpg",
        contentType: "image/jpeg" as const,
        release: () => undefined,
      };
    },
    createImageDraft: async ({ intakeId }) => {
      uploadCount += 1;
      assert.equal(intakeId, sessionId);
      acceptedDraft = { id: "draft-r07-receipt-lost-response" };
      throw new Error("Injected lost receipt response after server commit");
    },
  });

  function coordinator(database: SQLiteDatabase) {
    return createOutboxReplayCoordinator({
      pendingRows: () => pendingOutbox(database, access),
      claim: (id) => markOperationSending(database, access, id),
      dispatch: (row) => dispatchOutboxOperation(row, transport),
      apply: async () => undefined,
      clear: (id) => clearOperation(database, access, id),
      markFailed: (id, error) => markOperationFailed(database, access, id, error),
      markPending: (id, error) => markOperationPending(database, access, id, error),
      releaseRecoveryPhotoSource: () => undefined,
    });
  }

  try {
    await enqueueOperation(testDatabase.database, access, {
      operationId,
      kind: "receipt_draft_create",
      payload: {
        sessionId,
        uri: "file:///receipt-sources/r07-receipt.heic",
        originalName: "r07-receipt.heic",
      },
      eventAt: "2026-11-24T12:00:00.000Z",
    });

    assert.deepEqual(await coordinator(testDatabase.database).replayQueuedOperations(), {
      succeeded: 0,
      failed: 1,
    });
    assert.equal((await outboxOperation(testDatabase.database, access, operationId))?.attempts, 1);
    assert.equal(uploadCount, 1);
    assert.equal(prepareCount, 1);
    assert.equal(retryCount, 0);
  } finally {
    testDatabase.close();
  }

  try {
    testDatabase = await openMigratedDatabase(temporary.filename);
    await recoverInterruptedOperations(testDatabase.database, access);
    const replayed = await coordinator(testDatabase.database).replayThroughOperation(operationId);

    assert.equal(replayed?.kind, "receipt_draft_create");
    assert.equal(retryCount, 1);
    assert.equal(uploadCount, 1);
    assert.equal(prepareCount, 1);
    assert.equal(await outboxOperation(testDatabase.database, access, operationId), null);
  } finally {
    testDatabase.close();
    temporary.cleanup();
  }
});

test("retryable failure survives restart and later rows replay in durable order", async () => {
  const temporary = temporaryDatabasePath();
  let testDatabase = await openMigratedDatabase(temporary.filename);
  const firstOperationId = "r07-retry-first";
  const secondOperationId = "r07-retry-second";
  const replayOrder: string[] = [];
  const retryFailedAt = new Date("2026-11-23T13:20:00.000Z");
  let automaticReplayNow = new Date("2026-11-23T13:20:04.999Z");

  function dispatchedStockAction(row: Awaited<ReturnType<typeof pendingOutbox>>[number]): ReplayDispatchResult {
    return {
      kind: "stock_action",
      payload: JSON.parse(row.payload_json) as {
        lotId: string;
        kind: "consume" | "discard";
        quantity: number;
        unit: "piece" | "g" | "ml";
      },
      result: { pantry: [] },
    };
  }

  function coordinator(database: SQLiteDatabase, failFirst: boolean) {
    return createMobileOutboxReplayCoordinatorFromBindings({
      application: replayApplication(database),
      replay: {
        pendingRows: (options) => pendingOutbox(database, access, {
          includeScheduled: options?.includeScheduled ?? true,
          now: automaticReplayNow,
        }),
        claim: (id) => markOperationSending(database, access, id),
        dispatch: async (row) => {
          replayOrder.push(row.operation_id);
          if (failFirst && row.operation_id === firstOperationId) throw new Error("offline");
          return dispatchedStockAction(row);
        },
        clear: (id) => clearOperation(database, access, id),
        markFailed: (id, error) => markOperationFailed(database, access, id, error),
        markPending: (id, error) => markOperationPending(database, access, id, error, retryFailedAt),
        releaseRecoveryPhotoSource: () => undefined,
      },
    });
  }

  try {
    await enqueueOperation(testDatabase.database, access, {
      operationId: firstOperationId,
      kind: "stock_action",
      payload: { lotId: "lot-r07-first", kind: "consume", quantity: 1, unit: "piece" },
      eventAt: "2026-11-23T13:15:00.000Z",
    });
    await enqueueOperation(testDatabase.database, access, {
      operationId: secondOperationId,
      kind: "stock_action",
      payload: { lotId: "lot-r07-second", kind: "consume", quantity: 1, unit: "piece" },
      eventAt: "2026-11-23T13:16:00.000Z",
    });

    assert.deepEqual(await coordinator(testDatabase.database, true).replayQueuedOperations(), {
      succeeded: 0,
      failed: 1,
    });
    assert.equal((await outboxOperation(testDatabase.database, access, firstOperationId))?.attempts, 1);
    assert.equal(
      (await outboxOperation(testDatabase.database, access, firstOperationId))?.next_retry_at,
      "2026-11-23T13:20:05.000Z",
    );
    assert.equal((await outboxOperation(testDatabase.database, access, secondOperationId))?.attempts, 0);
    assert.deepEqual(replayOrder, [firstOperationId]);
  } finally {
    testDatabase.close();
  }

  try {
    testDatabase = await openMigratedDatabase(temporary.filename);
    await recoverInterruptedOperations(testDatabase.database, access);
    assert.deepEqual(await coordinator(testDatabase.database, false).replayQueuedOperations(), {
      succeeded: 0,
      failed: 0,
    });
    assert.deepEqual(replayOrder, [firstOperationId]);
    assert.equal((await outboxOperation(testDatabase.database, access, secondOperationId))?.attempts, 0);

    automaticReplayNow = new Date("2026-11-23T13:20:05.000Z");
    assert.deepEqual(await coordinator(testDatabase.database, false).replayQueuedOperations(), {
      succeeded: 2,
      failed: 0,
    });
    assert.deepEqual(replayOrder, [firstOperationId, firstOperationId, secondOperationId]);
    assert.deepEqual(await pendingOutbox(testDatabase.database, access), []);
  } finally {
    testDatabase.close();
    temporary.cleanup();
  }
});

test("undecodable historical row becomes a durable failed barrier after restart", async () => {
  const temporary = temporaryDatabasePath();
  let testDatabase = await openMigratedDatabase(temporary.filename);
  const historicalOperationId = "r07-historical-unknown";
  const laterOperationId = "r07-after-historical";

  function coordinator(database: SQLiteDatabase) {
    return createMobileOutboxReplayCoordinatorFromBindings({
      application: replayApplication(database),
      replay: {
        pendingRows: () => pendingOutbox(database, access),
        claim: (id) => markOperationSending(database, access, id),
        dispatch: dispatchMobileOutboxOperation,
        clear: (id) => clearOperation(database, access, id),
        markFailed: (id, error) => markOperationFailed(database, access, id, error),
        markPending: (id, error) => markOperationPending(database, access, id, error),
        releaseRecoveryPhotoSource: () => undefined,
      },
    });
  }

  try {
    await enqueueOperation(testDatabase.database, access, {
      operationId: historicalOperationId,
      kind: "legacy_unknown_operation",
      payload: { version: 0, data: "preserve-me" },
      eventAt: "2026-11-23T13:30:00.000Z",
    });
    await enqueueOperation(testDatabase.database, access, {
      operationId: laterOperationId,
      kind: "stock_action",
      payload: { lotId: "lot-after-history", kind: "consume", quantity: 1, unit: "piece" },
      eventAt: "2026-11-23T13:31:00.000Z",
    });

    assert.deepEqual(await coordinator(testDatabase.database).replayQueuedOperations(), {
      succeeded: 0,
      failed: 1,
    });
    const failed = await outboxOperation(testDatabase.database, access, historicalOperationId);
    assert.equal(failed?.state, "failed");
    assert.equal(failed?.attempts, 1);
    assert.match(failed?.last_error ?? "", /unsupported|unknown/i);
  } finally {
    testDatabase.close();
  }

  try {
    testDatabase = await openMigratedDatabase(temporary.filename);
    assert.deepEqual(await pendingOutbox(testDatabase.database, access), []);
    await discardFailedOperation(testDatabase.database, access, historicalOperationId);
    assert.deepEqual((await pendingOutbox(testDatabase.database, access)).map((row) => row.operation_id), [
      laterOperationId,
    ]);
  } finally {
    testDatabase.close();
    temporary.cleanup();
  }
});

test("discarding failed media operations removes durable rows before releasing retained files", async () => {
  const temporary = temporaryDatabasePath();
  const testDatabase = await openMigratedDatabase(temporary.filename);
  const releases: string[] = [];
  const durableDiscards = new Set<string>();
  let currentOperationId = "";
  const cases = [
    {
      operationId: "r09-discard-receipt-media",
      kind: "receipt_draft_create",
      payload: {
        intakeId: "r09-discard-receipt-media",
        sessionId: "session-r09-discard",
        uri: "file:///receipt-sources/r09-discard.jpg",
        originalName: "r09-discard.jpg",
      },
      release: "receipt:file:///receipt-sources/r09-discard.jpg",
    },
    {
      operationId: "r09-discard-recovery-media",
      kind: "receipt_recovery_photo_upload",
      payload: {
        draftId: "draft-r09-discard",
        photoId: "photo-r09-discard",
        uri: "file:///receipt-recovery-media/r09-discard.jpg",
        originalName: "r09-discard.jpg",
      },
      release: "recovery:file:///receipt-recovery-media/r09-discard.jpg",
    },
  ] as const;

  try {
    const actions = createMobileQueuedChangesActionsFromBindings({
      unresolvedRows: async () => [],
      enqueueOperation: async () => { throw new Error("unexpected telemetry enqueue"); },
      discardFailedOperation: async (operationId, reviewed) => {
        await discardFailedOperation(testDatabase.database, access, operationId, reviewed);
        assert.equal(await outboxOperation(testDatabase.database, access, operationId), null);
        durableDiscards.add(operationId);
      },
      receiptSourceOwned: async () => false,
    }, {
      runBusy: async (work) => {
        await work();
        return true;
      },
      replayQueuedOperations: async () => ({ succeeded: 0, failed: 0 }),
      refreshLocal: async () => undefined,
      refreshRemote: async () => undefined,
      refreshHouseholdPantry: async () => undefined,
      releaseReceiptSource: (uri) => {
        assert.equal(durableDiscards.has(currentOperationId), true);
        releases.push(`receipt:${uri}`);
      },
      releaseRecoveryPhotoSource: (uri) => {
        assert.equal(durableDiscards.has(currentOperationId), true);
        releases.push(`recovery:${uri}`);
      },
      synchronizeHouseholdState: async () => ({ succeeded: 0, failed: 0 }),
      nextOperationId: (prefix) => `${prefix}:unexpected`,
      setMessage: () => undefined,
    });

    for (const media of cases) {
      await enqueueOperation(testDatabase.database, access, {
        operationId: media.operationId,
        kind: media.kind,
        payload: media.payload,
        eventAt: "2026-11-23T14:00:00.000Z",
      });
      assert.equal(await markOperationSending(testDatabase.database, access, media.operationId), true);
      await markOperationFailed(testDatabase.database, access, media.operationId, "Media upload rejected");
      const failed = await outboxOperation(testDatabase.database, access, media.operationId);
      assert.ok(failed);

      const releaseCountBeforeDiscard = releases.length;
      currentOperationId = media.operationId;
      await assert.rejects(actions.discardFailedQueuedChange({ ...failed, attempts: failed.attempts - 1 }), /Review it again/);
      assert.equal(releases.length, releaseCountBeforeDiscard);
      assert.equal((await outboxOperation(testDatabase.database, access, media.operationId))?.state, "failed");
      await actions.discardFailedQueuedChange(failed);
      assert.equal(await outboxOperation(testDatabase.database, access, media.operationId), null);
      assert.equal(releases.length, releaseCountBeforeDiscard + 1);
      assert.equal(releases.at(-1), media.release);
    }
  } finally {
    testDatabase.close();
    temporary.cleanup();
  }
});

test("discarding a failed receipt upload preserves media owned by the durable active session", async () => {
  const temporary = temporaryDatabasePath();
  const sourceUri = "file:///receipt-sources/r09-owned-discard.jpg";
  let testDatabase = await openMigratedDatabase(temporary.filename);
  const session = await createReceiptSession(testDatabase.database, access, {
    uri: sourceUri,
    name: "r09-owned-discard.jpg",
  });
  const operationId = `receipt-draft:${session.id}`;
  const releases: string[] = [];

  try {
    await enqueueOperation(testDatabase.database, access, {
      operationId,
      kind: "receipt_draft_create",
      payload: {
        intakeId: session.id,
        sessionId: session.id,
        uri: sourceUri,
        originalName: "r09-owned-discard.jpg",
      },
      eventAt: "2026-11-23T14:00:00.000Z",
    });
    assert.equal(await markOperationSending(testDatabase.database, access, operationId), true);
    await markOperationFailed(testDatabase.database, access, operationId, "Media upload rejected");
  } finally {
    testDatabase.close();
  }

  try {
    testDatabase = await openMigratedDatabase(temporary.filename);
    const failed = await outboxOperation(testDatabase.database, access, operationId);
    assert.ok(failed);
    assert.equal(await receiptSourceOwned(testDatabase.database, access, sourceUri), true);

    const actions = createMobileQueuedChangesActionsFromBindings({
      unresolvedRows: async () => [],
      enqueueOperation: async () => { throw new Error("unexpected telemetry enqueue"); },
      discardFailedOperation: (id) => discardFailedOperation(testDatabase.database, access, id),
      receiptSourceOwned: (uri) => receiptSourceOwned(testDatabase.database, access, uri),
    }, {
      runBusy: async (work) => {
        await work();
        return true;
      },
      replayQueuedOperations: async () => ({ succeeded: 0, failed: 0 }),
      refreshLocal: async () => undefined,
      refreshRemote: async () => undefined,
      refreshHouseholdPantry: async () => undefined,
      releaseReceiptSource: (uri) => {
        releases.push(uri);
      },
      releaseRecoveryPhotoSource: () => undefined,
      synchronizeHouseholdState: async () => ({ succeeded: 0, failed: 0 }),
      nextOperationId: (prefix) => `${prefix}:unexpected`,
      setMessage: () => undefined,
    });

    await actions.discardFailedQueuedChange(failed);

    assert.equal(await outboxOperation(testDatabase.database, access, operationId), null);
    assert.deepEqual(releases, []);
    const active = await activeReceiptSession(testDatabase.database, access);
    assert.equal(active?.id, session.id);
    assert.equal(active?.source_uri, sourceUri);
    assert.equal(active?.status, "selected");
    const stored = await receiptSession(testDatabase.database, access, session.id);
    assert.equal(stored?.id, session.id);
    assert.equal(stored?.source_uri, sourceUri);
    assert.equal(stored?.status, "selected");
    assert.equal(await receiptSourceOwned(testDatabase.database, access, sourceUri), true);
  } finally {
    testDatabase.close();
  }

  try {
    testDatabase = await openMigratedDatabase(temporary.filename);
    const restored = await activeReceiptSession(testDatabase.database, access);
    assert.equal(restored?.id, session.id);
    assert.equal(restored?.source_uri, sourceUri);
    assert.equal(await receiptSourceOwned(testDatabase.database, access, sourceUri), true);
  } finally {
    testDatabase.close();
    temporary.cleanup();
  }
});

test("missing retained media becomes a durable failed barrier before transport", async () => {
  const cases = [
    {
      operationId: "r09-missing-receipt-media",
      kind: "receipt_draft_create",
      uri: "file:///receipt-sources/missing-r09.jpg",
      payload: {
        sessionId: "session-r09-missing",
        uri: "file:///receipt-sources/missing-r09.jpg",
        originalName: "missing-r09.jpg",
      },
    },
    {
      operationId: "r09-missing-recovery-media",
      kind: "receipt_recovery_photo_upload",
      uri: "file:///receipt-recovery-media/missing-r09.jpg",
      payload: {
        draftId: "draft-r09-missing",
        photoId: "photo-r09-missing",
        uri: "file:///receipt-recovery-media/missing-r09.jpg",
        originalName: "missing-r09.jpg",
      },
    },
  ] as const;

  for (const media of cases) {
    const temporary = temporaryDatabasePath();
    const testDatabase = await openMigratedDatabase(temporary.filename);
    let releaseCount = 0;
    try {
      await enqueueOperation(testDatabase.database, access, {
        operationId: media.operationId,
        kind: media.kind,
        payload: media.payload,
        eventAt: "2026-11-23T14:15:00.000Z",
      });

      const replay = createMobileOutboxReplayCoordinator(testDatabase.database, access, {
        activeSessionId: () => null,
        activeDraftId: () => null,
        setActiveDraft: () => undefined,
        setActiveSession: () => undefined,
        updateActiveDraft: () => undefined,
        updateRecoveryPhotos: () => undefined,
        updateRecoveryUpload: () => undefined,
        receiptSourceAvailable: (uri) => uri !== media.uri,
        recoveryPhotoSourceAvailable: (uri) => uri !== media.uri,
        releaseReceiptSource: () => {
          releaseCount += 1;
        },
        releaseRecoveryPhotoSource: () => {
          releaseCount += 1;
        },
        setMessage: () => undefined,
        setScreen: () => undefined,
      });

      assert.deepEqual(await replay.replayQueuedOperations(), { succeeded: 0, failed: 1 });
      const failed = await outboxOperation(testDatabase.database, access, media.operationId);
      assert.equal(failed?.state, "failed");
      assert.equal(failed?.attempts, 1);
      assert.match(failed?.last_error ?? "", /no longer available/);
      assert.equal(releaseCount, 0);
    } finally {
      testDatabase.close();
      temporary.cleanup();
    }
  }
});

test("attempted receipt replay reconciles an accepted intake before missing-media validation", async () => {
  const temporary = temporaryDatabasePath();
  const testDatabase = await openMigratedDatabase(temporary.filename);
  const originalFetch = globalThis.fetch;
  const missingUri = "file:///receipt-sources/missing-r09-accepted.heic";
  let retryRequests = 0;

  try {
    const session = await createReceiptSession(testDatabase.database, access, {
      uri: missingUri,
      name: "missing-r09-accepted.heic",
    });
    const operationId = `receipt-draft:${session.id}`;
    await enqueueOperation(testDatabase.database, access, {
      operationId,
      kind: "receipt_draft_create",
      payload: {
        sessionId: session.id,
        uri: missingUri,
        originalName: "missing-r09-accepted.heic",
      },
      eventAt: "2026-11-24T14:30:00.000Z",
    });
    assert.equal(await markOperationSending(testDatabase.database, access, operationId), true);
    await markOperationPending(testDatabase.database, access, operationId, "response lost after server acceptance");

    const acceptedDraft: ReviewDraft = {
      id: "draft-r09-accepted",
      storeName: "R09 accepted intake",
      purchasedAt: "2026-11-24T14:29:00.000Z",
      currency: "EUR",
      printedTotal: eur(199),
      parser: { provider: "r09-test", version: "1" },
      lines: [],
      status: "review",
      reviewRevision: 1,
      productMatchRevision: 1,
    };
    globalThis.fetch = (async (input) => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url,
      );
      assert.equal(url.pathname, `/receipt-intakes/${encodeURIComponent(session.id)}/retry`);
      retryRequests += 1;
      return new Response(JSON.stringify({ draft: acceptedDraft }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const replay = createMobileOutboxReplayCoordinator(testDatabase.database, access, {
      activeSessionId: () => null,
      activeDraftId: () => null,
      setActiveDraft: () => undefined,
      setActiveSession: () => undefined,
      updateActiveDraft: () => undefined,
      updateRecoveryPhotos: () => undefined,
      updateRecoveryUpload: () => undefined,
      receiptSourceAvailable: () => false,
      recoveryPhotoSourceAvailable: () => true,
      releaseReceiptSource: () => undefined,
      releaseRecoveryPhotoSource: () => undefined,
      setMessage: () => undefined,
      setScreen: () => undefined,
    });

    const dispatched = await replay.replayThroughOperation(operationId);

    assert.equal(dispatched?.kind, "receipt_draft_create");
    assert.equal(retryRequests, 1);
    assert.equal(await outboxOperation(testDatabase.database, access, operationId), null);
    const storedSession = await receiptSession(testDatabase.database, access, session.id);
    assert.equal(storedSession?.status, "review");
    assert.equal(storedSession?.server_draft_id, acceptedDraft.id);
  } finally {
    globalThis.fetch = originalFetch;
    testDatabase.close();
    temporary.cleanup();
  }
});

test("foreground receipt review completes while a later shared-drain write remains in flight", async () => {
  const temporary = temporaryDatabasePath();
  const testDatabase = await openMigratedDatabase(temporary.filename);
  const originalFetch = globalThis.fetch;
  let receiptRequestStarted!: () => void;
  const receiptStarted = new Promise<void>((resolve) => {
    receiptRequestStarted = resolve;
  });
  let releaseReceiptRequest!: () => void;
  const receiptRequest = new Promise<void>((resolve) => {
    releaseReceiptRequest = resolve;
  });
  let laterRequestStarted!: () => void;
  const laterStarted = new Promise<void>((resolve) => {
    laterRequestStarted = resolve;
  });
  let releaseLaterRequest!: () => void;
  const laterRequest = new Promise<void>((resolve) => {
    releaseLaterRequest = resolve;
  });

  try {
    const session = await createReceiptSession(testDatabase.database, access, {
      uri: "file:///receipt-sources/r09-foreground.jpg",
      name: "r09-foreground.jpg",
    });
    const receiptOperationId = `receipt-draft:${session.id}`;
    const laterOperationId = "r09-after-foreground-receipt";
    await enqueueOperation(testDatabase.database, access, {
      operationId: receiptOperationId,
      kind: "receipt_draft_create",
      payload: {
        sessionId: session.id,
        uri: session.source_uri,
        originalName: session.source_name,
      },
      eventAt: "2026-11-24T14:30:00.000Z",
    });
    assert.equal(await markOperationSending(testDatabase.database, access, receiptOperationId), true);
    await markOperationPending(
      testDatabase.database,
      access,
      receiptOperationId,
      "response lost after server acceptance",
      new Date("2026-11-24T14:29:00.000Z"),
    );
    await enqueueOperation(testDatabase.database, access, {
      operationId: laterOperationId,
      kind: "consume",
      payload: { lotId: "lot-r09-later", kind: "consume", quantity: 1, unit: "piece" },
      eventAt: "2026-11-24T14:31:00.000Z",
    });

    const acceptedDraft: ReviewDraft = {
      id: "draft-r09-foreground",
      storeName: "R09 foreground",
      purchasedAt: "2026-11-24T14:29:00.000Z",
      currency: "EUR",
      printedTotal: eur(199),
      parser: { provider: "r09-test", version: "1" },
      lines: [],
      status: "review",
      reviewRevision: 1,
      productMatchRevision: 1,
    };
    globalThis.fetch = (async (input) => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url,
      );
      if (url.pathname === `/receipt-intakes/${encodeURIComponent(session.id)}/retry`) {
        receiptRequestStarted();
        await receiptRequest;
        return new Response(JSON.stringify({ draft: acceptedDraft }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      laterRequestStarted();
      await laterRequest;
      return new Response(JSON.stringify({
        result: { movementId: "movement-r09-later" },
        pantry: [],
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const harness = createForegroundReceiptHarness(testDatabase.database, session);
    const backgroundReplay = createMobileOutboxReplayCoordinator(testDatabase.database, access, harness.replayState);
    const foregroundReplay = createMobileOutboxReplayCoordinator(testDatabase.database, access, harness.replayState);
    harness.bindReplay(foregroundReplay.replayThroughOperation);

    const backgroundResult = backgroundReplay.replayQueuedOperations();
    await receiptStarted;
    const foregroundResult = harness.analyzeReceipt();
    assert.equal(harness.busy(), true);
    releaseReceiptRequest();
    await laterStarted;
    const completion = await Promise.race([
      foregroundResult.then((result) => ({ settled: true as const, result })),
      new Promise<{ settled: false }>((resolve) => setImmediate(() => resolve({ settled: false }))),
    ]);

    assert.equal(completion.settled, true);
    if (completion.settled) assert.equal(completion.result, true);
    assert.equal(harness.busy(), false);
    assert.equal(harness.error(), null);
    assert.equal(harness.screen(), "review");
    assert.equal(harness.currentDraft()?.id, acceptedDraft.id);
    assert.equal(await outboxOperation(testDatabase.database, access, receiptOperationId), null);
    assert.equal((await outboxOperation(testDatabase.database, access, laterOperationId))?.state, "sending");

    releaseLaterRequest();
    assert.deepEqual(await backgroundResult, { succeeded: 2, failed: 0 });
  } finally {
    globalThis.fetch = originalFetch;
    releaseReceiptRequest();
    releaseLaterRequest();
    testDatabase.close();
    temporary.cleanup();
  }
});

test("later shared-drain failure does not surface as a foreground receipt error", async () => {
  const temporary = temporaryDatabasePath();
  const testDatabase = await openMigratedDatabase(temporary.filename);
  const originalFetch = globalThis.fetch;
  let receiptRequestStarted!: () => void;
  const receiptStarted = new Promise<void>((resolve) => {
    receiptRequestStarted = resolve;
  });
  let releaseReceiptRequest!: () => void;
  const receiptRequest = new Promise<void>((resolve) => {
    releaseReceiptRequest = resolve;
  });

  try {
    const session = await createReceiptSession(testDatabase.database, access, {
      uri: "file:///receipt-sources/r09-foreground-failure.jpg",
      name: "r09-foreground-failure.jpg",
    });
    const receiptOperationId = `receipt-draft:${session.id}`;
    const laterOperationId = "r09-failing-after-foreground-receipt";
    await enqueueOperation(testDatabase.database, access, {
      operationId: receiptOperationId,
      kind: "receipt_draft_create",
      payload: {
        sessionId: session.id,
        uri: session.source_uri,
        originalName: session.source_name,
      },
      eventAt: "2026-11-24T14:32:00.000Z",
    });
    assert.equal(await markOperationSending(testDatabase.database, access, receiptOperationId), true);
    await markOperationPending(
      testDatabase.database,
      access,
      receiptOperationId,
      "response lost after server acceptance",
      new Date("2026-11-24T14:31:00.000Z"),
    );
    await enqueueOperation(testDatabase.database, access, {
      operationId: laterOperationId,
      kind: "consume",
      payload: { lotId: "lot-r09-failing-later", kind: "consume", quantity: 1, unit: "piece" },
      eventAt: "2026-11-24T14:33:00.000Z",
    });

    const acceptedDraft: ReviewDraft = {
      id: "draft-r09-foreground-failure",
      storeName: "R09 foreground failure",
      purchasedAt: "2026-11-24T14:31:00.000Z",
      currency: "EUR",
      printedTotal: eur(299),
      parser: { provider: "r09-test", version: "1" },
      lines: [],
      status: "review",
      reviewRevision: 1,
      productMatchRevision: 1,
    };
    globalThis.fetch = (async (input) => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url,
      );
      if (url.pathname === `/receipt-intakes/${encodeURIComponent(session.id)}/retry`) {
        receiptRequestStarted();
        await receiptRequest;
        return new Response(JSON.stringify({ draft: acceptedDraft }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: "later replay unavailable" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const harness = createForegroundReceiptHarness(testDatabase.database, session);
    const backgroundReplay = createMobileOutboxReplayCoordinator(testDatabase.database, access, harness.replayState);
    const foregroundReplay = createMobileOutboxReplayCoordinator(testDatabase.database, access, harness.replayState);
    harness.bindReplay(foregroundReplay.replayThroughOperation);

    const backgroundResult = backgroundReplay.replayQueuedOperations();
    await receiptStarted;
    const foregroundResult = harness.analyzeReceipt();
    releaseReceiptRequest();

    assert.equal(await foregroundResult, true);
    assert.deepEqual(await backgroundResult, { succeeded: 1, failed: 1 });
    assert.equal(harness.busy(), false);
    assert.equal(harness.error(), null);
    assert.equal(harness.screen(), "review");
    assert.equal(harness.currentDraft()?.id, acceptedDraft.id);
    assert.equal(await outboxOperation(testDatabase.database, access, receiptOperationId), null);
    const later = await outboxOperation(testDatabase.database, access, laterOperationId);
    assert.equal(later?.state, "pending");
    assert.match(later?.last_error ?? "", /503/);
  } finally {
    globalThis.fetch = originalFetch;
    releaseReceiptRequest();
    testDatabase.close();
    temporary.cleanup();
  }
});

test("separate production replay coordinators share the active SQLite queue drain", async () => {
  for (const mode of ["bulk", "targeted"] as const) {
    const temporary = temporaryDatabasePath();
    const testDatabase = await openMigratedDatabase(temporary.filename);
    const originalFetch = globalThis.fetch;
    let firstRequestStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      firstRequestStarted = resolve;
    });
    let releaseFirstRequest!: () => void;
    const firstRequest = new Promise<void>((resolve) => {
      releaseFirstRequest = resolve;
    });
    const requestedLots: string[] = [];

    try {
      globalThis.fetch = (async (input) => {
        const url = new URL(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url,
        );
        const lotId = decodeURIComponent(url.pathname.split("/")[2] ?? "");
        requestedLots.push(lotId);
        if (lotId === "lot-r09-first") {
          firstRequestStarted();
          await firstRequest;
        }
        return new Response(JSON.stringify({
          result: { movementId: `movement-${lotId}` },
          pantry: [],
        }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;

      const state = {
        activeSessionId: () => null,
        activeDraftId: () => null,
        setActiveDraft: () => undefined,
        setActiveSession: () => undefined,
        updateActiveDraft: () => undefined,
        updateRecoveryPhotos: () => undefined,
        updateRecoveryUpload: () => undefined,
        receiptSourceAvailable: () => true,
        recoveryPhotoSourceAvailable: () => true,
        releaseReceiptSource: () => undefined,
        releaseRecoveryPhotoSource: () => undefined,
        setMessage: () => undefined,
        setScreen: () => undefined,
      };
      const firstOperationId = `r09-first-${mode}`;
      const secondOperationId = `r09-second-${mode}`;
      await enqueueOperation(testDatabase.database, access, {
        operationId: firstOperationId,
        kind: "consume",
        payload: { lotId: "lot-r09-first", kind: "consume", quantity: 1, unit: "piece" },
        eventAt: "2026-11-24T14:31:00.000Z",
      });

      const firstCoordinator = createMobileOutboxReplayCoordinator(testDatabase.database, access, state);
      const secondCoordinator = createMobileOutboxReplayCoordinator(testDatabase.database, access, state);
      const firstReplay = firstCoordinator.replayQueuedOperations();
      await firstStarted;

      await enqueueOperation(testDatabase.database, access, {
        operationId: secondOperationId,
        kind: "consume",
        payload: { lotId: "lot-r09-second", kind: "consume", quantity: 1, unit: "piece" },
        eventAt: "2026-11-24T14:32:00.000Z",
      });
      if (mode === "bulk") {
        const secondReplay = secondCoordinator.replayQueuedOperations();
        releaseFirstRequest();
        const [firstResult, secondResult] = await Promise.all([firstReplay, secondReplay]);
        assert.deepEqual(firstResult, { succeeded: 2, failed: 0 });
        assert.deepEqual(secondResult, { succeeded: 2, failed: 0 });
      } else {
        const secondReplay = secondCoordinator.replayThroughOperation(secondOperationId);
        releaseFirstRequest();
        const [firstResult, secondResult] = await Promise.all([firstReplay, secondReplay]);
        assert.deepEqual(firstResult, { succeeded: 2, failed: 0 });
        assert.equal(secondResult?.kind, "stock_action");
      }
      assert.deepEqual(requestedLots, ["lot-r09-first", "lot-r09-second"]);
      assert.equal(await outboxOperation(testDatabase.database, access, firstOperationId), null);
      assert.equal(await outboxOperation(testDatabase.database, access, secondOperationId), null);
    } finally {
      globalThis.fetch = originalFetch;
      releaseFirstRequest();
      testDatabase.close();
      temporary.cleanup();
    }
  }
});

for (const kind of ["receipt_line_quantity", "receipt_price_check"] as const) {
  test(`unresolved same-draft ${kind} prevents enqueuing a new confirmation`, async () => {
    const temporary = temporaryDatabasePath();
    const { database, close } = await openMigratedDatabase(temporary.filename);
    try {
      const editId = "quantity-before-confirmation";
      const draftId = "quantity-draft";
      await enqueueOperation(database, access, {
        operationId: editId,
        kind,
        payload: kind === "receipt_price_check"
          ? { draftId, reviewRevision: 0, lineIds: ["line", "second"], role: "stock", paidMinor: 100 }
          : { draftId, lineId: "line", reviewRevision: 0, acquisitionQuantity: { value: 750, unit: "g" }, packageQuantity: null },
      });
      const confirmation = {
        operationId: "confirm-quantity-draft",
        kind: "confirm_purchase",
        payload: { sessionId: "session", draftId, reviewRevision: 0, productMatchRevision: 0, lineIds: ["line"] },
      };
      const assertBlocked = async () => {
        await assert.rejects(enqueueOperation(database, access, confirmation), /Resolve queued receipt review changes/);
        assert.equal(await outboxOperation(database, access, confirmation.operationId), null);
      };
      await assertBlocked();
      assert.equal(await markOperationSending(database, access, editId), true);
      await assertBlocked();
      await markOperationFailed(database, access, editId, "stale review");
      await assertBlocked();
      assert.deepEqual(await pendingOutbox(database, access), []);
      await discardFailedOperation(database, access, editId);
      assert.deepEqual(await pendingOutbox(database, access), []);
      const queued = await enqueueOperation(database, access, confirmation);
      assert.equal(queued.operation_id, confirmation.operationId);
      assert.deepEqual(await enqueueOperation(database, access, confirmation), queued);
    } finally {
      close();
      temporary.cleanup();
    }
  });
}

test("background review replay persists before clearance and survives restart after a SQLite write failure", async () => {
  const path = temporaryDatabasePath();
  let local = await openMigratedDatabase(path.filename);
  const draft: ReviewDraft = {
    id: "background-review-draft", storeName: "Replay Market", purchasedAt: "2026-12-13T12:00:00.000Z",
    currency: "EUR", printedTotal: eur(200), parser: { provider: "test", version: "1" },
    lines: [{ id: "background-line", sequence: 1, rawText: "Apples", role: "stock", paidAmount: eur(200) }],
    status: "review", reviewRevision: 4, productMatchRevision: 2,
  };
  const payload = {
    draftId: draft.id, lineId: "background-line", reviewRevision: 3,
    acquisitionQuantity: { value: 2, unit: "piece" as const }, packageQuantity: null,
  };
  const dispatched: ReplayDispatchResult = { kind: "receipt_line_quantity", payload, result: { draft, recoveryPhotos: [] } };
  const coordinator = () => createMobileOutboxReplayCoordinatorFromBindings(
    replayBindings(local.database, "inactive-session", dispatched),
  );

  try {
    await enqueueOperation(local.database, access, { operationId: "background-review", kind: "receipt_line_quantity", payload });
    local.failNextRunContaining("INSERT INTO receipt_review_cache");
    assert.equal(await coordinator().replayThroughOperation("background-review"), null);
    const pending = await outboxOperation(local.database, access, "background-review");
    assert.equal(pending?.state, "pending");
    assert.match(pending?.last_error ?? "", /Injected SQLite failure/);
    assert.equal(await readReceiptReviewSnapshot(local.database, access, draft.id), null);

    assert.equal((await coordinator().replayThroughOperation("background-review"))?.kind, "receipt_line_quantity");
    assert.equal(await outboxOperation(local.database, access, "background-review"), null);
    assert.deepEqual(await readReceiptReviewSnapshot(local.database, access, draft.id), draft);

    local.close();
    local = await openMigratedDatabase(path.filename);
    assert.deepEqual(await readReceiptReviewSnapshot(local.database, access, draft.id), draft);
    const latest = { ...draft, reviewRevision: 5 };
    await saveReceiptReviewSnapshot(local.database, access, latest);
    await enqueueOperation(local.database, access, { operationId: "background-review-duplicate", kind: "receipt_line_quantity", payload });
    assert.equal((await coordinator().replayThroughOperation("background-review-duplicate"))?.kind, "receipt_line_quantity");
    assert.deepEqual(await readReceiptReviewSnapshot(local.database, access, draft.id), latest);
  } finally {
    local.close();
    path.cleanup();
  }
});

test("quantity correction survives lost response, transfer and destination restart without duplicate effects", async (context) => {
  const server = await createApiTestServer();
  context.after(() => server.app.close());
  const created = await server.app.inject({
    method: "POST", url: "/receipt-drafts/manual", headers: accessHeaders,
    payload: { operationId: "quantity-restart-manual", storeName: "Quantity QA", purchasedAt: "2026-12-03T08:30:00.000Z", printedTotalMinor: 200,
      lines: [{ label: "Apples", quantity: { value: 1, unit: "piece" }, paidMinor: 200 }] },
  });
  assert.equal(created.statusCode, 200, created.body);
  const original = created.json<{ draft: ReviewDraft }>().draft;
  const line = original.lines[0]!;
  const operationId = "quantity-restart-correction";
  const eventAt = "2026-12-03T08:31:00.000Z";
  const payload = { draftId: original.id, lineId: line.id, reviewRevision: original.reviewRevision,
    acquisitionQuantity: { value: 0.75, unit: "kg" as const }, packageQuantity: null };
  const sourceTemporary = temporaryDatabasePath();
  const targetTemporary = temporaryDatabasePath();
  const source = await openMigratedDatabase(sourceTemporary.filename);
  let target = await openMigratedDatabase(targetTemporary.filename);
  let loseResponse = true;
  let patchCount = 0;
  async function fetchDraft(draftId: string) {
    const response = await server.app.inject({ method: "GET", url: `/receipt-drafts/${encodeURIComponent(draftId)}`, headers: accessHeaders });
    assert.equal(response.statusCode, 200, response.body);
    return response.json<{ draft: ReviewDraft }>().draft;
  }
  function coordinator(database: SQLiteDatabase) {
    const transport = createMobileReplayTransport({
      updateDraftLineQuantity: async ({ draftId, lineId, ...body }) => {
        const row = await outboxOperation(database, access, operationId);
        assert.equal(row?.state, "sending");
        assert.equal(row?.event_at, eventAt);
        assert.deepEqual(body, { reviewRevision: payload.reviewRevision, acquisitionQuantity: payload.acquisitionQuantity, packageQuantity: null, operationId, eventAt });
        patchCount += 1;
        const response = await server.app.inject({ method: "PATCH", url: `/receipt-drafts/${encodeURIComponent(draftId)}/lines/${encodeURIComponent(lineId)}/quantity`, headers: accessHeaders, payload: body });
        assert.equal(response.statusCode, 200, response.body);
        if (loseResponse) { loseResponse = false; throw new Error("lost committed response"); }
        return response.json<{ draft: ReviewDraft }>().draft;
      },
      fetchDraft,
      fetchRecoveryPhotos: async (draftId) => {
        const response = await server.app.inject({ method: "GET", url: `/receipt-drafts/${encodeURIComponent(draftId)}/recovery-photos`, headers: accessHeaders });
        assert.equal(response.statusCode, 200, response.body);
        return response.json<{ recoveryPhotos: RecoveryPhoto[] }>().recoveryPhotos;
      },
    });
    return createMobileOutboxReplayCoordinatorFromBindings({
      application: replayApplication(database),
      replay: {
        pendingRows: () => pendingOutbox(database, access),
        claim: id => markOperationSending(database, access, id),
        dispatch: row => dispatchMobileOutboxOperation(row, transport),
        clear: id => clearOperation(database, access, id),
        markFailed: (id, error) => markOperationFailed(database, access, id, error),
        markPending: (id, error) => markOperationPending(database, access, id, error),
        releaseRecoveryPhotoSource: () => undefined,
      },
    });
  }
  try {
    await enqueueOperation(source.database, access, { operationId, kind: "receipt_line_quantity", payload, eventAt });
    assert.equal(await coordinator(source.database).replayThroughOperation(operationId), null);
    assert.equal((await outboxOperation(source.database, access, operationId))?.state, "pending");
    const committed = await fetchDraft(original.id);
    assert.equal(committed.reviewRevision, original.reviewRevision + 1);
    assert.deepEqual(committed.lines[0]?.acquisitionQuantity, payload.acquisitionQuantity);
    const operations = await snapshotHouseholdTransferPendingOutbox(source.database, access);
    assert.equal(operations.length, 1);
    assert.deepEqual(await restoreHouseholdTransferPendingOutbox(target.database, access, { content: "mobile_outbox_v1", memberId: access.memberId, operations }), { inserted: 1, existing: 0 });
    target.close();
    target = await openMigratedDatabase(targetTemporary.filename);
    await recoverInterruptedOperations(target.database, access);
    assert.equal(await activeReceiptSession(target.database, access), null);
    const replayed = await coordinator(target.database).replayThroughOperation(operationId);
    assert.equal(replayed?.kind, "receipt_line_quantity", (await outboxOperation(target.database, access, operationId))?.last_error ?? "Missing replay result");
    assert.deepEqual(replayed?.result, { draft: committed, recoveryPhotos: [] });
    assert.equal(await outboxOperation(target.database, access, operationId), null);
    target.close();
    target = await openMigratedDatabase(targetTemporary.filename);
    assert.deepEqual(await pendingOutbox(target.database, access), []);
    assert.deepEqual(await readReceiptReviewSnapshot(target.database, access, original.id), committed);
    assert.equal(patchCount, 2);
    assert.deepEqual(await fetchDraft(original.id), committed);
    const intents = await server.db.query<{ count: number }>("SELECT count(*)::int AS count FROM operation_intents WHERE household_id=$1 AND client_operation_id=$2", [access.householdId, operationId]);
    assert.equal(intents.rows[0]?.count, 1);
    const purchases = await server.db.query<{ count: number }>("SELECT count(*)::int AS count FROM purchases WHERE household_id=$1", [access.householdId]);
    assert.equal(purchases.rows[0]?.count, 0);
  } finally {
    source.close();
    target.close();
    sourceTemporary.cleanup();
    targetTemporary.cleanup();
  }
});

test("purchase date edit replays idempotently after pending transfer and destination restart", async (context) => {
  const server = await createApiTestServer();
  context.after(() => server.app.close());
  const created = await server.app.inject({
    method: "POST", url: "/receipt-drafts/manual", headers: accessHeaders,
    payload: { operationId: "purchase-date-transfer-manual", storeName: "Date transfer QA",
      purchasedAt: "2026-12-03T08:30:00.000Z", printedTotalMinor: 200,
      lines: [{ label: "Pears", quantity: { value: 1, unit: "piece" }, paidMinor: 200 }] },
  });
  assert.equal(created.statusCode, 200, created.body);
  const original = created.json<{ draft: ReviewDraft }>().draft;
  const operationId = "purchase-date-transfer-edit";
  const eventAt = "2026-12-03T08:31:00.000Z";
  const payload = {
    draftId: original.id,
    purchasedAt: "2026-11-18T06:25:00.000Z",
    reviewRevision: original.reviewRevision,
  };
  const sourcePath = temporaryDatabasePath();
  const destinationPath = temporaryDatabasePath();
  const source = await openMigratedDatabase(sourcePath.filename);
  let destination = await openMigratedDatabase(destinationPath.filename);
  let dispatchCount = 0;
  let loseCommittedResponse = true;

  async function fetchDraft(draftId: string): Promise<ReviewDraft> {
    const response = await server.app.inject({ method: "GET", url: `/receipt-drafts/${encodeURIComponent(draftId)}`, headers: accessHeaders });
    assert.equal(response.statusCode, 200, response.body);
    return response.json<{ draft: ReviewDraft }>().draft;
  }

  function coordinator(database: SQLiteDatabase) {
    const baseTransport = createMobileReplayTransport({ fetchDraft });
    const transport = {
      ...baseTransport,
      updateDraftPurchaseDate: async (command: Parameters<typeof baseTransport.updateDraftPurchaseDate>[0]) => {
        assert.equal((await outboxOperation(database, access, operationId))?.state, "sending");
        assert.deepEqual(command, { ...payload, operationId, eventAt });
        dispatchCount += 1;
        const response = await server.app.inject({
          method: "PATCH", url: `/receipt-drafts/${encodeURIComponent(command.draftId)}/purchased-at`,
          headers: accessHeaders,
          payload: { reviewRevision: command.reviewRevision, purchasedAt: command.purchasedAt, operationId, eventAt },
        });
        assert.equal(response.statusCode, 200, response.body);
        if (loseCommittedResponse) {
          loseCommittedResponse = false;
          throw new Error("Injected lost purchase-date response after server commit");
        }
        return response.json<{ draft: ReviewDraft }>().draft;
      },
    };
    return createMobileOutboxReplayCoordinatorFromBindings({
      application: replayApplication(database),
      replay: {
        pendingRows: () => pendingOutbox(database, access),
        claim: id => markOperationSending(database, access, id),
        dispatch: row => dispatchMobileOutboxOperation(row, transport),
        clear: id => clearOperation(database, access, id),
        markFailed: (id, error) => markOperationFailed(database, access, id, error),
        markPending: (id, error) => markOperationPending(database, access, id, error),
        releaseRecoveryPhotoSource: () => undefined,
      },
    });
  }

  try {
    await enqueueOperation(source.database, access, { operationId, kind: "receipt_purchase_date", payload, eventAt });
    const originalRow = await outboxOperation(source.database, access, operationId);
    assert.ok(originalRow);
    assert.equal(await coordinator(source.database).replayThroughOperation(operationId), null);
    assert.equal((await outboxOperation(source.database, access, operationId))?.state, "pending");
    const committed = await fetchDraft(original.id);
    assert.equal(committed.reviewRevision, original.reviewRevision + 1);
    assert.equal(committed.purchasedAt, payload.purchasedAt);

    const operations = await snapshotHouseholdTransferPendingOutbox(source.database, access);
    assert.equal(operations.length, 1);
    assert.equal(operations[0]?.operationId, operationId);
    assert.equal(operations[0]?.kind, "receipt_purchase_date");
    assert.equal(operations[0]?.eventAt, eventAt);
    assert.equal(operations[0]?.payloadJson, originalRow.payload_json);
    assert.equal(operations[0]?.payloadHash, originalRow.payload_hash);
    const invalidPayload = serializeOutboxPayload({ ...payload, purchasedAt: "invalid-date" });
    await assert.rejects(
      restoreHouseholdTransferPendingOutbox(destination.database, access, {
        content: "mobile_outbox_v1", memberId: access.memberId,
        operations: [{ ...operations[0]!, ...invalidPayload }],
      }),
      /invalid purchase date correction/,
    );
    assert.equal(await outboxOperation(destination.database, access, operationId), null);
    assert.deepEqual(await restoreHouseholdTransferPendingOutbox(destination.database, access, {
      content: "mobile_outbox_v1", memberId: access.memberId, operations,
    }), { inserted: 1, existing: 0 });
    assert.deepEqual(await restoreHouseholdTransferPendingOutbox(destination.database, access, {
      content: "mobile_outbox_v1", memberId: access.memberId, operations,
    }), { inserted: 0, existing: 1 });

    destination.close();
    destination = await openMigratedDatabase(destinationPath.filename);
    await recoverInterruptedOperations(destination.database, access);
    assert.deepEqual(await snapshotHouseholdTransferPendingOutbox(destination.database, access), operations);
    assert.deepEqual(await snapshotHouseholdTransferPendingOutbox(destination.database, {
      ...access, householdId: "unrelated-household",
    }), []);
    const transferredReplay = await coordinator(destination.database).replayThroughOperation(operationId);
    assert.equal(transferredReplay?.kind, "receipt_purchase_date");
    assert.deepEqual(transferredReplay?.result, committed);
    assert.equal(await outboxOperation(destination.database, access, operationId), null);
    assert.equal((await coordinator(source.database).replayThroughOperation(operationId))?.kind, "receipt_purchase_date");
    assert.equal(await outboxOperation(source.database, access, operationId), null);
    assert.equal(dispatchCount, 3);
    assert.deepEqual(await fetchDraft(original.id), committed);

    const counts = await server.db.query<{ intents: number; purchases: number; lots: number; movements: number; prices: number }>(
      `SELECT
         (SELECT count(*)::int FROM operation_intents WHERE household_id=$1 AND client_operation_id=$2) AS intents,
         (SELECT count(*)::int FROM purchases) AS purchases,
         (SELECT count(*)::int FROM stock_lots) AS lots,
         (SELECT count(*)::int FROM stock_movements) AS movements,
         (SELECT count(*)::int FROM price_observations) AS prices`,
      [access.householdId, operationId],
    );
    assert.deepEqual(counts.rows[0], { intents: 1, purchases: 0, lots: 0, movements: 0, prices: 0 });
  } finally {
    source.close();
    destination.close();
    sourcePath.cleanup();
    destinationPath.cleanup();
  }
});

test("preparation queue guards preserve identity, scope, ordering and atomic transfer", async () => {
  const temporary = temporaryDatabasePath();
  const targetTemporary = temporaryDatabasePath();
  const { database, close } = await openMigratedDatabase(temporary.filename);
  const target = await openMigratedDatabase(targetTemporary.filename);
  try {
    const eventAt = "2026-11-21T12:00:00.000Z";
    const command = (operationId: string) => ({
      operationId, eventAt, kind: "preparation_command",
      payload: { action: "close", preparationId: "preparation:test", request: { operationId, eventAt, expectedRemaining: 1 } },
    });
    const first = command("guard-preparation-first");
    const second = command("guard-preparation-second");
    await enqueueOperation(database, access, { operationId: "guard-earlier-consume", kind: "consume", payload: { lotId: "lot:test", quantity: 1, unit: "piece", expectedRemaining: 2 } });
    const queued = await enqueueOperation(database, access, first);
    assert.deepEqual(await enqueueOperation(database, access, first), queued);
    await assert.rejects(enqueueOperation(database, access, { ...first, payload: { ...first.payload, preparationId: "different" } }), /different payload/);
    await assert.rejects(enqueueOperation(database, access, { ...first, eventAt: "2026-11-22T12:00:00.000Z" }), /Invalid preparation command/);
    await assert.rejects(enqueueOperation(database, access, { ...first, payload: second.payload }), /Invalid preparation command/);
    const snapshot = await snapshotHouseholdTransferPendingOutbox(database, access);
    assert.deepEqual(snapshot.map(row => row.operationId), ["guard-earlier-consume", first.operationId]);
    const transferred = snapshot[1]!;
    assert.equal(transferred.eventAt, eventAt);
    assert.ok(transferred.createdAt > eventAt);
    const state = { content: "mobile_outbox_v1" as const, memberId: access.memberId, operations: [transferred] };
    assert.deepEqual(await restoreHouseholdTransferPendingOutbox(target.database, access, state), { inserted: 1, existing: 0 });
    assert.deepEqual(await restoreHouseholdTransferPendingOutbox(target.database, access, state), { inserted: 0, existing: 1 });
    const conflicting = { ...transferred, operationId: second.operationId, ...serializeOutboxPayload(second.payload) };
    await assert.rejects(restoreHouseholdTransferPendingOutbox(target.database, access, { ...state, operations: [snapshot[0]!, conflicting] }), /conflicts with existing local work/);
    assert.deepEqual(await snapshotHouseholdTransferPendingOutbox(target.database, access), [transferred]);
    await clearOperation(target.database, access, first.operationId);
    await assert.rejects(restoreHouseholdTransferPendingOutbox(target.database, access, { ...state, operations: [transferred, conflicting] }), /conflicts with existing local work/);
    assert.deepEqual(await snapshotHouseholdTransferPendingOutbox(target.database, access), []);
    const assertBlocked = () => assert.rejects(enqueueOperation(database, access, second), /Resolve the queued cooking/);
    await assertBlocked();
    assert.equal(await markOperationSending(database, access, first.operationId), true);
    await assertBlocked();
    await markOperationFailed(database, access, first.operationId, "stale preparation");
    await assertBlocked();
    const otherAccess = { ...access, memberId: "other-member" };
    assert.equal((await enqueueOperation(database, otherAccess, second)).operation_id, second.operationId);
    await discardFailedOperation(database, access, first.operationId);
    assert.equal((await enqueueOperation(database, access, second)).operation_id, second.operationId);
  } finally {
    close();
    target.close();
    temporary.cleanup();
    targetTemporary.cleanup();
  }
});

test("preparation commands survive lost responses, SQLite restarts and pending transfer", async (context) => {
  const server = await createApiTestServer();
  context.after(() => server.app.close());
  const { db, app } = server;
  const assignedMemberId = "member-r07-preparation-assigned";
  await db.query("INSERT INTO members(id,display_name) VALUES($1,'Assigned')", [assignedMemberId]);
  await db.query("INSERT INTO household_memberships(household_id,member_id) VALUES($1,$2)", [access.householdId, assignedMemberId]);
  await db.query("INSERT INTO products(id,kind,display_name,owner_household_id) VALUES('product:durable-flour','generic','Flour',NULL)");
  await db.query("INSERT INTO stock_lots(id,household_id,product_id,purchase_line_id,acquired_quantity,remaining_quantity,normalized_unit) VALUES('lot:durable-flour',$1,'product:durable-flour',NULL,100,100,'g')", [access.householdId]);
  const recipeId = "recipe:durable-pancakes";
  const recipeUrl = `/recipes/${encodeURIComponent(recipeId)}/versions/1`;
  const recipe = await app.inject({ method: "PUT", url: recipeUrl, headers: accessHeaders, payload: {
    name: "Durable pancakes", servings: 2, ingredients: [{ id: "flour", kind: "product", productId: "product:durable-flour", quantity: { value: 100, unit: "g" } }],
  } });
  assert.equal(recipe.statusCode, 200, recipe.body);
  type Command = import("@groceries/contracts").PreparationCommand;
  type Dish = import("../../api/preparations").PreparedDishSummary;
  type TransportOverrides = NonNullable<Parameters<typeof createMobileReplayTransport>[0]>;
  const temporary = temporaryDatabasePath();
  const transferTemporary = temporaryDatabasePath();
  let local = await openMigratedDatabase(temporary.filename);
  let transferred = await openMigratedDatabase(transferTemporary.filename);
  let observedDishes: Dish[] = [];
  let failure: "response" | "read" | null = null;
  let activeCommand: Command;
  const sends = new Map<string, number>();
  async function get<T>(url: string): Promise<T> {
    const response = await app.inject({ method: "GET", url, headers: accessHeaders });
    assert.equal(response.statusCode, 200, response.body);
    return response.json<T>();
  }
  async function send<T>(database: SQLiteDatabase, url: string, request: Command["request"]): Promise<T> {
    const row = await outboxOperation(database, access, request.operationId);
    assert.equal(row?.state, "sending");
    assert.equal(row?.event_at, request.eventAt);
    assert.deepEqual(request, activeCommand.request);
    sends.set(request.operationId, (sends.get(request.operationId) ?? 0) + 1);
    const response = await app.inject({ method: "POST", url, headers: accessHeaders, payload: request });
    assert.equal(response.statusCode, 200, response.body);
    if (failure === "response") { failure = null; throw new Error("lost committed preparation response"); }
    return response.json<T>();
  }
  function coordinator(database: SQLiteDatabase) {
    const overrides: TransportOverrides = {
      cookRecipeVersion: (id, version, request) => send(database, `/recipes/${encodeURIComponent(id)}/versions/${version}/cook`, request),
      eatPreparedDish: (id, request) => send(database, `/preparations/${encodeURIComponent(id)}/eat`, request),
      freezePreparedDish: (id, request) => send(database, `/preparations/${encodeURIComponent(id)}/freeze`, request),
      closePreparedDish: (id, request) => send(database, `/preparations/${encodeURIComponent(id)}/close`, request),
      fetchPantry: async () => (await get<{ pantry: PantryItem[] }>("/pantry")).pantry,
      fetchPreparedDishes: async () => {
        if (failure === "read") {
          failure = null;
          const { ApiRequestError } = await import("../../api/request");
          throw new ApiRequestError("reconciliation unavailable", 403);
        }
        return (await get<{ preparations: Dish[] }>("/preparations")).preparations;
      },
    };
    const transport = createMobileReplayTransport(overrides);
    return createMobileOutboxReplayCoordinatorFromBindings({
      application: { ...replayApplication(database), reconcilePreparedDishes: dishes => { observedDishes = dishes; } },
      replay: {
        pendingRows: () => pendingOutbox(database, access),
        claim: id => markOperationSending(database, access, id),
        dispatch: row => dispatchMobileOutboxOperation(row, transport),
        clear: id => clearOperation(database, access, id),
        markFailed: (id, error) => markOperationFailed(database, access, id, error),
        markPending: (id, error) => markOperationPending(database, access, id, error),
        releaseRecoveryPhotoSource: () => undefined,
      },
    });
  }
  async function enqueue(database: SQLiteDatabase, command: Command) {
    const { operationId, eventAt } = command.request;
    await enqueueOperation(database, access, { operationId, eventAt, kind: "preparation_command", payload: command });
  }
  async function exercise(command: Command, mode: "response" | "read", transfer = false) {
    activeCommand = command;
    const id = command.request.operationId;
    await enqueue(local.database, command);
    failure = mode;
    assert.equal(await coordinator(local.database).replayThroughOperation(id), null);
    assert.equal((await outboxOperation(local.database, access, id))?.state, "pending");
    const committed = await get<{ preparations: Dish[] }>("/preparations");
    if (command.action === "freeze") {
      // Another member records a meal after the freeze commits but before its
      // response is recovered. The old freeze result must not replace it.
      const laterMeal = await app.inject({
        method: "POST", url: `/preparations/${encodeURIComponent(command.preparationId)}/eat`,
        headers: { ...accessHeaders, "x-groceries-member-id": assignedMemberId },
        payload: { operationId: "durable-preparation-later-meal", eventAt: "2026-11-21T14:30:00.000Z", expectedRemaining: 1, quantity: 0.25, unit: "piece" },
      });
      assert.equal(laterMeal.statusCode, 200, laterMeal.body);
      assert.equal(committed.preparations[0]?.remaining, 1);
    }
    if (transfer) {
      const operations = await snapshotHouseholdTransferPendingOutbox(local.database, access);
      assert.equal(operations.length, 1);
      assert.deepEqual(await restoreHouseholdTransferPendingOutbox(transferred.database, access, { content: "mobile_outbox_v1", memberId: access.memberId, operations }), { inserted: 1, existing: 0 });
      await clearOperation(local.database, access, id);
      transferred.close();
      transferred = await openMigratedDatabase(transferTemporary.filename);
    } else {
      local.close();
      local = await openMigratedDatabase(temporary.filename);
    }
    const claimed = transfer ? transferred : local;
    assert.equal(await markOperationSending(claimed.database, access, id), true);
    claimed.close();
    if (transfer) transferred = await openMigratedDatabase(transferTemporary.filename);
    else local = await openMigratedDatabase(temporary.filename);
    const destination = transfer ? transferred.database : local.database;
    await recoverInterruptedOperations(destination, access);
    assert.equal((await outboxOperation(destination, access, id))?.state, "pending");
    const result = await coordinator(destination).replayThroughOperation(id);
    assert.equal(result?.kind, "preparation_command", (await outboxOperation(destination, access, id))?.last_error ?? "missing replay result");
    const current = await get<{ preparations: Dish[] }>("/preparations");
    assert.deepEqual(observedDishes, current.preparations);
    if (command.action !== "freeze") assert.deepEqual(current.preparations, committed.preparations);
    assert.deepEqual(await readPantryCache(destination, access), (await get<{ pantry: PantryItem[] }>("/pantry")).pantry);
    assert.equal(await outboxOperation(destination, access, id), null);
    assert.equal(sends.get(id), 2);
    const intents = await db.query<{ event_at: string }>("SELECT original_event_at::text AS event_at FROM operation_intents WHERE household_id=$1 AND client_operation_id=$2", [access.householdId, id]);
    assert.equal(intents.rows.length, 1);
    assert.equal(new Date(intents.rows[0]!.event_at).toISOString(), command.request.eventAt);
    return current.preparations[0]!;
  }
  try {
    const preview = await app.inject({
      method: "POST", url: `${recipeUrl}/preview`,
      headers: accessHeaders, payload: { servings: 2 },
    });
    assert.equal(preview.statusCode, 200, preview.body);
    const expectedEvidence = preview.json<{ preview: import("../../api").RecipePreview }>()
      .preview.availability.demands[0]!.candidateLots[0]!.evidence;
    assert.equal(typeof expectedEvidence, "string");
    const cooked = await exercise({ action: "cook", recipeId, recipeVersion: 1, request: {
      operationId: "durable-preparation-cook", eventAt: "2026-11-21T12:00:00.000Z", servings: 2,
      inputs: [{ ingredientPath: ["flour"], lotId: "lot:durable-flour", expectedRemaining: 100, expectedEvidence, quantity: 100, unit: "g" }],
      output: { displayName: "Two pancakes", quantity: 2, unit: "piece", location: "fridge" },
    } }, "response", true);
    assert.equal(cooked.remaining, 2);
    const lots = await db.query<{ remaining: string }>("SELECT remaining_quantity::text AS remaining FROM stock_lots WHERE id='lot:durable-flour'");
    assert.equal(Number(lots.rows[0]?.remaining), 0);
    const preparationId = cooked.preparationId;
    const eaten = await exercise({ action: "eat", preparationId, request: {
      operationId: "durable-preparation-eat", eventAt: "2026-11-21T13:00:00.000Z", expectedRemaining: 2, quantity: 1, unit: "piece", memberId: assignedMemberId,
    } }, "response");
    assert.equal(eaten.remaining, 1);
    assert.equal(eaten.eaten, 1);
    const frozen = await exercise({ action: "freeze", preparationId, request: {
      operationId: "durable-preparation-freeze", eventAt: "2026-11-21T14:00:00.000Z", expectedRemaining: 1,
    } }, "read");
    assert.equal(frozen.remaining, 0.75);
    assert.equal(frozen.location, "freezer");
    const closed = await exercise({ action: "close", preparationId, request: {
      operationId: "durable-preparation-close", eventAt: "2026-11-21T15:00:00.000Z", expectedRemaining: 0.75,
    } }, "response");
    assert.equal(closed.remaining, 0);
    assert.equal(closed.explicitlyClosed, true);
    local.close();
    local = await openMigratedDatabase(temporary.filename);
    assert.deepEqual(await pendingOutbox(local.database, access), []);
    assert.deepEqual(await pendingOutbox(transferred.database, access), []);
    assert.deepEqual(await coordinator(local.database).replayQueuedOperations(), { succeeded: 0, failed: 0 });
    assert.deepEqual(await coordinator(transferred.database).replayQueuedOperations(), { succeeded: 0, failed: 0 });
    const meals = await db.query<{ member_id: string; recorded_by_member_id: string; operation_id: string }>("SELECT meal.member_id, meal.recorded_by_member_id, intent.client_operation_id AS operation_id FROM recipe_meals meal JOIN operation_intents intent ON intent.id=meal.operation_id WHERE meal.household_id=$1", [access.householdId]);
    assert.deepEqual(meals.rows.sort((a, b) => a.operation_id.localeCompare(b.operation_id)), [
      { member_id: assignedMemberId, recorded_by_member_id: access.memberId, operation_id: "durable-preparation-eat" },
      { member_id: assignedMemberId, recorded_by_member_id: assignedMemberId, operation_id: "durable-preparation-later-meal" },
    ]);
    const counts = await db.query<{ preparations: number; closures: number }>("SELECT (SELECT count(*)::int FROM recipe_preparations WHERE household_id=$1) AS preparations, (SELECT count(*)::int FROM recipe_preparation_closures WHERE household_id=$1) AS closures", [access.householdId]);
    assert.deepEqual(counts.rows, [{ preparations: 1, closures: 1 }]);
    const movements = await db.query<{ kind: string; quantity: string; normalized_unit: string }>(
      "SELECT kind, quantity::text, normalized_unit FROM stock_movements WHERE household_id=$1 ORDER BY kind, quantity",
      [access.householdId],
    );
    assert.deepEqual(movements.rows.map(({ kind, quantity, normalized_unit }) => ({ kind, quantity: Number(quantity), unit: normalized_unit })), [
      { kind: "consume", quantity: 0.25, unit: "piece" },
      { kind: "consume", quantity: 1, unit: "piece" },
      { kind: "discard", quantity: 0.75, unit: "piece" },
      { kind: "prepared_input", quantity: 100, unit: "g" },
      { kind: "prepared_output", quantity: 2, unit: "piece" },
    ]);
    assert.equal([...sends.values()].reduce((sum, count) => sum + count, 0), 8);
  } finally {
    local.close();
    transferred.close();
    temporary.cleanup();
    transferTemporary.cleanup();
  }
});

test("shopping commands guard concurrent admission and transfer exact pending evidence", async () => {
  const sourcePath = temporaryDatabasePath();
  const targetPath = temporaryDatabasePath();
  const source = await openMigratedDatabase(sourcePath.filename);
  const target = await openMigratedDatabase(targetPath.filename);
  const eventAt = "2026-11-21T12:00:00.000Z";
  const command = (operationId: string) => ({ operationId, eventAt, kind: "shopping_command", payload: {
    action: "create", request: { operationId, eventAt, productId: "product:shopping-test" },
  } });
  try {
    const first = command("shopping-guard-first");
    const second = command("shopping-guard-second");
    const concurrent = await Promise.allSettled([enqueueOperation(source.database, access, first), enqueueOperation(source.database, access, second)]);
    assert.equal(concurrent.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(concurrent.filter(result => result.status === "rejected").length, 1);
    const winner = concurrent[0]!.status === "fulfilled" ? first : second;
    const loser = winner === first ? second : first;
    const row = await enqueueOperation(source.database, access, winner);
    assert.equal(row.operation_id, winner.operationId);
    await assert.rejects(enqueueOperation(source.database, access, { ...winner, payload: { ...winner.payload, request: { ...winner.payload.request, productId: "other" } } }), /different payload/);
    await assert.rejects(enqueueOperation(source.database, access, { ...winner, eventAt: "2026-11-22T12:00:00.000Z" }), /Invalid shopping command/);
    await assert.rejects(enqueueOperation(source.database, access, loser), /Resolve the queued shopping/);
    assert.equal(await markOperationSending(source.database, access, winner.operationId), true);
    await assert.rejects(enqueueOperation(source.database, access, loser), /Resolve the queued shopping/);
    const operations = await snapshotHouseholdTransferPendingOutbox(source.database, access);
    assert.equal(operations.length, 1);
    assert.equal(operations[0]!.state, "pending");
    assert.equal(operations[0]!.eventAt, eventAt);
    assert.ok(operations[0]!.createdAt > eventAt);
    const state = { content: "mobile_outbox_v1" as const, memberId: access.memberId, operations };
    assert.deepEqual(await restoreHouseholdTransferPendingOutbox(target.database, access, state), { inserted: 1, existing: 0 });
    assert.deepEqual(await restoreHouseholdTransferPendingOutbox(target.database, access, state), { inserted: 0, existing: 1 });
    const competing = { ...operations[0]!, operationId: loser.operationId, ...serializeOutboxPayload(loser.payload) };
    await assert.rejects(restoreHouseholdTransferPendingOutbox(target.database, access, { ...state, operations: [competing] }), /conflicts with existing local work/);
    await assert.rejects(restoreHouseholdTransferPendingOutbox(target.database, access, { ...state, operations: [...operations, competing] }), /multiple shopping commands/);
    const unrelated = {
      ...operations[0]!,
      operationId: "shopping-guard-stock-action",
      kind: "consume" as const,
      ...serializeOutboxPayload({ lotId: "lot:shopping-test", kind: "consume", expectedRemaining: 2, quantity: 1, unit: "piece" }),
    };
    await assert.rejects(restoreHouseholdTransferPendingOutbox(target.database, access, { ...state, operations: [unrelated, competing] }), /conflicts with existing local work/);
    assert.equal(await outboxOperation(target.database, access, unrelated.operationId), null);
    assert.deepEqual(await snapshotHouseholdTransferPendingOutbox(target.database, access), operations);
    await markOperationFailed(source.database, access, winner.operationId, "conflict");
    await assert.rejects(enqueueOperation(source.database, access, loser), /Resolve the queued shopping/);
    await enqueueOperation(source.database, { ...access, memberId: "another-member" }, loser);
    await enqueueOperation(source.database, { ...access, householdId: "another-household" }, loser);
    await discardFailedOperation(source.database, access, winner.operationId);
    const duplicates = await Promise.all([
      enqueueOperation(source.database, access, loser),
      enqueueOperation(source.database, access, loser),
    ]);
    assert.deepEqual(duplicates[0], duplicates[1]);
    assert.equal((await snapshotHouseholdTransferPendingOutbox(source.database, access)).length, 1);
    await target.database.runAsync(
      `INSERT INTO outbox_items(household_id,member_id,operation_id,kind,payload_json,payload_hash,event_at,state,attempts,last_error,created_at)
       VALUES(?,?,?,?,?,?,?,'pending',0,NULL,?)`,
      access.householdId, access.memberId, competing.operationId, competing.kind,
      competing.payloadJson, competing.payloadHash, competing.eventAt, competing.createdAt,
    );
    await assert.rejects(snapshotHouseholdTransferPendingOutbox(target.database, access), /multiple shopping commands/);
  } finally {
    source.close(); target.close(); sourcePath.cleanup(); targetPath.cleanup();
  }
});

test("shopping compound rule commands recover server effects and reconcile current state after restart and transfer", async (context) => {
  const { db, app } = await createApiTestServer();
  context.after(() => app.close());
  const productId = "product:durable-shopping-milk";
  const otherMember = "member-shopping-housemate";
  await db.query("INSERT INTO products(id,kind,display_name,owner_household_id) VALUES($1,'generic','Milk',NULL)", [productId]);
  await db.query("INSERT INTO members(id,display_name) VALUES($1,'Housemate')", [otherMember]);
  await db.query("INSERT INTO household_memberships(household_id,member_id) VALUES($1,$2)", [access.householdId, otherMember]);
  type Command = import("@groceries/contracts").ShoppingCommand;
  type State = import("../../offline/outboxReplayApplication").ReconciledShoppingState;
  type Intent = import("../../api").ShoppingIntent;
  type Rule = import("../../api").MinimumStockRule;
  type Refresh = import("../../api").MinimumStockRefreshResult;
  const sourcePath = temporaryDatabasePath();
  const targetPath = temporaryDatabasePath();
  let local = await openMigratedDatabase(sourcePath.filename);
  let target = await openMigratedDatabase(targetPath.filename);
  let failure: "primary_response" | "refresh_before" | "refresh_response" | "read" | null = null;
  let observed: State | null = null;
  let command: Command;
  const sent = new Map<string, unknown[]>();
  const ruleUrl = `/products/${encodeURIComponent(productId)}/minimum-stock`;
  async function get<T>(url: string): Promise<T> {
    const response = await app.inject({ method: "GET", url, headers: accessHeaders });
    assert.equal(response.statusCode, 200, response.body);
    return response.json<T>();
  }
  async function send<T>(database: SQLiteDatabase, method: string, url: string, request: Command["request"]): Promise<T> {
    const original = command.request.operationId;
    const refresh = request.operationId === `${original}:refresh`;
    const row = await outboxOperation(database, access, original);
    assert.equal(row?.state, "sending");
    assert.deepEqual(request, refresh ? { operationId: `${original}:refresh`, eventAt: command.request.eventAt } : command.request);
    const requests = sent.get(request.operationId) ?? [];
    requests.push(request);
    sent.set(request.operationId, requests);
    if (refresh && failure === "refresh_before") { failure = null; throw new Error("refresh failed before commit"); }
    const response = await app.inject({ method, url, headers: accessHeaders, payload: request });
    assert.equal(response.statusCode, 200, response.body);
    if ((!refresh && failure === "primary_response") || (refresh && failure === "refresh_response")) {
      failure = null; throw new Error("lost committed response");
    }
    return response.json<{ result: T }>().result;
  }
  function coordinator(database: SQLiteDatabase) {
    const transport = createMobileReplayTransport({
      saveMinimumStockRule: async (_id, request) => (await send<{ rule: Rule }>(database, "PUT", ruleUrl, request)).rule,
      removeMinimumStockRule: async (_id, request) => { await send(database, "DELETE", ruleUrl, request); },
      refreshMinimumStockSuggestions: request => send<Refresh>(database, "POST", "/shopping/minimum-stock/refresh", request),
      createShoppingIntent: async request => (await send<{ intents: Intent[] }>(database, "POST", "/shopping/intents", request)).intents,
      resolveShoppingIntent: async (id, request) => (await send<{ intent: Intent }>(database, "POST", `/shopping/intents/${encodeURIComponent(id)}/resolve`, request)).intent,
      fetchMinimumStockRules: async () => (await get<{ rules: Rule[] }>("/shopping/minimum-stock-rules")).rules,
      fetchShoppingIntents: async () => {
        if (failure === "read") { failure = null; throw new Error("current list unavailable"); }
        return (await get<{ intents: Intent[] }>("/shopping/intents")).intents;
      },
      fetchRecurringShoppingSuggestions: async () => (await get<{ suggestions: State["recurringSuggestions"] }>("/shopping/recurring-suggestions")).suggestions,
    });
    return createMobileOutboxReplayCoordinatorFromBindings({
      application: { ...replayApplication(database), reconcileShopping: state => { observed = state; } },
      replay: {
        pendingRows: () => pendingOutbox(database, access), claim: id => markOperationSending(database, access, id),
        dispatch: row => dispatchMobileOutboxOperation(row, transport), clear: id => clearOperation(database, access, id),
        markFailed: (id, error) => markOperationFailed(database, access, id, error), markPending: (id, error) => markOperationPending(database, access, id, error),
        releaseRecoveryPhotoSource: () => undefined,
      },
    });
  }
  const identity = (suffix: string, minute: number) => ({ operationId: `durable-shopping-${suffix}`, eventAt: `2026-11-21T12:${String(minute).padStart(2, "0")}:00.000Z` });
  async function enqueue(database: SQLiteDatabase, next: Command) {
    command = next;
    const { operationId, eventAt } = command.request;
    await enqueueOperation(database, access, { operationId, eventAt, kind: "shopping_command", payload: command });
    return operationId;
  }
  async function verifyComplete(database: SQLiteDatabase, id: string) {
    assert.equal((await coordinator(database).replayThroughOperation(id))?.kind, "shopping_command");
    assert.equal(await outboxOperation(database, access, id), null);
    assert.deepEqual(observed, {
      rules: (await get<{ rules: Rule[] }>("/shopping/minimum-stock-rules")).rules,
      intents: (await get<{ intents: Intent[] }>("/shopping/intents")).intents,
      recurringSuggestions: [],
    });
  }
  async function assertIntentLedger(ids: string[]) {
    const result = await db.query<{ client_operation_id: string; event_at: string }>("SELECT client_operation_id, original_event_at::text AS event_at FROM operation_intents WHERE household_id=$1 ORDER BY client_operation_id", [access.householdId]);
    assert.deepEqual(result.rows.map(row => row.client_operation_id), [...ids].sort());
    for (const row of result.rows.filter(row => row.client_operation_id !== "shopping-housemate-rule")) {
      const requests = sent.get(row.client_operation_id)!;
      assert.ok(requests.length > 0);
      assert.ok(requests.every(request => JSON.stringify(request) === JSON.stringify(requests[0])));
      assert.equal(new Date(row.event_at).toISOString(), (requests[0] as Command["request"]).eventAt);
    }
  }
  try {
    const save = await enqueue(local.database, { action: "save_rule", productId, request: { ...identity("save", 1), minimum: { value: 2, unit: "piece" }, target: { value: 4, unit: "piece" } } });
    for (const mode of ["primary_response", "refresh_before", "refresh_response", "read"] as const) {
      failure = mode;
      assert.equal(await coordinator(local.database).replayThroughOperation(save), null);
      assert.equal(failure, null);
      assert.equal((await outboxOperation(local.database, access, save))?.state, "pending");
      assert.equal(observed, null);
      local.close(); local = await openMigratedDatabase(sourcePath.filename);
    }
    const minimum = (await get<{ intents: Intent[] }>("/shopping/intents")).intents;
    assert.equal(minimum.length, 1);
    assert.equal(minimum[0]!.origin.kind, "minimum_stock");
    assert.deepEqual(minimum[0]!.quantity, { value: 4, unit: "piece" });
    const later = await app.inject({ method: "PUT", url: ruleUrl, headers: { ...accessHeaders, "x-groceries-member-id": otherMember }, payload: { operationId: "shopping-housemate-rule", eventAt: "2026-11-21T12:02:00.000Z", minimum: { value: 3, unit: "piece" } } });
    assert.equal(later.statusCode, 200, later.body);
    const operations = await snapshotHouseholdTransferPendingOutbox(local.database, access);
    const state = { content: "mobile_outbox_v1" as const, memberId: access.memberId, operations };
    assert.deepEqual(await restoreHouseholdTransferPendingOutbox(target.database, access, state), { inserted: 1, existing: 0 });
    await clearOperation(local.database, access, save);
    target.close(); target = await openMigratedDatabase(targetPath.filename);
    await verifyComplete(target.database, save);
    assert.deepEqual((await get<{ rules: Rule[] }>("/shopping/minimum-stock-rules")).rules[0]!.minimum, { value: 3, unit: "piece" });
    assert.deepEqual((await get<{ intents: Intent[] }>("/shopping/intents")).intents, minimum);
    const remove = await enqueue(target.database, { action: "remove_rule", productId, request: identity("remove", 3) });
    failure = "refresh_response";
    assert.equal(await coordinator(target.database).replayThroughOperation(remove), null);
    assert.equal((await outboxOperation(target.database, access, remove))?.state, "pending");
    target.close(); target = await openMigratedDatabase(targetPath.filename);
    await verifyComplete(target.database, remove);
    assert.deepEqual((await get<{ rules: Rule[] }>("/shopping/minimum-stock-rules")).rules, []);
    assert.deepEqual((await get<{ intents: Intent[] }>("/shopping/intents")).intents, []);
    const create = await enqueue(target.database, { action: "create", request: { ...identity("create", 4), productId, quantity: { value: 2, unit: "piece" } } });
    failure = "primary_response";
    assert.equal(await coordinator(target.database).replayThroughOperation(create), null);
    await verifyComplete(target.database, create);
    const explicit = (await get<{ intents: Intent[] }>("/shopping/intents")).intents;
    assert.equal(explicit.length, 1);
    assert.deepEqual(explicit[0]!.quantity, { value: 2, unit: "piece" });
    const resolve = await enqueue(target.database, { action: "resolve", intentId: explicit[0]!.id, request: { ...identity("resolve", 5), resolution: "completed" } });
    failure = "read";
    assert.equal(await coordinator(target.database).replayThroughOperation(resolve), null);
    await verifyComplete(target.database, resolve);
    assert.deepEqual((await get<{ intents: Intent[] }>("/shopping/intents")).intents, []);
    const refresh = await enqueue(target.database, { action: "refresh", request: identity("refresh", 6) });
    await verifyComplete(target.database, refresh);
    const all = (await get<{ intents: Intent[] }>("/shopping/intents?includeResolved=true")).intents;
    assert.equal(all.length, 2);
    assert.equal(all.find(intent => intent.id === explicit[0]!.id)?.resolution, "completed");
    assert.ok(all.every(intent => intent.state === "resolved"));
    await assertIntentLedger([save, `${save}:refresh`, "shopping-housemate-rule", remove, `${remove}:refresh`, create, resolve, refresh]);
    for (const table of ["stock_lots", "stock_movements", "purchases", "price_observations"]) {
      assert.deepEqual((await db.query(`SELECT * FROM ${table}`)).rows, []);
    }
    assert.deepEqual(await pendingOutbox(target.database, access), []);
  } finally {
    local.close(); target.close(); sourcePath.cleanup(); targetPath.cleanup();
  }
});

test("durable recipe and depletion shopping replay retains original sources and exact effects", async context => {
  const { db, app } = await createApiTestServer();
  context.after(() => app.close());
  const milk = "product:shopping-replay-milk";
  const eggs = "product:shopping-replay-eggs";
  const lot = "lot:shopping-replay-eggs";
  const recipe = "recipe:shopping-replay";
  for (const [id, name] of [[milk, "Milk"], [eggs, "Eggs"]]) {
    await db.query("INSERT INTO products(id,kind,display_name,owner_household_id) VALUES($1,'generic',$2,NULL)", [id, name]);
  }
  await db.query("INSERT INTO stock_lots(id,household_id,product_id,acquired_quantity,remaining_quantity,normalized_unit) VALUES($1,$2,$3,6,6,'piece')", [lot, access.householdId, eggs]);
  const recipeUrl = `/recipes/${encodeURIComponent(recipe)}/versions/1`;
  const saved = await app.inject({ method: "PUT", url: recipeUrl, headers: accessHeaders, payload: {
    name: "Milk recipe", servings: 1, ingredients: [{ id: "milk", kind: "product", productId: milk, quantity: { value: 1, unit: "piece" } }],
  } });
  assert.equal(saved.statusCode, 200, saved.body);
  const consumed = await app.inject({ method: "POST", url: `/lots/${encodeURIComponent(lot)}/action`, headers: accessHeaders, payload: {
    operationId: "shopping-replay-consumption", kind: "consume", expectedRemaining: 6, quantity: 2, unit: "piece", eventAt: "2026-11-21T10:00:00.000Z",
  } });
  assert.equal(consumed.statusCode, 200, consumed.body);
  const movementId = consumed.json<{ result: { movementId: string } }>().result.movementId;
  const tables = ["stock_lots", "stock_movements", "purchases", "price_observations"];
  const ledger = async () => Promise.all(tables.map(async table => (await db.query(`SELECT * FROM ${table} ORDER BY id`)).rows));
  const before = await ledger();
  type Command = import("@groceries/contracts").ShoppingCommand;
  type State = import("../../offline/outboxReplayApplication").ReconciledShoppingState;
  const commands: Command[] = [
    { action: "recipe", recipeId: recipe, recipeVersion: 1, request: { operationId: "shopping-replay-recipe", eventAt: "2026-11-21T10:05:00.000Z", servings: 2, overrides: [{ ingredientPath: ["milk"], quantity: { value: 3, unit: "piece" } }] } },
    { action: "depletion", movementId, request: { operationId: "shopping-replay-depletion", eventAt: "2026-11-21T10:06:00.000Z" } },
  ];
  const temp = temporaryDatabasePath();
  let local = await openMigratedDatabase(temp.filename);
  let observed: State | null = null;
  let lose = false;
  const sent: { url: string; request: Command["request"] }[] = [];
  async function get<T>(url: string): Promise<T> {
    const response = await app.inject({ method: "GET", url, headers: accessHeaders });
    assert.equal(response.statusCode, 200, response.body);
    return response.json<T>();
  }
  function coordinator(database: SQLiteDatabase) {
    async function send(url: string, request: Command["request"]) {
      assert.equal((await outboxOperation(database, access, request.operationId))?.state, "sending");
      sent.push({ url, request });
      const response = await app.inject({ method: "POST", url, headers: accessHeaders, payload: request });
      assert.equal(response.statusCode, 200, response.body);
      if (lose) { lose = false; throw new Error("lost committed shopping response"); }
      return response.json<{ result: { intents: State["intents"] } }>().result.intents;
    }
    const transport = createMobileReplayTransport({
      createRecipeShoppingIntents: (id, version, request) => send(`/recipes/${encodeURIComponent(id)}/versions/${version}/shopping-intents`, request),
      createDepletionShoppingIntent: (id, request) => send(`/movements/${encodeURIComponent(id)}/shopping-intent`, request),
      fetchMinimumStockRules: async () => (await get<{ rules: State["rules"] }>("/shopping/minimum-stock-rules")).rules,
      fetchShoppingIntents: async () => (await get<{ intents: State["intents"] }>("/shopping/intents")).intents,
      fetchRecurringShoppingSuggestions: async () => (await get<{ suggestions: State["recurringSuggestions"] }>("/shopping/recurring-suggestions")).suggestions,
    });
    return createMobileOutboxReplayCoordinatorFromBindings({
      application: { ...replayApplication(database), reconcileShopping: state => { observed = state; } },
      replay: {
        pendingRows: () => pendingOutbox(database, access), claim: id => markOperationSending(database, access, id),
        dispatch: row => dispatchMobileOutboxOperation(row, transport), clear: id => clearOperation(database, access, id),
        markFailed: (id, error) => markOperationFailed(database, access, id, error), markPending: (id, error) => markOperationPending(database, access, id, error),
        releaseRecoveryPhotoSource: () => undefined,
      },
    });
  }
  try {
    for (const command of commands) {
      const { operationId, eventAt } = command.request;
      await enqueueOperation(local.database, access, { operationId, eventAt, kind: "shopping_command", payload: command });
      lose = true;
      observed = null;
      assert.equal(await coordinator(local.database).replayThroughOperation(operationId), null);
      assert.equal(lose, false);
      assert.equal(observed, null);
      assert.equal((await outboxOperation(local.database, access, operationId))?.state, "pending");
      local.close(); local = await openMigratedDatabase(temp.filename);
      assert.equal((await coordinator(local.database).replayThroughOperation(operationId))?.kind, "shopping_command");
      assert.equal(await outboxOperation(local.database, access, operationId), null);
      assert.deepEqual(sent.at(-1), sent.at(-2));
      assert.deepEqual(sent.at(-1)?.request, command.request);
      assert.deepEqual(observed, { rules: [], intents: (await get<{ intents: State["intents"] }>("/shopping/intents")).intents, recurringSuggestions: [] });
    }
    const intents = (await get<{ intents: State["intents"] }>("/shopping/intents")).intents;
    assert.equal(intents.length, 2);
    const planned = intents.find(intent => intent.productId === milk)!;
    const depleted = intents.find(intent => intent.productId === eggs)!;
    assert.equal(planned.origin.kind, "recipe");
    assert.deepEqual(planned.quantity, { value: 3, unit: "piece" });
    assert.equal(depleted.origin.kind, "depletion_event");
    assert.equal(depleted.sourceMovementId, movementId);
    assert.deepEqual(depleted.quantity, { value: 2, unit: "piece" });
    assert.deepEqual(await ledger(), before);
    const operations = await db.query<{ client_operation_id: string; event_at: string }>("SELECT client_operation_id, original_event_at::text AS event_at FROM operation_intents WHERE household_id=$1 ORDER BY client_operation_id", [access.householdId]);
    assert.deepEqual(operations.rows.map(row => row.client_operation_id), ["shopping-replay-consumption", "shopping-replay-depletion", "shopping-replay-recipe"]);
    for (const command of commands) {
      const row = operations.rows.find(row => row.client_operation_id === command.request.operationId)!;
      assert.equal(new Date(row.event_at).toISOString(), command.request.eventAt);
    }
    assert.deepEqual(await pendingOutbox(local.database, access), []);
  } finally { local.close(); temp.cleanup(); }
});

test("Shopping V5 native archive restores SQLite and replays a lost committed rule response after restart", async (context) => {
  const sourceRoot = mkdtempSync(join(tmpdir(), "groceries-shopping-archive-source-"));
  const targetRoot = mkdtempSync(join(tmpdir(), "groceries-shopping-archive-target-"));
  const source = await createApiTestServer(undefined, sourceRoot);
  const target = await createApiTestServer(undefined, targetRoot);
  context.after(async () => {
    await source.app.close();
    await target.app.close();
    rmSync(sourceRoot, { recursive: true, force: true });
    rmSync(targetRoot, { recursive: true, force: true });
  });
  const productId = "product:shopping-native-archive-milk";
  // Global catalog entries are provisioned independently on each API deployment.
  await Promise.all([source, target].map(server => server.db.query(
    "INSERT INTO products(id,kind,display_name,owner_household_id) VALUES($1,'generic','Milk',NULL)",
    [productId],
  )));
  assert.deepEqual((await target.db.query<{ id: string; owner_household_id: string | null }>(
    "SELECT id,owner_household_id FROM products WHERE id=$1",
    [productId],
  )).rows, [{ id: productId, owner_household_id: null }]);
  const command: import("@groceries/contracts").ShoppingCommand = {
    action: "save_rule", productId, request: {
      operationId: "shopping-native-archive-rule", eventAt: "2026-11-26T14:35:00.000Z",
      minimum: { value: 2, unit: "piece" }, target: { value: 5, unit: "piece" },
    },
  };
  const sourcePath = temporaryDatabasePath();
  const targetPath = temporaryDatabasePath();
  const sourceLocal = await openMigratedDatabase(sourcePath.filename);
  let destination = await openMigratedDatabase(targetPath.filename);
  try {
    await enqueueOperation(sourceLocal.database, access, {
      operationId: command.request.operationId, kind: "shopping_command",
      payload: command, eventAt: command.request.eventAt,
    });
    assert.equal(await markOperationSending(sourceLocal.database, access, command.request.operationId), true);
    await markOperationPending(sourceLocal.database, access, command.request.operationId, "Lost connection after sending");
    const pending = await snapshotHouseholdTransferPendingOutbox(sourceLocal.database, access);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.state, "pending");
    assert.equal(pending[0]!.attempts, 1);
    assert.deepEqual(JSON.parse(pending[0]!.payloadJson), command);
    const exported = await source.app.inject({
      method: "POST", url: "/household/transfer/exports", headers: accessHeaders,
      payload: { pendingOperations: pending },
    });
    assert.equal(exported.statusCode, 200, exported.body);
    const exportSession = exported.json<{ transfer: { sessionId: string; chunkCount: number } }>().transfer;
    const chunks: Buffer[] = [];
    for (let index = 0; index < exportSession.chunkCount; index += 1) {
      const response = await source.app.inject({
        method: "GET", url: `/household/transfer/exports/${exportSession.sessionId}/chunks/${index}`,
        headers: accessHeaders,
      });
      assert.equal(response.statusCode, 200, response.body);
      chunks.push(Buffer.from(response.json<{ chunk: { bytesBase64: string } }>().chunk.bytesBase64, "base64"));
    }
    const archive = Buffer.concat(chunks);
    const created = await target.app.inject({
      method: "POST", url: "/household/transfer/imports", headers: accessHeaders,
      payload: { sizeBytes: archive.length, sha256: createHash("sha256").update(archive).digest("hex") },
    });
    assert.equal(created.statusCode, 200, created.body);
    const importSession = created.json<{ transfer: { sessionId: string; chunkCount: number; chunkSizeBytes: number } }>().transfer;
    for (let index = 0; index < importSession.chunkCount; index += 1) {
      const bytes = archive.subarray(index * importSession.chunkSizeBytes, (index + 1) * importSession.chunkSizeBytes);
      const uploaded = await target.app.inject({
        method: "PUT", url: `/household/transfer/imports/${importSession.sessionId}/chunks/${index}`,
        headers: accessHeaders, payload: { bytesBase64: bytes.toString("base64") },
      });
      assert.equal(uploaded.statusCode, 200, uploaded.body);
    }
    const finalized = await target.app.inject({
      method: "POST", url: `/household/transfer/imports/${importSession.sessionId}/finalize`, headers: accessHeaders,
    });
    assert.equal(finalized.statusCode, 200, finalized.body);
    const imported = finalized.json<{ result: { pendingState: Parameters<typeof restoreHouseholdTransferPendingOutbox>[2] } }>().result.pendingState;
    assert.deepEqual(imported, { content: "mobile_outbox_v1", memberId: access.memberId, operations: pending });
    assert.deepEqual(await restoreHouseholdTransferPendingOutbox(destination.database, access, imported), { inserted: 1, existing: 0 });
    assert.deepEqual(await restoreHouseholdTransferPendingOutbox(destination.database, access, imported), { inserted: 0, existing: 1 });
    destination.close();
    destination = await openMigratedDatabase(targetPath.filename);
    assert.deepEqual(await snapshotHouseholdTransferPendingOutbox(destination.database, access), pending);

    type State = import("../../offline/outboxReplayApplication").ReconciledShoppingState;
    let reconciled: State | null = null;
    let loseResponse = true;
    const sent: Array<{ operationId: string; eventAt?: string }> = [];
    async function read<T>(url: string): Promise<T> {
      const response = await target.app.inject({ method: "GET", url, headers: accessHeaders });
      assert.equal(response.statusCode, 200, response.body);
      return response.json<T>();
    }
    async function send<T>(method: string, url: string, request: typeof command.request): Promise<T> {
      sent.push({ operationId: request.operationId, eventAt: request.eventAt });
      const response = await target.app.inject({ method, url, headers: accessHeaders, payload: request });
      assert.equal(response.statusCode, 200, response.body);
      if (loseResponse) { loseResponse = false; throw new Error("Lost committed HTTP response"); }
      return response.json<{ result: T }>().result;
    }
    function coordinator(database: SQLiteDatabase) {
      const transport = createMobileReplayTransport({
        saveMinimumStockRule: async (id, request) => (await send<{ rule: State["rules"][number] }>(
          "PUT", `/products/${encodeURIComponent(id)}/minimum-stock`, request,
        )).rule,
        refreshMinimumStockSuggestions: request => send("POST", "/shopping/minimum-stock/refresh", request),
        fetchMinimumStockRules: async () => (await read<{ rules: State["rules"] }>("/shopping/minimum-stock-rules")).rules,
        fetchShoppingIntents: async () => (await read<{ intents: State["intents"] }>("/shopping/intents")).intents,
        fetchRecurringShoppingSuggestions: async () => (await read<{ suggestions: State["recurringSuggestions"] }>("/shopping/recurring-suggestions")).suggestions,
      });
      return createMobileOutboxReplayCoordinatorFromBindings({
        application: { ...replayApplication(database), reconcileShopping: state => { reconciled = state; } },
        replay: {
          pendingRows: () => pendingOutbox(database, access), claim: id => markOperationSending(database, access, id),
          dispatch: row => dispatchMobileOutboxOperation(row, transport), clear: id => clearOperation(database, access, id),
          markFailed: (id, error) => markOperationFailed(database, access, id, error),
          markPending: (id, error) => markOperationPending(database, access, id, error),
          releaseRecoveryPhotoSource: () => undefined,
        },
      });
    }
    assert.equal(await coordinator(destination.database).replayThroughOperation(command.request.operationId), null);
    assert.equal(reconciled, null);
    assert.equal((await outboxOperation(destination.database, access, command.request.operationId))?.state, "pending");
    destination.close();
    destination = await openMigratedDatabase(targetPath.filename);
    assert.equal((await coordinator(destination.database).replayThroughOperation(command.request.operationId))?.kind, "shopping_command");
    assert.deepEqual(await pendingOutbox(destination.database, access), []);
    assert.deepEqual(sent, [
      { operationId: command.request.operationId, eventAt: command.request.eventAt },
      { operationId: command.request.operationId, eventAt: command.request.eventAt },
      { operationId: `${command.request.operationId}:refresh`, eventAt: command.request.eventAt },
    ]);
    const rules = (await read<{ rules: State["rules"] }>("/shopping/minimum-stock-rules")).rules;
    const intents = (await read<{ intents: State["intents"] }>("/shopping/intents")).intents;
    assert.deepEqual(reconciled, { rules, intents, recurringSuggestions: [] });
    assert.equal(rules.length, 1);
    assert.equal(intents.length, 1);
    assert.deepEqual(intents[0]!.quantity, { value: 5, unit: "piece" });
    const ledger = await target.db.query<{ client_operation_id: string; event_at: string }>(
      "SELECT client_operation_id, original_event_at::text AS event_at FROM operation_intents WHERE household_id=$1 ORDER BY client_operation_id",
      [access.householdId],
    );
    assert.deepEqual(ledger.rows.map(row => row.client_operation_id), [command.request.operationId, `${command.request.operationId}:refresh`]);
    assert.ok(ledger.rows.every(row => new Date(row.event_at).toISOString() === command.request.eventAt));
    for (const table of ["stock_lots", "stock_movements", "purchases", "price_observations"]) {
      assert.deepEqual((await target.db.query(`SELECT * FROM ${table}`)).rows, []);
    }
  } finally {
    sourceLocal.close(); destination.close(); sourcePath.cleanup(); targetPath.cleanup();
  }
});

test("printed label survives transfer, restart and response loss without a second observation", async context => {
  const server = await createApiTestServer();
  context.after(() => server.app.close());
  const lot = await createConfirmedLot(server, "label-transfer");
  const source = temporaryDatabasePath();
  const destination = temporaryDatabasePath();
  const from = await openMigratedDatabase(source.filename);
  let to = await openMigratedDatabase(destination.filename);
  const eventAt = "2026-11-26T02:05:00.000Z";
  const operationId = "review-printed-label";
  const payload = { lotId: lot.lotId, labelType: "use_by", date: "2030-12-01", expected: null };
  try {
    await enqueueOperation(from.database, access, { operationId, eventAt, kind: "printed_label", payload });
    const operations = await snapshotHouseholdTransferPendingOutbox(from.database, access);
    const decoder = await import(new URL("../../../../api/src/household/householdTransferPendingState.ts", import.meta.url).href);
    assert.deepEqual(decoder.decodeHouseholdTransferPendingOperations(operations), operations);
    const bad = serializeOutboxPayload({ ...payload, labelType: "guessed" });
    assert.throws(() => decoder.decodeHouseholdTransferPendingOperations([{ ...operations[0]!, ...bad }]), /printed label/);
    await restoreHouseholdTransferPendingOutbox(to.database, access, {
      content: "mobile_outbox_v1", memberId: access.memberId, operations,
    });
    to.close();
    to = await openMigratedDatabase(destination.filename);
    const row = (await pendingOutbox(to.database, access))[0]!;
    const transport = createMobileReplayTransport();
    transport.recordPrintedExpiry = async args => {
      const { lotId, operationId: id, eventAt: time, ...review } = args;
      assert.deepEqual({ lotId, ...review }, payload);
      assert.equal(id, operationId);
      assert.equal(time, eventAt);
      const response = await server.app.inject({ method: "POST", url: `/lots/${encodeURIComponent(lotId)}/printed-label`,
        headers: accessHeaders, payload: { operationId: id, eventAt: time, review } });
      assert.equal(response.statusCode, 200, response.body);
      return response.json();
    };
    const first = await dispatchOutboxOperation(row, transport);
    assert.equal(first.kind, "printed_label");
    assert.deepEqual(await dispatchOutboxOperation(row, transport), first);
    assert.equal((await server.db.query("SELECT id FROM stock_lot_evidence WHERE lot_id=$1", [lot.lotId])).rows.length, 1);
  } finally {
    from.close();
    to.close();
    source.cleanup();
    destination.cleanup();
  }
});
