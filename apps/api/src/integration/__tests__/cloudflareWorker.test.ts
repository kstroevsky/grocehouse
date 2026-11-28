import assert from "node:assert/strict";
import test from "node:test";
import type { ReceiptDraft } from "@groceries/domain";
import { edekaReceipt } from "@groceries/testing";
import type { Database } from "../../db/database.js";
import { createTestDatabase } from "../../db/testDatabase.js";
import type { AccessContext } from "../../household/accessContext.js";
import { issueHouseholdSession } from "../../household/sessionAccess.js";
import { pngUploadBytes } from "../../testing/receiptImageFixtures.js";
import {
  createCloudflareWorker,
  type CloudflareWorkerEnv,
  type ReceiptExtractionQueueMessage,
} from "../../cloudflareWorker.js";

const access: AccessContext = {
  householdId: "household:cloudflare-worker",
  memberId: "member:cloudflare-worker",
};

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
    parser: { provider: "worker-test", version: "cloudflare-v1" },
    lines: edekaReceipt.lines.map((line) => ({ ...line })),
  };
}

test("Cloudflare Worker composes Hyperdrive-shaped database access and R2 receipt retention", async (context) => {
  const db = await createTestDatabase();
  context.after(() => db.close());
  await db.query("INSERT INTO households(id, display_name) VALUES($1,$2)", [
    access.householdId,
    "Cloudflare Worker household",
  ]);
  await db.query("INSERT INTO members(id, display_name) VALUES($1,$2)", [
    access.memberId,
    "Cloudflare Worker member",
  ]);
  await db.query("INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2)", [
    access.householdId,
    access.memberId,
  ]);
  const session = await issueHouseholdSession(db, access, new Date(Date.now() + 60_000));

  const retainedObjects = new Map<string, Uint8Array>();
  const queuedMessages: ReceiptExtractionQueueMessage[] = [];
  const env: CloudflareWorkerEnv = {
    HYPERDRIVE: { connectionString: "postgres://hyperdrive.example.invalid/grocehouse" },
    RECEIPT_MEDIA: {
      async put(storageKey, bytes) {
        retainedObjects.set(storageKey, Uint8Array.from(bytes));
      },
      async get(storageKey) {
        const bytes = retainedObjects.get(storageKey);
        if (!bytes) return null;
        return {
          async arrayBuffer() {
            return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
          },
        };
      },
    },
    RECEIPT_EXTRACTION_QUEUE: {
      async send(message) {
        queuedMessages.push(message);
      },
    },
  };
  let openedConnectionString: string | undefined;
  let closeCalls = 0;
  const workerDb: Database = {
    ...db,
    async close() {
      closeCalls += 1;
    },
  };
  let extractionCalls = 0;
  const worker = createCloudflareWorker({
    async openDatabase(connectionString) {
      openedConnectionString = connectionString;
      return workerDb;
    },
    createProcessingOwner: () => "cloudflare-worker:test-owner",
    receiptStrategies: [{
      identity: { provider: "worker-test", parserVersion: "cloudflare-v1" },
      async extractor(image, draftId) {
        assert.deepEqual(image, pngUploadBytes("cloudflare receipt"));
        extractionCalls += 1;
        return extractedDraft(draftId);
      },
    }],
  });

  const response = await worker.fetch(
    receiptRequest(
      "https://worker.example/receipt-drafts/from-image?intakeId=cloudflare-intake-001",
      `Bearer ${session.token}`,
      pngUploadBytes("cloudflare receipt"),
    ),
    env,
  );

  assert.equal(response.status, 202);
  assert.equal(openedConnectionString, env.HYPERDRIVE.connectionString);
  assert.equal(closeCalls, 1);
  assert.equal(retainedObjects.size, 1);
  assert.equal(extractionCalls, 0);
  assert.deepEqual(queuedMessages, [{
    householdId: access.householdId,
    memberId: access.memberId,
    intakeId: "cloudflare-intake-001",
  }]);
  const accepted = await response.json() as { intake: { intakeId: string; state: string } };
  assert.equal(accepted.intake.intakeId, "cloudflare-intake-001");
  assert.equal(accepted.intake.state, "pending");
  const acceptedCounts = await db.query<{
    intakes: number | string;
    sources: number | string;
    drafts: number | string;
  } & Record<string, unknown>>(
    `SELECT
       (SELECT count(*) FROM receipt_intakes WHERE household_id=$1 AND client_intake_id=$2) AS intakes,
       (SELECT count(*) FROM receipt_sources WHERE household_id=$1) AS sources,
       (SELECT count(*) FROM receipt_drafts WHERE household_id=$1) AS drafts`,
    [access.householdId, "cloudflare-intake-001"],
  );
  assert.deepEqual(
    Object.fromEntries(Object.entries(acceptedCounts.rows[0] ?? {}).map(([key, value]) => [key, Number(value)])),
    { intakes: 1, sources: 1, drafts: 0 },
  );

  await worker.queue({ messages: [{ body: queuedMessages[0] }] }, env);
  await worker.queue({ messages: [{ body: queuedMessages[0] }] }, env);
  assert.equal(extractionCalls, 1);

  const status = await worker.fetch(new Request(
    "https://worker.example/receipt-intakes/cloudflare-intake-001",
    { headers: { authorization: `Bearer ${session.token}` } },
  ), env);
  assert.equal(status.status, 200);
  assert.equal((await status.json() as { intake: { state: string } }).intake.state, "completed");

  const retried = await worker.fetch(new Request(
    "https://worker.example/receipt-intakes/cloudflare-intake-001/retry",
    { method: "POST", headers: { authorization: `Bearer ${session.token}` } },
  ), env);
  assert.equal(retried.status, 200);
  assert.equal((await retried.json() as { draft: ReceiptDraft }).draft.parser.provider, "worker-test");
  assert.equal(queuedMessages.length, 1);

  const completedCounts = await db.query<{
    drafts: number | string;
    attempts: number | string;
  } & Record<string, unknown>>(
    `SELECT
       (SELECT count(*) FROM receipt_drafts WHERE household_id=$1) AS drafts,
       (SELECT count(*) FROM receipt_extraction_attempts
          WHERE intake_id=(SELECT id FROM receipt_intakes WHERE household_id=$1 AND client_intake_id=$2)) AS attempts`,
    [access.householdId, "cloudflare-intake-001"],
  );
  assert.deepEqual(
    Object.fromEntries(Object.entries(completedCounts.rows[0] ?? {}).map(([key, value]) => [key, Number(value)])),
    { drafts: 1, attempts: 1 },
  );
});

test("Cloudflare Worker builds remote receipt extraction from environment bindings", async (context) => {
  const db = await createTestDatabase();
  context.after(() => db.close());
  await db.query("INSERT INTO households(id, display_name) VALUES($1,$2)", [
    access.householdId,
    "Cloudflare Worker household",
  ]);
  await db.query("INSERT INTO members(id, display_name) VALUES($1,$2)", [
    access.memberId,
    "Cloudflare Worker member",
  ]);
  await db.query("INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2)", [
    access.householdId,
    access.memberId,
  ]);
  const session = await issueHouseholdSession(db, access, new Date(Date.now() + 60_000));

  const retainedObjects = new Map<string, Uint8Array>();
  const queuedMessages: ReceiptExtractionQueueMessage[] = [];
  const env: CloudflareWorkerEnv = {
    HYPERDRIVE: { connectionString: "postgres://hyperdrive.example.invalid/grocehouse" },
    RECEIPT_MEDIA: {
      async put(storageKey, bytes) {
        retainedObjects.set(storageKey, Uint8Array.from(bytes));
      },
      async get(storageKey) {
        const bytes = retainedObjects.get(storageKey);
        if (!bytes) return null;
        return {
          async arrayBuffer() {
            return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
          },
        };
      },
    },
    RECEIPT_INFERENCE_ENDPOINT: "https://inference.example/receipts/extract",
    RECEIPT_INFERENCE_TOKEN: "worker-secret-token",
    RECEIPT_INFERENCE_PROVIDER: "worker-remote-test",
    RECEIPT_INFERENCE_MODEL: "vision-model-test",
    RECEIPT_INFERENCE_PARSER_VERSION: "worker-remote-v1",
    RECEIPT_INFERENCE_TIMEOUT_MS: "180000",
    RECEIPT_EXTRACTION_QUEUE: {
      async send(message) {
        queuedMessages.push(message);
      },
    },
  };
  let inferenceCalls = 0;
  const worker = createCloudflareWorker({
    async openDatabase() {
      return {
        ...db,
        async close() {},
      };
    },
    createProcessingOwner: () => "cloudflare-worker:remote-test-owner",
    async receiptInferenceFetcher(input, init) {
      inferenceCalls += 1;
      assert.equal(String(input), env.RECEIPT_INFERENCE_ENDPOINT);
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), `Bearer ${env.RECEIPT_INFERENCE_TOKEN}`);
      const draftId = headers.get("x-grocehouse-receipt-draft-id");
      assert.ok(draftId);
      assert.deepEqual(Buffer.from(init?.body as Uint8Array), pngUploadBytes("cloudflare remote receipt"));
      return new Response(JSON.stringify({
        ...edekaReceipt,
        id: draftId,
        parser: {
          provider: env.RECEIPT_INFERENCE_PROVIDER,
          version: env.RECEIPT_INFERENCE_PARSER_VERSION,
        },
        lines: edekaReceipt.lines.map((line) => ({ ...line })),
      }), { status: 200 });
    },
  });

  const response = await worker.fetch(
    receiptRequest(
      "https://worker.example/receipt-drafts/from-image?intakeId=cloudflare-remote-intake-001",
      `Bearer ${session.token}`,
      pngUploadBytes("cloudflare remote receipt"),
    ),
    env,
  );

  assert.equal(response.status, 202);
  assert.equal(inferenceCalls, 0);
  assert.equal(queuedMessages.length, 1);

  await worker.queue({ messages: [{ body: queuedMessages[0] }] }, env);
  assert.equal(inferenceCalls, 1);

  const completed = await worker.fetch(new Request(
    "https://worker.example/receipt-intakes/cloudflare-remote-intake-001/retry",
    { method: "POST", headers: { authorization: `Bearer ${session.token}` } },
  ), env);
  assert.equal(completed.status, 200);
  const body = await completed.json() as { draft: ReceiptDraft };
  assert.equal(body.draft.parser.provider, env.RECEIPT_INFERENCE_PROVIDER);
  assert.equal(body.draft.parser.version, env.RECEIPT_INFERENCE_PARSER_VERSION);
  const attempt = await db.query<{
    provider: string;
    provider_model: string | null;
    parser_version: string | null;
  } & Record<string, unknown>>(
    `SELECT provider, provider_model, parser_version
       FROM receipt_extraction_attempts
      WHERE household_id=$1`,
    [access.householdId],
  );
  assert.deepEqual(attempt.rows[0], {
    provider: env.RECEIPT_INFERENCE_PROVIDER,
    provider_model: env.RECEIPT_INFERENCE_MODEL,
    parser_version: env.RECEIPT_INFERENCE_PARSER_VERSION,
  });
});

test("Cloudflare Worker rejects partial remote inference configuration", async (context) => {
  const db = await createTestDatabase();
  context.after(() => db.close());
  let closeCalls = 0;
  const worker = createCloudflareWorker({
    async openDatabase() {
      return {
        ...db,
        async close() {
          closeCalls += 1;
        },
      };
    },
  });
  const env: CloudflareWorkerEnv = {
    HYPERDRIVE: { connectionString: "postgres://hyperdrive.example.invalid/grocehouse" },
    RECEIPT_MEDIA: {
      async put() {},
      async get() {
        return null;
      },
    },
    RECEIPT_INFERENCE_ENDPOINT: "https://inference.example/receipts/extract",
  };

  await assert.rejects(
    worker.fetch(new Request("https://worker.example/health"), env),
    /receipt inference configuration is incomplete/,
  );
  assert.equal(closeCalls, 1);
});

test("Cloudflare Worker rejects an invalid remote inference timeout", async (context) => {
  const db = await createTestDatabase();
  context.after(() => db.close());
  let closeCalls = 0;
  const worker = createCloudflareWorker({
    async openDatabase() {
      return {
        ...db,
        async close() {
          closeCalls += 1;
        },
      };
    },
  });
  const env: CloudflareWorkerEnv = {
    HYPERDRIVE: { connectionString: "postgres://hyperdrive.example.invalid/grocehouse" },
    RECEIPT_MEDIA: {
      async put() {},
      async get() {
        return null;
      },
    },
    RECEIPT_INFERENCE_ENDPOINT: "https://inference.example/receipts/extract",
    RECEIPT_INFERENCE_PROVIDER: "worker-remote-test",
    RECEIPT_INFERENCE_PARSER_VERSION: "worker-remote-v1",
    RECEIPT_INFERENCE_TIMEOUT_MS: "0",
  };

  await assert.rejects(
    worker.fetch(new Request("https://worker.example/health"), env),
    /RECEIPT_INFERENCE_TIMEOUT_MS must be a positive integer/,
  );
  assert.equal(closeCalls, 1);
});

test("Cloudflare Worker leaves receipt routes disabled until a Worker-safe extractor is configured", async (context) => {
  const db = await createTestDatabase();
  context.after(() => db.close());
  await db.query("INSERT INTO households(id, display_name) VALUES($1,$2)", [
    access.householdId,
    "Cloudflare Worker household",
  ]);
  await db.query("INSERT INTO members(id, display_name) VALUES($1,$2)", [
    access.memberId,
    "Cloudflare Worker member",
  ]);
  await db.query("INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2)", [
    access.householdId,
    access.memberId,
  ]);
  const session = await issueHouseholdSession(db, access, new Date(Date.now() + 60_000));
  let closeCalls = 0;
  const worker = createCloudflareWorker({
    async openDatabase() {
      return {
        ...db,
        async close() {
          closeCalls += 1;
        },
      };
    },
  });
  const env: CloudflareWorkerEnv = {
    HYPERDRIVE: { connectionString: "postgres://hyperdrive.example.invalid/grocehouse" },
    RECEIPT_MEDIA: {
      async put() {},
      async get() {
        return null;
      },
    },
  };

  const response = await worker.fetch(
    new Request("https://worker.example/receipt-intakes/cloudflare-intake-001", {
      headers: { authorization: `Bearer ${session.token}` },
    }),
    env,
  );
  assert.equal(response.status, 404);
  assert.equal(closeCalls, 1);
});
