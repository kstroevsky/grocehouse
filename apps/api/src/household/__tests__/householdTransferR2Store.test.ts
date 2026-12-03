import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createR2HouseholdTransferStore, type R2HouseholdTransferBucket } from "../householdTransferR2Store.js";
import {
  HOUSEHOLD_TRANSFER_CHUNK_SIZE_BYTES as chunkSize,
  HOUSEHOLD_TRANSFER_MAX_ARCHIVE_BYTES,
  HouseholdTransferArchiveTooLargeError,
  HouseholdTransferSessionConflictError,
  HouseholdTransferSessionNotFoundError,
  HouseholdTransferSessionValidationError,
} from "../householdTransferStoreShared.js";

const householdId = "household:transfer";
const otherHousehold = "household:other";
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function testBucket() {
  const objects = new Map<string, Uint8Array>();
  let failPublication = false;
  const bucket: R2HouseholdTransferBucket = {
    async put(key, value, options) {
      assert.equal(options.onlyIf.get("If-None-Match"), "*");
      if (objects.has(key)) return null;
      objects.set(key, Uint8Array.from(value));
      if (failPublication && key.endsWith("/session.json")) throw new Error("publication response lost");
      return {};
    },
    async get(key) {
      const bytes = objects.get(key);
      return bytes ? { size: bytes.length, async arrayBuffer() { return Uint8Array.from(bytes).buffer; } } : null;
    },
    async list({ prefix, cursor }) {
      const keys = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
      const offset = Number(cursor ?? 0);
      const next = offset + 1;
      return {
        objects: keys.slice(offset, next).map((key) => ({ key })),
        truncated: next < keys.length,
        ...(next < keys.length ? { cursor: String(next) } : {}),
      };
    },
    async delete(keys) {
      for (const key of keys) objects.delete(key);
    },
  };
  return { bucket, objects, losePublicationResponse: () => { failPublication = true; } };
}

test("R2 staging streams exact chunks and publishes metadata last", async () => {
  const { bucket, objects } = testBucket();
  const source = createR2HouseholdTransferStore(bucket);
  const first = Buffer.alloc(chunkSize - 1, 0xab);
  const second = Buffer.alloc(chunkSize + 3, 0xcd);
  const expected = Buffer.concat([first, second]);
  const exported = await source.createExport(householdId, (async function* () {
    yield first;
    assert.equal(objects.size, 0);
    yield second;
    assert.equal(objects.size, 2);
    assert.ok([...objects.keys()].every((key) => key.endsWith(".part")));
  })());
  assert.equal(exported.sizeBytes, expected.length);
  assert.equal(exported.sha256, sha256(expected));
  assert.equal(exported.chunkCount, 3);
  assert.equal(objects.size, 4);
  const reopened = createR2HouseholdTransferStore(bucket);
  assert.deepEqual(await reopened.exportStatus(householdId, exported.sessionId), exported);
  const chunks = [];
  for (let index = 0; index < exported.chunkCount; index += 1) {
    const chunk = await reopened.readExportChunk(householdId, exported.sessionId, index);
    assert.equal(chunk.descriptor.sha256, sha256(chunk.buffer));
    chunks.push(chunk.buffer);
  }
  assert.deepEqual(Buffer.concat(chunks), expected);
  await assert.rejects(reopened.exportStatus(otherHousehold, exported.sessionId), HouseholdTransferSessionNotFoundError);
  await assert.rejects(reopened.importStatus(householdId, exported.sessionId), HouseholdTransferSessionNotFoundError);
  await assert.rejects(reopened.readExportChunk(householdId, exported.sessionId, 3), HouseholdTransferSessionValidationError);
});

test("R2 import survives independent stores, paginated listing, concurrent replay and conflict", async () => {
  const { bucket, objects } = testBucket();
  const first = Buffer.alloc(chunkSize, 0xa5);
  const second = Buffer.alloc(chunkSize, 0x5a);
  const third = Buffer.from("ä 🧀");
  const expected = Buffer.concat([first, second, third]);
  const source = createR2HouseholdTransferStore(bucket);
  const session = await source.createImport(householdId, { sizeBytes: expected.length, sha256: sha256(expected) });
  assert.deepEqual(session.missingChunkIndexes, [0, 1, 2]);
  const reopened = createR2HouseholdTransferStore(bucket);
  await assert.rejects(reopened.writeImportChunk(otherHousehold, session.sessionId, 0, first), HouseholdTransferSessionNotFoundError);
  await assert.rejects(reopened.readCompleteImport(householdId, session.sessionId), HouseholdTransferSessionConflictError);
  await assert.rejects(reopened.writeImportChunk(householdId, session.sessionId, 0, third), HouseholdTransferSessionValidationError);
  const writes = await Promise.all([
    source.writeImportChunk(householdId, session.sessionId, 0, first),
    reopened.writeImportChunk(householdId, session.sessionId, 0, first),
  ]);
  assert.deepEqual(writes[0], writes[1]);
  await assert.rejects(reopened.writeImportChunk(householdId, session.sessionId, 0, second), HouseholdTransferSessionConflictError);
  await reopened.writeImportChunk(householdId, session.sessionId, 2, third);
  assert.deepEqual((await source.importStatus(householdId, session.sessionId)).missingChunkIndexes, [1]);
  await source.writeImportChunk(householdId, session.sessionId, 1, second);
  assert.deepEqual((await reopened.importStatus(householdId, session.sessionId)).receivedChunkIndexes, [0, 1, 2]);
  await assert.rejects(reopened.openImport(otherHousehold, session.sessionId), HouseholdTransferSessionNotFoundError);
  const reader = await reopened.openImport(householdId, session.sessionId);
  assert.equal(reader.sizeBytes, expected.length);
  const chunks: Buffer[] = [];
  for await (const chunk of reader.chunks) chunks.push(chunk);
  assert.deepEqual(chunks, [first, second, third]);
  assert.deepEqual(await reopened.readCompleteImport(householdId, session.sessionId), expected);
  objects.set(`${session.sessionId}/chunks/1.part`, Uint8Array.from(first));
  const corrupt = await reopened.openImport(householdId, session.sessionId);
  let received = 0;
  await assert.rejects(async () => {
    for await (const chunk of corrupt.chunks) received += chunk.length;
  }, /SHA-256/);
  assert.equal(received, expected.length);
  await assert.rejects(reopened.readCompleteImport(householdId, session.sessionId), /SHA-256/);
});

test("R2 sessions expire logically and failed exports are never partially published", async () => {
  const { bucket, objects, losePublicationResponse } = testBucket();
  let time = Date.now();
  const store = createR2HouseholdTransferStore(bucket, { now: () => new Date(time), ttlMs: 1000 });
  await assert.rejects(store.createExport(householdId, (async function* () {
    yield Buffer.alloc(chunkSize);
    throw new Error("producer failed");
  })()), /producer failed/);
  assert.equal(objects.size, 0);
  await assert.rejects(store.createExport(householdId, (async function* () {})()), HouseholdTransferSessionValidationError);
  await assert.rejects(store.createExport(householdId, (async function* () {
    yield Buffer.alloc(chunkSize);
    yield Buffer.allocUnsafe(HOUSEHOLD_TRANSFER_MAX_ARCHIVE_BYTES);
  })()), HouseholdTransferArchiveTooLargeError);
  assert.equal(objects.size, 0);
  const exported = await store.createExport(householdId, Buffer.from("archive"));
  const imported = await store.createImport(householdId, { sizeBytes: 1, sha256: sha256(Buffer.from("x")) });
  time += 1000;
  await assert.rejects(store.exportStatus(householdId, exported.sessionId), HouseholdTransferSessionNotFoundError);
  await assert.rejects(store.writeImportChunk(householdId, imported.sessionId, 0, Buffer.from("x")), HouseholdTransferSessionNotFoundError);
  // Physical reclamation is the responsibility of the private bucket lifecycle.
  assert.equal(objects.size, 3);
  losePublicationResponse();
  await assert.rejects(store.createExport(householdId, Buffer.from("ambiguous")), /publication response lost/);
  const newMetadata = [...objects.keys()].find((key) => key.endsWith("session.json") && !key.startsWith(exported.sessionId) && !key.startsWith(imported.sessionId));
  assert.ok(newMetadata);
  const id = newMetadata.split("/")[0]!;
  assert.equal((await store.readExportChunk(householdId, id, 0)).buffer.toString(), "ambiguous");
});
