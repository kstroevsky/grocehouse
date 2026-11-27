import assert from "node:assert/strict";
import test from "node:test";
import type { ReceiptDraft } from "@groceries/domain";
import type { Database } from "../../db/database.js";
import { requiredMigrationNames } from "../../db/migrationManifest.js";
import { createTestDatabase } from "../../db/testDatabase.js";
import type { AccessContext } from "../../household/accessContext.js";
import {
  householdSessionTokenHash,
  issueHouseholdSession,
  revokeHouseholdSession,
} from "../../household/sessionAccess.js";
import type { ReceiptIntakeRoutesService } from "../../routes/receipts/receiptIntakeRoutes.js";
import { pngUploadBytes } from "../../testing/receiptImageFixtures.js";
import { createWorkerApiApp } from "../../workerApiApp.js";

const receiptAccess: AccessContext = {
  householdId: "household:worker-receipt",
  memberId: "member:worker-receipt",
};

const receiptDraft: ReceiptDraft = {
  id: "draft:worker-receipt",
  storeName: "Worker Test",
  purchasedAt: "2026-11-27T00:00:00.000Z",
  currency: "EUR",
  printedTotal: { minor: 100, currency: "EUR" },
  parser: { provider: "worker-test", version: "1" },
  lines: [],
};

async function authenticatedReceiptHarness() {
  const db = await createTestDatabase();
  await db.query("INSERT INTO households(id, display_name) VALUES($1,$2)", [
    receiptAccess.householdId,
    "Worker receipt household",
  ]);
  await db.query("INSERT INTO members(id, display_name) VALUES($1,$2)", [
    receiptAccess.memberId,
    "Worker receipt member",
  ]);
  await db.query("INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2)", [
    receiptAccess.householdId,
    receiptAccess.memberId,
  ]);
  const session = await issueHouseholdSession(db, receiptAccess, new Date(Date.now() + 60_000));
  return { db, authorization: `Bearer ${session.token}` };
}

function receiptRequest(
  url: string,
  authorization: string,
  bytes: Buffer,
  contentType = "image/png",
  filename = "receipt.png",
) {
  const form = new FormData();
  form.append("file", new Blob([Uint8Array.from(bytes)], { type: contentType }), filename);
  return new Request(url, {
    method: "POST",
    headers: { authorization },
    body: form,
  });
}

test("Worker API preserves health and readiness payloads", async (context) => {
  const db = await createTestDatabase();
  context.after(() => db.close());
  const app = createWorkerApiApp(db, { requiredMigrationNames });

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

  const readyHead = await app.fetch(new Request("https://worker.example/ready", { method: "HEAD" }));
  assert.equal(readyHead.status, 200);
  assert.equal(await readyHead.text(), "");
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
  const app = createWorkerApiApp(db, { requiredMigrationNames: ["001_test.sql"] });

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

test("Worker API returns a bounded JSON 404 for unknown routes", async (context) => {
  const db = await createTestDatabase();
  context.after(() => db.close());
  const app = createWorkerApiApp(db, { requiredMigrationNames });

  const response = await app.fetch(new Request("https://worker.example/unknown"));
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), {
    statusCode: 404,
    error: "Not Found",
    message: "Route not found",
  });
});

test("Worker receipt routes require an authenticated household session", async (context) => {
  const { db } = await authenticatedReceiptHarness();
  context.after(() => db.close());
  const receiptExtraction: ReceiptIntakeRoutesService = {
    async acceptImageIntake() {
      assert.fail("unauthenticated upload must not reach receipt intake");
    },
    async readIntake() {
      assert.fail("unauthenticated read must not reach receipt intake");
    },
    async ensureIntake() {
      assert.fail("unauthenticated retry must not reach receipt intake");
    },
    async extractAcceptedReceipt() {
      assert.fail("unauthenticated request must not reach extraction");
    },
  };
  const app = createWorkerApiApp(db, {
    requiredMigrationNames,
    receiptExtraction,
  });

  const response = await app.fetch(
    receiptRequest(
      "https://worker.example/receipt-drafts/from-image?intakeId=worker-intake-001",
      "Bearer invalid-session",
      pngUploadBytes("receipt bytes"),
    ),
  );
  assert.equal(response.status, 401);
  assert.equal((await response.json() as { message: string }).message, "Authenticated session is invalid or expired");
});

test("Worker receipt routes reject revoked and expired household sessions before intake", async (context) => {
  const { db } = await authenticatedReceiptHarness();
  context.after(() => db.close());
  const receiptExtraction: ReceiptIntakeRoutesService = {
    async acceptImageIntake() {
      assert.fail("unauthorized receipt upload must not reach intake");
    },
    async readIntake() {
      assert.fail("unauthorized receipt status must not reach intake");
    },
    async ensureIntake() {
      assert.fail("unauthorized receipt retry must not reach intake");
    },
    async extractAcceptedReceipt() {
      assert.fail("unauthorized receipt extraction must not run");
    },
  };
  const app = createWorkerApiApp(db, { requiredMigrationNames, receiptExtraction });

  const revoked = await issueHouseholdSession(db, receiptAccess, new Date(Date.now() + 60_000));
  assert.equal(await revokeHouseholdSession(db, revoked.token), true);
  const revokedResponse = await app.fetch(receiptRequest(
    "https://worker.example/receipt-drafts/from-image?intakeId=worker-intake-revoked",
    `Bearer ${revoked.token}`,
    pngUploadBytes("revoked receipt"),
  ));
  assert.equal(revokedResponse.status, 401);

  const expired = await issueHouseholdSession(db, receiptAccess, new Date(Date.now() + 60_000));
  await db.query(
    "UPDATE household_sessions SET expires_at=$1 WHERE token_hash=$2",
    [new Date(Date.now() - 1_000).toISOString(), householdSessionTokenHash(expired.token)],
  );
  const expiredResponse = await app.fetch(receiptRequest(
    "https://worker.example/receipt-drafts/from-image?intakeId=worker-intake-expired",
    `Bearer ${expired.token}`,
    pngUploadBytes("expired receipt"),
  ));
  assert.equal(expiredResponse.status, 401);
});

test("Worker receipt routes preserve intake, status, retry, and upload validation", async (context) => {
  const { db, authorization } = await authenticatedReceiptHarness();
  context.after(() => db.close());
  const calls: string[] = [];
  const receiptExtraction: ReceiptIntakeRoutesService = {
    async acceptImageIntake(access, input) {
      assert.deepEqual(access, receiptAccess);
      assert.equal(input.intakeId, "worker-intake-001");
      assert.equal(input.originalName, "receipt.png");
      assert.equal(input.contentType, "image/png");
      assert.deepEqual(input.buffer, pngUploadBytes("receipt bytes"));
      calls.push("accept");
    },
    async readIntake(householdId, intakeId) {
      assert.equal(householdId, receiptAccess.householdId);
      assert.equal(intakeId, "worker-intake-001");
      calls.push("read");
      return { state: "completed" };
    },
    async ensureIntake(householdId, intakeId) {
      assert.equal(householdId, receiptAccess.householdId);
      assert.equal(intakeId, "worker-intake-001");
      calls.push("ensure");
    },
    async extractAcceptedReceipt(access, intakeId) {
      assert.deepEqual(access, receiptAccess);
      assert.equal(intakeId, "worker-intake-001");
      calls.push("extract");
      return receiptDraft;
    },
  };
  const app = createWorkerApiApp(db, {
    requiredMigrationNames,
    receiptExtraction,
  });

  const repeatedIntakeId = await app.fetch(
    receiptRequest(
      "https://worker.example/receipt-drafts/from-image?intakeId=worker-intake-001&intakeId=worker-intake-002",
      authorization,
      pngUploadBytes("receipt bytes"),
    ),
  );
  assert.equal(repeatedIntakeId.status, 400);
  assert.deepEqual(calls, []);

  const wrongType = await app.fetch(
    receiptRequest(
      "https://worker.example/receipt-drafts/from-image?intakeId=worker-intake-001",
      authorization,
      Buffer.from("not an image"),
      "text/plain",
      "receipt.txt",
    ),
  );
  assert.equal(wrongType.status, 415);
  assert.deepEqual(calls, []);

  const mismatchedType = await app.fetch(
    receiptRequest(
      "https://worker.example/receipt-drafts/from-image?intakeId=worker-intake-001",
      authorization,
      Buffer.from([0xff, 0xd8, 0xff, 0x00]),
      "image/png",
    ),
  );
  assert.equal(mismatchedType.status, 415);
  assert.deepEqual(calls, []);

  const created = await app.fetch(
    receiptRequest(
      "https://worker.example/receipt-drafts/from-image?intakeId=worker-intake-001",
      authorization,
      pngUploadBytes("receipt bytes"),
    ),
  );
  assert.equal(created.status, 200);
  assert.equal((await created.json() as { draft: ReceiptDraft }).draft.id, receiptDraft.id);
  assert.deepEqual(calls, ["accept", "extract"]);

  const status = await app.fetch(new Request("https://worker.example/receipt-intakes/worker-intake-001", {
    headers: { authorization },
  }));
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), { intake: { state: "completed" } });

  const retried = await app.fetch(new Request("https://worker.example/receipt-intakes/worker-intake-001/retry", {
    method: "POST",
    headers: { authorization },
  }));
  assert.equal(retried.status, 200);
  assert.equal((await retried.json() as { draft: ReceiptDraft }).draft.id, receiptDraft.id);
  assert.deepEqual(calls, ["accept", "extract", "read", "ensure", "extract"]);
});

test("Worker receipt upload enforces a single image and the 25 MiB file limit", async (context) => {
  const { db, authorization } = await authenticatedReceiptHarness();
  context.after(() => db.close());
  const receiptExtraction: ReceiptIntakeRoutesService = {
    async acceptImageIntake() {
      assert.fail("invalid upload must not reach receipt intake");
    },
    async readIntake() {
      return {};
    },
    async ensureIntake() {},
    async extractAcceptedReceipt() {
      return receiptDraft;
    },
  };
  const app = createWorkerApiApp(db, {
    requiredMigrationNames,
    receiptExtraction,
  });

  const multipleFiles = new FormData();
  multipleFiles.append(
    "first",
    new Blob([Uint8Array.from(pngUploadBytes("first"))], { type: "image/png" }),
    "first.png",
  );
  multipleFiles.append(
    "second",
    new Blob([Uint8Array.from(pngUploadBytes("second"))], { type: "image/png" }),
    "second.png",
  );
  const multipleResponse = await app.fetch(new Request(
    "https://worker.example/receipt-drafts/from-image?intakeId=worker-intake-001",
    { method: "POST", headers: { authorization }, body: multipleFiles },
  ));
  assert.equal(multipleResponse.status, 400);

  const oversized = Buffer.alloc(25 * 1024 * 1024 + 1);
  const oversizedResponse = await app.fetch(receiptRequest(
    "https://worker.example/receipt-drafts/from-image?intakeId=worker-intake-001",
    authorization,
    oversized,
  ));
  assert.equal(oversizedResponse.status, 413);
});
