import { nativeReceiptBytes, nativeReceiptSubmission } from "../../testing/nativeReceiptFixture.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { ReceiptDraft } from "@groceries/domain";
import { edekaReceipt } from "@groceries/testing";
import type { Database } from "../../db/database.js";
import { requiredMigrationNames } from "../../db/migrationManifest.js";
import { createTestDatabase } from "../../db/testDatabase.js";
import type { AccessContext } from "../../household/accessContext.js";
import { HOUSEHOLD_BACKUP_KIND } from "../../household/householdBackup.js";
import {
  HOUSEHOLD_TRANSFER_FORMAT_VERSION,
  HOUSEHOLD_TRANSFER_MEDIA_CONTENT,
  HOUSEHOLD_TRANSFER_TABLES,
  decodeHouseholdTransferBackup,
  householdTransferPendingMediaDescriptors,
  streamHouseholdTransferBackup,
} from "../../household/householdTransferBackup.js";
import { createHouseholdTransferPendingState } from "../../household/householdTransferPendingState.js";
import { readHouseholdTransferJson } from "../../household/householdTransferImportJson.js";
import type {
  HouseholdTransferImportReader,
  HouseholdTransferStore,
} from "../../household/householdTransferStoreShared.js";
import { issueHouseholdSession } from "../../household/sessionAccess.js";
import type { P1RouteDependencies } from "../../p1.js";
import { createObjectReceiptMediaStore } from "../../receipts/receiptObjectMediaStore.js";
import { pngUploadBytes } from "../../testing/receiptImageFixtures.js";
import { createWorkerApiApp, workerResponseHasBody } from "../../workerApiApp.js";

const access: AccessContext = {
  householdId: "household:worker-api",
  memberId: "member:worker-api",
};

async function collectReceiptMediaBytes(input: Uint8Array | ReadableStream<Uint8Array>): Promise<Uint8Array> {
  if (input instanceof Uint8Array) return Uint8Array.from(input);
  const reader = input.getReader();
  const chunks: Buffer[] = [];
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      chunks.push(Buffer.from(result.value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

function memoryReceiptMediaStore() {
  const objects = new Map<string, Uint8Array>();
  return createObjectReceiptMediaStore({
    async put(storageKey, bytes) {
      objects.set(storageKey, await collectReceiptMediaBytes(bytes));
    },
    async get(storageKey) {
      const bytes = objects.get(storageKey);
      if (!bytes) return null;
      return {
        async arrayBuffer() {
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        },
      };
    },
  });
}

function routeDependencies(
  overrides: Partial<P1RouteDependencies> = {},
): P1RouteDependencies {
  return {
    allowLegacyAccess: false,
    requireAuthenticatedSession: true,
    receiptMediaStore: memoryReceiptMediaStore(),
    processingOwner: "worker-api-test",
    ...overrides,
  };
}

async function authenticatedHarness() {
  const db = await createTestDatabase();
  await db.query("INSERT INTO households(id, display_name) VALUES($1,$2)", [
    access.householdId,
    "Worker API household",
  ]);
  await db.query("INSERT INTO members(id, display_name) VALUES($1,$2)", [
    access.memberId,
    "Worker API member",
  ]);
  await db.query("INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2)", [
    access.householdId,
    access.memberId,
  ]);
  const session = await issueHouseholdSession(db, access, new Date(Date.now() + 60_000));
  return { db, authorization: `Bearer ${session.token}`, expiresAt: session.expiresAt };
}

function receiptRequest(url: string, authorization: string, bytes: Buffer) {
  const form = new FormData();
  form.append("file", new Blob([Uint8Array.from(bytes)], { type: "image/png" }), "receipt.png");
  return new Request(url, {
    method: "POST",
    headers: { authorization },
    body: form,
  });
}

function extractedDraft(draftId: string): ReceiptDraft {
  return {
    ...edekaReceipt,
    id: draftId,
    parser: { provider: "worker-api-test", version: "worker-v1" },
    lines: edekaReceipt.lines.map((line) => ({ ...line })),
  };
}

const pendingMediaOperationId = "worker-pending-media-001";
const pendingMediaSessionId = "f4f3d9b4-7f6a-4a2d-8a7f-4f4c8f4e3a21";

function pendingPayloadHash(payloadJson: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < payloadJson.length; index += 1) {
    hash ^= payloadJson.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `fnv1a32:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function archiveChunks(
  bytes: Buffer,
  expectedDigest = createHash("sha256").update(bytes).digest("hex"),
  chunkSize = 64 * 1024,
): AsyncIterable<Buffer> {
  return (async function* () {
    const hash = createHash("sha256");
    for (let offset = 0; offset < bytes.length;) {
      const end = Math.min(offset + chunkSize, bytes.length);
      const chunk = bytes.subarray(offset, end);
      hash.update(chunk);
      yield chunk;
      offset = end;
    }
    assert.equal(hash.digest("hex"), expectedDigest, "staged archive reader verifies the complete archive digest");
  })();
}

async function pendingMediaArchive(db: Database, media: Buffer) {
  const sha256 = createHash("sha256").update(media).digest("hex");
  const encoded = media.toString("base64");
  const pendingState = createHouseholdTransferPendingState(access.memberId, [{
    operationId: pendingMediaOperationId,
    kind: "receipt_draft_create",
    payloadJson: "{}",
    payloadHash: pendingPayloadHash("{}"),
    eventAt: "2026-12-17T00:00:00.000Z",
    state: "pending",
    attempts: 0,
    lastError: null,
    createdAt: "2026-12-17T00:00:00.000Z",
  }]);
  const archiveChunks: Buffer[] = [];
  for await (const chunk of streamHouseholdTransferBackup(
    db,
    memoryReceiptMediaStore(),
    access.householdId,
    pendingState,
    new Date("2026-12-17T00:00:00.000Z"),
    [{
      operationId: pendingMediaOperationId,
      kind: "receipt_draft_create",
      sha256,
      sizeBytes: media.length,
      bytesBase64: encoded,
    }],
  )) {
    archiveChunks.push(chunk);
  }
  const archive = Buffer.concat(archiveChunks);
  const archiveSha256 = createHash("sha256").update(archive).digest("hex");
  const encodedStart = archive.indexOf(Buffer.from(encoded));
  assert.notEqual(encodedStart, -1);
  return {
    archive,
    archiveSha256,
    start: encodedStart,
    end: encodedStart + encoded.length,
    sizeBytes: media.length,
    sha256,
    media,
  };
}

function pendingMediaUrl(fixture: Awaited<ReturnType<typeof pendingMediaArchive>>): string {
  return `https://worker.example/household/transfer/imports/${pendingMediaSessionId}`
    + `/pending-media/${pendingMediaOperationId}?start=${fixture.start}&end=${fixture.end}`
    + `&sizeBytes=${fixture.sizeBytes}&sha256=${fixture.sha256}`;
}

function pendingMediaTestBytes(sizeBytes: number): Buffer {
  const bytes = Buffer.allocUnsafe(sizeBytes);
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = (index * 37 + 11) & 0xff;
  return bytes;
}

function pendingMediaTransferStore(
  archive: Buffer,
  readRange: HouseholdTransferImportReader["readRange"],
  expectedArchiveSha256 = createHash("sha256").update(archive).digest("hex"),
): HouseholdTransferStore {
  return {
    async openImport(householdId: string, sessionId: string) {
      assert.equal(householdId, access.householdId);
      assert.equal(sessionId, pendingMediaSessionId);
      return {
        sizeBytes: archive.length,
        chunks: archiveChunks(archive, expectedArchiveSha256),
        readRange,
      };
    },
  } as unknown as HouseholdTransferStore;
}

function pendingMediaRangeReader(
  archive: Buffer,
  options: { pauseAfterFirstChunk?: boolean; corruptOffset?: number } = {},
) {
  let rangeChunksRead = 0;
  let totalRangeChunks = 0;
  let closed = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const readRange: HouseholdTransferImportReader["readRange"] = (rangeStart, rangeEnd, signal) => (async function* () {
    try {
      totalRangeChunks = Math.ceil((rangeEnd - rangeStart) / (64 * 1024));
      let offset = rangeStart;
      while (offset < rangeEnd) {
        signal?.throwIfAborted();
        const next = Math.min(offset + 64 * 1024, rangeEnd);
        const chunk = Buffer.from(archive.subarray(offset, next));
        if (options.corruptOffset !== undefined && options.corruptOffset >= offset && options.corruptOffset < next) {
          const index = options.corruptOffset - offset;
          chunk[index] = chunk[index] === 0x41 ? 0x42 : 0x41;
        }
        rangeChunksRead += 1;
        yield chunk;
        offset = next;
        if (rangeChunksRead === 1 && options.pauseAfterFirstChunk) {
          if (signal) {
            signal.throwIfAborted();
            let abort!: () => void;
            try {
              await Promise.race([
                gate,
                new Promise<void>((resolve) => {
                  abort = () => resolve();
                  signal.addEventListener("abort", abort, { once: true });
                }),
              ]);
              signal.throwIfAborted();
            } finally {
              signal.removeEventListener("abort", abort);
            }
          } else {
            await gate;
          }
        }
      }
    } finally {
      closed = true;
    }
  })();
  return {
    readRange,
    release,
    get rangeChunksRead() { return rangeChunksRead; },
    get totalRangeChunks() { return totalRangeChunks; },
    get closed() { return closed; },
  };
}

async function waitForRangeReaderClose(state: ReturnType<typeof pendingMediaRangeReader>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (state.closed) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("pending-media archive range reader did not close");
}

async function waitForAppClose(getCloseCount: () => number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (getCloseCount() === 1) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(getCloseCount(), 1, "Worker Fastify application closes exactly once");
}

async function waitForRangeReaderPause(state: ReturnType<typeof pendingMediaRangeReader>): Promise<void> {
  let previousCount = state.rangeChunksRead;
  let stableForMs = 0;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (state.rangeChunksRead === previousCount) {
      stableForMs += 10;
      if (stableForMs >= 60) return;
    } else {
      previousCount = state.rangeChunksRead;
      stableForMs = 0;
    }
  }
  assert.fail("pending-media producer did not pause while the response consumer was idle");
}

test("Worker response body handling follows Fetch bodyless-response rules", () => {
  assert.equal(workerResponseHasBody("HEAD", 200), false);
  assert.equal(workerResponseHasBody("GET", 204), false);
  assert.equal(workerResponseHasBody("GET", 205), false);
  assert.equal(workerResponseHasBody("GET", 304), false);
  assert.equal(workerResponseHasBody("GET", 200), true);
  assert.equal(workerResponseHasBody("POST", 201), true);
});

test("Worker API preserves health and readiness payloads", async (context) => {
  const db = await createTestDatabase();
  context.after(() => db.close());
  const app = createWorkerApiApp(db, {
    requiredMigrationNames,
    routeDependencies: routeDependencies(),
  });

  const health = await app.fetch(new Request("https://worker.example/health"));
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), {
    status: "ok",
    service: "groceries-api",
    phase: "P2",
    database: "pglite",
  });

  const ready = await app.fetch(new Request("https://worker.example/ready"));
  assert.equal(ready.status, 200);
  assert.equal(ready.headers.get("cache-control"), "no-store");
  assert.deepEqual(await ready.json(), {
    status: "ready",
    service: "groceries-api",
    database: "pglite",
  });

  const healthHead = await app.fetch(new Request("https://worker.example/health", { method: "HEAD" }));
  assert.equal(healthHead.status, 200);
  assert.equal(await healthHead.text(), "");
});

test("Worker readiness stays privacy-safe when the database is unavailable", async () => {
  const db: Database = {
    kind: "postgres",
    async query() {
      throw new Error("sensitive database failure detail");
    },
    async exec() {},
    async transaction<T>() {
      throw new Error("transaction should not run");
    },
    async close() {},
  };
  const app = createWorkerApiApp(db, {
    requiredMigrationNames: ["001_test.sql"],
    routeDependencies: routeDependencies(),
  });

  const health = await app.fetch(new Request("https://worker.example/health"));
  assert.equal(health.status, 200);

  const ready = await app.fetch(new Request("https://worker.example/ready"));
  assert.equal(ready.status, 503);
  assert.equal(ready.headers.get("cache-control"), "no-store");
  const body = await ready.text();
  assert.deepEqual(JSON.parse(body), {
    status: "unavailable",
    service: "groceries-api",
    database: "postgres",
  });
  assert.equal(body.includes("sensitive database failure detail"), false);
});

test("Worker API exposes the normal authenticated session and pantry routes", async (context) => {
  const { db, authorization, expiresAt } = await authenticatedHarness();
  context.after(() => db.close());
  const app = createWorkerApiApp(db, {
    requiredMigrationNames,
    routeDependencies: routeDependencies(),
  });

  const unauthenticated = await app.fetch(new Request("https://worker.example/pantry"));
  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticated.headers.get("cache-control"), "no-store");

  const session = await app.fetch(new Request("https://worker.example/session", {
    headers: { authorization },
  }));
  assert.equal(session.status, 200);
  assert.equal(session.headers.get("cache-control"), "no-store");
  assert.deepEqual(await session.json(), { ...access, expiresAt });

  const pantry = await app.fetch(new Request("https://worker.example/pantry", {
    headers: { authorization },
  }));
  assert.equal(pantry.status, 200);
  assert.equal(pantry.headers.get("cache-control"), "no-store");
  assert.deepEqual(await pantry.json(), { pantry: [] });
});

test("Worker accepts authenticated native observations without an extractor", async (context) => {
  const { db, authorization } = await authenticatedHarness();
  context.after(() => db.close());
  const app = createWorkerApiApp(db, {
    requiredMigrationNames,
    routeDependencies: routeDependencies(),
  });

  const response = await app.fetch(new Request(
    "https://worker.example/receipt-intakes/worker-intake-001",
    { headers: { authorization } },
  ));
  assert.equal(response.status, 404);
  const request = (auth?: string) => {
    const body = new FormData();
    body.append("metadata", JSON.stringify(nativeReceiptSubmission()));
    body.append("file", new Blob([new Uint8Array(nativeReceiptBytes)], { type: "image/png" }), "receipt.png");
    return new Request("https://worker.example/receipt-drafts/from-observations", {
      method: "POST", headers: auth ? { authorization: auth } : {}, body,
    });
  };
  assert.equal((await app.fetch(request())).status, 401);
  const accepted = await app.fetch(request(authorization));
  const result = await accepted.text();
  assert.equal(accepted.status, 200, result);
  assert.equal(JSON.parse(result).draft.parser.provider, "android-mlkit-latin");
});

test("Worker API allows authenticated manual purchase without an extractor", async (context) => {
  const { db, authorization } = await authenticatedHarness();
  context.after(() => db.close());
  const app = createWorkerApiApp(db, { requiredMigrationNames, routeDependencies: routeDependencies() });
  const request = (auth?: string) => new Request("https://worker.example/receipt-drafts/manual", {
    method: "POST",
    headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) },
    body: JSON.stringify({
      operationId: "worker-manual-purchase-001", storeName: "Manual market", purchasedAt: "2026-12-01T10:00:00.000Z",
      printedTotalMinor: null, lines: [{ label: "Milk", quantity: { value: 1, unit: "l" }, paidMinor: 129 }],
    }),
  });
  assert.equal((await app.fetch(request())).status, 401);
  const response = await app.fetch(request(authorization));
  assert.equal(response.status, 200);
  const result = await response.json() as { draft: ReceiptDraft };
  assert.equal(result.draft.parser.provider, "manual-entry");
  assert.equal(result.draft.printedTotal, null);
  assert.deepEqual(await (await app.fetch(request(authorization))).json(), result);
});

test("pending-media archive fixture passes the production decoder and preserves its exact range", async (context) => {
  const { db } = await authenticatedHarness();
  context.after(() => db.close());
  const fixture = await pendingMediaArchive(db, pendingMediaTestBytes(192 * 1024 + 1));
  const archive = {
    sizeBytes: fixture.archive.length,
    chunks: archiveChunks(fixture.archive, fixture.archiveSha256),
    async *readRange(start: number, end: number) {
      yield fixture.archive.subarray(start, end);
    },
  };

  const decoded = decodeHouseholdTransferBackup(
    await readHouseholdTransferJson(archive),
    access.householdId,
  );
  const [descriptor] = householdTransferPendingMediaDescriptors(decoded, access.memberId);
  assert.ok(descriptor);
  assert.equal(descriptor.operationId, pendingMediaOperationId);
  assert.equal(descriptor.sizeBytes, fixture.sizeBytes);
  assert.equal(descriptor.sha256, fixture.sha256);
  assert.deepEqual(descriptor.archiveRange, { start: fixture.start, end: fixture.end });
});

test("Worker API streams pending media incrementally with backpressure and exact bytes", async (context) => {
  const { db, authorization } = await authenticatedHarness();
  context.after(() => db.close());
  const fixture = await pendingMediaArchive(db, pendingMediaTestBytes(1024 * 1024 + 1));
  const rangeReader = pendingMediaRangeReader(fixture.archive);
  let closeCount = 0;
  const app = createWorkerApiApp(db, {
    requiredMigrationNames,
    routeDependencies: routeDependencies({
      householdTransferStore: pendingMediaTransferStore(
        fixture.archive,
        rangeReader.readRange,
        fixture.archiveSha256,
      ),
    }),
    onAppClose: () => { closeCount += 1; },
  });

  const response = await app.fetch(new Request(pendingMediaUrl(fixture), {
    headers: { authorization },
  }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/octet-stream");
  assert.equal(response.headers.get("content-length"), String(fixture.sizeBytes));
  assert.ok(rangeReader.rangeChunksRead > 0, "the first retained-media bytes are produced before fetch resolves");
  assert.ok(
    rangeReader.rangeChunksRead < rangeReader.totalRangeChunks,
    "the response becomes available before the archive range reader reaches EOF",
  );
  assert.equal(rangeReader.closed, false);
  assert.equal(closeCount, 0, "Fastify remains open while the response is being consumed");

  await waitForRangeReaderPause(rangeReader);
  const bufferedChunks = rangeReader.rangeChunksRead;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(
    rangeReader.rangeChunksRead,
    bufferedChunks,
    "the Worker adapter stops requesting source chunks once its response buffers are full",
  );
  assert.ok(bufferedChunks < rangeReader.totalRangeChunks, "the idle response does not drain the complete archive range");

  assert.ok(response.body);
  const received = await collectReceiptMediaBytes(response.body);
  assert.deepEqual(received, fixture.media);
  assert.equal(rangeReader.rangeChunksRead, rangeReader.totalRangeChunks);
  await waitForRangeReaderClose(rangeReader);
  await waitForAppClose(() => closeCount);
  assert.equal(closeCount, 1, "Fastify shuts down exactly once after normal completion");
  const databaseProbe = await db.query<{ value: number }>("SELECT 1 AS value");
  assert.equal(databaseProbe.rows[0]?.value, 1, "closing the Worker Fastify app leaves its shared database usable");
});

test("Worker API response cancellation aborts pending-media reads and closes Fastify once", async (context) => {
  const { db, authorization } = await authenticatedHarness();
  context.after(() => db.close());
  const fixture = await pendingMediaArchive(db, pendingMediaTestBytes(256 * 1024 + 1));
  const rangeReader = pendingMediaRangeReader(fixture.archive, { pauseAfterFirstChunk: true });
  let closeCount = 0;
  const app = createWorkerApiApp(db, {
    requiredMigrationNames,
    routeDependencies: routeDependencies({
      householdTransferStore: pendingMediaTransferStore(
        fixture.archive,
        rangeReader.readRange,
        fixture.archiveSha256,
      ),
    }),
    onAppClose: () => { closeCount += 1; },
  });

  const response = await app.fetch(new Request(pendingMediaUrl(fixture), {
    headers: { authorization },
  }));
  assert.equal(response.status, 200);
  assert.ok(response.body);
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  assert.ok(first.value && first.value.length > 0);
  assert.equal(rangeReader.rangeChunksRead, 1);
  assert.equal(rangeReader.closed, false);
  assert.equal(closeCount, 0);

  const cancellation = reader.cancel("Worker response consumer disconnected");
  try {
    await waitForRangeReaderClose(rangeReader);
    await cancellation;
  } finally {
    rangeReader.release();
    await cancellation.catch(() => undefined);
  }
  await waitForAppClose(() => closeCount);
  assert.equal(closeCount, 1, "Fastify shuts down exactly once after cancellation");
});

test("Worker API propagates incoming request abort to pending-media reads", async (context) => {
  const { db, authorization } = await authenticatedHarness();
  context.after(() => db.close());
  const fixture = await pendingMediaArchive(db, pendingMediaTestBytes(256 * 1024 + 1));
  const rangeReader = pendingMediaRangeReader(fixture.archive, { pauseAfterFirstChunk: true });
  const controller = new AbortController();
  let closeCount = 0;
  const app = createWorkerApiApp(db, {
    requiredMigrationNames,
    routeDependencies: routeDependencies({
      householdTransferStore: pendingMediaTransferStore(
        fixture.archive,
        rangeReader.readRange,
        fixture.archiveSha256,
      ),
    }),
    onAppClose: () => { closeCount += 1; },
  });

  const response = await app.fetch(new Request(pendingMediaUrl(fixture), {
    headers: { authorization },
    signal: controller.signal,
  }));
  assert.ok(response.body);
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  controller.abort(new Error("Incoming Worker request was cancelled"));
  try {
    await waitForRangeReaderClose(rangeReader);
  } finally {
    rangeReader.release();
    await reader.cancel().catch(() => undefined);
  }
  await waitForAppClose(() => closeCount);
  assert.equal(closeCount, 1);
});

test("Worker API fails a pending-media stream before releasing its final bytes when the digest is wrong", async (context) => {
  const { db, authorization } = await authenticatedHarness();
  context.after(() => db.close());
  const fixture = await pendingMediaArchive(db, pendingMediaTestBytes(256 * 1024 + 1));
  const rangeReader = pendingMediaRangeReader(fixture.archive, {
    corruptOffset: fixture.start + 8,
  });
  let closeCount = 0;
  const app = createWorkerApiApp(db, {
    requiredMigrationNames,
    routeDependencies: routeDependencies({
      householdTransferStore: pendingMediaTransferStore(
        fixture.archive,
        rangeReader.readRange,
        fixture.archiveSha256,
      ),
    }),
    onAppClose: () => { closeCount += 1; },
  });

  const response = await app.fetch(new Request(pendingMediaUrl(fixture), {
    headers: { authorization },
  }));
  assert.equal(response.status, 200);
  assert.ok(response.body);
  const reader = response.body.getReader();
  const received: Buffer[] = [];
  let streamError: unknown;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      received.push(Buffer.from(next.value));
    }
  } catch (error) {
    streamError = error;
  } finally {
    reader.releaseLock();
  }
  assert.ok(streamError instanceof Error, "the Web response exposes the retained-media digest failure");
  assert.ok(Buffer.concat(received).length < fixture.sizeBytes, "the final media bytes are withheld until SHA-256 succeeds");
  await waitForRangeReaderClose(rangeReader);
  await waitForAppClose(() => closeCount);
  assert.equal(closeCount, 1);
});

test("Worker API rejects a corrupted transfer archive before opening its pending-media range", async (context) => {
  const { db, authorization } = await authenticatedHarness();
  context.after(() => db.close());
  const fixture = await pendingMediaArchive(db, pendingMediaTestBytes(64 * 1024 + 1));
  const corruptedArchive = Buffer.from(fixture.archive);
  const exportedAt = corruptedArchive.indexOf(Buffer.from("2026-12-17T00:00:00.000Z"));
  assert.notEqual(exportedAt, -1);
  corruptedArchive[exportedAt] = 0x33;
  const rangeReader = pendingMediaRangeReader(corruptedArchive);
  let closeCount = 0;
  const app = createWorkerApiApp(db, {
    requiredMigrationNames,
    routeDependencies: routeDependencies({
      householdTransferStore: pendingMediaTransferStore(
        corruptedArchive,
        rangeReader.readRange,
        fixture.archiveSha256,
      ),
    }),
    onAppClose: () => { closeCount += 1; },
  });

  const response = await app.fetch(new Request(pendingMediaUrl(fixture), {
    headers: { authorization },
  }));
  assert.equal(response.status, 400);
  assert.equal(rangeReader.rangeChunksRead, 0, "unverified archive bytes are never reread as retained media");
  await response.text();
  await waitForAppClose(() => closeCount);
  assert.equal(closeCount, 1);
});

test("Worker API carries authenticated receipt intake into the normal review route", async (context) => {
  const { db, authorization } = await authenticatedHarness();
  context.after(() => db.close());
  const app = createWorkerApiApp(db, {
    requiredMigrationNames,
    routeDependencies: routeDependencies({
      receiptExtractor: async (image, draftId) => {
        assert.deepEqual(image, pngUploadBytes("worker receipt"));
        return extractedDraft(draftId);
      },
      receiptExtractorIdentity: { provider: "worker-api-test", parserVersion: "worker-v1" },
    }),
  });

  const created = await app.fetch(receiptRequest(
    "https://worker.example/receipt-drafts/from-image?intakeId=worker-intake-001",
    authorization,
    pngUploadBytes("worker receipt"),
  ));
  assert.equal(created.status, 200);
  const createdBody = await created.json() as { draft: ReceiptDraft };
  assert.equal(createdBody.draft.parser.provider, "worker-api-test");

  const status = await app.fetch(new Request(
    "https://worker.example/receipt-intakes/worker-intake-001",
    { headers: { authorization } },
  ));
  assert.equal(status.status, 200);
  const intake = await status.json() as { intake: { state: string } };
  assert.equal(intake.intake.state, "completed");

  const review = await app.fetch(new Request(
    `https://worker.example/receipt-drafts/${encodeURIComponent(createdBody.draft.id)}`,
    { headers: { authorization } },
  ));
  assert.equal(review.status, 200);
  const reviewBody = await review.json() as { draft: ReceiptDraft };
  assert.equal(reviewBody.draft.id, createdBody.draft.id);

  const retried = await app.fetch(new Request(
    "https://worker.example/receipt-intakes/worker-intake-001/retry",
    { method: "POST", headers: { authorization } },
  ));
  assert.equal(retried.status, 200);
  assert.equal((await retried.json() as { draft: ReceiptDraft }).draft.id, createdBody.draft.id);
});
