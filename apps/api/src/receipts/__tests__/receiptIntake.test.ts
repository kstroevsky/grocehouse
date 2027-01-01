import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import multipart from "@fastify/multipart";
import Fastify, { type FastifyInstance } from "fastify";
import { receiptLineApprovalState, type ReceiptDraft } from "@groceries/domain";
import { edekaReceipt } from "@groceries/testing";
import type { Database } from "../../db/client.js";
import { issueHouseholdSession, revokeHouseholdSession } from "../../household/sessionAccess.js";
import { LEGACY_HOUSEHOLD_ID, LEGACY_MEMBER_ID } from "../../household/accessContext.js";
import { createTestDatabase } from "../../db/testDatabase.js";
import { buildReceiptDraftFromVisionResult } from "../../ocr/receiptOcr.js";
import { registerP1Routes, type ReceiptExtractionStrategy } from "../../p1.js";
import { createNodeP1RouteDependencies } from "../../p1NodeDependencies.js";
import { pngUploadBytes } from "../../testing/receiptImageFixtures.js";
import { createLocalReceiptMediaStore } from "../receiptMediaStore.js";
import { RECEIPT_EXTRACTION_STALE_AFTER_MS } from "../receiptExtraction.js";

type ReceiptExtractor = (image: Buffer, draftId: string) => Promise<ReceiptDraft>;

function testDraft(draftId: string): ReceiptDraft {
  return {
    ...edekaReceipt,
    id: draftId,
    parser: { provider: "test-ocr", version: "test-parser-v1" },
    lines: edekaReceipt.lines.map((line) => ({ ...line })),
  };
}

function incompleteVisionDraft(draftId: string): ReceiptDraft {
  return buildReceiptDraftFromVisionResult({
    observations: [
      { text: "E-CENTER PLÄRRER", confidence: 0.99, alternatives: [], x: 0.10, y: 0.94, width: 0.42, height: 0.04 },
      { text: "EUR", confidence: 0.99, alternatives: [], x: 0.10, y: 0.83, width: 0.10, height: 0.03 },
      { text: "MILCH", confidence: 0.99, alternatives: [], x: 0.10, y: 0.68, width: 0.22, height: 0.03 },
      { text: "2,00", confidence: 0.99, alternatives: [], x: 0.70, y: 0.68, width: 0.12, height: 0.03 },
      { text: "BROT", confidence: 0.99, alternatives: [], x: 0.10, y: 0.56, width: 0.22, height: 0.03 },
      { text: ",00", confidence: 0.99, alternatives: [], x: 0.70, y: 0.56, width: 0.12, height: 0.03 },
      { text: "SUMME", confidence: 0.99, alternatives: [], x: 0.10, y: 0.20, width: 0.20, height: 0.04 },
      { text: "5,00", confidence: 0.99, alternatives: [], x: 0.70, y: 0.20, width: 0.16, height: 0.04 },
    ],
  }, draftId);
}

async function createApp(
  db: Database,
  mediaRoot: string,
  receiptExtractor: ReceiptExtractor,
  processingOwner?: string,
  receiptFallbackExtractors: ReceiptExtractionStrategy[] = [],
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(multipart, { limits: { files: 1, fileSize: 1024 * 1024 } });
  registerP1Routes(app, db, createNodeP1RouteDependencies({
    receiptExtractor,
    receiptExtractorIdentity: { provider: "test-ocr", parserVersion: "test-parser-v1" },
    receiptFallbackExtractors,
    receiptMediaStore: createLocalReceiptMediaStore(mediaRoot),
    processingOwner,
  }));
  await app.ready();
  return app;
}

function multipartPayload(bytes: Buffer, filename = "receipt.png") {
  const boundary = "----groceries-receipt-intake-test";
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`,
      ),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  };
}

async function uploadImage(
  app: FastifyInstance,
  intakeId: string,
  bytes: Buffer,
  accessHeaders: Record<string, string> = {},
) {
  const multipartBody = multipartPayload(bytes);
  return app.inject({
    method: "POST",
    url: `/receipt-drafts/from-image?intakeId=${encodeURIComponent(intakeId)}`,
    headers: { ...accessHeaders, "content-type": multipartBody.contentType },
    payload: multipartBody.body,
  });
}

test("valid empty extraction falls back to a second durable extraction attempt", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-receipt-media-test-"));
  const bytes = pngUploadBytes("receipt that needs parser fallback");
  const primary: ReceiptExtractor = async (_imagePath, draftId) => ({
    ...testDraft(draftId),
    parser: { provider: "retailer-parser", version: "retailer-v1" },
    lines: [],
  });
  const fallback: ReceiptExtractor = async (_imagePath, draftId) => ({
    ...testDraft(draftId),
    parser: { provider: "fallback-vision", version: "fallback-v2" },
  });
  const app = await createApp(
    db,
    mediaRoot,
    primary,
    "test-fallback-process",
    [{
      extractor: fallback,
      identity: { provider: "fallback-vision", parserVersion: "fallback-v2" },
    }],
  );

  try {
    const response = await uploadImage(app, "fallback-empty-intake-001", bytes);
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(
      response.json<{ draft: ReceiptDraft }>().draft.parser.provider,
      "fallback-vision",
    );

    const intake = await db.query<{
      state: string;
      attempt_count: number | string;
    } & Record<string, unknown>>(
      `SELECT state, attempt_count
         FROM receipt_intakes
        WHERE client_intake_id=$1`,
      ["fallback-empty-intake-001"],
    );
    assert.equal(intake.rows[0]?.state, "completed");
    assert.equal(Number(intake.rows[0]?.attempt_count), 2);

    const attempts = await db.query<{
      attempt_number: number | string;
      state: string;
      provider: string | null;
      parser_version: string | null;
      result_json: ReceiptDraft | string | null;
      integrity_checks_json: Array<{ rule: string; state: string }> | string | null;
    } & Record<string, unknown>>(
      `SELECT attempt_number, state, provider, parser_version, result_json, integrity_checks_json
         FROM receipt_extraction_attempts
        WHERE intake_id=(SELECT id FROM receipt_intakes WHERE client_intake_id=$1)
        ORDER BY attempt_number`,
      ["fallback-empty-intake-001"],
    );
    assert.equal(attempts.rows.length, 2);
    assert.deepEqual(
      attempts.rows.map((attempt) => [
        Number(attempt.attempt_number),
        attempt.state,
        attempt.provider,
        attempt.parser_version,
      ]),
      [
        [1, "completed", "retailer-parser", "retailer-v1"],
        [2, "completed", "fallback-vision", "fallback-v2"],
      ],
    );
    const firstResult = typeof attempts.rows[0]?.result_json === "string"
      ? JSON.parse(attempts.rows[0].result_json)
      : attempts.rows[0]?.result_json;
    assert.deepEqual(firstResult?.lines, []);
    const firstChecks = typeof attempts.rows[0]?.integrity_checks_json === "string"
      ? JSON.parse(attempts.rows[0].integrity_checks_json)
      : attempts.rows[0]?.integrity_checks_json;
    assert.equal(
      firstChecks?.find((check: { rule: string; state: string }) => check.rule === "item_sum")?.state,
      "insufficient_evidence",
    );
    const secondChecks = typeof attempts.rows[1]?.integrity_checks_json === "string"
      ? JSON.parse(attempts.rows[1].integrity_checks_json)
      : attempts.rows[1]?.integrity_checks_json;
    assert.equal(
      secondChecks?.find((check: { rule: string; state: string }) => check.rule === "item_sum")?.state,
      "pass",
    );
  } finally {
    await app.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("successful primary receipt extraction does not invoke the remote fallback", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-receipt-media-test-"));
  let fallbackCalls = 0;
  const primary: ReceiptExtractor = async (_image, draftId) => testDraft(draftId);
  const fallback: ReceiptExtractor = async () => {
    fallbackCalls += 1;
    throw new Error("remote fallback must not run after successful local extraction");
  };
  const app = await createApp(
    db,
    mediaRoot,
    primary,
    "test-primary-success-process",
    [{
      extractor: fallback,
      identity: { provider: "remote-receipt", parserVersion: "remote-parser-v1" },
    }],
  );

  try {
    const response = await uploadImage(app, "primary-success-intake-001", pngUploadBytes("local OCR succeeds"));
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json<{ draft: ReceiptDraft }>().draft.parser.provider, "test-ocr");
    assert.equal(fallbackCalls, 0);

    const attempts = await db.query<{ state: string; provider: string; parser_version: string } & Record<string, unknown>>(
      `SELECT state, provider, parser_version
         FROM receipt_extraction_attempts
        WHERE intake_id=(SELECT id FROM receipt_intakes WHERE client_intake_id=$1)
        ORDER BY attempt_number`,
      ["primary-success-intake-001"],
    );
    assert.deepEqual(attempts.rows, [{
      state: "completed",
      provider: "test-ocr",
      parser_version: "test-parser-v1",
    }]);
  } finally {
    await app.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("Node remote receipt inference retries a failed request and persists the configured parser provenance", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-node-remote-receipt-test-"));
  const bytes = pngUploadBytes("node remote receipt intake");
  const requestBodies: Buffer[] = [];
  let requestCount = 0;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      requestBodies.push(Buffer.concat(chunks));
      requestCount += 1;
      if (requestCount === 1) {
        response.writeHead(503, { "Content-Type": "text/plain" });
        response.end("temporary inference outage");
        return;
      }

      const draftId = String(request.headers["x-grocehouse-receipt-draft-id"] ?? "");
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({
        ...testDraft(draftId),
        parser: { provider: "node-remote-receipt", version: "node-parser-v1" },
      }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const app = Fastify({ logger: false });
  const intakeId = "node-remote-retry-intake-001";
  await app.register(multipart, { limits: { files: 1, fileSize: 1024 * 1024 } });
  registerP1Routes(app, db, createNodeP1RouteDependencies({
    receiptMediaStore: createLocalReceiptMediaStore(mediaRoot),
  }, {
    RECEIPT_INFERENCE_ENDPOINT: `http://127.0.0.1:${address.port}/receipts/extract`,
    RECEIPT_INFERENCE_TOKEN: "node-remote-test-token",
    RECEIPT_INFERENCE_PROVIDER: "node-remote-receipt",
    RECEIPT_INFERENCE_MODEL: "node-vision-model",
    RECEIPT_INFERENCE_PARSER_VERSION: "node-parser-v1",
    RECEIPT_INFERENCE_TIMEOUT_MS: "5000",
  }, "linux"));
  await app.ready();

  try {
    const failed = await uploadImage(app, intakeId, bytes);
    assert.equal(failed.statusCode, 422, failed.body);

    const failedIntake = await db.query<{
      state: string;
      attempt_count: number | string;
    } & Record<string, unknown>>(
      "SELECT state, attempt_count FROM receipt_intakes WHERE client_intake_id=$1",
      [intakeId],
    );
    assert.equal(failedIntake.rows[0]?.state, "failed");
    assert.equal(Number(failedIntake.rows[0]?.attempt_count), 1);

    const retried = await app.inject({ method: "POST", url: `/receipt-intakes/${intakeId}/retry` });
    assert.equal(retried.statusCode, 200, retried.body);
    const draft = retried.json<{ draft: ReceiptDraft }>().draft;
    assert.equal(draft.parser.provider, "node-remote-receipt");
    assert.equal(draft.parser.version, "node-parser-v1");
    assert.ok(draft.lines.length > 0);
    assert.equal(requestCount, 2);
    assert.deepEqual(requestBodies, [bytes, bytes]);

    const completedIntake = await db.query<{
      state: string;
      attempt_count: number | string;
    } & Record<string, unknown>>(
      "SELECT state, attempt_count FROM receipt_intakes WHERE client_intake_id=$1",
      [intakeId],
    );
    assert.equal(completedIntake.rows[0]?.state, "completed");
    assert.equal(Number(completedIntake.rows[0]?.attempt_count), 2);

    const attempts = await db.query<{
      attempt_number: number | string;
      state: string;
      provider: string | null;
      provider_model: string | null;
      parser_version: string | null;
    } & Record<string, unknown>>(
      `SELECT attempt_number, state, provider, provider_model, parser_version
         FROM receipt_extraction_attempts
        WHERE intake_id=(SELECT id FROM receipt_intakes WHERE client_intake_id=$1)
        ORDER BY attempt_number`,
      [intakeId],
    );
    assert.deepEqual(attempts.rows.map((attempt) => [
      Number(attempt.attempt_number),
      attempt.state,
      attempt.provider,
      attempt.provider_model,
      attempt.parser_version,
    ]), [
      [1, "failed", "node-remote-receipt", "node-vision-model", "node-parser-v1"],
      [2, "completed", "node-remote-receipt", "node-vision-model", "node-parser-v1"],
    ]);

    const persistedDraft = await db.query<{
      parser_provider: string;
      parser_version: string;
    } & Record<string, unknown>>(
      "SELECT parser_provider, parser_version FROM receipt_drafts WHERE id=$1",
      [draft.id],
    );
    assert.deepEqual(persistedDraft.rows[0], {
      parser_provider: "node-remote-receipt",
      parser_version: "node-parser-v1",
    });
  } finally {
    await app.close();
    await db.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

// The Darwin configuration is explicit below. Vision rejects invalid image bytes
// on macOS and reports an unavailable provider elsewhere. Both must fall back.
test("Darwin receipt configuration falls back to remote inference when local OCR fails", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-macos-receipt-fallback-test-"));
  const bytes = pngUploadBytes("image bytes that local Vision cannot decode");
  let remoteRequestCount = 0;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      remoteRequestCount += 1;
      const draftId = String(request.headers["x-grocehouse-receipt-draft-id"] ?? "");
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({
        ...testDraft(draftId),
        parser: { provider: "node-remote-receipt", version: "node-parser-v1" },
      }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const app = Fastify({ logger: false });
  const intakeId = "macos-remote-fallback-intake-001";
  await app.register(multipart, { limits: { files: 1, fileSize: 1024 * 1024 } });
  registerP1Routes(app, db, createNodeP1RouteDependencies({
    receiptMediaStore: createLocalReceiptMediaStore(mediaRoot),
  }, {
    RECEIPT_INFERENCE_ENDPOINT: `http://127.0.0.1:${address.port}/receipts/extract`,
    RECEIPT_INFERENCE_PROVIDER: "node-remote-receipt",
    RECEIPT_INFERENCE_MODEL: "node-vision-model",
    RECEIPT_INFERENCE_PARSER_VERSION: "node-parser-v1",
    RECEIPT_INFERENCE_TIMEOUT_MS: "5000",
  }, "darwin"));
  await app.ready();

  try {
    const response = await uploadImage(app, intakeId, bytes);
    assert.equal(response.statusCode, 200, response.body);
    const draft = response.json<{ draft: ReceiptDraft }>().draft;
    assert.equal(draft.parser.provider, "node-remote-receipt");
    assert.equal(draft.parser.version, "node-parser-v1");
    assert.equal(remoteRequestCount, 1);

    const attempts = await db.query<{
      attempt_number: number | string;
      state: string;
      provider: string | null;
      parser_version: string | null;
    } & Record<string, unknown>>(
      `SELECT attempt_number, state, provider, parser_version
         FROM receipt_extraction_attempts
        WHERE intake_id=(SELECT id FROM receipt_intakes WHERE client_intake_id=$1)
        ORDER BY attempt_number`,
      [intakeId],
    );
    assert.deepEqual(attempts.rows.map((attempt) => [
      Number(attempt.attempt_number),
      attempt.state,
      attempt.provider,
      attempt.parser_version,
    ]), [
      [1, "failed", "vision-macos", "p1-ordered-columns-v5"],
      [2, "completed", "node-remote-receipt", "node-parser-v1"],
    ]);

    const persistedDraft = await db.query<{
      parser_provider: string;
      parser_version: string;
    } & Record<string, unknown>>(
      "SELECT parser_provider, parser_version FROM receipt_drafts WHERE id=$1",
      [draft.id],
    );
    assert.deepEqual(persistedDraft.rows[0], {
      parser_provider: "node-remote-receipt",
      parser_version: "node-parser-v1",
    });
  } finally {
    await app.close();
    await db.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("draft integrity checks follow reviewed line corrections", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-receipt-media-test-"));
  const app = await createApp(db, mediaRoot, async (_imagePath, draftId) => testDraft(draftId));

  try {
    const created = await uploadImage(
      app,
      "integrity-review-intake-001",
      pngUploadBytes("receipt for integrity review"),
    );
    assert.equal(created.statusCode, 200, created.body);
    const draft = created.json<{ draft: ReceiptDraft }>().draft;
    assert.equal(
      draft.integrityChecks?.find((check) => check.rule === "item_sum")?.state,
      "pass",
    );

    const stockLine = draft.lines.find((line) => line.role === "stock");
    assert.ok(stockLine);
    const corrected = await app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${encodeURIComponent(draft.id)}/lines/${encodeURIComponent(stockLine.id)}`,
      payload: { paidMinor: stockLine.paidAmount.minor + 1 },
    });
    assert.equal(corrected.statusCode, 200, corrected.body);
    assert.equal(
      corrected.json<{ draft: ReceiptDraft }>().draft.integrityChecks
        ?.find((check) => check.rule === "item_sum")?.state,
      "fail",
    );
  } finally {
    await app.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("incomplete OCR amount keeps the retained intake recoverable without inventing a printed price", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-receipt-media-test-"));
  const app = await createApp(db, mediaRoot, async (_imagePath, draftId) => incompleteVisionDraft(draftId));

  try {
    const intakeId = "incomplete-review-intake-001";
    const created = await uploadImage(
      app,
      intakeId,
      pngUploadBytes("receipt with one incomplete OCR amount"),
    );
    assert.equal(created.statusCode, 422, created.body);

    const failedState = await db.query<{
      state: string;
      attempt_count: number;
      last_error: string | null;
      completed_at: string | Date | null;
      source_count: number;
      draft_count: number;
    } & Record<string, unknown>>(
      `SELECT i.state, i.attempt_count, i.last_error, i.completed_at,
              (SELECT count(*)::int FROM receipt_sources) AS source_count,
              (SELECT count(*)::int FROM receipt_drafts) AS draft_count
         FROM receipt_intakes i
        WHERE i.client_intake_id=$1`,
      [intakeId],
    );
    assert.equal(failedState.rows[0]?.state, "failed");
    assert.equal(Number(failedState.rows[0]?.attempt_count), 1);
    assert.match(failedState.rows[0]?.last_error ?? "", /OCR could not determine the amount for BROT/);
    assert.equal(failedState.rows[0]?.completed_at, null);
    assert.equal(Number(failedState.rows[0]?.source_count), 1);
    assert.equal(Number(failedState.rows[0]?.draft_count), 0);

    const status = await app.inject({ method: "GET", url: `/receipt-intakes/${intakeId}` });
    assert.equal(status.statusCode, 200, status.body);
    const statusBody = status.json<{
      intake: { state: string; attempts: number; source: { sha256: string } };
    }>();
    assert.equal(statusBody.intake.state, "failed");
    assert.equal(statusBody.intake.attempts, 1);
    assert.equal(statusBody.intake.source.sha256.length, 64);
  } finally {
    await app.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("provider failure falls back while preserving the failed attempt", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-receipt-media-test-"));
  const primary: ReceiptExtractor = async () => {
    throw new Error("retailer parser unavailable");
  };
  const fallback: ReceiptExtractor = async (_imagePath, draftId) => ({
    ...testDraft(draftId),
    parser: { provider: "fallback-vision", version: "fallback-v2" },
  });
  const app = await createApp(
    db,
    mediaRoot,
    primary,
    "test-error-fallback-process",
    [{
      extractor: fallback,
      identity: { provider: "fallback-vision", parserVersion: "fallback-v2" },
    }],
  );

  try {
    const response = await uploadImage(
      app,
      "fallback-error-intake-001",
      pngUploadBytes("receipt with provider failure"),
    );
    assert.equal(response.statusCode, 200, response.body);

    const attempts = await db.query<{
      attempt_number: number | string;
      state: string;
      error_text: string | null;
    } & Record<string, unknown>>(
      `SELECT attempt_number, state, error_text
         FROM receipt_extraction_attempts
        WHERE intake_id=(SELECT id FROM receipt_intakes WHERE client_intake_id=$1)
        ORDER BY attempt_number`,
      ["fallback-error-intake-001"],
    );
    assert.equal(attempts.rows.length, 2);
    assert.equal(attempts.rows[0]?.state, "failed");
    assert.match(attempts.rows[0]?.error_text ?? "", /retailer parser unavailable/);
    assert.equal(attempts.rows[1]?.state, "completed");
  } finally {
    await app.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("image intake survives extraction failure and retries with stable source identity", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-receipt-media-test-"));
  const bytes = pngUploadBytes("durable receipt image bytes");
  let extractorCalls = 0;
  let failExtraction = true;
  const extractor: ReceiptExtractor = async (image, draftId) => {
    extractorCalls += 1;
    const intake = await db.query<{ state: string; attempt_count: number } & Record<string, unknown>>(
      `SELECT state, attempt_count FROM receipt_intakes WHERE client_intake_id=$1`,
      ["durable-intake-001"],
    );
    assert.equal(intake.rows[0]?.state, "processing", "intake must exist before OCR starts");
    assert.equal(Number(intake.rows[0]?.attempt_count), extractorCalls);
    assert.deepEqual(image, bytes, "OCR must use the retained source image");
    if (failExtraction) throw new Error("simulated provider failure");
    return testDraft(draftId);
  };
  const app = await createApp(db, mediaRoot, extractor, "test-process-a");

  try {
    const failed = await uploadImage(app, "durable-intake-001", bytes);
    assert.equal(failed.statusCode, 422, failed.body);
    assert.equal(extractorCalls, 1);

    const failedState = await db.query<{
      state: string;
      attempt_count: number;
      last_error: string | null;
      completed_at: string | Date | null;
      source_count: number;
      draft_count: number;
    } & Record<string, unknown>>(
      `SELECT i.state, i.attempt_count, i.last_error, i.completed_at,
              (SELECT count(*)::int FROM receipt_sources) AS source_count,
              (SELECT count(*)::int FROM receipt_drafts) AS draft_count
         FROM receipt_intakes i
        WHERE i.client_intake_id=$1`,
      ["durable-intake-001"],
    );
    assert.equal(failedState.rows[0]?.state, "failed");
    assert.equal(Number(failedState.rows[0]?.attempt_count), 1);
    assert.match(failedState.rows[0]?.last_error ?? "", /simulated provider failure/);
    assert.equal(failedState.rows[0]?.completed_at, null);
    assert.equal(Number(failedState.rows[0]?.source_count), 1);
    assert.equal(Number(failedState.rows[0]?.draft_count), 0);

    const status = await app.inject({ method: "GET", url: "/receipt-intakes/durable-intake-001" });
    assert.equal(status.statusCode, 200, status.body);
    const statusBody = status.json<{ intake: { state: string; attempts: number; source: { sha256: string } } }>();
    assert.equal(statusBody.intake.state, "failed");
    assert.equal(statusBody.intake.attempts, 1);
    assert.equal(statusBody.intake.source.sha256.length, 64);

    const changed = await uploadImage(app, "durable-intake-001", pngUploadBytes("different image bytes"));
    assert.equal(changed.statusCode, 409, changed.body);
    assert.equal(extractorCalls, 1);

    failExtraction = false;
    const retried = await app.inject({ method: "POST", url: "/receipt-intakes/durable-intake-001/retry" });
    assert.equal(retried.statusCode, 200, retried.body);
    const draftId = retried.json<{ draft: { id: string } }>().draft.id;
    assert.equal(draftId, "draft:durable-intake-001");
    assert.equal(extractorCalls, 2);

    const completedState = await db.query<{
      state: string;
      completed_at: string | Date | null;
    } & Record<string, unknown>>(
      `SELECT state, completed_at FROM receipt_intakes WHERE client_intake_id=$1`,
      ["durable-intake-001"],
    );
    assert.equal(completedState.rows[0]?.state, "completed");
    assert.notEqual(completedState.rows[0]?.completed_at, null);

    const attempts = await db.query<{
      attempt_number: number;
      state: string;
      provider: string | null;
      parser_version: string | null;
      error_text: string | null;
    } & Record<string, unknown>>(
      `SELECT attempt_number, state, provider, parser_version, error_text
         FROM receipt_extraction_attempts
        ORDER BY attempt_number`,
    );
    assert.deepEqual(
      attempts.rows.map((row) => [Number(row.attempt_number), row.state]),
      [[1, "failed"], [2, "completed"]],
    );
    assert.match(attempts.rows[0]?.error_text ?? "", /simulated provider failure/);
    assert.equal(attempts.rows[0]?.provider, "test-ocr");
    assert.equal(attempts.rows[0]?.parser_version, "test-parser-v1");
    assert.equal(attempts.rows[1]?.provider, "test-ocr");
    assert.equal(attempts.rows[1]?.parser_version, "test-parser-v1");

    const replay = await uploadImage(app, "durable-intake-001", bytes);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(replay.json<{ draft: { id: string } }>().draft.id, draftId);
    assert.equal(extractorCalls, 2, "completed resubmission must not run OCR again");

    const changedAfterSuccess = await uploadImage(app, "durable-intake-001", pngUploadBytes("changed after success"));
    assert.equal(changedAfterSuccess.statusCode, 409, changedAfterSuccess.body);
    assert.equal(extractorCalls, 2);

    const counts = await db.query<{
      sources: number;
      intakes: number;
      drafts: number;
      attempts: number;
    } & Record<string, unknown>>(
      `SELECT (SELECT count(*)::int FROM receipt_sources) AS sources,
              (SELECT count(*)::int FROM receipt_intakes) AS intakes,
              (SELECT count(*)::int FROM receipt_drafts) AS drafts,
              (SELECT count(*)::int FROM receipt_extraction_attempts) AS attempts`,
    );
    assert.deepEqual(
      [
        Number(counts.rows[0]?.sources),
        Number(counts.rows[0]?.intakes),
        Number(counts.rows[0]?.drafts),
        Number(counts.rows[0]?.attempts),
      ],
      [1, 1, 1, 2],
    );
  } finally {
    await app.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("concurrent duplicate image submissions produce one logical extraction and draft", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-receipt-media-test-"));
  const bytes = pngUploadBytes("concurrent durable receipt");
  let extractorCalls = 0;
  let entered!: () => void;
  let release!: () => void;
  const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
  const releasePromise = new Promise<void>((resolve) => { release = resolve; });
  const extractor: ReceiptExtractor = async (_imagePath, draftId) => {
    extractorCalls += 1;
    entered();
    await releasePromise;
    return testDraft(draftId);
  };
  const app = await createApp(db, mediaRoot, extractor, "test-process-concurrent");

  try {
    const first = uploadImage(app, "concurrent-intake-001", bytes);
    await enteredPromise;
    const second = uploadImage(app, "concurrent-intake-001", bytes);
    await new Promise((resolve) => setImmediate(resolve));
    release();
    const [firstResponse, secondResponse] = await Promise.all([first, second]);
    assert.equal(firstResponse.statusCode, 200, firstResponse.body);
    assert.equal(secondResponse.statusCode, 200, secondResponse.body);
    assert.equal(
      firstResponse.json<{ draft: { id: string } }>().draft.id,
      secondResponse.json<{ draft: { id: string } }>().draft.id,
    );
    assert.equal(extractorCalls, 1);

    const counts = await db.query<{ drafts: number; attempts: number } & Record<string, unknown>>(
      `SELECT (SELECT count(*)::int FROM receipt_drafts) AS drafts,
              (SELECT count(*)::int FROM receipt_extraction_attempts) AS attempts`,
    );
    assert.equal(Number(counts.rows[0]?.drafts), 1);
    assert.equal(Number(counts.rows[0]?.attempts), 1);
  } finally {
    await app.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("separate API instances cannot claim the same receipt extraction concurrently", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-receipt-media-test-"));
  const bytes = pngUploadBytes("cross-instance durable receipt");
  let extractorCalls = 0;
  let entered!: () => void;
  let release!: () => void;
  const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
  const releasePromise = new Promise<void>((resolve) => { release = resolve; });
  const extractor: ReceiptExtractor = async (_imagePath, draftId) => {
    extractorCalls += 1;
    entered();
    await releasePromise;
    return testDraft(draftId);
  };
  const firstApp = await createApp(db, mediaRoot, extractor, "test-process-first");
  const secondApp = await createApp(db, mediaRoot, extractor, "test-process-second");
  let firstResponse: ReturnType<typeof uploadImage> | undefined;

  try {
    firstResponse = uploadImage(firstApp, "cross-instance-intake-001", bytes);
    await enteredPromise;

    const concurrent = await uploadImage(secondApp, "cross-instance-intake-001", bytes);
    assert.equal(concurrent.statusCode, 503, concurrent.body);
    assert.equal(
      concurrent.json<{ message: string }>().message,
      "Receipt intake extraction is already in progress",
    );

    release();
    const completed = await firstResponse;
    assert.equal(completed.statusCode, 200, completed.body);
    assert.equal(extractorCalls, 1);

    const counts = await db.query<{
      sources: number;
      intakes: number;
      drafts: number;
      attempts: number;
    } & Record<string, unknown>>(
      `SELECT (SELECT count(*)::int FROM receipt_sources) AS sources,
              (SELECT count(*)::int FROM receipt_intakes) AS intakes,
              (SELECT count(*)::int FROM receipt_drafts) AS drafts,
              (SELECT count(*)::int FROM receipt_extraction_attempts) AS attempts`,
    );
    assert.deepEqual(
      [
        Number(counts.rows[0]?.sources),
        Number(counts.rows[0]?.intakes),
        Number(counts.rows[0]?.drafts),
        Number(counts.rows[0]?.attempts),
      ],
      [1, 1, 1, 1],
    );
  } finally {
    release();
    await firstResponse?.catch(() => undefined);
    await firstApp.close();
    await secondApp.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("late receipt extraction converges after a replacement owner completes", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-receipt-media-test-"));
  const bytes = pngUploadBytes("superseded receipt completion");
  let firstEntered!: () => void;
  let releaseFirst!: () => void;
  const firstEnteredPromise = new Promise<void>((resolve) => { firstEntered = resolve; });
  const releaseFirstPromise = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const firstApp = await createApp(
    db,
    mediaRoot,
    async (_imagePath, draftId) => {
      firstEntered();
      await releaseFirstPromise;
      return testDraft(draftId);
    },
    "test-process-stale-first",
  );
  const secondApp = await createApp(
    db,
    mediaRoot,
    async (_imagePath, draftId) => testDraft(draftId),
    "test-process-stale-second",
  );
  let firstResponse: ReturnType<typeof uploadImage> | undefined;

  try {
    firstResponse = uploadImage(firstApp, "superseded-intake-completed", bytes);
    await firstEnteredPromise;
    await db.query(
      `UPDATE receipt_intakes SET processing_started_at=$1 WHERE client_intake_id=$2`,
      [new Date(Date.now() - RECEIPT_EXTRACTION_STALE_AFTER_MS - 1_000).toISOString(), "superseded-intake-completed"],
    );

    const replacement = await uploadImage(secondApp, "superseded-intake-completed", bytes);
    assert.equal(replacement.statusCode, 200, replacement.body);

    releaseFirst();
    const late = await firstResponse;
    assert.equal(late.statusCode, 200, late.body);
    assert.deepEqual(late.json(), replacement.json());

    const intake = await db.query<{
      state: string;
      attempt_count: number;
    } & Record<string, unknown>>(
      `SELECT state, attempt_count FROM receipt_intakes WHERE client_intake_id=$1`,
      ["superseded-intake-completed"],
    );
    const attempts = await db.query<{
      attempt_number: number;
      state: string;
    } & Record<string, unknown>>(
      `SELECT attempt_number, state
         FROM receipt_extraction_attempts
        ORDER BY attempt_number`,
    );
    assert.deepEqual(
      [intake.rows[0]?.state, Number(intake.rows[0]?.attempt_count)],
      ["completed", 2],
    );
    assert.deepEqual(
      attempts.rows.map((row) => [Number(row.attempt_number), row.state]),
      [[1, "failed"], [2, "completed"]],
    );
  } finally {
    releaseFirst();
    await firstResponse?.catch(() => undefined);
    await firstApp.close();
    await secondApp.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("late receipt extraction stays retryable while a replacement owner is processing", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-receipt-media-test-"));
  const bytes = pngUploadBytes("superseded receipt still processing");
  let firstEntered!: () => void;
  let releaseFirst!: () => void;
  let secondEntered!: () => void;
  let releaseSecond!: () => void;
  const firstEnteredPromise = new Promise<void>((resolve) => { firstEntered = resolve; });
  const releaseFirstPromise = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const secondEnteredPromise = new Promise<void>((resolve) => { secondEntered = resolve; });
  const releaseSecondPromise = new Promise<void>((resolve) => { releaseSecond = resolve; });
  const firstApp = await createApp(
    db,
    mediaRoot,
    async (_imagePath, draftId) => {
      firstEntered();
      await releaseFirstPromise;
      return testDraft(draftId);
    },
    "test-process-retryable-first",
  );
  const secondApp = await createApp(
    db,
    mediaRoot,
    async (_imagePath, draftId) => {
      secondEntered();
      await releaseSecondPromise;
      return testDraft(draftId);
    },
    "test-process-retryable-second",
  );
  let firstResponse: ReturnType<typeof uploadImage> | undefined;
  let secondResponse: ReturnType<typeof uploadImage> | undefined;

  try {
    firstResponse = uploadImage(firstApp, "superseded-intake-processing", bytes);
    await firstEnteredPromise;
    await db.query(
      `UPDATE receipt_intakes SET processing_started_at=$1 WHERE client_intake_id=$2`,
      [new Date(Date.now() - RECEIPT_EXTRACTION_STALE_AFTER_MS - 1_000).toISOString(), "superseded-intake-processing"],
    );

    secondResponse = uploadImage(secondApp, "superseded-intake-processing", bytes);
    await secondEnteredPromise;

    releaseFirst();
    const late = await firstResponse;
    assert.equal(late.statusCode, 503, late.body);

    releaseSecond();
    const replacement = await secondResponse;
    assert.equal(replacement.statusCode, 200, replacement.body);
  } finally {
    releaseFirst();
    releaseSecond();
    await firstResponse?.catch(() => undefined);
    await secondResponse?.catch(() => undefined);
    await firstApp.close();
    await secondApp.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

const postgresDatabaseUrl = process.env.GROCERIES_TRANSACTION_POSTGRES_URL;

test("separate PostgreSQL API instances serialize receipt extraction claims", { skip: !postgresDatabaseUrl }, async () => {
  const { openDatabase } = await import("../../db/client.js");
  const suffix = randomUUID();
  const householdId = `household:pg-intake:${suffix}`;
  const memberId = `member:pg-intake:${suffix}`;
  const intakeId = `postgres-intake-${suffix}`;
  const accessHeaders = {
    "x-groceries-household-id": householdId,
    "x-groceries-member-id": memberId,
  };
  const firstDb = await createTestDatabase({
    databaseUrl: postgresDatabaseUrl!,
    resetDatabase: true,
  });
  const secondDb = await openDatabase(postgresDatabaseUrl!);
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-postgres-receipt-media-test-"));
  const bytes = pngUploadBytes(`postgres concurrent receipt ${suffix}`);
  let extractorCalls = 0;
  let entered!: () => void;
  let release!: () => void;
  const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
  const releasePromise = new Promise<void>((resolve) => { release = resolve; });
  const extractor: ReceiptExtractor = async (_imagePath, draftId) => {
    extractorCalls += 1;
    entered();
    await releasePromise;
    return testDraft(draftId);
  };
  let firstApp: FastifyInstance | undefined;
  let secondApp: FastifyInstance | undefined;
  let firstResponse: ReturnType<typeof uploadImage> | undefined;

  try {
    await firstDb.query(
      `INSERT INTO households(id, display_name) VALUES($1, 'PostgreSQL receipt intake test')`,
      [householdId],
    );
    await firstDb.query(
      `INSERT INTO members(id, display_name) VALUES($1, 'PostgreSQL receipt intake member')`,
      [memberId],
    );
    await firstDb.query(
      `INSERT INTO household_memberships(household_id, member_id) VALUES($1, $2)`,
      [householdId, memberId],
    );

    firstApp = await createApp(firstDb, mediaRoot, extractor, `pg-first-${suffix}`);
    secondApp = await createApp(secondDb, mediaRoot, extractor, `pg-second-${suffix}`);

    firstResponse = uploadImage(firstApp, intakeId, bytes, accessHeaders);
    await enteredPromise;

    const concurrent = await uploadImage(secondApp, intakeId, bytes, accessHeaders);
    assert.equal(concurrent.statusCode, 503, concurrent.body);
    assert.equal(
      concurrent.json<{ message: string }>().message,
      "Receipt intake extraction is already in progress",
    );

    release();
    const completed = await firstResponse;
    assert.equal(completed.statusCode, 200, completed.body);
    assert.equal(extractorCalls, 1);

    const counts = await firstDb.query<{
      sources: number;
      intakes: number;
      drafts: number;
      attempts: number;
    } & Record<string, unknown>>(
      `SELECT (SELECT count(*)::int FROM receipt_sources WHERE household_id=$1) AS sources,
              (SELECT count(*)::int FROM receipt_intakes WHERE household_id=$1) AS intakes,
              (SELECT count(*)::int FROM receipt_drafts WHERE household_id=$1) AS drafts,
              (SELECT count(*)::int FROM receipt_extraction_attempts WHERE household_id=$1) AS attempts`,
      [householdId],
    );
    assert.deepEqual(
      [
        Number(counts.rows[0]?.sources),
        Number(counts.rows[0]?.intakes),
        Number(counts.rows[0]?.drafts),
        Number(counts.rows[0]?.attempts),
      ],
      [1, 1, 1, 1],
    );
  } finally {
    release?.();
    await firstResponse?.catch(() => undefined);
    await firstApp?.close();
    await secondApp?.close();
    await firstDb.query(`DELETE FROM receipt_intakes WHERE household_id=$1`, [householdId]).catch(() => undefined);
    await firstDb.query(`DELETE FROM receipt_drafts WHERE household_id=$1`, [householdId]).catch(() => undefined);
    await firstDb.query(`DELETE FROM receipt_sources WHERE household_id=$1`, [householdId]).catch(() => undefined);
    await firstDb.query(`DELETE FROM household_memberships WHERE household_id=$1`, [householdId]).catch(() => undefined);
    await firstDb.query(`DELETE FROM households WHERE id=$1`, [householdId]).catch(() => undefined);
    await firstDb.query(`DELETE FROM members WHERE id=$1`, [memberId]).catch(() => undefined);
    await firstDb.close();
    await secondDb.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("retry recovers an interrupted processing attempt after server restart", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-receipt-media-test-"));
  const bytes = pngUploadBytes("restart recovery receipt");
  const firstApp = await createApp(
    db,
    mediaRoot,
    async () => { throw new Error("initial extraction stopped"); },
    "old-process",
  );

  try {
    const initial = await uploadImage(firstApp, "restart-intake-001", bytes);
    assert.equal(initial.statusCode, 422, initial.body);
    await db.query(
      `UPDATE receipt_intakes
          SET state='processing', processing_owner='dead-process', processing_started_at=$1, last_error=NULL
        WHERE client_intake_id=$2`,
      [new Date().toISOString(), "restart-intake-001"],
    );
    await db.query(
      `UPDATE receipt_extraction_attempts
          SET state='processing', completed_at=NULL, error_text=NULL
        WHERE attempt_number=1`,
    );
    await firstApp.close();

    const restartedApp = await createApp(
      db,
      mediaRoot,
      async (_imagePath, draftId) => testDraft(draftId),
      "replacement-process",
    );
    try {
      const prematureRetry = await restartedApp.inject({ method: "POST", url: "/receipt-intakes/restart-intake-001/retry" });
      assert.equal(prematureRetry.statusCode, 503, prematureRetry.body);
      assert.equal(
        prematureRetry.json<{ message: string }>().message,
        "Receipt intake extraction is already in progress",
      );
      const beforeRecovery = await db.query<{ count: number } & Record<string, unknown>>(
        `SELECT count(*)::int AS count FROM receipt_extraction_attempts`,
      );
      assert.equal(Number(beforeRecovery.rows[0]?.count), 1);

      await db.query(
        `UPDATE receipt_intakes SET processing_started_at=$1 WHERE client_intake_id=$2`,
        [new Date(Date.now() - RECEIPT_EXTRACTION_STALE_AFTER_MS - 1_000).toISOString(), "restart-intake-001"],
      );
      const recovered = await restartedApp.inject({ method: "POST", url: "/receipt-intakes/restart-intake-001/retry" });
      assert.equal(recovered.statusCode, 200, recovered.body);

      const attempts = await db.query<{
        attempt_number: number;
        state: string;
        error_text: string | null;
      } & Record<string, unknown>>(
        `SELECT attempt_number, state, error_text
           FROM receipt_extraction_attempts
          ORDER BY attempt_number`,
      );
      assert.deepEqual(
        attempts.rows.map((row) => [Number(row.attempt_number), row.state]),
        [[1, "failed"], [2, "completed"]],
      );
      assert.match(attempts.rows[0]?.error_text ?? "", /Interrupted extraction recovered/);
    } finally {
      await restartedApp.close();
    }
  } finally {
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("receipt intakes are isolated by household while equal members share access", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-receipt-media-test-"));
  const householdOne = "household:intake-one";
  const householdTwo = "household:intake-two";
  const memberA = "member:intake-a";
  const memberB = "member:intake-b";
  const memberC = "member:intake-c";
  await db.query(
    `INSERT INTO households(id, display_name) VALUES($1,'Intake household one'),($2,'Intake household two')`,
    [householdOne, householdTwo],
  );
  await db.query(
    `INSERT INTO members(id, display_name) VALUES($1,'Member A'),($2,'Member B'),($3,'Member C')`,
    [memberA, memberB, memberC],
  );
  await db.query(
    `INSERT INTO household_memberships(household_id, member_id) VALUES($1,$3),($1,$4),($2,$5)`,
    [householdOne, householdTwo, memberA, memberB, memberC],
  );
  let extractorCalls = 0;
  const app = await createApp(db, mediaRoot, async (_imagePath, draftId) => {
    extractorCalls += 1;
    return testDraft(draftId);
  });
  const headersA = { "x-groceries-household-id": householdOne, "x-groceries-member-id": memberA };
  const headersB = { "x-groceries-household-id": householdOne, "x-groceries-member-id": memberB };
  const headersC = { "x-groceries-household-id": householdTwo, "x-groceries-member-id": memberC };

  try {
    const created = await uploadImage(app, "household-intake-001", pngUploadBytes("household receipt"), headersA);
    assert.equal(created.statusCode, 200, created.body);
    assert.equal(extractorCalls, 1);

    const sameHousehold = await app.inject({
      method: "GET",
      url: "/receipt-intakes/household-intake-001",
      headers: headersB,
    });
    assert.equal(sameHousehold.statusCode, 200, sameHousehold.body);
    assert.equal(sameHousehold.json<{ intake: { state: string } }>().intake.state, "completed");

    const sameHouseholdRetry = await app.inject({
      method: "POST",
      url: "/receipt-intakes/household-intake-001/retry",
      headers: headersB,
    });
    assert.equal(sameHouseholdRetry.statusCode, 200, sameHouseholdRetry.body);
    assert.equal(extractorCalls, 1);

    const foreignRead = await app.inject({
      method: "GET",
      url: "/receipt-intakes/household-intake-001",
      headers: headersC,
    });
    assert.equal(foreignRead.statusCode, 404, foreignRead.body);

    const foreignRetry = await app.inject({
      method: "POST",
      url: "/receipt-intakes/household-intake-001/retry",
      headers: headersC,
    });
    assert.equal(foreignRetry.statusCode, 404, foreignRetry.body);
    const foreignRecovery = await app.inject({
      method: "POST",
      url: "/receipt-intakes/household-intake-001/manual-recovery",
      headers: headersC,
      payload: { operationId: "foreign-recovery-001", storeName: "Market", purchasedAt: "2026-12-01T10:00:00.000Z",
        printedTotalMinor: 100, lines: [{ label: "Apple", quantity: { value: 1, unit: "piece" }, paidMinor: 100 }] },
    });
    assert.equal(foreignRecovery.statusCode, 404, foreignRecovery.body);

  } finally {
    await app.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("a pre-intake image draft upgrades on resubmission without rerunning extraction", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-receipt-media-test-"));
  const intakeId = "legacy-image-intake-001";
  const sourceId = `source:${intakeId}`;
  const draftId = `draft:${intakeId}`;
  const bytes = pngUploadBytes("pre-intake retained receipt");
  const sourceSha256 = createHash("sha256").update(bytes).digest("hex");
  const draft = testDraft(draftId);
  await db.query(
    `INSERT INTO receipt_sources(id, household_id, kind, original_name, sha256, created_at)
     VALUES($1,'household:legacy','image-upload','old-receipt.png',$2,$3)`,
    [sourceId, sourceSha256, draft.purchasedAt],
  );
  await db.query(
    `INSERT INTO receipt_drafts
      (id, household_id, source_id, store_name, purchased_at, currency, printed_total_minor, parser_provider, parser_version, status)
     VALUES($1,'household:legacy',$2,$3,$4,$5,$6,$7,$8,'needs_review')`,
    [
      draftId,
      sourceId,
      draft.storeName,
      draft.purchasedAt,
      draft.currency,
      draft.printedTotal!.minor,
      draft.parser.provider,
      draft.parser.version,
    ],
  );
  let extractorCalls = 0;
  const app = await createApp(db, mediaRoot, async (_imagePath, extractedDraftId) => {
    extractorCalls += 1;
    return testDraft(extractedDraftId);
  });

  try {
    const response = await uploadImage(app, intakeId, bytes);
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json<{ draft: { id: string } }>().draft.id, draftId);
    assert.equal(extractorCalls, 0);

    const upgraded = await db.query<{
      state: string;
      attempt_count: number;
      media_storage_key: string | null;
    } & Record<string, unknown>>(
      `SELECT i.state, i.attempt_count, s.media_storage_key
         FROM receipt_intakes i
         JOIN receipt_sources s ON s.id=i.source_id
        WHERE i.client_intake_id=$1`,
      [intakeId],
    );
    assert.equal(upgraded.rows[0]?.state, "completed");
    assert.equal(Number(upgraded.rows[0]?.attempt_count), 0);
    assert.ok(upgraded.rows[0]?.media_storage_key);
  } finally {
    await app.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("failed image intake manual recovery preserves the source and failed extraction and commits only on review", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-manual-recovery-test-"));
  let calls = 0;
  const app = await createApp(db, mediaRoot, async (_image, draftId) => {
    calls++;
    if (calls === 1) throw new Error("unreadable receipt");
    return testDraft(draftId);
  });
  try {
    const intakeId = "manual-recovery-intake-001";
    const bytes = pngUploadBytes("manual recovery source");
    const payload = {
      operationId: "manual-recovery-operation-001",
      storeName: "Manual recovery market",
      purchasedAt: "2026-12-01T10:00:00.000Z",
      printedTotalMinor: 299,
      lines: [{ label: "Apples", quantity: { value: 0.75, unit: "kg" }, paidMinor: 299 }],
    };
    const recover = (body = payload, id = intakeId) => app.inject({
      method: "POST", url: `/receipt-intakes/${id}/manual-recovery`, payload: body,
    });
    assert.equal((await recover()).statusCode, 404);
    const failed = await uploadImage(app, intakeId, bytes);
    assert.equal(failed.statusCode, 422, failed.body);
    const before = await db.query<{ id: string; sha256: string; media_storage_key: string }>(
      `SELECT id, sha256, media_storage_key FROM receipt_sources`,
    );
    const attemptsBefore = await db.query(`SELECT * FROM receipt_extraction_attempts`);
    assert.equal(attemptsBefore.rows[0]?.state, "failed");
    const retainedPath = join(mediaRoot, before.rows[0]!.media_storage_key);
    await writeFile(retainedPath, Buffer.from("corrupted image"));
    const corrupted = await recover();
    assert.equal(corrupted.statusCode, 503, corrupted.body);
    await rm(retainedPath);
    const missing = await recover();
    assert.equal(missing.statusCode, 503, missing.body);
    await createLocalReceiptMediaStore(mediaRoot).persist(bytes, before.rows[0]!.sha256);
    assert.deepEqual((await db.query(`SELECT * FROM receipt_extraction_attempts`)).rows, attemptsBefore.rows);
    const withoutOcr = Fastify({ logger: false });
    registerP1Routes(withoutOcr, db, { receiptMediaStore: createLocalReceiptMediaStore(mediaRoot), processingOwner: "no-ocr-test" });
    try {
      const status = await withoutOcr.inject({ method: "GET", url: `/receipt-intakes/${intakeId}` });
      assert.equal(status.statusCode, 200, status.body);
      assert.equal(status.json().intake.state, "failed");
      const [recovered, competing] = await Promise.all([
        withoutOcr.inject({ method: "POST", url: `/receipt-intakes/${intakeId}/manual-recovery`, payload }),
        recover(),
      ]);
      assert.equal(recovered.statusCode, 200, recovered.body);
      assert.equal(competing.statusCode, 200, competing.body);
      assert.deepEqual(competing.json(), recovered.json());
    } finally { await withoutOcr.close(); }

    const [first, repeated] = await Promise.all([recover(), recover()]);
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(repeated.statusCode, 200, repeated.body);
    assert.deepEqual(repeated.json(), first.json());
    const draft = first.json<{ draft: ReceiptDraft }>().draft;
    assert.equal(draft.id, `draft:${intakeId}`);
    assert.equal(draft.parser.provider, "manual-entry");
    assert.deepEqual(draft.lines[0]?.acquisitionQuantity, payload.lines[0]?.quantity);
    assert.equal((await recover({ ...payload, storeName: "Changed" })).statusCode, 409);
    assert.equal((await recover({ ...payload, operationId: "manual-recovery-operation-002" })).statusCode, 409);
    const retry = await app.inject({ method: "POST", url: `/receipt-intakes/${intakeId}/retry` });
    assert.equal(retry.statusCode, 200, retry.body);
    assert.equal(retry.json<{ draft: ReceiptDraft }>().draft.id, draft.id);
    assert.equal(calls, 1);
    assert.deepEqual((await db.query(`SELECT * FROM receipt_extraction_attempts`)).rows, attemptsBefore.rows);
    assert.deepEqual((await db.query(`SELECT id, sha256, media_storage_key FROM receipt_sources`)).rows, before.rows);
    const source = before.rows[0]!;
    assert.deepEqual(await createLocalReceiptMediaStore(mediaRoot).read(source.media_storage_key, source.sha256), bytes);
    for (const table of ["purchases", "stock_lots", "stock_movements", "price_observations", "matching_session_metrics"]) {
      assert.equal((await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`)).rows[0]?.count, 0, table);
    }
    const confirmation = { operationId: "confirm-manual-recovery-001", reviewRevision: draft.reviewRevision, productMatchRevision: draft.productMatchRevision };
    const confirm = () => app.inject({ method: "POST", url: `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`, payload: confirmation });
    const saved = await confirm();
    assert.equal(saved.statusCode, 200, saved.body);
    assert.deepEqual((await confirm()).json(), saved.json());
    for (const table of ["purchases", "stock_lots", "stock_movements", "price_observations"]) {
      assert.equal((await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`)).rows[0]?.count, 1, table);
    }
    const ocrId = "manual-recovery-ocr-completed";
    const ocr = await uploadImage(app, ocrId, pngUploadBytes("successful OCR source"));
    assert.equal(ocr.statusCode, 200, ocr.body);
    assert.equal((await recover({ ...payload, operationId: "manual-recovery-operation-003" }, ocrId)).statusCode, 409);
  } finally {
    await app.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});


test("manual recovery rechecks access and source after streaming outside the write transaction", async t => {
  const db = await createTestDatabase({ databaseUrl: postgresDatabaseUrl, resetDatabase: Boolean(postgresDatabaseUrl) });
  const root = await mkdtemp(join(tmpdir(), "groceries-recovery-stream-"));
  const app = await createApp(db, root, async () => { throw new Error("unreadable"); });
  const recovery = Fastify({ logger: false });
  t.after(async () => {
    await recovery.close();
    await app.close();
    await db.close();
    await rm(root, { recursive: true, force: true });
  });
  const intakeId = "recovery-stream-race";
  const bytes = pngUploadBytes("retained receipt");
  assert.equal((await uploadImage(app, intakeId, bytes)).statusCode, 422);
  const store = createLocalReceiptMediaStore(root);
  const events: string[] = [];
  let changeSource = true;
  const access = { householdId: LEGACY_HOUSEHOLD_ID, memberId: LEGACY_MEMBER_ID };
  const issue = async () => (await issueHouseholdSession(db, access, new Date(Date.now() + 60000))).token;
  let token = await issue();
  let revokeBeforeTransaction = false;
  registerP1Routes(recovery, {
    ...db,
    async transaction(work) {
      events.push("transaction");
      if (revokeBeforeTransaction) await revokeHouseholdSession(db, token);
      if (changeSource) {
        await db.query("UPDATE receipt_sources SET media_size_bytes=media_size_bytes+1");
        changeSource = false;
      }
      return db.transaction(work);
    },
  }, {
    processingOwner: "recovery-stream",
    receiptMediaStore: {
      ...store,
      async read() { throw new Error("recovery must not buffer the receipt"); },
      async *readStream(...args) {
        yield* store.readStream(...args);
        events.push("verified");
      },
    },
  });
  const recover = () => recovery.inject({
    method: "POST", headers: { authorization: `Bearer ${token}` }, url: `/receipt-intakes/${intakeId}/manual-recovery`,
    payload: { operationId: "recover-stream-operation", storeName: "Market",
      purchasedAt: "2026-12-01T10:00:00.000Z", printedTotalMinor: 199,
      lines: [{ label: "Apple", quantity: { value: 1, unit: "piece" }, paidMinor: 199 }] },
  });
  const stale = await recover();
  assert.equal(stale.statusCode, 409, stale.body);
  assert.deepEqual(events.splice(0), ["verified", "transaction"]);
  assert.deepEqual((await db.query("SELECT state FROM receipt_intakes")).rows, [{ state: "failed" }]);
  assert.equal((await db.query("SELECT id FROM receipt_drafts")).rows.length, 0);
  assert.equal((await db.query("SELECT id FROM operation_intents")).rows.length, 0);
  await db.query("UPDATE receipt_sources SET media_size_bytes=$1", [bytes.length]);
  revokeBeforeTransaction = true;
  const denied = await recover();
  assert.equal(denied.statusCode, 401, denied.body);
  assert.deepEqual(events.splice(0), ["verified", "transaction"]);
  assert.deepEqual((await db.query("SELECT state FROM receipt_intakes")).rows, [{ state: "failed" }]);
  assert.equal((await db.query("SELECT id FROM receipt_drafts")).rows.length, 0);
  assert.equal((await db.query("SELECT id FROM operation_intents")).rows.length, 0);
  revokeBeforeTransaction = false;
  token = await issue();
  const saved = await recover();
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual(events.splice(0), ["verified", "transaction"]);
  assert.deepEqual((await recover()).json(), saved.json());
  revokeBeforeTransaction = true;
  const deniedReplay = await recover();
  assert.equal(deniedReplay.statusCode, 401, deniedReplay.body);
  assert.equal(deniedReplay.json().draft, undefined);
  assert.ok(!events.includes("verified"));
});

test("manual recovery cannot replace a failed intake while another API instance retries extraction", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-recovery-retry-race-"));
  let calls = 0;
  let entered!: () => void;
  let release!: () => void;
  const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
  const releasePromise = new Promise<void>((resolve) => { release = resolve; });
  const extractor: ReceiptExtractor = async (_bytes, draftId) => {
    calls++;
    if (calls === 1) throw new Error("unreadable receipt");
    entered();
    await releasePromise;
    return testDraft(draftId);
  };
  const retryApp = await createApp(db, mediaRoot, extractor, "retry-owner");
  const recoveryApp = await createApp(db, mediaRoot, extractor, "recovery-owner");
  const intakeId = "manual-recovery-retry-race";
  const payload = {
    operationId: "manual-recovery-race-operation", storeName: "Market",
    purchasedAt: "2026-12-01T10:00:00.000Z", printedTotalMinor: 199,
    lines: [{ label: "Apple", quantity: { value: 1, unit: "piece" }, paidMinor: 199 }],
  };
  const recover = () => recoveryApp.inject({ method: "POST", url: `/receipt-intakes/${intakeId}/manual-recovery`, payload });
  const startRetry = () => retryApp.inject({ method: "POST", url: `/receipt-intakes/${intakeId}/retry` });
  let retry: ReturnType<typeof startRetry> | undefined;
  try {
    const failed = await uploadImage(retryApp, intakeId, pngUploadBytes("retry race source"));
    assert.equal(failed.statusCode, 422, failed.body);
    retry = startRetry();
    await enteredPromise;
    const rejected = await recover();
    assert.equal(rejected.statusCode, 409, rejected.body);
    assert.equal((await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM receipt_drafts`)).rows[0]?.count, 0);
    assert.equal((await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM operation_intents WHERE kind='receipt_manual_intake_recover'`)).rows[0]?.count, 0);
    release();
    const completed = await retry;
    assert.equal(completed.statusCode, 200, completed.body);
    assert.equal(completed.json<{ draft: ReceiptDraft }>().draft.parser.provider, "test-ocr");
    assert.equal((await recover()).statusCode, 409);
    assert.equal(calls, 2);
    assert.equal((await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM receipt_drafts`)).rows[0]?.count, 1);
  } finally {
    release();
    await retry?.catch(() => undefined);
    await retryApp.close();
    await recoveryApp.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});
