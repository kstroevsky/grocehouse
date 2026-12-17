import assert from "node:assert/strict";
import test from "node:test";
import type { ReceiptDraft } from "@groceries/domain";
import { edekaReceipt } from "@groceries/testing";
import type { Database } from "../../db/database.js";
import { createTestDatabase } from "../../db/testDatabase.js";
import type { AccessContext } from "../../household/accessContext.js";
import type { ReceiptMediaObjectStore } from "../../receipts/receiptObjectMediaStore.js";
import { createRemoteReceiptExtractionStrategy } from "../../receipts/remoteReceiptExtractor.js";
import { pngUploadBytes } from "../../testing/receiptImageFixtures.js";
import { createWorkerReceiptExtractionService } from "../../workerReceiptRuntime.js";

const access: AccessContext = {
  householdId: "household:worker-runtime",
  memberId: "member:worker-runtime",
};

async function collectReceiptMediaBytes(input: Uint8Array | ReadableStream<Uint8Array>): Promise<Buffer> {
  if (input instanceof Uint8Array) return Buffer.from(input);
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

function memoryObjectStore(objects: Map<string, Buffer>): ReceiptMediaObjectStore {
  return {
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
  };
}

function extractedDraft(draftId: string): ReceiptDraft {
  return {
    ...edekaReceipt,
    id: draftId,
    parser: { provider: "worker-test", version: "worker-v1" },
    lines: edekaReceipt.lines.map((line) => ({ ...line })),
  };
}

async function seedWorkerRuntimeAccess(db: Database): Promise<void> {
  await db.query("INSERT INTO households(id, display_name) VALUES($1,$2)", [
    access.householdId,
    "Worker runtime household",
  ]);
  await db.query("INSERT INTO members(id, display_name) VALUES($1,$2)", [
    access.memberId,
    "Worker runtime member",
  ]);
  await db.query("INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2)", [
    access.householdId,
    access.memberId,
  ]);
}

test("Worker receipt runtime resumes retained media after restart without duplicating the draft", async (context) => {
  const db = await createTestDatabase();
  context.after(() => db.close());
  await seedWorkerRuntimeAccess(db);

  const bytes = pngUploadBytes("durable worker receipt");
  const objects = new Map<string, Buffer>();
  const objectStore = memoryObjectStore(objects);
  const intakeId = "worker-runtime-intake-001";
  const failingRuntime = createWorkerReceiptExtractionService(db, {
    objectStore,
    processingOwner: "worker-runtime-first",
    strategies: [{
      identity: { provider: "worker-test", parserVersion: "worker-v1" },
      async extractor(image) {
        assert.deepEqual(image, bytes);
        throw new Error("simulated inference interruption");
      },
    }],
  });

  await failingRuntime.acceptImageIntake(access, {
    intakeId,
    originalName: "receipt.png",
    contentType: "image/png",
    buffer: bytes,
  });
  await assert.rejects(
    failingRuntime.extractAcceptedReceipt(access, intakeId),
    (error: Error & { statusCode?: number }) => error.statusCode === 422,
  );
  assert.equal(objects.size, 1);

  let successfulExtractions = 0;
  const restartedRuntime = createWorkerReceiptExtractionService(db, {
    objectStore,
    processingOwner: "worker-runtime-second",
    strategies: [{
      identity: { provider: "worker-test", parserVersion: "worker-v1" },
      async extractor(image, draftId) {
        assert.deepEqual(image, bytes);
        successfulExtractions += 1;
        return extractedDraft(draftId);
      },
    }],
  });

  await restartedRuntime.ensureIntake(access.householdId, intakeId);
  const recovered = await restartedRuntime.extractAcceptedReceipt(access, intakeId);
  assert.equal(recovered.parser.provider, "worker-test");
  assert.equal(successfulExtractions, 1);

  const secondRestart = createWorkerReceiptExtractionService(db, {
    objectStore,
    processingOwner: "worker-runtime-third",
    strategies: [{
      identity: { provider: "worker-test", parserVersion: "worker-v1" },
      async extractor(_image, draftId) {
        successfulExtractions += 1;
        return extractedDraft(draftId);
      },
    }],
  });
  const replayed = await secondRestart.extractAcceptedReceipt(access, intakeId);
  assert.equal(replayed.id, recovered.id);
  assert.equal(successfulExtractions, 1);

  const counts = await db.query<{
    intakes: number | string;
    sources: number | string;
    drafts: number | string;
    attempts: number | string;
  } & Record<string, unknown>>(
    `SELECT
       (SELECT count(*) FROM receipt_intakes WHERE household_id=$1 AND client_intake_id=$2) AS intakes,
       (SELECT count(*) FROM receipt_sources WHERE household_id=$1) AS sources,
       (SELECT count(*) FROM receipt_drafts WHERE household_id=$1) AS drafts,
       (SELECT count(*) FROM receipt_extraction_attempts
          WHERE intake_id=(SELECT id FROM receipt_intakes WHERE household_id=$1 AND client_intake_id=$2)) AS attempts`,
    [access.householdId, intakeId],
  );
  assert.deepEqual(
    Object.fromEntries(Object.entries(counts.rows[0] ?? {}).map(([key, value]) => [key, Number(value)])),
    { intakes: 1, sources: 1, drafts: 1, attempts: 2 },
  );
});

test("Worker remote extraction failure leaves authoritative receipt effects empty and retryable", async (context) => {
  const db = await createTestDatabase();
  context.after(() => db.close());
  await seedWorkerRuntimeAccess(db);

  const bytes = pngUploadBytes("remote worker receipt failure");
  const intakeId = "worker-runtime-remote-failure-001";
  const runtime = createWorkerReceiptExtractionService(db, {
    objectStore: memoryObjectStore(new Map()),
    processingOwner: "worker-runtime-remote-failure",
    strategies: [createRemoteReceiptExtractionStrategy({
      endpoint: "https://inference.example/receipts/extract",
      identity: { provider: "remote-receipt-test", parserVersion: "remote-parser-v1" },
      async fetcher() {
        return new Response("upstream unavailable", { status: 503 });
      },
    })],
  });

  await runtime.acceptImageIntake(access, {
    intakeId,
    originalName: "receipt.png",
    contentType: "image/png",
    buffer: bytes,
  });
  await assert.rejects(
    runtime.extractAcceptedReceipt(access, intakeId),
    (error: Error & { statusCode?: number }) => error.statusCode === 422,
  );

  const intake = await runtime.readIntake(access.householdId, intakeId) as {
    state: string;
    attempts: number;
  };
  assert.equal(intake.state, "failed");
  assert.equal(intake.attempts, 1);

  const counts = await db.query<Record<string, number | string>>(
    `SELECT
       (SELECT count(*) FROM receipt_drafts WHERE household_id=$1) AS drafts,
       (SELECT count(*) FROM purchases WHERE household_id=$1) AS purchases,
       (SELECT count(*) FROM stock_movements WHERE household_id=$1) AS movements,
       (SELECT count(*) FROM price_observations WHERE household_id=$1) AS prices`,
    [access.householdId],
  );
  assert.deepEqual(
    Object.fromEntries(Object.entries(counts.rows[0] ?? {}).map(([key, value]) => [key, Number(value)])),
    { drafts: 0, purchases: 0, movements: 0, prices: 0 },
  );
});

test("Worker receipt runtime fails safely when retained object media is missing", async (context) => {
  const db = await createTestDatabase();
  context.after(() => db.close());
  await seedWorkerRuntimeAccess(db);

  const bytes = pngUploadBytes("missing worker media");
  const objects = new Map<string, Buffer>();
  const runtime = createWorkerReceiptExtractionService(db, {
    objectStore: memoryObjectStore(objects),
    processingOwner: "worker-runtime-missing-media",
    strategies: [{
      identity: { provider: "worker-test", parserVersion: "worker-v1" },
      async extractor() {
        assert.fail("extractor must not run without retained source media");
      },
    }],
  });
  const intakeId = "worker-runtime-missing-media-001";
  await runtime.acceptImageIntake(access, {
    intakeId,
    originalName: "receipt.png",
    contentType: "image/png",
    buffer: bytes,
  });
  assert.equal(objects.size, 1);
  objects.clear();

  await assert.rejects(
    runtime.extractAcceptedReceipt(access, intakeId),
    (error: Error & { statusCode?: number }) => (
      error.statusCode === 500
      && error.message === "Stored receipt source is unavailable or corrupted"
    ),
  );
  const intake = await runtime.readIntake(access.householdId, intakeId) as {
    state: string;
    attempts: number;
  };
  assert.equal(intake.state, "failed");
  assert.equal(intake.attempts, 0);

  const counts = await db.query<{
    drafts: number | string;
    attempts: number | string;
  } & Record<string, unknown>>(
    `SELECT
       (SELECT count(*) FROM receipt_drafts WHERE household_id=$1) AS drafts,
       (SELECT count(*) FROM receipt_extraction_attempts WHERE household_id=$1) AS attempts`,
    [access.householdId],
  );
  assert.deepEqual(
    Object.fromEntries(Object.entries(counts.rows[0] ?? {}).map(([key, value]) => [key, Number(value)])),
    { drafts: 0, attempts: 0 },
  );
});

test("Worker receipt runtime prevents concurrent duplicate dispatch across runtime instances", async (context) => {
  const db = await createTestDatabase();
  context.after(() => db.close());
  await seedWorkerRuntimeAccess(db);

  const bytes = pngUploadBytes("duplicate worker dispatch");
  const objects = new Map<string, Buffer>();
  const objectStore = memoryObjectStore(objects);
  const intakeId = "worker-runtime-concurrent-001";
  let firstExtractions = 0;
  let secondExtractions = 0;
  let releaseFirstExtraction!: () => void;
  let markFirstExtractionStarted!: () => void;
  const firstExtractionStarted = new Promise<void>((resolve) => {
    markFirstExtractionStarted = resolve;
  });
  const holdFirstExtraction = new Promise<void>((resolve) => {
    releaseFirstExtraction = resolve;
  });
  const firstRuntime = createWorkerReceiptExtractionService(db, {
    objectStore,
    processingOwner: "worker-runtime-concurrent-first",
    strategies: [{
      identity: { provider: "worker-test", parserVersion: "worker-v1" },
      async extractor(image, draftId) {
        assert.deepEqual(image, bytes);
        firstExtractions += 1;
        markFirstExtractionStarted();
        await holdFirstExtraction;
        return extractedDraft(draftId);
      },
    }],
  });
  const secondRuntime = createWorkerReceiptExtractionService(db, {
    objectStore,
    processingOwner: "worker-runtime-concurrent-second",
    strategies: [{
      identity: { provider: "worker-test", parserVersion: "worker-v1" },
      async extractor(_image, draftId) {
        secondExtractions += 1;
        return extractedDraft(draftId);
      },
    }],
  });
  await firstRuntime.acceptImageIntake(access, {
    intakeId,
    originalName: "receipt.png",
    contentType: "image/png",
    buffer: bytes,
  });

  const first = firstRuntime.extractAcceptedReceipt(access, intakeId);
  await firstExtractionStarted;
  await assert.rejects(
    secondRuntime.extractAcceptedReceipt(access, intakeId),
    (error: Error & { statusCode?: number }) => (
      error.statusCode === 503
      && error.message === "Receipt intake extraction is already in progress"
    ),
  );
  releaseFirstExtraction();
  const completed = await first;
  const replayed = await secondRuntime.extractAcceptedReceipt(access, intakeId);

  assert.equal(replayed.id, completed.id);
  assert.equal(firstExtractions, 1);
  assert.equal(secondExtractions, 0);
  const counts = await db.query<{
    intakes: number | string;
    drafts: number | string;
    attempts: number | string;
  } & Record<string, unknown>>(
    `SELECT
       (SELECT count(*) FROM receipt_intakes WHERE household_id=$1 AND client_intake_id=$2) AS intakes,
       (SELECT count(*) FROM receipt_drafts WHERE household_id=$1) AS drafts,
       (SELECT count(*) FROM receipt_extraction_attempts WHERE household_id=$1) AS attempts`,
    [access.householdId, intakeId],
  );
  assert.deepEqual(
    Object.fromEntries(Object.entries(counts.rows[0] ?? {}).map(([key, value]) => [key, Number(value)])),
    { intakes: 1, drafts: 1, attempts: 1 },
  );
});
