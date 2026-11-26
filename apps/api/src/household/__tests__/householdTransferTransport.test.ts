import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Database } from "../../db/client.js";
import { createLocalReceiptMediaStore, type ReceiptMediaStore } from "../../receipts/receiptMediaStore.js";
import { createTestServer } from "../../testing/testServer.js";
import {
  createLocalHouseholdTransferStore,
  HOUSEHOLD_TRANSFER_CHUNK_SIZE_BYTES,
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

  const exportResponse = await source.app.inject({
    method: "POST",
    url: "/household/transfer/exports",
    headers: headers(),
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
  assert.equal(finalized.json().result.insertedRecords > 0, true);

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
  const restoredPath = await targetMediaStore.resolvePath(persisted.storageKey, digest);
  assert.deepEqual(await readFile(restoredPath), receiptBytes);

  const replayedFinalize = await target.app.inject({
    method: "POST",
    url: `/household/transfer/imports/${imported.sessionId}/finalize`,
    headers: headers(),
  });
  assert.equal(replayedFinalize.statusCode, 200, replayedFinalize.body);
  assert.equal(replayedFinalize.json().result.insertedRecords, 0);
  const sourceCount = await target.db.query<{ count: number | string }>(
    "SELECT count(*)::int AS count FROM receipt_sources WHERE id=$1",
    [sourceId],
  );
  assert.equal(Number(sourceCount.rows[0]?.count), 1);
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

test("expired staged transfer sessions are removed and cannot be resumed", async (context) => {
  const transferRoot = await mkdtemp(join(tmpdir(), "groceries-transport-expiry-"));
  context.after(() => rm(transferRoot, { recursive: true, force: true }));
  let currentTime = new Date("2026-11-26T01:00:00Z").getTime();
  const store = createLocalHouseholdTransferStore(transferRoot, {
    now: () => new Date(currentTime),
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
});
