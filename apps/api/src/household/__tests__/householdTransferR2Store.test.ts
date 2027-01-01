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

function testBucket(options: { stallChunkBody?: boolean; stallChunkGet?: boolean } = {}) {
  const objects = new Map<string, Uint8Array>();
  let failPublication = false;
  let failResultPublication = false;
  let loseChunkWriteResponseAt: number | undefined;
  let chunkWriteCount = 0;
  let failDelete = false;
  let chunkBodyCancelCount = 0;
  let resolveChunkBodyReadStarted!: () => void;
  const chunkBodyReadStarted = new Promise<void>((resolve) => {
    resolveChunkBodyReadStarted = resolve;
  });
  let resolveChunkBodyCancelled!: () => void;
  const chunkBodyCancelled = new Promise<void>((resolve) => {
    resolveChunkBodyCancelled = resolve;
  });
  let releaseChunkGet!: () => void;
  const chunkGetGate = new Promise<void>((resolve) => {
    releaseChunkGet = resolve;
  });
  let resolveChunkGetStarted!: () => void;
  const chunkGetStarted = new Promise<void>((resolve) => {
    resolveChunkGetStarted = resolve;
  });
  let chunkGetSignaled = false;
  let chunkBodyReadSignaled = false;
  const bucket: R2HouseholdTransferBucket = {
    async put(key, value, options) {
      assert.equal(options.onlyIf.get("If-None-Match"), "*");
      if (objects.has(key)) return null;
      objects.set(key, Uint8Array.from(value));
      if (key.endsWith(".part")) {
        const writeIndex = chunkWriteCount++;
        if (loseChunkWriteResponseAt === writeIndex) throw new Error("chunk write response lost");
      }
      if (failPublication && key.endsWith("/session.json")) throw new Error("publication response lost");
      if (failResultPublication && key.endsWith("/finalized-export")) throw new Error("result response lost");
      return {};
    },
    async get(key) {
      const bytes = objects.get(key);
      if (!bytes) return null;
      const stalledChunk = options.stallChunkBody === true && key.endsWith(".part");
      if (options.stallChunkGet === true && key.endsWith(".part")) {
        if (!chunkGetSignaled) {
          chunkGetSignaled = true;
          resolveChunkGetStarted();
        }
        await chunkGetGate;
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          if (stalledChunk) {
            controller.enqueue(Uint8Array.from(bytes.subarray(0, Math.max(1, Math.ceil(bytes.length / 2)))));
          } else {
            controller.enqueue(Uint8Array.from(bytes));
            controller.close();
          }
        },
        pull() {
          if (stalledChunk && !chunkBodyReadSignaled) {
            chunkBodyReadSignaled = true;
            resolveChunkBodyReadStarted();
          }
        },
        cancel() {
          if (stalledChunk) {
            chunkBodyCancelCount += 1;
            resolveChunkBodyCancelled();
          }
        },
      });
      return {
        size: bytes.length,
        body,
        async arrayBuffer() { return Uint8Array.from(bytes).buffer; },
      };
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
      if (failDelete) throw new Error("chunk cleanup failed");
      for (const key of keys) objects.delete(key);
    },
  };
  return {
    bucket,
    objects,
    losePublicationResponse: () => { failPublication = true; },
    loseResultResponse: () => { failResultPublication = true; },
    loseChunkWriteResponse: (chunkIndex = 0) => { loseChunkWriteResponseAt = chunkIndex; },
    failDelete: () => { failDelete = true; },
    chunkBodyReadStarted,
    chunkBodyCancelled,
    chunkGetStarted,
    releaseChunkGet: () => releaseChunkGet(),
    get chunkBodyCancelCount() { return chunkBodyCancelCount; },
  };
}

test("R2 pending-media range cancellation stops the retained object body stream", async () => {
  const bucketState = testBucket({ stallChunkBody: true });
  const { bucket, chunkBodyReadStarted } = bucketState;
  const store = createR2HouseholdTransferStore(bucket);
  const archive = Buffer.from("pending-media-range");
  const transfer = await store.createImport(householdId, {
    sizeBytes: archive.length,
    sha256: sha256(archive),
  });
  await store.writeImportChunk(householdId, transfer.sessionId, 0, archive);
  const reader = await store.openImport(householdId, transfer.sessionId);
  const controller = new AbortController();
  const pendingRead = reader.readRange(0, archive.length, controller.signal)[Symbol.asyncIterator]().next();

  await chunkBodyReadStarted;
  controller.abort(new Error("pending-media consumer disconnected"));

  await assert.rejects(pendingRead, /pending-media consumer disconnected/);
  assert.equal(bucketState.chunkBodyCancelCount, 1, "the R2 object body stream is cancelled exactly once");
});

test("R2 pending-media cancellation stops waiting for a pending object lookup and cancels its late body", async () => {
  const bucketState = testBucket({ stallChunkBody: true, stallChunkGet: true });
  const store = createR2HouseholdTransferStore(bucketState.bucket);
  const archive = Buffer.from("pending-media-range");
  const transfer = await store.createImport(householdId, {
    sizeBytes: archive.length,
    sha256: sha256(archive),
  });
  await store.writeImportChunk(householdId, transfer.sessionId, 0, archive);
  const reader = await store.openImport(householdId, transfer.sessionId);
  const controller = new AbortController();
  const pendingRead = reader.readRange(0, archive.length, controller.signal)[Symbol.asyncIterator]().next();

  await bucketState.chunkGetStarted;
  controller.abort(new Error("pending-media consumer disconnected during R2 lookup"));

  await assert.rejects(pendingRead, /pending-media consumer disconnected during R2 lookup/);
  assert.equal(bucketState.chunkBodyCancelCount, 0, "the object body has not arrived yet");
  bucketState.releaseChunkGet();
  await bucketState.chunkBodyCancelled;
  assert.equal(bucketState.chunkBodyCancelCount, 1, "a late R2 object body is cancelled exactly once");
});

test("R2 finalization reuses the winning export after concurrent calls and a lost response", async () => {
  const { bucket, objects, loseResultResponse } = testBucket();
  let time = Date.now();
  const options = { now: () => new Date(time), ttlMs: 1000 };
  const source = createR2HouseholdTransferStore(bucket, options);
  const reopened = createR2HouseholdTransferStore(bucket, options);
  const scope = "export-input:member";
  const input = Buffer.from("staged input");
  const session = await source.createImport(scope, { sizeBytes: input.length, sha256: sha256(input) });
  const id = session.sessionId;
  const resultKey = `${id}/finalized-export`;
  const failBuild = async () => { throw new Error("unexpected rebuild"); };
  await assert.rejects(source.finalizeExportInput(scope, id, householdId, failBuild), /incomplete/);
  await source.writeImportChunk(scope, id, 0, input);
  await assert.rejects(source.finalizeExportInput(scope, id, householdId, failBuild), /unexpected rebuild/);
  assert.equal(objects.has(resultKey), false);

  let entered = 0;
  let release!: () => void;
  const bothEntered = new Promise<void>((resolve) => { release = resolve; });
  const finalize = (store: typeof source, output: Buffer) => store.finalizeExportInput(scope, id, householdId, async (reader) => {
    const chunks: Buffer[] = [];
    for await (const chunk of reader.chunks) chunks.push(chunk);
    assert.deepEqual(Buffer.concat(chunks), input);
    if (++entered === 2) release();
    await bothEntered;
    return output;
  });
  const first = Buffer.from("first archive");
  const second = Buffer.from("second archive");
  loseResultResponse();
  const results = await Promise.allSettled([finalize(source, first), finalize(reopened, second)]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  const rejected = results.find((result) => result.status === "rejected");
  assert.match(String(rejected?.status === "rejected" && rejected.reason), /result response lost/);
  const winner = await reopened.finalizeExportInput(scope, id, householdId, failBuild);
  for (const result of results) if (result.status === "fulfilled") assert.deepEqual(result.value, winner);
  assert.equal(winner.sessionId, Buffer.from(objects.get(resultKey)!).toString());
  const archive = (await reopened.readExportChunk(householdId, winner.sessionId, 0)).buffer;
  assert.ok(archive.equals(first) || archive.equals(second));
  assert.equal(winner.sha256, sha256(archive));
  await assert.rejects(reopened.finalizeExportInput("other-member", id, householdId, failBuild), HouseholdTransferSessionNotFoundError);
  await assert.rejects(reopened.finalizeExportInput(scope, id, otherHousehold, failBuild), HouseholdTransferSessionNotFoundError);
  time += 1000;
  await assert.rejects(reopened.finalizeExportInput(scope, id, householdId, failBuild), HouseholdTransferSessionNotFoundError);
});

test("R2 finalization rejects corrupted input and expiration during building", async () => {
  const { bucket, objects } = testBucket();
  let time = Date.now();
  const store = createR2HouseholdTransferStore(bucket, { now: () => new Date(time), ttlMs: 1000 });
  const input = Buffer.from("x");
  const session = await store.createImport(householdId, { sizeBytes: 1, sha256: sha256(input) });
  const id = session.sessionId;
  await store.writeImportChunk(householdId, id, 0, input);
  const build = async (reader: Awaited<ReturnType<typeof store.openImport>>) => {
    for await (const chunk of reader.chunks) assert.equal(chunk.length, 1);
    return Buffer.from("archive");
  };
  objects.set(`${id}/chunks/0.part`, Buffer.from("y"));
  await assert.rejects(store.finalizeExportInput(householdId, id, householdId, build), /SHA-256/);
  assert.equal(objects.has(`${id}/finalized-export`), false);
  objects.set(`${id}/chunks/0.part`, input);
  await assert.rejects(store.finalizeExportInput(householdId, id, householdId, async (reader) => {
    const archive = await build(reader);
    time += 1000;
    return archive;
  }), HouseholdTransferSessionNotFoundError);
  assert.equal(objects.has(`${id}/finalized-export`), false);
});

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
  await assert.rejects(reopened.openImport(householdId, session.sessionId), HouseholdTransferSessionConflictError);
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

  const competingSession = await source.createImport(householdId, {
    sizeBytes: first.length,
    sha256: sha256(first),
  });
  const competingPayload = Buffer.alloc(chunkSize, 0x37);
  const competingWrites = await Promise.allSettled([
    source.writeImportChunk(householdId, competingSession.sessionId, 0, first),
    reopened.writeImportChunk(householdId, competingSession.sessionId, 0, competingPayload),
  ]);
  assert.equal(competingWrites.filter((result) => result.status === "fulfilled").length, 1);
  const winnerIndex = competingWrites[0]?.status === "fulfilled" ? 0 : 1;
  const winningPayload = winnerIndex === 0 ? first : competingPayload;
  const losingPayload = winnerIndex === 0 ? competingPayload : first;
  const rejected = competingWrites[1 - winnerIndex];
  assert.equal(rejected?.status, "rejected");
  if (rejected?.status === "rejected") {
    assert.ok(rejected.reason instanceof HouseholdTransferSessionConflictError);
  }
  assert.deepEqual(
    Buffer.from(objects.get(`${competingSession.sessionId}/chunks/0.part`) ?? []),
    winningPayload,
  );
  await reopened.writeImportChunk(householdId, competingSession.sessionId, 0, winningPayload);
  await assert.rejects(
    reopened.writeImportChunk(householdId, competingSession.sessionId, 0, losingPayload),
    HouseholdTransferSessionConflictError,
  );

  objects.set(`${session.sessionId}/chunks/1.part`, Uint8Array.from(first));
  const corrupt = await reopened.openImport(householdId, session.sessionId);
  let received = 0;
  await assert.rejects(async () => {
    for await (const chunk of corrupt.chunks) received += chunk.length;
  }, /SHA-256/);
  assert.equal(received, expected.length);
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

  const inFlight = await store.createImport(householdId, {
    sizeBytes: 1,
    sha256: sha256(Buffer.from("x")),
  });
  time += 999;
  const expiryDuringUploadBucket: R2HouseholdTransferBucket = {
    async put(key, value, options) {
      if (key.endsWith("/chunks/0.part")) time += 2;
      return bucket.put(key, value, options);
    },
    get: (key) => bucket.get(key),
    list: (options) => bucket.list(options),
    delete: (keys) => bucket.delete(keys),
  };
  const expiryDuringUploadStore = createR2HouseholdTransferStore(expiryDuringUploadBucket, {
    now: () => new Date(time),
    ttlMs: 1000,
  });
  await expiryDuringUploadStore.writeImportChunk(householdId, inFlight.sessionId, 0, Buffer.from("x"));
  await assert.rejects(
    expiryDuringUploadStore.importStatus(householdId, inFlight.sessionId),
    HouseholdTransferSessionNotFoundError,
  );

  losePublicationResponse();
  await assert.rejects(store.createExport(householdId, Buffer.from("ambiguous")), /publication response lost/);
  const newMetadata = [...objects.keys()].find((key) => key.endsWith("session.json")
    && !key.startsWith(exported.sessionId)
    && !key.startsWith(imported.sessionId)
    && !key.startsWith(inFlight.sessionId));
  assert.ok(newMetadata);
  const id = newMetadata.split("/")[0]!;
  assert.equal((await store.readExportChunk(householdId, id, 0)).buffer.toString(), "ambiguous");
});

test("R2 export removes all staged chunks when a later chunk write response is lost", async () => {
  const { bucket, objects, loseChunkWriteResponse } = testBucket();
  loseChunkWriteResponse(1);
  const store = createR2HouseholdTransferStore(bucket);

  await assert.rejects(
    store.createExport(householdId, Buffer.alloc(chunkSize * 2)),
    /chunk write response lost/,
  );
  assert.equal(objects.size, 0);
});

test("R2 export waits for an outstanding PUT before cleaning up after cancellation", async () => {
  const state = testBucket();
  const controller = new AbortController();
  const reason = new Error("export disconnected during PUT");
  let started!: () => void;
  let release!: () => void;
  const putStarted = new Promise<void>((resolve) => { started = resolve; });
  const putGate = new Promise<void>((resolve) => { release = resolve; });
  const deleted: string[][] = [];
  const bucket: R2HouseholdTransferBucket = {
    ...state.bucket,
    async put(key, value, options) {
      if (key.endsWith(".part")) {
        started();
        await putGate;
      }
      return state.bucket.put(key, value, options);
    },
    async delete(keys) {
      deleted.push([...keys]);
      return state.bucket.delete(keys);
    },
  };
  const exportResult = createR2HouseholdTransferStore(bucket).createExport(
    householdId, Buffer.from("staged archive"), controller.signal,
  );
  await putStarted;
  controller.abort(reason);
  assert.equal(deleted.length, 0);
  release();
  await assert.rejects(exportResult, (error: unknown) => error === reason);
  assert.equal(deleted.length, 1);
  assert.equal(deleted[0]?.length, 1);
  assert.equal(state.objects.size, 0);
});

test("R2 export never deletes an object owned by a conflicting conditional write", async () => {
  const state = testBucket();
  const owned = Buffer.from("another operation's chunk");
  const bucket: R2HouseholdTransferBucket = {
    ...state.bucket,
    async put(key, value, options) {
      if (key.endsWith(".part")) state.objects.set(key, owned);
      return state.bucket.put(key, value, options);
    },
    async delete() {
      throw new Error("conflicting object must not be deleted");
    },
  };
  await assert.rejects(
    createR2HouseholdTransferStore(bucket).createExport(householdId, Buffer.from("archive")),
    HouseholdTransferSessionConflictError,
  );
  assert.deepEqual([...state.objects.values()].map((value) => Buffer.from(value)), [owned]);
});

test("R2 export exposes cleanup failure while preserving the producer failure", async () => {
  const { bucket, objects, failDelete } = testBucket();
  failDelete();
  const store = createR2HouseholdTransferStore(bucket);
  const producerError = new Error("producer failed");

  await assert.rejects(
    store.createExport(householdId, (async function* () {
      yield Buffer.alloc(chunkSize);
      throw producerError;
    })()),
    (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors[0], producerError);
      assert.match(String(error.errors[1]), /chunk cleanup failed/);
      return true;
    },
  );
  assert.equal(objects.size, 1);
  assert.ok([...objects.keys()].every((key) => key.endsWith(".part")));
});
