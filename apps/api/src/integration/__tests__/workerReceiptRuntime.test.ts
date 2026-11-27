import assert from "node:assert/strict";
import test from "node:test";
import type { ReceiptDraft } from "@groceries/domain";
import { edekaReceipt } from "@groceries/testing";
import { createTestDatabase } from "../../db/testDatabase.js";
import type { AccessContext } from "../../household/accessContext.js";
import type { ReceiptMediaObjectStore } from "../../receipts/receiptObjectMediaStore.js";
import { pngUploadBytes } from "../../testing/receiptImageFixtures.js";
import { createWorkerReceiptExtractionService } from "../../workerReceiptRuntime.js";

const access: AccessContext = {
  householdId: "household:worker-runtime",
  memberId: "member:worker-runtime",
};

function memoryObjectStore(objects: Map<string, Buffer>): ReceiptMediaObjectStore {
  return {
    async put(storageKey, bytes) {
      objects.set(storageKey, Buffer.from(bytes));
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

test("Worker receipt runtime resumes retained media after restart without duplicating the draft", async (context) => {
  const db = await createTestDatabase();
  context.after(() => db.close());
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
