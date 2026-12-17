import assert from "node:assert/strict";
import test from "node:test";
import type { ReceiptDraft } from "@groceries/domain";
import { edekaReceipt } from "@groceries/testing";
import type { Database } from "../../db/database.js";
import { requiredMigrationNames } from "../../db/migrationManifest.js";
import { createTestDatabase } from "../../db/testDatabase.js";
import type { AccessContext } from "../../household/accessContext.js";
import { issueHouseholdSession } from "../../household/sessionAccess.js";
import type { P1RouteDependencies } from "../../p1.js";
import { createObjectReceiptMediaStore } from "../../receipts/receiptObjectMediaStore.js";
import { pngUploadBytes } from "../../testing/receiptImageFixtures.js";
import { createWorkerApiApp } from "../../workerApiApp.js";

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
  return { db, authorization: `Bearer ${session.token}` };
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
  const body = await ready.text();
  assert.deepEqual(JSON.parse(body), {
    status: "unavailable",
    service: "groceries-api",
    database: "postgres",
  });
  assert.equal(body.includes("sensitive database failure detail"), false);
});

test("Worker API exposes the normal authenticated session and pantry routes", async (context) => {
  const { db, authorization } = await authenticatedHarness();
  context.after(() => db.close());
  const app = createWorkerApiApp(db, {
    requiredMigrationNames,
    routeDependencies: routeDependencies(),
  });

  const unauthenticated = await app.fetch(new Request("https://worker.example/pantry"));
  assert.equal(unauthenticated.status, 401);

  const session = await app.fetch(new Request("https://worker.example/session", {
    headers: { authorization },
  }));
  assert.equal(session.status, 200);
  assert.deepEqual(await session.json(), access);

  const pantry = await app.fetch(new Request("https://worker.example/pantry", {
    headers: { authorization },
  }));
  assert.equal(pantry.status, 200);
  assert.deepEqual(await pantry.json(), { pantry: [] });
});

test("Worker API keeps receipt intake unavailable until an extractor is configured", async (context) => {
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
