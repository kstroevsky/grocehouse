import { exportHouseholdTransferBackup } from "../householdTransferBackup.js";
import { prepareHouseholdRestore } from "../prepareRestore.js";
import { issueHouseholdSession, revokeHouseholdSession } from "../sessionAccess.js";
import { issueInvitation } from "../invitations.js";
import { registerHouseholdMember, setHouseholdOwner } from "../memberAdmin.js";
import { loadOpenStocktake } from "../../inventory/stocktakeRead.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ShoppingCommand } from "@groceries/contracts";
import { canonicalJson } from "../../canonicalJson.js";
import type { Database } from "../../db/client.js";
import { createLocalReceiptMediaStore, type ReceiptMediaStore } from "../../receipts/receiptMediaStore.js";
import { createTestServer } from "../../testing/testServer.js";
import {
  createLocalHouseholdTransferStore,
  HOUSEHOLD_TRANSFER_CHUNK_SIZE_BYTES,
  HOUSEHOLD_TRANSFER_MAX_ARCHIVE_BYTES,
  HouseholdTransferArchiveTooLargeError,
  HouseholdTransferSessionConflictError,
  HouseholdTransferSessionValidationError,
  HouseholdTransferSessionNotFoundError,
  type HouseholdTransferSessionDescriptor,
} from "../householdTransferStore.js";

const householdId = "household:transport";
const memberId = "member:transport";
const otherHouseholdId = "household:transport-other";
const otherMemberId = "member:transport-other";
const sourceId = "source:transport";
const seededAt = "2026-11-26T01:00:00Z";

interface ExportChunk {
  index: number;
  sizeBytes: number;
  sha256: string;
  bytesBase64: string;
}

interface ImportStatus extends HouseholdTransferSessionDescriptor {
  receivedChunkIndexes: number[];
  missingChunkIndexes: number[];
  complete: boolean;
}

function sha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function pendingPayloadDigest(payloadJson: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < payloadJson.length; index += 1) {
    hash ^= payloadJson.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `fnv1a32:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function headers(id = householdId, member = memberId) {
  return {
    "x-groceries-household-id": id,
    "x-groceries-member-id": member,
  };
}

async function seedAccess(db: Database, includeOtherHousehold = false) {
  await db.query("INSERT INTO households(id, display_name, created_at) VALUES($1,'Transport household',$2)", [
    householdId,
    seededAt,
  ]);
  await db.query("INSERT INTO members(id, display_name, created_at) VALUES($1,'Transport member',$2)", [memberId, seededAt]);
  await db.query(
    "INSERT INTO household_memberships(household_id, member_id, joined_at) VALUES($1,$2,$3)",
    [householdId, memberId, seededAt],
  );
  if (!includeOtherHousehold) return;
  await db.query("INSERT INTO households(id, display_name, created_at) VALUES($1,'Other transport household',$2)", [
    otherHouseholdId,
    seededAt,
  ]);
  await db.query("INSERT INTO members(id, display_name, created_at) VALUES($1,'Other transport member',$2)", [
    otherMemberId,
    seededAt,
  ]);
  await db.query(
    "INSERT INTO household_memberships(household_id, member_id, joined_at) VALUES($1,$2,$3)",
    [otherHouseholdId, otherMemberId, seededAt],
  );
}

async function seedRetainedSource(db: Database, mediaStore: ReceiptMediaStore, bytes: Buffer) {
  await seedAccess(db, true);
  const digest = sha256(bytes);
  const persisted = await mediaStore.persist(bytes, digest);
  await db.query(
    `INSERT INTO receipt_sources(
       id, household_id, kind, original_name, sha256, retention_state,
       media_storage_key, media_content_type, media_size_bytes, created_at
     ) VALUES($1,$2,'image','transport.jpg',$3,'active',$4,'image/jpeg',$5,$6)`,
    [sourceId, householdId, digest, persisted.storageKey, persisted.sizeBytes, seededAt],
  );
  return { digest, persisted };
}

async function exportChunk(
  app: Awaited<ReturnType<typeof createTestServer>>["app"],
  transfer: HouseholdTransferSessionDescriptor,
  index: number,
): Promise<ExportChunk> {
  const response = await app.inject({
    method: "GET",
    url: `/household/transfer/exports/${transfer.sessionId}/chunks/${index}`,
    headers: headers(),
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<{ chunk: ExportChunk }>().chunk;
}

async function uploadChunk(
  app: Awaited<ReturnType<typeof createTestServer>>["app"],
  sessionId: string,
  chunk: ExportChunk,
) {
  return app.inject({
    method: "PUT",
    url: `/household/transfer/imports/${sessionId}/chunks/${chunk.index}`,
    headers: headers(),
    payload: { bytesBase64: chunk.bytesBase64 },
  });
}

async function readExportArchive(
  app: Awaited<ReturnType<typeof createTestServer>>["app"],
  transfer: HouseholdTransferSessionDescriptor,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for (let index = 0; index < transfer.chunkCount; index += 1) {
    chunks.push(Buffer.from((await exportChunk(app, transfer, index)).bytesBase64, "base64"));
  }
  return Buffer.concat(chunks);
}

async function stageImportArchive(
  app: Awaited<ReturnType<typeof createTestServer>>["app"],
  archive: Buffer,
  requestHeaders: Record<string, string> = headers(),
): Promise<ImportStatus> {
  const created = await app.inject({
    method: "POST",
    url: "/household/transfer/imports",
    headers: requestHeaders,
    payload: { sizeBytes: archive.length, sha256: sha256(archive) },
  });
  assert.equal(created.statusCode, 200, created.body);
  const transfer = created.json<{ transfer: ImportStatus }>().transfer;
  for (let index = 0; index < transfer.chunkCount; index += 1) {
    const offset = index * HOUSEHOLD_TRANSFER_CHUNK_SIZE_BYTES;
    const chunk = archive.subarray(offset, Math.min(offset + HOUSEHOLD_TRANSFER_CHUNK_SIZE_BYTES, archive.length));
    const uploaded = await app.inject({
      method: "PUT",
      url: `/household/transfer/imports/${transfer.sessionId}/chunks/${index}`,
      headers: requestHeaders,
      payload: { bytesBase64: chunk.toString("base64") },
    });
    assert.equal(uploaded.statusCode, 200, uploaded.body);
  }
  return transfer;
}

test("revoking a session during export storage withholds the descriptor and downloaded bytes", async t => {
  const root = await mkdtemp(join(tmpdir(), "grocehouse-revoked-export-"));
  const store = createLocalHouseholdTransferStore(root);
  const databaseUrl = process.env.GROCERIES_HOUSEHOLD_POSTGRES_URL;
  const { app, db } = await createTestServer({
    databaseUrl, resetDatabase: Boolean(databaseUrl),
    routeDependencies: { requireAuthenticatedSession: true, allowLegacyAccess: false, householdTransferStore: store },
  });
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  await seedAccess(db);
  const issue = async () => (await issueHouseholdSession(db, { householdId, memberId }, new Date(Date.now() + 60000))).token;
  const first = await issue();
  const second = await issue();
  const survivor = await issue();
  const create = store.createExport;
  const read = store.readExportChunk;
  let sessionId = "";
  store.createExport = async (...args) => {
    const transfer = await create(...args);
    sessionId = transfer.sessionId;
    await revokeHouseholdSession(db, first);
    return transfer;
  };
  store.readExportChunk = async (...args) => {
    const chunk = await read(...args);
    await revokeHouseholdSession(db, second);
    return chunk;
  };
  const response = await app.inject({
    method: "POST", url: "/household/transfer/exports", headers: { authorization: "Bearer " + first },
    payload: { pendingOperations: [] },
  });
  assert.ok(sessionId);
  const download = (token: string) => app.inject({
    method: "GET", url: `/household/transfer/exports/${sessionId}/chunks/0`,
    headers: { authorization: "Bearer " + token },
  });
  const denied = await download(second);
  assert.equal(denied.statusCode, 401);
  assert.equal(denied.json().chunk, undefined);
  assert.equal(response.statusCode, 401);
  assert.equal(response.json().transfer, undefined);
  assert.ok((await download(survivor)).json().chunk.bytesBase64);

  const third = await issue();
  const status = store.exportStatus;
  store.exportStatus = async (...args) => {
    const result = await status(...args);
    await revokeHouseholdSession(db, third);
    return result;
  };
  const lookup = await app.inject({
    method: "GET", url: `/household/transfer/exports/${sessionId}`, headers: { authorization: "Bearer " + third },
  });
  assert.equal(lookup.statusCode, 401);
  assert.equal(lookup.json().transfer, undefined);

  const input = Buffer.from(JSON.stringify({ pendingOperations: [], pendingMedia: { objects: [] } }));
  const fourth = await issue();
  const auth = { authorization: "Bearer " + fourth };
  const base = "/household/transfer/export-inputs";
  const created = await app.inject({ method: "POST", url: base, headers: auth,
    payload: { sizeBytes: input.length, sha256: sha256(input) } });
  const path = base + "/" + created.json().transfer.sessionId;
  const uploaded = await app.inject({ method: "PUT", url: path + "/chunks/0", headers: auth,
    payload: { bytesBase64: input.toString("base64") } });
  assert.equal(uploaded.statusCode, 200);
  const finalize = store.finalizeExportInput;
  store.finalizeExportInput = async (...args) => {
    const result = await finalize(...args);
    await revokeHouseholdSession(db, fourth);
    return result;
  };
  const finish = (token: string) => app.inject({ method: "POST", url: path + "/finalize",
    headers: { authorization: "Bearer " + token } });
  const blocked = await finish(fourth);
  assert.equal(blocked.statusCode, 401);
  assert.equal(blocked.json().transfer, undefined);
  assert.equal((await finish(survivor)).statusCode, 200);
});

test("staged transfer moves an archive above 4 MiB across restart and replays safely", async (context) => {
  const sourceMediaRoot = await mkdtemp(join(tmpdir(), "groceries-transport-source-media-"));
  const sourceTransferRoot = await mkdtemp(join(tmpdir(), "groceries-transport-source-stage-"));
  const targetMediaRoot = await mkdtemp(join(tmpdir(), "groceries-transport-target-media-"));
  const targetTransferRoot = await mkdtemp(join(tmpdir(), "groceries-transport-target-stage-"));
  const targetDatabaseRoot = await mkdtemp(join(tmpdir(), "groceries-transport-target-db-"));
  const sourceMediaStore = createLocalReceiptMediaStore(sourceMediaRoot);
  const targetMediaStore = createLocalReceiptMediaStore(targetMediaRoot);
  const source = await createTestServer({
    routeDependencies: {
      receiptMediaStore: sourceMediaStore,
      householdTransferStore: createLocalHouseholdTransferStore(sourceTransferRoot),
    },
  });
  const targetDatabaseUrl = `pglite:${join(targetDatabaseRoot, "database")}`;
  let target = await createTestServer({
    databaseUrl: targetDatabaseUrl,
    routeDependencies: {
      receiptMediaStore: targetMediaStore,
      householdTransferStore: createLocalHouseholdTransferStore(targetTransferRoot),
    },
  });
  context.after(async () => {
    await source.app.close();
    await target.app.close().catch(() => undefined);
    await Promise.all([
      rm(sourceMediaRoot, { recursive: true, force: true }),
      rm(sourceTransferRoot, { recursive: true, force: true }),
      rm(targetMediaRoot, { recursive: true, force: true }),
      rm(targetTransferRoot, { recursive: true, force: true }),
      rm(targetDatabaseRoot, { recursive: true, force: true }),
    ]);
  });

  const receiptBytes = Buffer.alloc(3 * 1024 * 1024 + 1024, 0x61);
  const { digest, persisted } = await seedRetainedSource(source.db, sourceMediaStore, receiptBytes);
  await seedAccess(target.db);

  const lotId = "lot:transport-pending";
  const operationId = "transport-consume-committed-0001";
  const eventAt = "2026-11-26T01:05:00.000Z";
  const stockPayload = {
    expectedRemaining: 5,
    kind: "consume" as const,
    lotId,
    quantity: 2,
    unit: "piece" as const,
  };
  await source.db.query(
    `INSERT INTO products(id, kind, display_name, owner_household_id)
     VALUES('product:transport-pending','generic','Transport pending item',$1)`,
    [householdId],
  );
  await source.db.query(
    `INSERT INTO stock_lots(
       id, household_id, product_id, purchase_line_id, acquired_quantity, remaining_quantity, normalized_unit
     ) VALUES($1,$2,'product:transport-pending',NULL,5,5,'piece')`,
    [lotId, householdId],
  );
  const committedResponse = await source.app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lotId)}/action`,
    headers: headers(),
    payload: { ...stockPayload, operationId, eventAt },
  });
  assert.equal(committedResponse.statusCode, 200, committedResponse.body);
  const committedResult = committedResponse.json<{ result: Record<string, unknown> }>().result;
  const payloadJson = JSON.stringify({
    expectedRemaining: stockPayload.expectedRemaining,
    kind: stockPayload.kind,
    lotId: stockPayload.lotId,
    quantity: stockPayload.quantity,
    unit: stockPayload.unit,
  });
  const pendingOperation = {
    operationId,
    kind: stockPayload.kind,
    payloadJson,
    payloadHash: pendingPayloadDigest(payloadJson),
    eventAt,
    state: "pending" as const,
    attempts: 1,
    lastError: "Connection closed after request was sent",
    createdAt: eventAt,
  };
  const pendingReceiptOperationId = "transport-receipt-pending-0001";
  const pendingReceiptPayloadJson = JSON.stringify({
    originalName: "pending-receipt.jpg",
    sessionId: "pending-transfer-receipt-session",
    uri: "file:///retained/pending-receipt.jpg",
  });
  const pendingReceiptOperation = {
    operationId: pendingReceiptOperationId,
    kind: "receipt_draft_create",
    payloadJson: pendingReceiptPayloadJson,
    payloadHash: pendingPayloadDigest(pendingReceiptPayloadJson),
    eventAt,
    state: "pending" as const,
    attempts: 0,
    lastError: null,
    createdAt: eventAt,
  };
  const pendingReceiptBytes = Buffer.from("pending receipt media survives finalization", "utf8");
  const pendingReceiptMedia = {
    operationId: pendingReceiptOperationId,
    kind: pendingReceiptOperation.kind,
    sha256: sha256(pendingReceiptBytes),
    sizeBytes: pendingReceiptBytes.length,
    bytesBase64: pendingReceiptBytes.toString("base64"),
  };

  const exportResponse = await source.app.inject({
    method: "POST",
    url: "/household/transfer/exports",
    headers: headers(),
    payload: {
      pendingOperations: [pendingOperation, pendingReceiptOperation],
      pendingMedia: [pendingReceiptMedia],
    },
  });
  assert.equal(exportResponse.statusCode, 200, exportResponse.body);
  const exported = exportResponse.json<{ transfer: HouseholdTransferSessionDescriptor }>().transfer;
  assert.equal(exported.direction, "export");
  assert.equal(exported.chunkSizeBytes, HOUSEHOLD_TRANSFER_CHUNK_SIZE_BYTES);
  assert.equal(exported.sizeBytes > 4 * 1024 * 1024, true, `expected archive above 4 MiB, got ${exported.sizeBytes}`);
  assert.equal(exported.chunkCount > 1, true);

  const crossHouseholdRead = await source.app.inject({
    method: "GET",
    url: `/household/transfer/exports/${exported.sessionId}`,
    headers: headers(otherHouseholdId, otherMemberId),
  });
  assert.equal(crossHouseholdRead.statusCode, 404, crossHouseholdRead.body);

  const importResponse = await target.app.inject({
    method: "POST",
    url: "/household/transfer/imports",
    headers: headers(),
    payload: { sizeBytes: exported.sizeBytes, sha256: exported.sha256 },
  });
  assert.equal(importResponse.statusCode, 200, importResponse.body);
  const imported = importResponse.json<{ transfer: ImportStatus }>().transfer;
  assert.equal(imported.direction, "import");
  assert.equal(imported.complete, false);
  assert.equal(imported.missingChunkIndexes.length, exported.chunkCount);

  const chunks: ExportChunk[] = [];
  for (let index = 0; index < exported.chunkCount; index += 1) chunks.push(await exportChunk(source.app, exported, index));
  const splitIndex = Math.max(1, Math.floor(chunks.length / 2));
  for (const chunk of chunks.slice(0, splitIndex)) {
    const uploaded = await uploadChunk(target.app, imported.sessionId, chunk);
    assert.equal(uploaded.statusCode, 200, uploaded.body);
  }

  const replayedChunk = await uploadChunk(target.app, imported.sessionId, chunks[0]!);
  assert.equal(replayedChunk.statusCode, 200, replayedChunk.body);
  const conflictingChunk = await target.app.inject({
    method: "PUT",
    url: `/household/transfer/imports/${imported.sessionId}/chunks/0`,
    headers: headers(),
    payload: { bytesBase64: Buffer.alloc(chunks[0]!.sizeBytes, 0x62).toString("base64") },
  });
  assert.equal(conflictingChunk.statusCode, 409, conflictingChunk.body);

  await target.app.close();
  target = await createTestServer({
    databaseUrl: targetDatabaseUrl,
    applyMigrations: false,
    routeDependencies: {
      receiptMediaStore: targetMediaStore,
      householdTransferStore: createLocalHouseholdTransferStore(targetTransferRoot),
    },
  });

  const resumedResponse = await target.app.inject({
    method: "GET",
    url: `/household/transfer/imports/${imported.sessionId}`,
    headers: headers(),
  });
  assert.equal(resumedResponse.statusCode, 200, resumedResponse.body);
  const resumed = resumedResponse.json<{ transfer: ImportStatus }>().transfer;
  assert.deepEqual(resumed.receivedChunkIndexes, chunks.slice(0, splitIndex).map((chunk) => chunk.index));

  for (const chunk of chunks.slice(splitIndex)) {
    const uploaded = await uploadChunk(target.app, imported.sessionId, chunk);
    assert.equal(uploaded.statusCode, 200, uploaded.body);
  }
  const completeResponse = await target.app.inject({
    method: "GET",
    url: `/household/transfer/imports/${imported.sessionId}`,
    headers: headers(),
  });
  assert.equal(completeResponse.statusCode, 200, completeResponse.body);
  assert.equal(completeResponse.json<{ transfer: ImportStatus }>().transfer.complete, true);

  const finalized = await target.app.inject({
    method: "POST",
    url: `/household/transfer/imports/${imported.sessionId}/finalize`,
    headers: headers(),
  });
  assert.equal(finalized.statusCode, 200, finalized.body);
  const finalizedResult = finalized.json<{
    result: {
      insertedRecords: number;
      pendingState: {
        content: string;
        memberId: string;
        operations: Array<typeof pendingOperation | typeof pendingReceiptOperation>;
      } | null;
      pendingMedia: Array<{
        operationId: string;
        kind: string;
        sha256: string;
        sizeBytes: number;
        archiveRange: { start: number; end: number };
      }>;
    };
  }>().result;
  assert.equal(finalizedResult.insertedRecords > 0, true);
  assert.deepEqual(finalizedResult.pendingState, {
    content: "mobile_outbox_v1",
    memberId,
    operations: [pendingOperation, pendingReceiptOperation],
  });
  assert.equal(finalizedResult.pendingMedia.length, 1);
  const pendingMediaDescriptor = finalizedResult.pendingMedia[0]!;
  assert.deepEqual({
    operationId: pendingMediaDescriptor.operationId,
    kind: pendingMediaDescriptor.kind,
    sha256: pendingMediaDescriptor.sha256,
    sizeBytes: pendingMediaDescriptor.sizeBytes,
  }, {
    operationId: pendingReceiptOperationId,
    kind: pendingReceiptOperation.kind,
    sha256: pendingReceiptMedia.sha256,
    sizeBytes: pendingReceiptMedia.sizeBytes,
  });

  const restoredSource = await target.db.query<{
    media_storage_key: string;
    media_size_bytes: number | string;
    sha256: string;
  }>("SELECT media_storage_key,media_size_bytes,sha256 FROM receipt_sources WHERE id=$1", [sourceId]);
  assert.deepEqual(restoredSource.rows[0], {
    media_storage_key: persisted.storageKey,
    media_size_bytes: receiptBytes.length,
    sha256: digest,
  });
  assert.deepEqual(await targetMediaStore.read(persisted.storageKey, digest), receiptBytes);

  await target.app.close();
  target = await createTestServer({
    databaseUrl: targetDatabaseUrl,
    applyMigrations: false,
    routeDependencies: {
      receiptMediaStore: targetMediaStore,
      householdTransferStore: createLocalHouseholdTransferStore(targetTransferRoot),
    },
  });

  const finalizeUrl = `/household/transfer/imports/${imported.sessionId}/finalize`;
  const replayedFinalizes = await Promise.all([
    target.app.inject({ method: "POST", url: finalizeUrl, headers: headers() }),
    target.app.inject({ method: "POST", url: finalizeUrl, headers: headers() }),
  ]);
  for (const replayedFinalize of replayedFinalizes) {
    assert.equal(replayedFinalize.statusCode, 200, replayedFinalize.body);
    assert.equal(replayedFinalize.json().result.insertedRecords, 0);
  }

  const pendingMediaUrl = `/household/transfer/imports/${imported.sessionId}/pending-media/${pendingReceiptOperationId}`
    + `?start=${pendingMediaDescriptor.archiveRange.start}`
    + `&end=${pendingMediaDescriptor.archiveRange.end}`
    + `&sizeBytes=${pendingMediaDescriptor.sizeBytes}`
    + `&sha256=${pendingMediaDescriptor.sha256}`;
  const pendingMediaResponse = await target.app.inject({ method: "GET", url: pendingMediaUrl, headers: headers() });
  assert.equal(pendingMediaResponse.statusCode, 200, pendingMediaResponse.body);
  assert.equal(pendingMediaResponse.headers["content-type"], "application/octet-stream");
  assert.equal(Number(pendingMediaResponse.headers["content-length"]), pendingReceiptMedia.sizeBytes);
  assert.equal(pendingMediaResponse.rawPayload.length, pendingReceiptMedia.sizeBytes);
  assert.equal(sha256(pendingMediaResponse.rawPayload), pendingReceiptMedia.sha256);
  assert.deepEqual(pendingMediaResponse.rawPayload, pendingReceiptBytes);
  const crossHouseholdPendingMedia = await target.app.inject({
    method: "GET",
    url: pendingMediaUrl,
    headers: headers(otherHouseholdId, otherMemberId),
  });
  assert.equal(crossHouseholdPendingMedia.statusCode, 404, crossHouseholdPendingMedia.body);
  const sourceCount = await target.db.query<{ count: number | string }>(
    "SELECT count(*)::int AS count FROM receipt_sources WHERE id=$1",
    [sourceId],
  );
  assert.equal(Number(sourceCount.rows[0]?.count), 1);

  const replayedStockAction = await target.app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lotId)}/action`,
    headers: headers(),
    payload: { ...stockPayload, operationId, eventAt },
  });
  assert.equal(replayedStockAction.statusCode, 200, replayedStockAction.body);
  assert.deepEqual(replayedStockAction.json<{ result: Record<string, unknown> }>().result, committedResult);
  const restoredMovementCount = await target.db.query<{ count: number | string }>(
    `SELECT count(*)::int AS count
       FROM stock_movements movement
       JOIN operation_intents intent
         ON intent.id=movement.operation_id
        AND intent.household_id=movement.household_id
      WHERE intent.household_id=$1
        AND intent.client_operation_id=$2`,
    [householdId, operationId],
  );
  assert.equal(Number(restoredMovementCount.rows[0]?.count), 1);
  const restoredLot = await target.db.query<{ remaining_quantity: number | string }>(
    "SELECT remaining_quantity FROM stock_lots WHERE household_id=$1 AND id=$2",
    [householdId, lotId],
  );
  assert.equal(Number(restoredLot.rows[0]?.remaining_quantity), 3);
});

test("transfer export validates media-backed pending operations and embedded bytes", async (context) => {
  const transferRoot = await mkdtemp(join(tmpdir(), "groceries-transport-pending-validation-"));
  const { app, db } = await createTestServer({
    routeDependencies: {
      householdTransferStore: createLocalHouseholdTransferStore(transferRoot),
    },
  });
  context.after(async () => {
    await app.close();
    await rm(transferRoot, { recursive: true, force: true });
  });
  await seedAccess(db);

  const malformedPayloadJson = JSON.stringify({ lotId: "lot:invalid", quantity: 1, unit: "piece" });
  const malformed = await app.inject({
    method: "POST",
    url: "/household/transfer/exports",
    headers: headers(),
    payload: {
      pendingOperations: [{
        operationId: "pending-malformed-0001",
        kind: "consume",
        payloadJson: malformedPayloadJson,
        payloadHash: "fnv1a32:00000000",
        eventAt: seededAt,
        state: "pending",
        attempts: 0,
        lastError: null,
        createdAt: seededAt,
      }],
    },
  });
  assert.equal(malformed.statusCode, 400, malformed.body);
  assert.match(malformed.body, /payloadHash does not match payloadJson/);

  const nonCanonicalPayloadJson = '{"quantity":1,"lotId":"lot:invalid","unit":"piece"}';
  const nonCanonical = await app.inject({
    method: "POST",
    url: "/household/transfer/exports",
    headers: headers(),
    payload: {
      pendingOperations: [{
        operationId: "pending-non-canonical-0001",
        kind: "consume",
        payloadJson: nonCanonicalPayloadJson,
        payloadHash: pendingPayloadDigest(nonCanonicalPayloadJson),
        eventAt: seededAt,
        state: "pending",
        attempts: 0,
        lastError: null,
        createdAt: seededAt,
      }],
    },
  });
  assert.equal(nonCanonical.statusCode, 400, nonCanonical.body);
  assert.match(nonCanonical.body, /canonical JSON/);

  const localMediaPayloadJson = JSON.stringify({
    originalName: "receipt.jpg",
    sessionId: "pending-local-media-session",
    uri: "file:///retained/receipt.jpg",
  });
  const localMediaOperation = {
    operationId: "pending-local-media-0001",
    kind: "receipt_draft_create",
    payloadJson: localMediaPayloadJson,
    payloadHash: pendingPayloadDigest(localMediaPayloadJson),
    eventAt: seededAt,
    state: "pending",
    attempts: 0,
    lastError: null,
    createdAt: seededAt,
  };
  const localMediaBytes = Buffer.from("pending receipt image bytes", "utf8");
  const localMediaObject = {
    operationId: localMediaOperation.operationId,
    kind: localMediaOperation.kind,
    sha256: sha256(localMediaBytes),
    sizeBytes: localMediaBytes.length,
    bytesBase64: localMediaBytes.toString("base64"),
  };

  const missingMedia = await app.inject({
    method: "POST",
    url: "/household/transfer/exports",
    headers: headers(),
    payload: {
      pendingOperations: [localMediaOperation],
      pendingMedia: [],
    },
  });
  assert.equal(missingMedia.statusCode, 400, missingMedia.body);
  assert.match(missingMedia.body, /do not cover every media-backed pending operation/);

  const corruptMedia = await app.inject({
    method: "POST",
    url: "/household/transfer/exports",
    headers: headers(),
    payload: {
      pendingOperations: [localMediaOperation],
      pendingMedia: [{ ...localMediaObject, bytesBase64: Buffer.from("different").toString("base64") }],
    },
  });
  assert.equal(corruptMedia.statusCode, 400, corruptMedia.body);
  assert.match(corruptMedia.body, /sizeBytes does not match embedded bytes|sha256 does not match embedded bytes/);

  const mismatchedKind = await app.inject({
    method: "POST",
    url: "/household/transfer/exports",
    headers: headers(),
    payload: {
      pendingOperations: [localMediaOperation],
      pendingMedia: [{ ...localMediaObject, kind: "receipt_recovery_photo_upload" }],
    },
  });
  assert.equal(mismatchedKind.statusCode, 400, mismatchedKind.body);
  assert.match(mismatchedKind.body, /kind does not match its pending operation/);

  const unreferencedMedia = await app.inject({
    method: "POST",
    url: "/household/transfer/exports",
    headers: headers(),
    payload: {
      pendingOperations: [localMediaOperation],
      pendingMedia: [{ ...localMediaObject, operationId: "pending-local-media-unreferenced" }],
    },
  });
  assert.equal(unreferencedMedia.statusCode, 400, unreferencedMedia.body);
  assert.match(unreferencedMedia.body, /operationId is not referenced by pending work/);

  const duplicateMedia = await app.inject({
    method: "POST",
    url: "/household/transfer/exports",
    headers: headers(),
    payload: {
      pendingOperations: [localMediaOperation],
      pendingMedia: [localMediaObject, localMediaObject],
    },
  });
  assert.equal(duplicateMedia.statusCode, 400, duplicateMedia.body);
  assert.match(duplicateMedia.body, /operationId is duplicated/);

  const localMedia = await app.inject({
    method: "POST",
    url: "/household/transfer/exports",
    headers: headers(),
    payload: {
      pendingOperations: [localMediaOperation],
      pendingMedia: [localMediaObject],
    },
  });
  assert.equal(localMedia.statusCode, 200, localMedia.body);

  const cameraMediaBytes = Buffer.alloc(6 * 1024 * 1024, 0x61);
  const cameraMedia = await app.inject({
    method: "POST",
    url: "/household/transfer/exports",
    headers: headers(),
    payload: {
      pendingOperations: [localMediaOperation],
      pendingMedia: [{
        ...localMediaObject,
        sha256: sha256(cameraMediaBytes),
        sizeBytes: cameraMediaBytes.length,
        bytesBase64: cameraMediaBytes.toString("base64"),
      }],
    },
  });
  assert.equal(cameraMedia.statusCode, 200, cameraMedia.body);

  // The new client stages its input without putting the entire camera image
  // into a single request. Keep the existing endpoint covered for old clients.
  await db.query("INSERT INTO members(id, display_name, created_at) VALUES($1,'Other member',$2)", [otherMemberId, seededAt]);
  await db.query("INSERT INTO household_memberships(household_id, member_id, joined_at) VALUES($1,$2,$3)",
    [householdId, otherMemberId, seededAt]);
  const stagedMedia = Buffer.alloc(HOUSEHOLD_TRANSFER_CHUNK_SIZE_BYTES + 2, 0x62);
  const stagedObject = { ...localMediaObject, sizeBytes: stagedMedia.length, sha256: sha256(stagedMedia), bytesBase64: stagedMedia.toString("base64") };
  const input = Buffer.from(JSON.stringify({ pendingOperations: [localMediaOperation], pendingMedia: { objects: [stagedObject] } }));
  const createInput = await app.inject({
    method: "POST", url: "/household/transfer/export-inputs", headers: headers(),
    payload: { sizeBytes: input.length, sha256: sha256(input) },
  });
  assert.equal(createInput.statusCode, 200, createInput.body);
  const staged = createInput.json<{ transfer: ImportStatus }>().transfer;
  const base = `/household/transfer/export-inputs/${staged.sessionId}`;
  const finalize = (requestHeaders = headers()) => app.inject({ method: "POST", url: `${base}/finalize`, headers: requestHeaders });
  assert.equal((await finalize()).statusCode, 409);
  assert.equal((await finalize(headers(householdId, otherMemberId))).statusCode, 404);
  const upload = (index: number, requestHeaders = headers()) => app.inject({
    method: "PUT", url: `${base}/chunks/${index}`, headers: requestHeaders,
    payload: { bytesBase64: input.subarray(index * staged.chunkSizeBytes, (index + 1) * staged.chunkSizeBytes).toString("base64") },
  });
  assert.equal(staged.chunkCount, 2);
  assert.equal((await upload(0, headers(householdId, otherMemberId))).statusCode, 404);
  assert.equal((await upload(1)).statusCode, 200);
  assert.equal((await upload(1)).statusCode, 200);
  assert.equal((await finalize()).statusCode, 409);
  assert.equal((await upload(0)).statusCode, 200);
  const completed = await finalize();
  assert.equal(completed.statusCode, 200, completed.body);
  const exported = completed.json<{ transfer: HouseholdTransferSessionDescriptor }>().transfer;
  const repeated = await finalize();
  assert.equal(repeated.statusCode, 200, repeated.body);
  assert.deepEqual(repeated.json().transfer, exported);
  assert.equal((await finalize(headers(householdId, otherMemberId))).statusCode, 404);
  const archive = await readExportArchive(app, exported);
  assert.equal(sha256(archive), exported.sha256);
  assert.deepEqual(JSON.parse(archive.toString("utf8")).pendingMedia.objects, [stagedObject]);
  const ordinaryImport = await app.inject({ method: "POST", url: `/household/transfer/imports/${staged.sessionId}/finalize`, headers: headers() });
  assert.equal(ordinaryImport.statusCode, 404);
});

test("transfer finalize rejects v4 pending state owned by another authenticated member", async (context) => {
  const sourceTransferRoot = await mkdtemp(join(tmpdir(), "groceries-transport-member-source-"));
  const targetTransferRoot = await mkdtemp(join(tmpdir(), "groceries-transport-member-target-"));
  const source = await createTestServer({
    routeDependencies: { householdTransferStore: createLocalHouseholdTransferStore(sourceTransferRoot) },
  });
  const target = await createTestServer({
    routeDependencies: { householdTransferStore: createLocalHouseholdTransferStore(targetTransferRoot) },
  });
  context.after(async () => {
    await Promise.all([source.app.close(), target.app.close()]);
    await Promise.all([
      rm(sourceTransferRoot, { recursive: true, force: true }),
      rm(targetTransferRoot, { recursive: true, force: true }),
    ]);
  });
  await seedAccess(source.db);
  await seedAccess(target.db, true);
  await target.db.query(
    "INSERT INTO household_memberships(household_id, member_id, joined_at) VALUES($1,$2,$3)",
    [householdId, otherMemberId, seededAt],
  );

  const exportedResponse = await source.app.inject({
    method: "POST",
    url: "/household/transfer/exports",
    headers: headers(),
    payload: { pendingOperations: [] },
  });
  assert.equal(exportedResponse.statusCode, 200, exportedResponse.body);
  const exported = exportedResponse.json<{ transfer: HouseholdTransferSessionDescriptor }>().transfer;
  const archive = await readExportArchive(source.app, exported);
  const otherMemberHeaders = headers(householdId, otherMemberId);
  const imported = await stageImportArchive(target.app, archive, otherMemberHeaders);

  const finalized = await target.app.inject({
    method: "POST",
    url: `/household/transfer/imports/${imported.sessionId}/finalize`,
    headers: otherMemberHeaders,
  });
  assert.equal(finalized.statusCode, 400, finalized.body);
  assert.match(finalized.body, /pendingState belongs to another member/);
});

test("transfer finalize keeps v2 and v3 archives compatible without pending mobile state", async (context) => {
  const sourceTransferRoot = await mkdtemp(join(tmpdir(), "groceries-transport-legacy-source-"));
  const targetTransferRoot = await mkdtemp(join(tmpdir(), "groceries-transport-legacy-target-"));
  const source = await createTestServer({
    routeDependencies: { householdTransferStore: createLocalHouseholdTransferStore(sourceTransferRoot) },
  });
  const target = await createTestServer({
    routeDependencies: { householdTransferStore: createLocalHouseholdTransferStore(targetTransferRoot) },
  });
  context.after(async () => {
    await Promise.all([source.app.close(), target.app.close()]);
    await Promise.all([
      rm(sourceTransferRoot, { recursive: true, force: true }),
      rm(targetTransferRoot, { recursive: true, force: true }),
    ]);
  });
  await seedAccess(source.db);
  await seedAccess(target.db);

  const exportedResponse = await source.app.inject({
    method: "POST",
    url: "/household/transfer/exports",
    headers: headers(),
    payload: { pendingOperations: [] },
  });
  assert.equal(exportedResponse.statusCode, 200, exportedResponse.body);
  const exported = exportedResponse.json<{ transfer: HouseholdTransferSessionDescriptor }>().transfer;
  const current = JSON.parse((await readExportArchive(source.app, exported)).toString("utf8")) as {
    formatVersion: number;
    pendingState?: unknown;
    tables: Record<string, unknown>;
    recordCounts: Record<string, unknown>;
  };

  for (const formatVersion of [2, 3] as const) {
    const legacy = structuredClone(current);
    for (const section of [legacy.tables, legacy.recordCounts]) {
      delete section.stocktake_found_items;
      delete section.stocktake_photo_proposals;
    }
    legacy.formatVersion = formatVersion;
    delete legacy.pendingState;
    if (formatVersion === 2) {
      delete legacy.tables.stocktake_observations;
      delete legacy.recordCounts.stocktake_observations;
    }
    const imported = await stageImportArchive(target.app, Buffer.from(JSON.stringify(legacy), "utf8"));
    const finalized = await target.app.inject({
      method: "POST",
      url: `/household/transfer/imports/${imported.sessionId}/finalize`,
      headers: headers(),
    });
    assert.equal(finalized.statusCode, 200, finalized.body);
    assert.equal(finalized.json<{ result: { pendingState: unknown } }>().result.pendingState, null);
  }
});

test("incomplete or hash-corrupt staged imports do not publish household rows", async (context) => {
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-transport-invalid-media-"));
  const transferRoot = await mkdtemp(join(tmpdir(), "groceries-transport-invalid-stage-"));
  const mediaStore = createLocalReceiptMediaStore(mediaRoot);
  const { app, db } = await createTestServer({
    routeDependencies: {
      receiptMediaStore: mediaStore,
      householdTransferStore: createLocalHouseholdTransferStore(transferRoot),
    },
  });
  context.after(async () => {
    await app.close();
    await Promise.all([
      rm(mediaRoot, { recursive: true, force: true }),
      rm(transferRoot, { recursive: true, force: true }),
    ]);
  });
  await seedAccess(db);

  const expected = Buffer.from("{}", "utf8");
  const created = await app.inject({
    method: "POST",
    url: "/household/transfer/imports",
    headers: headers(),
    payload: { sizeBytes: expected.length, sha256: sha256(expected) },
  });
  assert.equal(created.statusCode, 200, created.body);
  const session = created.json<{ transfer: ImportStatus }>().transfer;

  const incomplete = await app.inject({
    method: "POST",
    url: `/household/transfer/imports/${session.sessionId}/finalize`,
    headers: headers(),
  });
  assert.equal(incomplete.statusCode, 409, incomplete.body);

  const corruptBytes = Buffer.from("[]", "utf8");
  const uploaded = await app.inject({
    method: "PUT",
    url: `/household/transfer/imports/${session.sessionId}/chunks/0`,
    headers: headers(),
    payload: { bytesBase64: corruptBytes.toString("base64") },
  });
  assert.equal(uploaded.statusCode, 200, uploaded.body);
  const corrupt = await app.inject({
    method: "POST",
    url: `/household/transfer/imports/${session.sessionId}/finalize`,
    headers: headers(),
  });
  assert.equal(corrupt.statusCode, 400, corrupt.body);

  const invalidArchive = Buffer.from("{}", "utf8");
  const invalidCreated = await app.inject({
    method: "POST",
    url: "/household/transfer/imports",
    headers: headers(),
    payload: { sizeBytes: invalidArchive.length, sha256: sha256(invalidArchive) },
  });
  assert.equal(invalidCreated.statusCode, 200, invalidCreated.body);
  const invalidSession = invalidCreated.json<{ transfer: ImportStatus }>().transfer;
  const invalidUploaded = await app.inject({
    method: "PUT",
    url: `/household/transfer/imports/${invalidSession.sessionId}/chunks/0`,
    headers: headers(),
    payload: { bytesBase64: invalidArchive.toString("base64") },
  });
  assert.equal(invalidUploaded.statusCode, 200, invalidUploaded.body);
  const invalid = await app.inject({
    method: "POST",
    url: `/household/transfer/imports/${invalidSession.sessionId}/finalize`,
    headers: headers(),
  });
  assert.equal(invalid.statusCode, 400, invalid.body);

  const sources = await db.query<{ count: number | string }>("SELECT count(*)::int AS count FROM receipt_sources WHERE household_id=$1", [
    householdId,
  ]);
  assert.equal(Number(sources.rows[0]?.count), 0);
});

test("streamed exports publish complete bytes and clean up failed producers", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "groceries-transport-stream-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  let time = Date.now();
  const store = createLocalHouseholdTransferStore(root, { now: () => new Date(time) });
  const first = Buffer.alloc(HOUSEHOLD_TRANSFER_CHUNK_SIZE_BYTES - 1, 0xa5);
  const second = Buffer.from("ä 🧀");
  const expected = Buffer.concat([first, second]);
  const session = await store.createExport(householdId, (async function* () {
    yield first;
    yield Buffer.alloc(0);
    time += 1000;
    yield second;
  })());
  assert.equal(session.sizeBytes, expected.length);
  assert.equal(session.sha256, sha256(expected));
  assert.equal(session.chunkCount, 2);
  const reopened = createLocalHouseholdTransferStore(root, { now: () => new Date(time) });
  assert.deepEqual(await reopened.exportStatus(householdId, session.sessionId), session);
  const chunks = await Promise.all([0, 1].map((index) => reopened.readExportChunk(householdId, session.sessionId, index)));
  assert.deepEqual(Buffer.concat(chunks.map((chunk) => chunk.buffer)), expected);
  for (const chunk of chunks) assert.equal(chunk.descriptor.sha256, sha256(chunk.buffer));
  await assert.rejects(reopened.exportStatus(otherHouseholdId, session.sessionId), HouseholdTransferSessionNotFoundError);
  await assert.rejects(store.createExport(householdId, (async function* () {
    yield first;
    throw new Error("producer failed");
  })()), /producer failed/);
  await assert.rejects(store.createExport(householdId, (async function* () {})()), HouseholdTransferSessionValidationError);
  await assert.rejects(store.createExport(householdId, (async function* () {
    yield Buffer.from("a");
    yield Buffer.allocUnsafe(HOUSEHOLD_TRANSFER_MAX_ARCHIVE_BYTES);
  })()), HouseholdTransferArchiveTooLargeError);
  assert.deepEqual(await readdir(root), [session.sessionId]);
});

test("local finalization persists one winning export across concurrent stores", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "groceries-transport-finalize-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  let time = Date.now();
  const options = { now: () => new Date(time), ttlMs: 1000 };
  const store = createLocalHouseholdTransferStore(root, options);
  const reopened = createLocalHouseholdTransferStore(root, options);
  const scope = "export-input:member";
  const input = Buffer.from("staged input");
  const { sessionId } = await store.createImport(scope, { sizeBytes: input.length, sha256: sha256(input) });
  const failBuild = async () => { throw new Error("unexpected rebuild"); };
  await assert.rejects(store.finalizeExportInput(scope, sessionId, householdId, failBuild), /incomplete/);
  await store.writeImportChunk(scope, sessionId, 0, input);
  await assert.rejects(store.finalizeExportInput(scope, sessionId, householdId, failBuild), /unexpected rebuild/);
  let entered = 0;
  let release!: () => void;
  const bothEntered = new Promise<void>((resolve) => { release = resolve; });
  const finalize = (adapter: typeof store, output: Buffer) => adapter.finalizeExportInput(scope, sessionId, householdId, async (reader) => {
    const chunks: Buffer[] = [];
    for await (const chunk of reader.chunks) chunks.push(chunk);
    assert.deepEqual(Buffer.concat(chunks), input);
    if (++entered === 2) release();
    await bothEntered;
    return output;
  });
  const first = Buffer.from("first archive");
  const second = Buffer.from("second archive");
  const [left, right] = await Promise.all([finalize(store, first), finalize(reopened, second)]);
  assert.deepEqual(left, right);
  assert.deepEqual(await reopened.finalizeExportInput(scope, sessionId, householdId, failBuild), left);
  const archive = (await reopened.readExportChunk(householdId, left.sessionId, 0)).buffer;
  assert.ok(archive.equals(first) || archive.equals(second));
  assert.equal(left.sha256, sha256(archive));
  await assert.rejects(reopened.finalizeExportInput("other-member", sessionId, householdId, failBuild), HouseholdTransferSessionNotFoundError);
  await assert.rejects(reopened.finalizeExportInput(scope, sessionId, otherHouseholdId, failBuild), HouseholdTransferSessionNotFoundError);
  await writeFile(join(root, sessionId, "finalized-export"), "x".repeat(37));
  await assert.rejects(reopened.finalizeExportInput(scope, sessionId, householdId, failBuild), HouseholdTransferSessionValidationError);
  time += 1000;
  await assert.rejects(reopened.finalizeExportInput(scope, sessionId, householdId, failBuild), HouseholdTransferSessionNotFoundError);
});

test("local import reader streams staged chunks and verifies the whole archive", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "groceries-transport-import-stream-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = createLocalHouseholdTransferStore(root);
  const first = Buffer.alloc(HOUSEHOLD_TRANSFER_CHUNK_SIZE_BYTES, 0x41);
  const second = Buffer.from("ä 🧀");
  const expected = Buffer.concat([first, second]);
  const session = await store.createImport(householdId, { sizeBytes: expected.length, sha256: sha256(expected) });
  await store.writeImportChunk(householdId, session.sessionId, 1, second);
  await assert.rejects(store.openImport(householdId, session.sessionId), /incomplete/);
  await store.writeImportChunk(householdId, session.sessionId, 0, first);
  const reopened = createLocalHouseholdTransferStore(root);
  const reader = await reopened.openImport(householdId, session.sessionId);
  assert.equal(reader.sizeBytes, expected.length);
  const chunks: Buffer[] = [];
  for await (const chunk of reader.chunks) chunks.push(chunk);
  assert.deepEqual(chunks, [first, second]);

  const corrupt = await store.createImport(householdId, { sizeBytes: expected.length, sha256: sha256(expected) });
  await store.writeImportChunk(householdId, corrupt.sessionId, 0, Buffer.alloc(first.length, 0x42));
  await store.writeImportChunk(householdId, corrupt.sessionId, 1, second);
  const corruptReader = await reopened.openImport(householdId, corrupt.sessionId);
  let received = 0;
  await assert.rejects(async () => {
    for await (const chunk of corruptReader.chunks) received += chunk.length;
  }, /SHA-256/);
  assert.equal(received, expected.length);
});

test("local import chunk writes are atomic across concurrent retries and recover after interruption", async (context) => {
  const transferRoot = await mkdtemp(join(tmpdir(), "groceries-transport-import-race-"));
  context.after(() => rm(transferRoot, { recursive: true, force: true }));
  const store = createLocalHouseholdTransferStore(transferRoot);
  const reopened = createLocalHouseholdTransferStore(transferRoot);
  const chunkSize = HOUSEHOLD_TRANSFER_CHUNK_SIZE_BYTES;
  const first = Buffer.alloc(chunkSize, 0x31);
  const duplicate = await store.createImport(householdId, { sizeBytes: first.length, sha256: sha256(first) });

  const identicalWrites = await Promise.all([
    store.writeImportChunk(householdId, duplicate.sessionId, 0, first),
    reopened.writeImportChunk(householdId, duplicate.sessionId, 0, first),
  ]);
  assert.deepEqual(identicalWrites[0], identicalWrites[1]);

  const left = Buffer.alloc(chunkSize, 0x42);
  const right = Buffer.alloc(chunkSize, 0x53);
  const competing = await store.createImport(householdId, { sizeBytes: chunkSize, sha256: sha256(left) });
  const competingWrites = await Promise.allSettled([
    store.writeImportChunk(householdId, competing.sessionId, 0, left),
    reopened.writeImportChunk(householdId, competing.sessionId, 0, right),
  ]);
  assert.equal(competingWrites.filter((result) => result.status === "fulfilled").length, 1);
  const winnerIndex = competingWrites[0]?.status === "fulfilled" ? 0 : 1;
  const winningBytes = winnerIndex === 0 ? left : right;
  const losingBytes = winnerIndex === 0 ? right : left;
  const rejected = competingWrites[1 - winnerIndex];
  assert.equal(rejected?.status, "rejected");
  if (rejected?.status === "rejected") {
    assert.ok(rejected.reason instanceof HouseholdTransferSessionConflictError);
  }
  await reopened.writeImportChunk(householdId, competing.sessionId, 0, winningBytes);
  await assert.rejects(
    reopened.writeImportChunk(householdId, competing.sessionId, 0, losingBytes),
    HouseholdTransferSessionConflictError,
  );

  const interrupted = await store.createImport(householdId, { sizeBytes: first.length, sha256: sha256(first) });
  await writeFile(
    join(transferRoot, interrupted.sessionId, "chunks", "0.part.interrupted.tmp"),
    Buffer.from("partial chunk"),
  );
  assert.deepEqual((await store.importStatus(householdId, interrupted.sessionId)).receivedChunkIndexes, []);
  await reopened.writeImportChunk(householdId, interrupted.sessionId, 0, first);
  assert.deepEqual((await store.importStatus(householdId, interrupted.sessionId)).receivedChunkIndexes, [0]);
});

test("expired staged transfer sessions are removed and cannot be resumed", async (context) => {
  const transferRoot = await mkdtemp(join(tmpdir(), "groceries-transport-expiry-"));
  context.after(() => rm(transferRoot, { recursive: true, force: true }));
  let currentTime = new Date("2026-11-26T01:00:00Z").getTime();
  let advanceAfterExpiryCheck = false;
  const store = createLocalHouseholdTransferStore(transferRoot, {
    now: () => {
      const observed = new Date(currentTime);
      if (advanceAfterExpiryCheck) {
        currentTime += 2;
        advanceAfterExpiryCheck = false;
      }
      return observed;
    },
    ttlMs: 1_000,
  });
  const archive = Buffer.from("{}", "utf8");
  const session = await store.createImport(householdId, { sizeBytes: archive.length, sha256: sha256(archive) });
  assert.deepEqual((await readdir(transferRoot)).sort(), [session.sessionId]);

  currentTime += 1_001;
  await assert.rejects(
    store.importStatus(householdId, session.sessionId),
    HouseholdTransferSessionNotFoundError,
  );
  assert.deepEqual(await readdir(transferRoot), []);

  const inFlightArchive = Buffer.from("{}", "utf8");
  const inFlight = await store.createImport(householdId, {
    sizeBytes: inFlightArchive.length,
    sha256: sha256(inFlightArchive),
  });
  currentTime += 999;
  advanceAfterExpiryCheck = true;
  await store.writeImportChunk(householdId, inFlight.sessionId, 0, inFlightArchive);
  await assert.rejects(
    store.importStatus(householdId, inFlight.sessionId),
    HouseholdTransferSessionNotFoundError,
  );
  assert.deepEqual(await readdir(transferRoot), []);
});


test("preparation archive preserves a committed command and rejects conflicting pending envelopes", async (context) => {
  const sourceRoot = await mkdtemp(join(tmpdir(), "groceries-preparation-source-"));
  const targetRoot = await mkdtemp(join(tmpdir(), "groceries-preparation-target-"));
  const source = await createTestServer({ routeDependencies: { householdTransferStore: createLocalHouseholdTransferStore(sourceRoot) } });
  const target = await createTestServer({ routeDependencies: { householdTransferStore: createLocalHouseholdTransferStore(targetRoot) } });
  context.after(async () => {
    await source.app.close();
    await target.app.close();
    await rm(sourceRoot, { recursive: true, force: true });
    await rm(targetRoot, { recursive: true, force: true });
  });
  await seedAccess(source.db);
  await seedAccess(target.db);
  await source.db.query("INSERT INTO products(id,kind,display_name,owner_household_id) VALUES('product:transfer-flour','generic','Flour',NULL)");
  await source.db.query("INSERT INTO stock_lots(id,household_id,product_id,purchase_line_id,acquired_quantity,remaining_quantity,normalized_unit) VALUES('lot:transfer-flour',$1,'product:transfer-flour',NULL,100,100,'g')", [householdId]);
  const recipeId = "recipe:transfer-pancakes";
  const recipeUrl = `/recipes/${encodeURIComponent(recipeId)}/versions/1`;
  const recipe = await source.app.inject({ method: "PUT", url: recipeUrl, headers: headers(), payload: {
    name: "Transfer pancakes", servings: 2, ingredients: [{ id: "flour", kind: "product", productId: "product:transfer-flour", quantity: { value: 100, unit: "g" } }],
  } });
  assert.equal(recipe.statusCode, 200, recipe.body);
  const request = {
    operationId: "transfer-preparation-cook", eventAt: "2026-11-26T01:05:00.000Z", servings: 2,
    inputs: [{ ingredientPath: ["flour"], lotId: "lot:transfer-flour", expectedRemaining: 100, quantity: 100, unit: "g" }],
    output: { displayName: "Two pancakes", quantity: 2, unit: "piece", location: "fridge" },
  };
  const cook = (server: typeof source) => server.app.inject({ method: "POST", url: `${recipeUrl}/cook`, headers: headers(), payload: request });
  const committed = await cook(source);
  assert.equal(committed.statusCode, 200, committed.body);
  const payload = { action: "cook", recipeId, recipeVersion: 1, request };
  const operation = (operationId: string, value: unknown) => {
    const payloadJson = canonicalJson(value);
    return { operationId, kind: "preparation_command", payloadJson, payloadHash: pendingPayloadDigest(payloadJson), eventAt: request.eventAt, state: "pending", attempts: 1, lastError: "lost response", createdAt: seededAt };
  };
  const pending = operation(request.operationId, payload);
  const exportOperations = (pendingOperations: unknown[]) => source.app.inject({ method: "POST", url: "/household/transfer/exports", headers: headers(), payload: { pendingOperations } });
  const secondId = "transfer-preparation-second";
  for (const invalid of [
    [pending, operation(secondId, { ...payload, request: { ...request, operationId: secondId } })],
    [operation(secondId, payload)],
    [{ ...pending, eventAt: seededAt }],
    [{ ...pending, payloadHash: "fnv1a32:00000000" }],
    [operation(request.operationId, { ...payload, request: { ...request, unexpected: true } })],
  ]) {
    const result = await exportOperations(invalid);
    assert.equal(result.statusCode, 400, result.body);
  }
  const exported = await exportOperations([pending]);
  assert.equal(exported.statusCode, 200, exported.body);
  const archive = await readExportArchive(source.app, exported.json<{ transfer: HouseholdTransferSessionDescriptor }>().transfer);
  const staged = await stageImportArchive(target.app, archive);
  const finalized = await target.app.inject({ method: "POST", url: `/household/transfer/imports/${staged.sessionId}/finalize`, headers: headers() });
  assert.equal(finalized.statusCode, 200, finalized.body);
  assert.deepEqual(finalized.json().result.pendingState, { content: "mobile_outbox_v1", memberId, operations: [pending] });
  const replay = await cook(target);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json().result, committed.json().result);
  const counts = await target.db.query<{ preparations: number; intents: number; remaining: string }>("SELECT (SELECT count(*)::int FROM recipe_preparations WHERE household_id=$1) AS preparations, (SELECT count(*)::int FROM operation_intents WHERE household_id=$1 AND client_operation_id=$2) AS intents, (SELECT remaining_quantity::text FROM stock_lots WHERE id='lot:transfer-flour') AS remaining", [householdId, request.operationId]);
  assert.equal(counts.rows[0]?.preparations, 1);
  assert.equal(counts.rows[0]?.intents, 1);
  assert.equal(Number(counts.rows[0]?.remaining), 0);
});

test("shopping archive preserves partial compound commands for independent replay", async (context) => {
  const sourceRoot = await mkdtemp(join(tmpdir(), "groceries-shopping-source-"));
  const targetRoot = await mkdtemp(join(tmpdir(), "groceries-shopping-target-"));
  const source = await createTestServer({ routeDependencies: { householdTransferStore: createLocalHouseholdTransferStore(sourceRoot) } });
  const target = await createTestServer({ routeDependencies: { householdTransferStore: createLocalHouseholdTransferStore(targetRoot) } });
  context.after(async () => {
    await source.app.close(); await target.app.close();
    await rm(sourceRoot, { recursive: true, force: true }); await rm(targetRoot, { recursive: true, force: true });
  });
  await seedAccess(source.db); await seedAccess(target.db);
  const productId = "product:transfer-shopping-milk";
  await source.db.query("INSERT INTO products(id,kind,display_name,owner_household_id) VALUES($1,'generic','Milk',NULL)", [productId]);
  const request = { operationId: "transfer-shopping-rule", eventAt: "2026-11-26T01:05:00.000Z", minimum: { value: 2, unit: "piece" }, target: { value: 5, unit: "piece" } };
  const payload = { action: "save_rule", productId, request };
  const ruleUrl = `/products/${encodeURIComponent(productId)}/minimum-stock`;
  const save = (server: typeof source) => server.app.inject({ method: "PUT", url: ruleUrl, headers: headers(), payload: request });
  const refresh = (server: typeof source) => server.app.inject({ method: "POST", url: "/shopping/minimum-stock/refresh", headers: headers(), payload: { operationId: `${request.operationId}:refresh`, eventAt: request.eventAt } });
  const committed = await save(source);
  assert.equal(committed.statusCode, 200, committed.body);
  const operation = (operationId: string, value: unknown) => {
    const payloadJson = canonicalJson(value);
    return { operationId, kind: "shopping_command", payloadJson, payloadHash: pendingPayloadDigest(payloadJson), eventAt: request.eventAt, state: "pending", attempts: 1, lastError: "refresh unavailable", createdAt: seededAt };
  };
  const pending = operation(request.operationId, payload);
  const exportOperations = (pendingOperations: unknown[]) => source.app.inject({ method: "POST", url: "/household/transfer/exports", headers: headers(), payload: { pendingOperations } });
  const secondId = "transfer-shopping-second";
  for (const invalid of [
    [pending, operation(secondId, { ...payload, request: { ...request, operationId: secondId } })],
    [operation(secondId, payload)],
    [{ ...pending, eventAt: seededAt }],
    [{ ...pending, payloadHash: "fnv1a32:00000000" }],
    [operation(request.operationId, { ...payload, request: { ...request, unexpected: true } })],
    [operation(request.operationId, { ...payload, request: { ...request, target: { value: 1, unit: "piece" } } })],
  ]) {
    const result = await exportOperations(invalid);
    assert.equal(result.statusCode, 400, result.body);
  }
  const exported = await exportOperations([pending]);
  assert.equal(exported.statusCode, 200, exported.body);
  const archive = await readExportArchive(source.app, exported.json<{ transfer: HouseholdTransferSessionDescriptor }>().transfer);
  for (let attempt = 0; attempt < 2; attempt++) {
    const staged = await stageImportArchive(target.app, archive);
    const finalized = await target.app.inject({ method: "POST", url: `/household/transfer/imports/${staged.sessionId}/finalize`, headers: headers() });
    assert.equal(finalized.statusCode, 200, finalized.body);
    assert.deepEqual(finalized.json().result.pendingState, { content: "mobile_outbox_v1", memberId, operations: [pending] });
  }
  const replay = await save(target);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json().result, committed.json().result);
  const derived = await refresh(target);
  assert.equal(derived.statusCode, 200, derived.body);
  const repeated = await refresh(target);
  assert.equal(repeated.statusCode, 200, repeated.body);
  assert.deepEqual(repeated.json().result, derived.json().result);
  const rows = await target.db.query<{ client_operation_id: string; event_at: string }>("SELECT client_operation_id, original_event_at::text AS event_at FROM operation_intents WHERE household_id=$1 ORDER BY client_operation_id", [householdId]);
  assert.deepEqual(rows.rows.map(row => row.client_operation_id), [request.operationId, `${request.operationId}:refresh`]);
  assert.ok(rows.rows.every(row => new Date(row.event_at).toISOString() === request.eventAt));
  const list = await target.app.inject({ method: "GET", url: "/shopping/intents", headers: headers() });
  assert.equal(list.statusCode, 200, list.body);
  assert.equal(list.json().intents.length, 1);
  assert.deepEqual(list.json().intents[0].quantity, { value: 5, unit: "piece" });
  assert.equal(list.json().intents[0].origin.kind, "minimum_stock");
  for (const table of ["stock_lots", "stock_movements", "purchases", "price_observations"]) {
    assert.deepEqual((await target.db.query(`SELECT * FROM ${table}`)).rows, []);
  }
});

async function shoppingArchiveHarness(context: TestContext) {
  const sourceRoot = await mkdtemp(join(tmpdir(), "groceries-shopping-v5-source-"));
  const targetRoot = await mkdtemp(join(tmpdir(), "groceries-shopping-v5-target-"));
  const source = await createTestServer({ routeDependencies: { householdTransferStore: createLocalHouseholdTransferStore(sourceRoot) } });
  const target = await createTestServer({ routeDependencies: { householdTransferStore: createLocalHouseholdTransferStore(targetRoot) } });
  context.after(async () => {
    await source.app.close();
    await target.app.close();
    await Promise.all([
      rm(sourceRoot, { recursive: true, force: true }),
      rm(targetRoot, { recursive: true, force: true }),
    ]);
  });
  await seedAccess(source.db);
  await seedAccess(target.db);

  async function transfer(command: ShoppingCommand) {
    const payloadJson = canonicalJson(command);
    const pending = {
      operationId: command.request.operationId,
      kind: "shopping_command",
      payloadJson,
      payloadHash: pendingPayloadDigest(payloadJson),
      eventAt: command.request.eventAt!,
      state: "pending",
      attempts: 2,
      lastError: "Lost connection after sending Shopping request",
      createdAt: seededAt,
    };
    const exported = await source.app.inject({
      method: "POST", url: "/household/transfer/exports", headers: headers(),
      payload: { pendingOperations: [pending] },
    });
    assert.equal(exported.statusCode, 200, exported.body);
    const archive = await readExportArchive(source.app, exported.json<{ transfer: HouseholdTransferSessionDescriptor }>().transfer);
    const staged = await stageImportArchive(target.app, archive);
    const finalized = await target.app.inject({
      method: "POST", url: `/household/transfer/imports/${staged.sessionId}/finalize`, headers: headers(),
    });
    assert.equal(finalized.statusCode, 200, finalized.body);
    assert.deepEqual(finalized.json().result.pendingState, {
      content: "mobile_outbox_v1", memberId, operations: [pending],
    });
    assert.deepEqual(JSON.parse(pending.payloadJson), command);
    return pending;
  }

  return { source, target, transfer };
}

async function shoppingInventorySnapshot(db: Database) {
  return Promise.all(["stock_lots", "stock_movements", "purchases", "price_observations"].map(
    async (table) => (await db.query(`SELECT * FROM ${table} ORDER BY id`)).rows,
  ));
}

async function replayShoppingTwice(
  target: Awaited<ReturnType<typeof createTestServer>>,
  method: "POST" | "PATCH" | "DELETE",
  url: string,
  request: ShoppingCommand["request"],
) {
  const replay = () => target.app.inject({ method, url, headers: headers(), payload: request });
  const first = await replay();
  assert.equal(first.statusCode, 200, first.body);
  const repeated = await replay();
  assert.equal(repeated.statusCode, 200, repeated.body);
  assert.deepEqual(repeated.json().result, first.json().result);
  return first.json().result;
}

async function assertTransferredShoppingLedger(db: Database, command: ShoppingCommand, derived = false) {
  const ids = derived
    ? [command.request.operationId, `${command.request.operationId}:refresh`]
    : [command.request.operationId];
  const rows = await db.query<{ client_operation_id: string; event_at: string }>(
    "SELECT client_operation_id, original_event_at::text AS event_at FROM operation_intents WHERE household_id=$1 AND client_operation_id=ANY($2) ORDER BY client_operation_id",
    [householdId, ids],
  );
  assert.deepEqual(rows.rows.map((row) => row.client_operation_id), ids.sort());
  for (const row of rows.rows) assert.equal(new Date(row.event_at).toISOString(), command.request.eventAt);
}

test("Shopping archive replays recipe ingredients with servings and overrides", async (context) => {
  const { source, target, transfer } = await shoppingArchiveHarness(context);
  const productId = "product:shopping-v5-recipe-milk";
  const recipeId = "recipe:shopping-v5-milk";
  await source.db.query("INSERT INTO products(id,kind,display_name,owner_household_id) VALUES($1,'generic','Milk',NULL)", [productId]);
  const recipeUrl = `/recipes/${encodeURIComponent(recipeId)}/versions/1`;
  const saved = await source.app.inject({ method: "PUT", url: recipeUrl, headers: headers(), payload: {
    name: "Milk porridge", servings: 1,
    ingredients: [{ id: "milk", kind: "product", productId, quantity: { value: 1, unit: "piece" } }],
  } });
  assert.equal(saved.statusCode, 200, saved.body);
  const command: ShoppingCommand = {
    action: "recipe", recipeId, recipeVersion: 1,
    request: { operationId: "shopping-v5-recipe-transfer", eventAt: "2026-11-26T02:05:00.000Z", servings: 2,
      overrides: [{ ingredientPath: ["milk"], quantity: { value: 3, unit: "piece" } }],
    },
  };
  await transfer(command);
  const importedRecipe = await target.app.inject({ method: "GET", url: recipeUrl, headers: headers() });
  assert.equal(importedRecipe.statusCode, 200, importedRecipe.body);
  const before = await shoppingInventorySnapshot(target.db);
  const result = await replayShoppingTwice(target, "POST", `${recipeUrl}/shopping-intents`, command.request) as {
    intents: Array<{ productId: string; quantity: unknown; origin: { kind: string; contributions: Array<Record<string, unknown>> } }>;
  };
  assert.equal(result.intents.length, 1);
  assert.equal(result.intents[0]?.productId, productId);
  assert.deepEqual(result.intents[0]?.quantity, { value: 3, unit: "piece" });
  assert.equal(result.intents[0]?.origin.kind, "recipe");
  assert.equal(result.intents[0]?.origin.contributions.length, 1);
  assert.ok(JSON.stringify(result.intents[0]?.origin.contributions).includes(recipeId));
  assert.deepEqual((await target.app.inject({ method: "GET", url: "/shopping/intents", headers: headers() })).json().intents, result.intents);
  await assertTransferredShoppingLedger(target.db, command);
  assert.deepEqual(await shoppingInventorySnapshot(target.db), before);
});

test("Shopping archive replays a replacement linked to real depletion", async (context) => {
  const { source, target, transfer } = await shoppingArchiveHarness(context);
  const productId = "product:shopping-v5-eggs";
  const lotId = "lot:shopping-v5-eggs";
  await source.db.query("INSERT INTO products(id,kind,display_name,owner_household_id) VALUES($1,'generic','Eggs',NULL)", [productId]);
  await source.db.query(
    "INSERT INTO stock_lots(id,household_id,product_id,acquired_quantity,remaining_quantity,normalized_unit) VALUES($1,$2,$3,6,6,'piece')",
    [lotId, householdId, productId],
  );
  const consumed = await source.app.inject({ method: "POST", url: `/lots/${encodeURIComponent(lotId)}/action`, headers: headers(), payload: {
    operationId: "shopping-v5-stock-consumption", eventAt: "2026-11-26T02:00:00.000Z",
    kind: "consume", expectedRemaining: 6, quantity: 2, unit: "piece",
  } });
  assert.equal(consumed.statusCode, 200, consumed.body);
  const movementId = consumed.json<{ result: { movementId: string } }>().result.movementId;
  const command: ShoppingCommand = {
    action: "depletion", movementId,
    request: { operationId: "shopping-v5-depletion-transfer", eventAt: "2026-11-26T02:06:00.000Z" },
  };
  await transfer(command);
  const before = await shoppingInventorySnapshot(target.db);
  assert.equal(before[0]?.length, 1);
  assert.equal(before[1]?.length, 1);
  const result = await replayShoppingTwice(target, "POST", `/movements/${encodeURIComponent(movementId)}/shopping-intent`, command.request) as {
    intents: Array<{ productId: string; quantity: unknown; sourceMovementId: string; origin: { kind: string } }>;
  };
  assert.equal(result.intents.length, 1);
  assert.equal(result.intents[0]?.productId, productId);
  assert.deepEqual(result.intents[0]?.quantity, { value: 2, unit: "piece" });
  assert.equal(result.intents[0]?.sourceMovementId, movementId);
  assert.equal(result.intents[0]?.origin.kind, "depletion_event");
  await assertTransferredShoppingLedger(target.db, command);
  assert.deepEqual(await shoppingInventorySnapshot(target.db), before);
});

test("Shopping archive replays resolution of an existing intent", async (context) => {
  const { source, target, transfer } = await shoppingArchiveHarness(context);
  const productId = "product:shopping-v5-resolve";
  await source.db.query("INSERT INTO products(id,kind,display_name,owner_household_id) VALUES($1,'generic','Bread',NULL)", [productId]);
  const created = await source.app.inject({ method: "POST", url: "/shopping/intents", headers: headers(), payload: {
    operationId: "shopping-v5-resolve-seed", productId, eventAt: "2026-11-26T02:00:00.000Z",
  } });
  assert.equal(created.statusCode, 200, created.body);
  const intentId = created.json<{ result: { intents: Array<{ id: string }> } }>().result.intents[0]!.id;
  const command: ShoppingCommand = {
    action: "resolve", intentId,
    request: { operationId: "shopping-v5-resolve-transfer", eventAt: "2026-11-26T02:07:00.000Z", resolution: "completed" },
  };
  await transfer(command);
  const before = await shoppingInventorySnapshot(target.db);
  const result = await replayShoppingTwice(target, "POST", `/shopping/intents/${encodeURIComponent(intentId)}/resolve`, command.request) as {
    intent: { id: string; state: string; resolution: string; resolvedByMemberId: string };
  };
  assert.equal(result.intent.id, intentId);
  assert.equal(result.intent.state, "resolved");
  assert.equal(result.intent.resolution, "completed");
  assert.equal(result.intent.resolvedByMemberId, memberId);
  const active = await target.app.inject({ method: "GET", url: "/shopping/intents", headers: headers() });
  assert.deepEqual(active.json().intents, []);
  const history = await target.app.inject({ method: "GET", url: "/shopping/intents?includeResolved=true", headers: headers() });
  assert.deepEqual(history.json().intents, [result.intent]);
  await assertTransferredShoppingLedger(target.db, command);
  assert.deepEqual(await shoppingInventorySnapshot(target.db), before);
});

test("Shopping archive replays an edit with its exact optimistic-lock timestamp", async (context) => {
  const { source, target, transfer } = await shoppingArchiveHarness(context);
  const productId = "product:shopping-v5-edit";
  await source.db.query("INSERT INTO products(id,kind,display_name,owner_household_id) VALUES($1,'generic','Bread',NULL)", [productId]);
  const created = await source.app.inject({ method: "POST", url: "/shopping/intents", headers: headers(), payload: {
    operationId: "shopping-v5-edit-seed", productId, quantity: { value: 1, unit: "piece" },
    note: "Original", eventAt: "2026-11-26T02:00:00.000Z",
  } });
  assert.equal(created.statusCode, 200, created.body);
  const current = created.json<{ result: { intents: Array<{ id: string; updatedAt: string }> } }>().result.intents[0]!;
  const command: ShoppingCommand = {
    action: "edit", intentId: current.id,
    request: { operationId: "shopping-v5-edit-transfer", eventAt: "2026-11-26T02:08:00.000Z",
      expectedUpdatedAt: current.updatedAt, quantity: { value: 3, unit: "piece" }, note: "Three loaves",
    },
  };
  await transfer(command);
  const imported = await target.app.inject({ method: "GET", url: "/shopping/intents", headers: headers() });
  assert.equal(imported.json().intents[0]?.updatedAt, command.request.expectedUpdatedAt);
  const before = await shoppingInventorySnapshot(target.db);
  const result = await replayShoppingTwice(target, "PATCH", `/shopping/intents/${encodeURIComponent(current.id)}`, command.request) as {
    intent: { id: string; updatedAt: string; quantity: unknown; origin: { note: string } };
  };
  assert.equal(result.intent.id, current.id);
  assert.deepEqual(result.intent.quantity, { value: 3, unit: "piece" });
  assert.equal(result.intent.origin.note, "Three loaves");
  assert.notEqual(result.intent.updatedAt, current.updatedAt);
  await assertTransferredShoppingLedger(target.db, command);
  assert.deepEqual(await shoppingInventorySnapshot(target.db), before);
});

test("Shopping archive removing a rule resolves its active minimum-stock intent", async (context) => {
  const { source, target, transfer } = await shoppingArchiveHarness(context);
  const productId = "product:shopping-v5-remove-rule";
  await source.db.query("INSERT INTO products(id,kind,display_name,owner_household_id) VALUES($1,'generic','Milk',NULL)", [productId]);
  const ruleUrl = `/products/${encodeURIComponent(productId)}/minimum-stock`;
  const saved = await source.app.inject({ method: "PUT", url: ruleUrl, headers: headers(), payload: {
    operationId: "shopping-v5-remove-seed-rule", eventAt: "2026-11-26T02:00:00.000Z",
    minimum: { value: 2, unit: "piece" }, target: { value: 5, unit: "piece" },
  } });
  assert.equal(saved.statusCode, 200, saved.body);
  const initialRefresh = await source.app.inject({ method: "POST", url: "/shopping/minimum-stock/refresh", headers: headers(), payload: {
    operationId: "shopping-v5-remove-seed-refresh", eventAt: "2026-11-26T02:01:00.000Z",
  } });
  assert.equal(initialRefresh.statusCode, 200, initialRefresh.body);
  const intentId = initialRefresh.json<{ result: { intents: Array<{ id: string }> } }>().result.intents[0]!.id;
  const command: ShoppingCommand = {
    action: "remove_rule", productId,
    request: { operationId: "shopping-v5-remove-rule-transfer", eventAt: "2026-11-26T02:09:00.000Z" },
  };
  await transfer(command);
  const before = await shoppingInventorySnapshot(target.db);
  const result = await replayShoppingTwice(target, "DELETE", ruleUrl, command.request) as {
    deleted: boolean; resolvedIntentIds: string[];
  };
  assert.equal(result.deleted, true);
  assert.deepEqual(result.resolvedIntentIds, [intentId]);
  await replayShoppingTwice(target, "POST", "/shopping/minimum-stock/refresh", {
    operationId: `${command.request.operationId}:refresh`, eventAt: command.request.eventAt,
  });
  const rules = await target.app.inject({ method: "GET", url: "/shopping/minimum-stock-rules", headers: headers() });
  assert.deepEqual(rules.json().rules, []);
  const active = await target.app.inject({ method: "GET", url: "/shopping/intents", headers: headers() });
  assert.deepEqual(active.json().intents, []);
  const history = await target.app.inject({ method: "GET", url: "/shopping/intents?includeResolved=true", headers: headers() });
  assert.equal(history.json().intents[0]?.id, intentId);
  assert.equal(history.json().intents[0]?.resolution, "no_longer_needed");
  await assertTransferredShoppingLedger(target.db, command, true);
  assert.deepEqual(await shoppingInventorySnapshot(target.db), before);
});

test("Shopping archive refresh derives an unmet minimum-stock requirement", async (context) => {
  const { source, target, transfer } = await shoppingArchiveHarness(context);
  const productId = "product:shopping-v5-refresh";
  await source.db.query("INSERT INTO products(id,kind,display_name,owner_household_id) VALUES($1,'generic','Milk',NULL)", [productId]);
  await source.db.query(
    "INSERT INTO stock_lots(id,household_id,product_id,acquired_quantity,remaining_quantity,normalized_unit) VALUES($1,$2,$3,1,1,'piece')",
    ["lot:shopping-v5-refresh", householdId, productId],
  );
  const ruleUrl = `/products/${encodeURIComponent(productId)}/minimum-stock`;
  const saved = await source.app.inject({ method: "PUT", url: ruleUrl, headers: headers(), payload: {
    operationId: "shopping-v5-refresh-seed-rule", eventAt: "2026-11-26T02:00:00.000Z",
    minimum: { value: 2, unit: "piece" }, target: { value: 5, unit: "piece" },
  } });
  assert.equal(saved.statusCode, 200, saved.body);
  const command: ShoppingCommand = {
    action: "refresh", request: { operationId: "shopping-v5-refresh-transfer", eventAt: "2026-11-26T02:10:00.000Z" },
  };
  await transfer(command);
  const before = await shoppingInventorySnapshot(target.db);
  const result = await replayShoppingTwice(target, "POST", "/shopping/minimum-stock/refresh", command.request) as {
    intents: Array<{ productId: string; quantity: unknown; origin: { kind: string } }>;
  };
  assert.equal(result.intents.length, 1);
  assert.equal(result.intents[0]?.productId, productId);
  assert.deepEqual(result.intents[0]?.quantity, { value: 4, unit: "piece" });
  assert.equal(result.intents[0]?.origin.kind, "minimum_stock");
  assert.deepEqual((await target.app.inject({ method: "GET", url: "/shopping/intents", headers: headers() })).json().intents, result.intents);
  await assertTransferredShoppingLedger(target.db, command);
  assert.deepEqual(await shoppingInventorySnapshot(target.db), before);
});

for (const engine of ["PGlite", "PostgreSQL"]) {
  const databaseUrl = engine === "PostgreSQL" ? process.env.GROCERIES_HOUSEHOLD_POSTGRES_URL : undefined;
  const skip = engine === "PostgreSQL" && !databaseUrl ? "requires GROCERIES_HOUSEHOLD_POSTGRES_URL" : false;
  test(`stocktake review survives staged transfer to ${engine} and Apply replay`, { skip }, async (context) => {
    const root = await mkdtemp(join(tmpdir(), "stocktake-transfer-"));
    const media = createLocalReceiptMediaStore(join(root, "photos"));
    const source = await createTestServer({ routeDependencies: {
      receiptMediaStore: media, householdTransferStore: createLocalHouseholdTransferStore(join(root, "source")),
    } });
    const target = await createTestServer({ databaseUrl, resetDatabase: !!databaseUrl, routeDependencies: {
      receiptMediaStore: createLocalReceiptMediaStore(join(root, "restored")),
      householdTransferStore: createLocalHouseholdTransferStore(join(root, "target")),
    } });
    context.after(async () => {
      await source.app.close();
      await target.app.close();
      await rm(root, { recursive: true, force: true });
    });
    await seedAccess(source.db, true);
    await seedAccess(target.db);
    const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    const photo = await media.persist(bytes, sha256(bytes));
    await source.db.query(`INSERT INTO stocktake_sessions(id,household_id,client_session_id,location_scope,state,created_by_member_id)
      VALUES('session',$1,'client-session','pantry','open',$2),('foreign',$3,'client-session','pantry','open',$4)`,
    [householdId, memberId, otherHouseholdId, otherMemberId]);
    await source.db.query(`INSERT INTO stocktake_observations(id,household_id,session_id,client_observation_id,view_type,
      media_storage_key,original_name,content_type,size_bytes,sha256,captured_at,created_by_member_id)
      VALUES('photo',$1,'session','client-observation','overview',$2,'sample.png','image/png',$3,$4,now(),$5)`,
    [householdId, photo.storageKey, bytes.length, sha256(bytes), memberId]);
    await source.db.exec("INSERT INTO products(id,kind,display_name) VALUES('found-only','generic','Beans')");
    const add = (app: typeof source.app, proposal: string) => app.inject({
      method: "POST", url: "/stocktakes/client-session/found-items", headers: headers(),
      payload: { clientItemId: "client-" + proposal, sourceProposalId: proposal, displayName: "Beans",
        productId: "found-only", countedQuantity: 2, unit: "piece", evidenceObservationIds: ["client-observation"] },
    });
    assert.equal((await add(source.app, "old")).statusCode, 200);
    assert.equal((await source.app.inject({
      method: "DELETE", url: "/stocktakes/client-session/found-items/client-old", headers: headers(),
    })).statusCode, 200);
    await source.db.exec(`INSERT INTO stocktake_photo_proposals(session_id,proposal_id,overlap_group_id)
      VALUES('session','beans','group-a'),('session','same-beans','group-a'),('foreign','beans','private')`);
    const first = await add(source.app, "beans");
    assert.equal(first.statusCode, 200, first.body);
    assert.equal((await add(source.app, "same-beans")).statusCode, 409);
    const exported = await source.app.inject({
      method: "POST", url: "/household/transfer/exports", headers: headers(), payload: { pendingOperations: [] },
    });
    assert.equal(exported.statusCode, 200, exported.body);
    const bytesOut = await readExportArchive(source.app, exported.json().transfer);
    const archive = JSON.parse(bytesOut.toString());
    const snapshot = await exportHouseholdTransferBackup(source.db, media, householdId, archive.pendingState, new Date(archive.exportedAt));
    assert.equal(bytesOut.toString(), JSON.stringify(snapshot));
    assert.equal(archive.recordCounts.stocktake_found_items, 2);
    assert.equal(archive.recordCounts.stocktake_photo_proposals, 2);
    assert.deepEqual(snapshot.tables.products.map(p => p.id), ["found-only"]);
    async function restore(value: unknown) {
      const staged = await stageImportArchive(target.app, Buffer.from(JSON.stringify(value)));
      return target.app.inject({
        method: "POST", url: `/household/transfer/imports/${staged.sessionId}/finalize`, headers: headers(),
      });
    }
    for (const patch of [
      { household_id: otherHouseholdId }, { session_id: "foreign" }, { evidence_observation_ids: ["photo"] },
      { product_id: "absent" }, { counted_quantity: -1 }, { overlap_group_id: null }, { extra: true },
    ]) {
      const bad = structuredClone(snapshot);
      Object.assign(bad.tables.stocktake_found_items.find(r => !r.removed_at)!, patch);
      assert.equal((await restore(bad)).statusCode, 400);
    }
    assert.equal((await target.db.query("SELECT id FROM stocktake_sessions")).rows.length, 0);
    const duplicate = structuredClone(snapshot);
    duplicate.tables.stocktake_photo_proposals.push(duplicate.tables.stocktake_photo_proposals[0]!);
    assert.equal((await restore(duplicate)).statusCode, 400);
    duplicate.recordCounts.stocktake_photo_proposals++;
    assert.equal((await restore(duplicate)).statusCode, 400);
    const legacy = JSON.parse(bytesOut.toString());
    legacy.formatVersion = 5;
    for (const section of [legacy.tables, legacy.recordCounts]) {
      delete section.stocktake_found_items;
      delete section.stocktake_photo_proposals;
    }
    assert.equal((await restore({ ...legacy, formatVersion: 6 })).statusCode, 400);
    const partial = await restore(legacy);
    assert.equal(partial.json().result.legacyStocktakeEvidenceMissing, true);
    await target.db.exec("INSERT INTO stocktake_photo_proposals VALUES ('session','same-beans','other')");
    assert.equal((await restore(archive)).statusCode, 409);
    assert.deepEqual((await target.db.query("SELECT proposal_id FROM stocktake_photo_proposals")).rows,
      [{ proposal_id: "same-beans" }]);
    await target.db.exec("DELETE FROM stocktake_photo_proposals WHERE session_id='session'");
    // A pre-binding item must not acquire a different group from the destination.
    await target.db.exec("INSERT INTO stocktake_photo_proposals VALUES ('session','beans','other')");
    const preBinding = structuredClone(snapshot);
    preBinding.tables.stocktake_photo_proposals = [];
    preBinding.recordCounts.stocktake_photo_proposals = 0;
    assert.equal((await restore(preBinding)).statusCode, 409);
    assert.equal((await target.db.query("SELECT id FROM stocktake_found_items")).rows.length, 0);
    await target.db.exec("DELETE FROM stocktake_photo_proposals WHERE session_id='session'");
    const imported = await restore(archive);
    assert.equal(imported.statusCode, 200, imported.body);
    assert.equal(imported.json().result.legacyStocktakeEvidenceMissing, undefined);
    assert.equal(imported.json().result.insertedByTable.stocktake_found_items, 2);
    assert.equal((await restore(archive)).json().result.insertedRecords, 0);
    const conflict = structuredClone(snapshot);
    conflict.tables.stocktake_found_items[0]!.counted_quantity = 9;
    conflict.tables.stocktake_photo_proposals.push({ session_id: "session", proposal_id: "extra", overlap_group_id: null });
    conflict.recordCounts.stocktake_photo_proposals++;
    assert.equal((await restore(conflict)).statusCode, 409);
    assert.equal((await target.db.query("SELECT proposal_id FROM stocktake_photo_proposals")).rows.length, 2);
    assert.deepEqual(await loadOpenStocktake(target.db, householdId), await loadOpenStocktake(source.db, householdId));
    assert.equal((await add(target.app, "same-beans")).statusCode, 409);
    await source.db.exec("UPDATE stocktake_found_items SET session_id='foreign' WHERE removed_at IS NOT NULL");
    await assert.rejects(exportHouseholdTransferBackup(source.db, media, householdId, archive.pendingState), /stocktake review/);
    const invalid = await source.app.inject({
      method: "POST", url: "/household/transfer/exports", headers: headers(), payload: { pendingOperations: [] },
    });
    assert.ok(invalid.statusCode >= 400 && !invalid.json().transfer);
    const movements = async () => (await target.db.query("SELECT quantity FROM stock_movements")).rows;
    assert.deepEqual(await movements(), []);
    for (let i = 0; i < 2; i++) {
      const applied = await target.app.inject({
        method: "POST", url: "/stocktakes/client-session/apply", headers: headers(), payload: { operationId: "apply-stocktake-a" },
      });
      assert.equal(applied.statusCode, 200, applied.body);
      assert.deepEqual((await movements()).map(row => Number(row.quantity)), [2]);
    }
  });
}

test("fresh authenticated installation restores the exporting identity without copying access rights", async t => {
  const root = await mkdtemp(join(tmpdir(), "grocehouse-restore-"));
  const media = createLocalReceiptMediaStore(join(root, "source"));
  const destination = createLocalReceiptMediaStore(join(root, "destination"));
  const source = await createTestServer({ routeDependencies: { receiptMediaStore: media } });
  const databaseUrl = process.env.GROCERIES_HOUSEHOLD_POSTGRES_URL;
  const target = await createTestServer({
    databaseUrl, resetDatabase: Boolean(databaseUrl),
    routeDependencies: {
      requireAuthenticatedSession: true, allowLegacyAccess: false, receiptMediaStore: destination,
      householdTransferStore: createLocalHouseholdTransferStore(join(root, "stage")),
    },
  });
  t.after(async () => {
    await source.app.close();
    await target.app.close();
    await rm(root, { recursive: true, force: true });
  });
  const access = { householdId, memberId };
  const bytes = Buffer.alloc(HOUSEHOLD_TRANSFER_CHUNK_SIZE_BYTES + 15, 123);
  const { persisted, digest } = await seedRetainedSource(source.db, media, bytes);
  await registerHouseholdMember(source.db, { householdId, memberId: "member:two" }, "Second");
  await setHouseholdOwner(source.db, access);
  await issueInvitation(source.db, access, 24);
  const expires = new Date(Date.now() + 60000);
  const old = await issueHouseholdSession(source.db, access, expires);
  const file = join(root, "backup.json");
  const response = await source.app.inject({
    method: "POST", url: "/household/transfer/exports", headers: { authorization: "Bearer " + old.token },
    payload: { pendingOperations: [] },
  });
  assert.equal(response.statusCode, 200, response.body);
  const transfer = response.json().transfer;
  const archive = await readExportArchive(source.app, transfer);
  await writeFile(file, archive);
  const prepare = () => prepareHouseholdRestore(target.db, access, file, transfer.sha256);
  const count = async (table: string) => (await target.db.query(`SELECT 1 FROM ${table}`)).rows.length;
  await assert.rejects(prepareHouseholdRestore(target.db, access, file, "0".repeat(64)), /SHA-256/);
  await assert.rejects(prepareHouseholdRestore(target.db, { ...access, householdId: "wrong" }, file, transfer.sha256), /householdId/);
  await assert.rejects(prepareHouseholdRestore(target.db, { ...access, memberId: "member:two" }, file, transfer.sha256), /another member/);
  assert.equal(await count("households"), 1); // Migration seed only.
  await assert.rejects(issueHouseholdSession(target.db, access, expires), /membership/);
  await prepare();
  await assert.rejects(prepare(), /duplicate key/);
  assert.equal(await count("household_memberships"), 2); // Seed plus exporting member only.
  assert.equal(await count("receipt_sources"), 0);
  assert.equal(await count("household_sessions"), 0);
  const oldSession = await target.app.inject({ method: "GET", url: "/session", headers: { authorization: "Bearer " + old.token } });
  assert.equal(oldSession.statusCode, 401);
  const fresh = await issueHouseholdSession(target.db, access, expires);
  const auth = { authorization: "Bearer " + fresh.token };
  const staged = await stageImportArchive(target.app, archive, auth);
  const finalize = () => target.app.inject({
    method: "POST", url: `/household/transfer/imports/${staged.sessionId}/finalize`, headers: auth,
  });
  // Simulate sign-out after the request passes authentication but before its database write.
  const persist = destination.persistStream!;
  destination.persistStream = async (...args) => {
    const stored = await persist(...args);
    await revokeHouseholdSession(target.db, fresh.token);
    return stored;
  };
  const denied = await finalize();
  assert.equal(denied.statusCode, 401, denied.body);
  assert.equal(denied.json().result, undefined);
  assert.equal(await count("receipt_sources"), 0);
  assert.equal(await count("household_memberships"), 2);

  destination.persistStream = persist;
  auth.authorization = "Bearer " + (await issueHouseholdSession(target.db, access, expires)).token;
  const imported = await finalize();
  assert.equal(imported.statusCode, 200, imported.body);
  assert.equal((await finalize()).json().result.insertedRecords, 0);
  assert.equal(await count("household_owners"), 0);
  assert.equal(await count("household_invitations"), 0);
  assert.equal(await count("household_sessions"), 2); // Only the two locally issued sessions.
  assert.equal(await count("household_memberships"), 3);
  assert.deepEqual(await destination.read(persisted.storageKey, digest), bytes);
});
