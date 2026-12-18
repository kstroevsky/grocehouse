import assert from "node:assert/strict";
import test from "node:test";
import type { ReceiptDraft } from "@groceries/domain";
import { edekaReceipt } from "@groceries/testing";
import type { Database } from "../../db/database.js";
import { createTestDatabase } from "../../db/testDatabase.js";
import type { AccessContext } from "../../household/accessContext.js";
import { issueHouseholdSession } from "../../household/sessionAccess.js";
import { HOUSEHOLD_TRANSFER_MAX_ARCHIVE_BYTES } from "../../household/householdTransferStoreShared.js";
import {
  RECEIPT_EXTRACTION_MAX_INFERENCE_TIMEOUT_MS,
  RECEIPT_EXTRACTION_STALE_AFTER_MS,
} from "../../receipts/receiptExtraction.js";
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

function testHouseholdTransferBucket(): CloudflareWorkerEnv["HOUSEHOLD_TRANSFER"] {
  const objects = new Map<string, Uint8Array>();
  return {
    async put(key, value, options) {
      assert.equal(options.onlyIf.get("If-None-Match"), "*");
      if (objects.has(key)) return null;
      objects.set(key, Uint8Array.from(value));
      return {};
    },
    async get(key) {
      const bytes = objects.get(key);
      if (!bytes) return null;
      return {
        size: bytes.byteLength,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes.slice());
            controller.close();
          },
        }),
        async arrayBuffer() {
          return bytes.slice().buffer as ArrayBuffer;
        },
      };
    },
    async list({ prefix, cursor }) {
      const keys = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
      const offset = Number(cursor ?? 0);
      const pageSize = 2;
      const page = keys.slice(offset, offset + pageSize);
      const nextOffset = offset + page.length;
      return {
        objects: page.map((key) => ({ key })),
        truncated: nextOffset < keys.length,
        ...(nextOffset < keys.length ? { cursor: String(nextOffset) } : {}),
      };
    },
    async delete(keys) {
      for (const key of keys) objects.delete(key);
    },
  };
}

function workerJsonRequest(path: string, token: string, method = "GET", body?: unknown): Request {
  const headers = new Headers({ authorization: `Bearer ${token}` });
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    headers.set("content-type", "application/json");
    init.body = JSON.stringify(body);
  }
  return new Request(`https://worker.example${path}`, init);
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
    parser: { provider: "worker-test", version: "cloudflare-v1" },
    lines: edekaReceipt.lines.map((line) => ({ ...line })),
  };
}

async function seedEditableRecoveryDraft(db: Database, draftId: string) {
  const sourceId = `source:${draftId}`;
  await db.query(
    `INSERT INTO receipt_sources(id, kind, original_name, sha256, created_at, household_id)
     VALUES($1,'fixture','cloudflare-recovery.png',$2,now(),$3)`,
    [sourceId, "a".repeat(64), access.householdId],
  );
  await db.query(
    `INSERT INTO receipt_drafts
      (id, source_id, store_name, purchased_at, currency, printed_total_minor,
       parser_provider, parser_version, status, household_id)
     VALUES($1,$2,'Cloudflare recovery shop',now(),'EUR',199,'worker-test','cloudflare-v1','needs_review',$3)`,
    [draftId, sourceId, access.householdId],
  );
  await db.query(
    `INSERT INTO receipt_line_candidates
      (id, draft_id, sequence, raw_text, role, paid_minor, currency, confidence)
     VALUES($1,$2,0,'BIO VOLLMILCH 1L','stock',199,'EUR',0.5)`,
    [`line:${draftId}`, draftId],
  );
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
    HOUSEHOLD_TRANSFER: testHouseholdTransferBucket(),
    RECEIPT_MEDIA: {
      async put(storageKey, bytes) {
        retainedObjects.set(storageKey, await collectReceiptMediaBytes(bytes));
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

  const acknowledged: string[] = [];
  const delayedRetries: number[] = [];
  await db.query(
    `UPDATE receipt_intakes
        SET state='processing', processing_owner=$1, processing_started_at=$2
      WHERE household_id=$3 AND client_intake_id=$4`,
    ["interrupted-worker", new Date(Date.now() - 300_000).toISOString(), access.householdId, "cloudflare-intake-001"],
  );
  await worker.queue({
    queue: "grocehouse-receipt-extraction-pilot",
    messages: [{
      body: queuedMessages[0],
      ack: () => { acknowledged.push("processing"); },
      retry: (options) => { delayedRetries.push(options?.delaySeconds ?? 0); },
    }],
  }, env);
  assert.equal(acknowledged.length, 0);
  assert.deepEqual(delayedRetries, [Math.ceil(RECEIPT_EXTRACTION_STALE_AFTER_MS / 1000) + 5]);
  assert.equal(extractionCalls, 0);
  await db.query(
    `UPDATE receipt_intakes SET processing_started_at=$1
      WHERE household_id=$2 AND client_intake_id=$3`,
    [new Date(Date.now() - RECEIPT_EXTRACTION_STALE_AFTER_MS - 1_000).toISOString(), access.householdId, "cloudflare-intake-001"],
  );
  await assert.rejects(
    worker.queue({
      queue: "grocehouse-receipt-extraction-pilot",
      messages: [
        {
          body: queuedMessages[0],
          ack: () => { acknowledged.push("accepted"); },
          retry: () => { assert.fail("Completed receipt must not retry"); },
        },
        {
          body: { intakeId: "invalid-without-household" },
          ack: () => { acknowledged.push("invalid"); },
          retry: () => { assert.fail("Invalid queue message must reject"); },
        },
      ],
    }, env),
    /Receipt extraction queue message is invalid/,
  );
  assert.deepEqual(acknowledged, ["accepted"]);
  await worker.queue({
    queue: "grocehouse-receipt-extraction-pilot",
    messages: [{
      body: queuedMessages[0],
      ack: () => { acknowledged.push("replayed"); },
      retry: () => { assert.fail("Committed replay must not retry"); },
    }],
  }, env);
  assert.deepEqual(acknowledged, ["accepted", "replayed"]);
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
  const retriedBody = await retried.json() as { draft: ReceiptDraft };
  assert.equal(retriedBody.draft.parser.provider, "worker-test");
  assert.equal(queuedMessages.length, 1);

  const confirmationBody = {
    operationId: "cloudflare-confirm-001",
    reviewRevision: retriedBody.draft.reviewRevision,
    productMatchRevision: retriedBody.draft.productMatchRevision,
  };
  const confirm = () => worker.fetch(new Request(
    `https://worker.example/receipt-drafts/${encodeURIComponent(retriedBody.draft.id)}/confirm`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${session.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(confirmationBody),
    },
  ), env);
  const confirmed = await confirm();
  assert.equal(confirmed.status, 200);
  const confirmedBody = await confirmed.json();
  const replayed = await confirm();
  assert.equal(replayed.status, 200);
  assert.deepEqual(await replayed.json(), confirmedBody);

  const completedCounts = await db.query<{
    drafts: number | string;
    attempts: number | string;
    purchases: number | string;
    purchaseLines: number | string;
    stockLots: number | string;
    stockMovements: number | string;
    prices: number | string;
  } & Record<string, unknown>>(
    `SELECT
       (SELECT count(*) FROM receipt_drafts WHERE household_id=$1) AS drafts,
       (SELECT count(*) FROM receipt_extraction_attempts
          WHERE intake_id=(SELECT id FROM receipt_intakes WHERE household_id=$1 AND client_intake_id=$2)) AS attempts,
       (SELECT count(*) FROM purchases WHERE household_id=$1) AS purchases,
       (SELECT count(*) FROM purchase_lines
          WHERE purchase_id IN (SELECT id FROM purchases WHERE household_id=$1)) AS "purchaseLines",
       (SELECT count(*) FROM stock_lots WHERE household_id=$1) AS "stockLots",
       (SELECT count(*) FROM stock_movements WHERE household_id=$1) AS "stockMovements",
       (SELECT count(*) FROM price_observations WHERE household_id=$1) AS prices`,
    [access.householdId, "cloudflare-intake-001"],
  );
  assert.deepEqual(
    Object.fromEntries(Object.entries(completedCounts.rows[0] ?? {}).map(([key, value]) => [key, Number(value)])),
    {
      drafts: 1,
      attempts: 1,
      purchases: 1,
      purchaseLines: edekaReceipt.lines.length,
      stockLots: edekaReceipt.lines.filter((line) => line.role === "stock").length,
      stockMovements: edekaReceipt.lines.filter((line) => line.role === "stock").length,
      prices: edekaReceipt.lines.filter((line) => line.role === "stock").length,
    },
  );
});

test("Cloudflare Worker recovers failed extraction through the dead-letter consumer and acknowledges completed duplicates", async (context) => {
  const db = await createTestDatabase();
  context.after(() => db.close());
  await db.query("INSERT INTO households(id, display_name) VALUES($1,$2)", [
    access.householdId,
    "Cloudflare Worker retry household",
  ]);
  await db.query("INSERT INTO members(id, display_name) VALUES($1,$2)", [
    access.memberId,
    "Cloudflare Worker retry member",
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
    HOUSEHOLD_TRANSFER: testHouseholdTransferBucket(),
    RECEIPT_MEDIA: {
      async put(storageKey, bytes) {
        retainedObjects.set(storageKey, await collectReceiptMediaBytes(bytes));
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
  const workerDb: Database = {
    ...db,
    async close() {},
  };
  let extractionCalls = 0;
  const worker = createCloudflareWorker({
    async openDatabase(connectionString) {
      assert.equal(connectionString, env.HYPERDRIVE.connectionString);
      return workerDb;
    },
    createProcessingOwner: () => `cloudflare-worker:retry-${extractionCalls}`,
    receiptStrategies: [{
      identity: { provider: "worker-retry-test", parserVersion: "cloudflare-v1" },
      async extractor(_image, draftId) {
        extractionCalls += 1;
        if (extractionCalls === 1) throw new Error("temporary inference gateway timeout");
        return extractedDraft(draftId);
      },
    }],
  });

  const accepted = await worker.fetch(
    receiptRequest(
      "https://worker.example/receipt-drafts/from-image?intakeId=cloudflare-retry-intake-001",
      `Bearer ${session.token}`,
      pngUploadBytes("cloudflare retry receipt"),
    ),
    env,
  );
  assert.equal(accepted.status, 202);
  assert.equal(queuedMessages.length, 1);

  let acknowledged = 0;
  const explicitRetries: Array<number | undefined> = [];
  const redeliver = (queue: string) => worker.queue({
    queue,
    messages: [{
      body: queuedMessages[0],
      ack: () => { acknowledged += 1; },
      retry: (options) => { explicitRetries.push(options?.delaySeconds); },
    }],
  }, env);

  await assert.rejects(
    redeliver("grocehouse-receipt-extraction-pilot"),
    /Receipt extraction failed; the retained intake can be retried/,
  );
  assert.equal(acknowledged, 0, "a failed extraction must remain unacknowledged for queue redelivery");
  assert.deepEqual(explicitRetries, [], "an extraction failure must reject the batch for automatic queue retry");
  assert.equal(extractionCalls, 1);

  const failed = await db.query<{
    state: string;
    attempt_count: number | string;
    last_error: string | null;
    attempts: number | string;
    failed_attempts: number | string;
    drafts: number | string;
  } & Record<string, unknown>>(
    `SELECT i.state, i.attempt_count, i.last_error,
            (SELECT count(*) FROM receipt_extraction_attempts a WHERE a.intake_id=i.id) AS attempts,
            (SELECT count(*) FROM receipt_extraction_attempts a WHERE a.intake_id=i.id AND a.state='failed') AS failed_attempts,
            (SELECT count(*) FROM receipt_drafts d WHERE d.id=i.draft_id AND d.household_id=i.household_id) AS drafts
       FROM receipt_intakes i
      WHERE i.household_id=$1 AND i.client_intake_id=$2`,
    [access.householdId, "cloudflare-retry-intake-001"],
  );
  assert.deepEqual(
    Object.fromEntries(Object.entries(failed.rows[0] ?? {}).map(([key, value]) => [
      key,
      key === "state" || key === "last_error" ? value : Number(value),
    ])),
    {
      state: "failed",
      attempt_count: 1,
      last_error: "temporary inference gateway timeout",
      attempts: 1,
      failed_attempts: 1,
      drafts: 0,
    },
  );

  await redeliver("grocehouse-receipt-extraction-pilot-dlq");
  assert.equal(acknowledged, 1, "successful redelivery must acknowledge the original queue message");
  assert.deepEqual(explicitRetries, []);
  assert.equal(extractionCalls, 2);

  await redeliver("grocehouse-receipt-extraction-pilot-dlq");
  assert.equal(acknowledged, 2, "duplicate delivery after completion must be acknowledged");
  assert.deepEqual(explicitRetries, []);
  assert.equal(extractionCalls, 2, "duplicate delivery must not invoke inference again");

  const completed = await db.query<{
    state: string;
    attempt_count: number | string;
    attempts: number | string;
    failed_attempts: number | string;
    completed_attempts: number | string;
    drafts: number | string;
  } & Record<string, unknown>>(
    `SELECT i.state, i.attempt_count,
            (SELECT count(*) FROM receipt_extraction_attempts a WHERE a.intake_id=i.id) AS attempts,
            (SELECT count(*) FROM receipt_extraction_attempts a WHERE a.intake_id=i.id AND a.state='failed') AS failed_attempts,
            (SELECT count(*) FROM receipt_extraction_attempts a WHERE a.intake_id=i.id AND a.state='completed') AS completed_attempts,
            (SELECT count(*) FROM receipt_drafts d WHERE d.id=i.draft_id AND d.household_id=i.household_id) AS drafts
       FROM receipt_intakes i
      WHERE i.household_id=$1 AND i.client_intake_id=$2`,
    [access.householdId, "cloudflare-retry-intake-001"],
  );
  assert.deepEqual(
    Object.fromEntries(Object.entries(completed.rows[0] ?? {}).map(([key, value]) => [
      key,
      key === "state" ? value : Number(value),
    ])),
    {
      state: "completed",
      attempt_count: 2,
      attempts: 2,
      failed_attempts: 1,
      completed_attempts: 1,
      drafts: 1,
    },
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
    HOUSEHOLD_TRANSFER: testHouseholdTransferBucket(),
    RECEIPT_MEDIA: {
      async put(storageKey, bytes) {
        retainedObjects.set(storageKey, await collectReceiptMediaBytes(bytes));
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

  let acknowledged = false;
  await worker.queue({ queue: "grocehouse-receipt-extraction-pilot", messages: [{
    body: queuedMessages[0],
    ack: () => { acknowledged = true; },
    retry: () => { assert.fail("Successful remote extraction must not retry"); },
  }] }, env);
  assert.equal(acknowledged, true);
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

test("Cloudflare Worker scopes recovery photo inference and retries without inventory mutation", async (context) => {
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
  const draftId = "draft:cloudflare-recovery-001";
  await seedEditableRecoveryDraft(db, draftId);

  const retainedObjects = new Map<string, Uint8Array>();
  const baseEnv: CloudflareWorkerEnv = {
    HYPERDRIVE: { connectionString: "postgres://hyperdrive.example.invalid/grocehouse" },
    HOUSEHOLD_TRANSFER: testHouseholdTransferBucket(),
    RECEIPT_MEDIA: {
      async put(storageKey, bytes) {
        retainedObjects.set(storageKey, await collectReceiptMediaBytes(bytes));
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
  };
  const configuredEnv: CloudflareWorkerEnv = {
    ...baseEnv,
    RECOVERY_PHOTO_INFERENCE_ENDPOINT: "https://inference.example/v1/chat/completions",
    RECOVERY_PHOTO_INFERENCE_TOKEN: "recovery-worker-token",
    RECOVERY_PHOTO_INFERENCE_MODEL: "recovery-vision-model",
    RECOVERY_PHOTO_INFERENCE_TIMEOUT_MS: "60000",
  };
  let inferenceCalls = 0;
  const worker = createCloudflareWorker({
    async openDatabase() {
      return {
        ...db,
        async close() {},
      };
    },
    async recoveryPhotoInferenceFetcher(input, init) {
      inferenceCalls += 1;
      assert.equal(String(input), configuredEnv.RECOVERY_PHOTO_INFERENCE_ENDPOINT);
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), `Bearer ${configuredEnv.RECOVERY_PHOTO_INFERENCE_TOKEN}`);
      const body = JSON.parse(String(init?.body)) as {
        model?: string;
        messages?: Array<{ content?: Array<{ image_url?: { url?: string } }> }>;
      };
      assert.equal(body.model, configuredEnv.RECOVERY_PHOTO_INFERENCE_MODEL);
      assert.match(body.messages?.[0]?.content?.[1]?.image_url?.url ?? "", /^data:image\/png;base64,/);
      if (inferenceCalls === 1) {
        return new Response("temporary inference failure", { status: 503 });
      }
      return Response.json({
        choices: [{
          message: {
            content: JSON.stringify({
              candidates: [{
                label: "Bio Vollmilch 1L",
                barcode: "4008400404322",
                packQuantity: { value: 1, unit: "l" },
                confidence: 0.97,
              }],
            }),
          },
        }],
      });
    },
  });
  const authorization = `Bearer ${session.token}`;
  const disabledBytes = pngUploadBytes("cloudflare recovery disabled");
  const disabledResponse = await worker.fetch(
    receiptRequest(
      `https://worker.example/receipt-drafts/${encodeURIComponent(draftId)}/recovery-photos?photoId=cloudflare-photo-disabled-001`,
      authorization,
      disabledBytes,
    ),
    baseEnv,
  );
  assert.equal(disabledResponse.status, 200);
  assert.equal(inferenceCalls, 0);
  const disabledBody = await disabledResponse.json() as {
    recoveryPhoto: { candidates: unknown[] };
  };
  assert.deepEqual(disabledBody.recoveryPhoto.candidates, []);

  const retryBytes = pngUploadBytes("cloudflare recovery retry");
  const retryUrl = `https://worker.example/receipt-drafts/${encodeURIComponent(draftId)}/recovery-photos?photoId=cloudflare-photo-retry-001`;
  const failed = await worker.fetch(receiptRequest(retryUrl, authorization, retryBytes), configuredEnv);
  assert.equal(failed.status, 200);
  assert.equal(inferenceCalls, 1);
  const failedBody = await failed.json() as {
    recoveryPhoto: {
      candidates: unknown[];
      detection: { state: string; error?: string };
    };
  };
  assert.deepEqual(failedBody.recoveryPhoto.candidates, []);
  assert.deepEqual(failedBody.recoveryPhoto.detection, {
    state: "failed",
    error: "vLLM recovery photo detection failed with HTTP 503",
  });

  const retried = await worker.fetch(new Request(
    `https://worker.example/receipt-drafts/${encodeURIComponent(draftId)}/recovery-photos/cloudflare-photo-retry-001/detection`,
    { method: "POST", headers: { authorization } },
  ), configuredEnv);
  assert.equal(retried.status, 200);
  assert.equal(inferenceCalls, 2);
  const retriedBody = await retried.json() as {
    recoveryPhoto: {
      candidates: Array<{ label?: string; barcode?: string; provider?: string; providerVersion?: string }>;
    };
  };
  assert.deepEqual(
    retriedBody.recoveryPhoto.candidates.map((candidate) => ({
      label: candidate.label,
      barcode: candidate.barcode,
      provider: candidate.provider,
      providerVersion: candidate.providerVersion,
    })),
    [{
      label: "Bio Vollmilch 1L",
      barcode: "4008400404322",
      provider: "vllm-recovery-photo",
      providerVersion: "1:recovery-vision-model",
    }],
  );

  const durableCounts = await db.query<{
    photos: number | string;
    retry_candidates: number | string;
    operations: number | string;
    committed_operations: number | string;
    purchases: number | string;
    stock_lots: number | string;
    prices: number | string;
  } & Record<string, unknown>>(
    `SELECT
       (SELECT count(*) FROM receipt_recovery_photos WHERE household_id=$1 AND receipt_draft_id=$2) AS photos,
       (SELECT count(*) FROM receipt_recovery_candidates candidate
          JOIN receipt_recovery_photos photo ON photo.id=candidate.recovery_photo_id
         WHERE photo.household_id=$1 AND photo.receipt_draft_id=$2 AND photo.client_photo_id=$3) AS retry_candidates,
       (SELECT count(*) FROM operation_intents
         WHERE household_id=$1 AND kind='receipt-recovery-photo-detection') AS operations,
       (SELECT count(*) FROM operation_intents
         WHERE household_id=$1 AND kind='receipt-recovery-photo-detection' AND state='committed') AS committed_operations,
       (SELECT count(*) FROM purchases WHERE household_id=$1) AS purchases,
       (SELECT count(*) FROM stock_lots WHERE household_id=$1) AS stock_lots,
       (SELECT count(*) FROM price_observations WHERE household_id=$1) AS prices`,
    [access.householdId, draftId, "cloudflare-photo-retry-001"],
  );
  assert.deepEqual(
    Object.fromEntries(Object.entries(durableCounts.rows[0] ?? {}).map(([key, value]) => [key, Number(value)])),
    {
      photos: 2,
      retry_candidates: 1,
      operations: 1,
      committed_operations: 1,
      purchases: 0,
      stock_lots: 0,
      prices: 0,
    },
  );
});

test("Cloudflare Worker runs stocktake multi-view analysis through scoped vLLM settings", async (context) => {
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
  const baseEnv: CloudflareWorkerEnv = {
    HYPERDRIVE: { connectionString: "postgres://hyperdrive.example.invalid/grocehouse" },
    HOUSEHOLD_TRANSFER: testHouseholdTransferBucket(),
    RECEIPT_MEDIA: {
      async put(storageKey, bytes) {
        retainedObjects.set(storageKey, await collectReceiptMediaBytes(bytes));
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
  };
  const configuredEnv: CloudflareWorkerEnv = {
    ...baseEnv,
    STOCKTAKE_VLLM_CHAT_COMPLETIONS_ENDPOINT: "https://inference.example/v1/chat/completions",
    STOCKTAKE_VLLM_MODEL: "stocktake-vision-model",
    STOCKTAKE_VLLM_API_KEY: "stocktake-worker-token",
    STOCKTAKE_VLLM_REQUEST_TIMEOUT_MS: "60000",
  };
  let inferenceCalls = 0;
  const worker = createCloudflareWorker({
    async openDatabase() {
      return {
        ...db,
        async close() {},
      };
    },
    async stocktakePhotoInferenceFetcher(input, init) {
      inferenceCalls += 1;
      assert.equal(String(input), configuredEnv.STOCKTAKE_VLLM_CHAT_COMPLETIONS_ENDPOINT);
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), `Bearer ${configuredEnv.STOCKTAKE_VLLM_API_KEY}`);
      const body = JSON.parse(String(init?.body)) as {
        model?: string;
        messages?: Array<{ content?: Array<{ image_url?: { url?: string } }> }>;
      };
      assert.equal(body.model, configuredEnv.STOCKTAKE_VLLM_MODEL);
      const imageUrl = body.messages?.[0]?.content
        ?.find((block) => block.image_url)
        ?.image_url?.url;
      assert.match(imageUrl ?? "", /^data:image\/png;base64,/);
      return Response.json({
        choices: [{
          message: {
            content: JSON.stringify({
              proposals: [{
                displayName: "Greek yogurt",
                stocktakeItemId: null,
                quantityStatus: "unknown",
                quantityValue: null,
                quantityUnit: null,
                confidence: 0.84,
                evidenceObservationIds: ["cloudflare-stocktake-view-001"],
                overlapGroupId: null,
              }],
              followUps: [{
                viewType: "label",
                prompt: "Capture the yogurt label clearly.",
                relatedProposalIndexes: [0],
              }],
            }),
          },
        }],
      });
    },
  });
  const authorization = `Bearer ${session.token}`;
  const createResponse = await worker.fetch(new Request("https://worker.example/stocktakes", {
    method: "POST",
    headers: {
      authorization,
      "content-type": "application/json",
    },
    body: JSON.stringify({ sessionId: "cloudflare-stocktake-001", locationScope: "fridge" }),
  }), baseEnv);
  assert.equal(createResponse.status, 200);

  const uploadResponse = await worker.fetch(
    receiptRequest(
      "https://worker.example/stocktakes/cloudflare-stocktake-001/observations?observationId=cloudflare-stocktake-view-001&viewType=perspective",
      authorization,
      pngUploadBytes("cloudflare stocktake perspective"),
    ),
    baseEnv,
  );
  assert.equal(uploadResponse.status, 200);
  assert.equal(retainedObjects.size, 1);

  const disabled = await worker.fetch(new Request(
    "https://worker.example/stocktakes/cloudflare-stocktake-001/analyze-photos",
    { method: "POST", headers: { authorization } },
  ), baseEnv);
  assert.equal(disabled.status, 503);
  assert.equal(inferenceCalls, 0);

  const analyzed = await worker.fetch(new Request(
    "https://worker.example/stocktakes/cloudflare-stocktake-001/analyze-photos",
    { method: "POST", headers: { authorization } },
  ), configuredEnv);
  assert.equal(analyzed.status, 200);
  assert.equal(inferenceCalls, 1);
  const body = await analyzed.json() as {
    analysis: {
      proposals: Array<{ proposalId: string; quantity: { status: string } }>;
      followUps: Array<{ requestId: string; viewType: string; relatedProposalIds: string[] }>;
    };
  };
  assert.equal(body.analysis.proposals[0]?.quantity.status, "unknown");
  assert.match(body.analysis.proposals[0]?.proposalId ?? "", /^proposal-[0-9a-f]{20}$/);
  assert.equal(body.analysis.followUps[0]?.viewType, "label");
  assert.match(body.analysis.followUps[0]?.requestId ?? "", /^follow-up-[0-9a-f]{20}$/);
  assert.deepEqual(body.analysis.followUps[0]?.relatedProposalIds, [body.analysis.proposals[0]?.proposalId]);
});

test("Cloudflare Worker rejects partial recovery photo inference configuration", async (context) => {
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
    HOUSEHOLD_TRANSFER: testHouseholdTransferBucket(),
    RECEIPT_MEDIA: {
      async put() {},
      async get() {
        return null;
      },
    },
    RECOVERY_PHOTO_INFERENCE_ENDPOINT: "https://inference.example/v1/chat/completions",
  };

  await assert.rejects(
    worker.fetch(new Request("https://worker.example/health"), env),
    /recovery photo inference configuration is incomplete/,
  );
  assert.equal(closeCalls, 1);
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
    HOUSEHOLD_TRANSFER: testHouseholdTransferBucket(),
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
    /receipt inference configuration is incomplete/i,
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
    HOUSEHOLD_TRANSFER: testHouseholdTransferBucket(),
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

  await assert.rejects(
    worker.fetch(new Request("https://worker.example/health"), {
      ...env,
      RECEIPT_INFERENCE_TIMEOUT_MS: String(RECEIPT_EXTRACTION_MAX_INFERENCE_TIMEOUT_MS + 1),
    }),
    /RECEIPT_INFERENCE_TIMEOUT_MS must not exceed 300000/,
  );
  assert.equal(closeCalls, 2);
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
    HOUSEHOLD_TRANSFER: testHouseholdTransferBucket(),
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

test("Cloudflare Worker serves household transfers from R2 across requests and isolates households", async (context) => {
  const db = await createTestDatabase();
  context.after(() => db.close());
  const otherAccess: AccessContext = {
    householdId: "household:cloudflare-worker-other",
    memberId: "member:cloudflare-worker-other",
  };
  for (const [householdId, memberId, displayName] of [
    [access.householdId, access.memberId, "Cloudflare Worker household"],
    [otherAccess.householdId, otherAccess.memberId, "Other Cloudflare household"],
  ]) {
    await db.query("INSERT INTO households(id, display_name) VALUES($1,$2)", [householdId, displayName]);
    await db.query("INSERT INTO members(id, display_name) VALUES($1,$2)", [memberId, displayName]);
    await db.query("INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2)", [householdId, memberId]);
  }
  const session = await issueHouseholdSession(db, access, new Date(Date.now() + 60_000));
  const otherSession = await issueHouseholdSession(db, otherAccess, new Date(Date.now() + 60_000));
  const env: CloudflareWorkerEnv = {
    HYPERDRIVE: { connectionString: "postgres://hyperdrive.example.invalid/grocehouse" },
    HOUSEHOLD_TRANSFER: testHouseholdTransferBucket(),
    RECEIPT_MEDIA: {
      async put() {},
      async get() {
        return null;
      },
    },
  };
  let closeCalls = 0;
  let fetchCalls = 0;
  const makeWorker = () => createCloudflareWorker({
    async openDatabase(connectionString) {
      assert.equal(connectionString, env.HYPERDRIVE.connectionString);
      return {
        ...db,
        async close() {
          closeCalls += 1;
        },
      };
    },
    createProcessingOwner: () => "cloudflare-worker:transfer-test-owner",
  });
  const worker = makeWorker();
  const restartedWorker = makeWorker();
  const fetch = async (
    target: ReturnType<typeof createCloudflareWorker>,
    path: string,
    method = "GET",
    body?: unknown,
    token = session.token,
  ) => {
    fetchCalls += 1;
    return target.fetch(workerJsonRequest(path, token, method, body), env);
  };

  const exportResponse = await fetch(worker, "/household/transfer/exports", "POST", { pendingOperations: [] });
  assert.equal(exportResponse.status, 200, await exportResponse.clone().text());
  const { transfer: exported } = await exportResponse.json() as {
    transfer: { sessionId: string; sizeBytes: number; sha256: string; chunkCount: number };
  };
  assert.ok(exported.chunkCount > 0);

  const statusResponse = await fetch(restartedWorker, `/household/transfer/exports/${exported.sessionId}`);
  assert.equal(statusResponse.status, 200, await statusResponse.clone().text());
  assert.equal((await statusResponse.json() as { transfer: { sessionId: string } }).transfer.sessionId, exported.sessionId);

  const otherHouseholdResponse = await fetch(
    restartedWorker,
    `/household/transfer/exports/${exported.sessionId}`,
    "GET",
    undefined,
    otherSession.token,
  );
  assert.equal(otherHouseholdResponse.status, 404, await otherHouseholdResponse.clone().text());

  const missingSessionResponse = await fetch(
    worker,
    "/household/transfer/exports/00000000-0000-4000-8000-000000000000",
  );
  assert.equal(missingSessionResponse.status, 404, await missingSessionResponse.clone().text());

  const invalidImportResponse = await fetch(worker, "/household/transfer/imports", "POST", {
    sizeBytes: 0,
    sha256: "invalid",
  });
  assert.equal(invalidImportResponse.status, 400, await invalidImportResponse.clone().text());

  const oversizedImportResponse = await fetch(worker, "/household/transfer/imports", "POST", {
    sizeBytes: HOUSEHOLD_TRANSFER_MAX_ARCHIVE_BYTES + 1,
    sha256: "a".repeat(64),
  });
  assert.equal(oversizedImportResponse.status, 413, await oversizedImportResponse.clone().text());

  const importResponse = await fetch(restartedWorker, "/household/transfer/imports", "POST", {
    sizeBytes: exported.sizeBytes,
    sha256: exported.sha256,
  });
  assert.equal(importResponse.status, 200, await importResponse.clone().text());
  const { transfer: imported } = await importResponse.json() as { transfer: { sessionId: string } };

  let firstChunkBytesBase64 = "";
  for (let index = 0; index < exported.chunkCount; index += 1) {
    const chunkResponse = await fetch(restartedWorker, `/household/transfer/exports/${exported.sessionId}/chunks/${index}`);
    assert.equal(chunkResponse.status, 200, await chunkResponse.clone().text());
    const { chunk } = await chunkResponse.json() as { chunk: { bytesBase64: string } };
    if (index === 0) firstChunkBytesBase64 = chunk.bytesBase64;

    const uploadPath = `/household/transfer/imports/${imported.sessionId}/chunks/${index}`;
    const uploadResponse = await fetch(restartedWorker, uploadPath, "PUT", { bytesBase64: chunk.bytesBase64 });
    assert.equal(uploadResponse.status, 200, await uploadResponse.clone().text());

    if (index === 0) {
      const replayResponse = await fetch(worker, uploadPath, "PUT", { bytesBase64: chunk.bytesBase64 });
      assert.equal(replayResponse.status, 200, await replayResponse.clone().text());

      const conflictingBytes = Buffer.from(chunk.bytesBase64, "base64");
      conflictingBytes[0] = (conflictingBytes[0] ?? 0) ^ 0xff;
      const conflictResponse = await fetch(worker, uploadPath, "PUT", {
        bytesBase64: conflictingBytes.toString("base64"),
      });
      assert.equal(conflictResponse.status, 409, await conflictResponse.clone().text());
    }
  }
  assert.ok(firstChunkBytesBase64.length > 0);

  const importStatusResponse = await fetch(worker, `/household/transfer/imports/${imported.sessionId}`);
  assert.equal(importStatusResponse.status, 200, await importStatusResponse.clone().text());
  const importStatus = (await importStatusResponse.json() as {
    transfer: { complete: boolean; missingChunkIndexes: number[] };
  }).transfer;
  assert.equal(importStatus.complete, true);
  assert.deepEqual(importStatus.missingChunkIndexes, []);

  const finalizeResponse = await fetch(
    restartedWorker,
    `/household/transfer/imports/${imported.sessionId}/finalize`,
    "POST",
  );
  assert.equal(finalizeResponse.status, 200, await finalizeResponse.clone().text());
  assert.ok((await finalizeResponse.json() as { result: unknown }).result);
  assert.equal(closeCalls, fetchCalls);
});

test("Cloudflare Worker rejects missing and invalid household transfer R2 bindings before opening Hyperdrive", async () => {
  let openDatabaseCalls = 0;
  const worker = createCloudflareWorker({
    async openDatabase() {
      openDatabaseCalls += 1;
      throw new Error("Hyperdrive should not be opened for invalid Worker bindings");
    },
  });
  const baseEnv = {
    HYPERDRIVE: { connectionString: "postgres://hyperdrive.example.invalid/grocehouse" },
    RECEIPT_MEDIA: {
      async put() {},
      async get() {
        return null;
      },
    },
  };
  const missingBindingEnv = {
    ...baseEnv,
    HOUSEHOLD_TRANSFER: undefined,
  } as unknown as CloudflareWorkerEnv;
  await assert.rejects(
    worker.fetch(new Request("https://worker.example/health"), missingBindingEnv),
    /Cloudflare HOUSEHOLD_TRANSFER binding must be an R2 bucket/,
  );

  const invalidBindingEnv = {
    ...baseEnv,
    HOUSEHOLD_TRANSFER: {},
  } as unknown as CloudflareWorkerEnv;
  await assert.rejects(
    worker.fetch(new Request("https://worker.example/health"), invalidBindingEnv),
    /Cloudflare HOUSEHOLD_TRANSFER binding must be an R2 bucket/,
  );
  assert.equal(openDatabaseCalls, 0);
});
