import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ReceiptDraft } from "@groceries/domain";
import { edekaReceipt } from "@groceries/testing";
import { openDatabase } from "../../db/client.js";
import { createTestDatabase } from "../../db/testDatabase.js";
import { createApiApp } from "../../apiApp.js";
import { createFastifyApiApp } from "../../fastifyApiApp.js";
import { requiredMigrationNames } from "../../db/migrationManifest.js";
import { createNodeP1RouteDependencies } from "../../p1NodeDependencies.js";
import { createLocalReceiptMediaStore } from "../../receipts/receiptMediaStore.js";
import { pngUploadBytes } from "../../testing/receiptImageFixtures.js";

const receiptUploadLimitBytes = 25 * 1024 * 1024;

function multipartReceiptPayload(bytes: Buffer, boundary: string) {
  return Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="receipt.png"\r\nContent-Type: image/png\r\n\r\n`,
    ),
    bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
}

const productionRouteTree = `├── /health (GET, HEAD)
├── /household/backup (GET, HEAD)
│   ├── /validate (POST)
│   └── /import (POST)
├── /household/sync (GET, HEAD)
├── /household/snapshot (GET, HEAD)
├── /household/members (GET, HEAD)
│   └── /:memberId (DELETE)
├── /household/invitations (POST)
│   └── /:id (DELETE)
├── /household/transfer/exports (POST)
│   └── /:sessionId (GET, HEAD)
│       └── /chunks/:index (GET, HEAD)
├── /household/transfer/export-inputs (POST)
│   └── /:sessionId (GET, HEAD)
│       ├── /chunks/:index (PUT)
│       └── /finalize (POST)
├── /household/transfer/imports (POST)
│   └── /:sessionId (GET, HEAD)
│       ├── /chunks/:index (PUT)
│       ├── /finalize (POST)
│       └── /pending-media/:operationId (GET, HEAD)
├── /history/purchases (GET, HEAD)
│   ├── /page (GET, HEAD)
│   └── /:purchaseId (GET, HEAD)
├── /history/prices (GET, HEAD)
├── /history/movements (GET, HEAD)
├── /history/statistics (GET, HEAD)
├── /ready (GET, HEAD)
├── /receipt-intakes/:intakeId (GET, HEAD)
│   ├── /manual-recovery (POST)
│   └── /retry (POST)
├── /receipt-drafts/manual (POST)
├── /receipt-drafts/from-image (POST)
├── /receipt-drafts/from-observations (POST)
├── /receipt-drafts/:draftId (GET, HEAD)
│   ├── /recovery-photos (POST, GET, HEAD)
│   │   ├── /:photoId/detection (POST)
│   │   ├── /:photoId/media (GET, HEAD)
│   │   └── /:photoId/candidates (POST)
│   │       └── /:candidateId/assignment (PATCH)
│   ├── /duplicate-review (PATCH)
│   ├── /verified-prices (PATCH)
│   ├── /lines/:lineId (PATCH)
│   │   ├── /quantity (PATCH)
│   │   └── /product (PATCH)
│   │       ├── s/barcode (POST)
│   │       └── s/search (POST)
│   │           └── /choose (POST)
│   ├── /purchased-at (PATCH)
│   ├── /printed-total (PATCH)
│   └── /confirm (POST)
├── /receipt-effort/retry-actions (POST)
├── /receipt-effort/review-control-presses (POST)
├── /recipes (GET, HEAD)
│   └── /:recipeId (GET, HEAD)
│       └── /versions (GET, HEAD)
│           └── /:version (GET, HEAD, PUT)
│               ├── /preview (POST)
│               ├── /cook (POST)
│               └── /shopping-intents (POST)
├── /products (GET, HEAD)
│   ├── /manual (POST)
│   ├── /open-food-facts/search (POST)
│   ├── /open-food-facts/import (POST)
│   └── /:productId (GET, HEAD)
│       ├── /manual-field (PUT)
│       ├── /minimum-stock (PUT, DELETE)
│       ├── /conversions (GET, HEAD, PUT)
│       │   └── /:edgeId (DELETE)
│       ├── /unit-preferences (PUT)
│       ├── /usda/search (POST)
│       ├── /usda/map (POST)
│       ├── /web-facts/refresh (POST)
│       └── /open-prices/refresh (POST)
├── /preparations (GET, HEAD)
│   └── /:preparationId (GET, HEAD)
│       ├── /eat (POST)
│       ├── /close (POST)
│       └── /freeze (POST)
├── /pantry (GET, HEAD)
├── /shopping/intents (GET, HEAD, POST)
│   └── /:intentId (PATCH)
│       └── /resolve (POST)
├── /shopping/recurring-suggestions (GET, HEAD)
├── /shopping/minimum-stock-rules (GET, HEAD)
├── /shopping/minimum-stock/refresh (POST)
├── /session (GET, HEAD, DELETE)
│   ├── /invitation (POST)
│   ├── /join (POST, DELETE)
│   └── /others (GET, HEAD, DELETE)
├── /stocktakes (POST)
│   ├── /open (GET, HEAD)
│   └── /:sessionId (GET, HEAD)
│       ├── /found-items (POST)
│       │   └── /:clientItemId (PATCH, DELETE)
│       │       ├── /name (PATCH)
│       │       ├── /location (PATCH)
│       │       └── /product (PATCH)
│       ├── /observations (POST)
│       │   └── /:observationId/media (GET, HEAD)
│       ├── /analyze-photos (POST)
│       ├── /apply (POST)
│       ├── /resolve-photo-barcode (POST)
│       ├── /items/:itemId (PATCH)
│       └── /cancel (POST)
├── /movements/:movementId/shopping-intent (POST)
├── /movements/:movementId/undo (POST)
├── /matching-metrics (GET, HEAD)
├── /lots/:lotId/movements (GET, HEAD)
├── /lots/:lotId/open (POST)
├── /lots/:lotId/printed-expiry (POST)
├── /lots/:lotId/printed-label (POST)
├── /lots/:lotId/freshness-assessment (POST)
├── /lots/:lotId/relocate (POST)
├── /lots/:lotId/action (POST)
└── /lots/:lotId/correct (POST)
`;

test("Linux without a server extractor retains native intake and excludes image and fixture routes", async () => {
  const db = await createTestDatabase();
  const app = await createFastifyApiApp(db, {
    requiredMigrationNames,
    routeDependencies: createNodeP1RouteDependencies({}, {}, "linux"),
  });
  try {
    await app.ready();
    assert.equal(app.printRoutes({ commonPrefix: false }),
      productionRouteTree.replace("├── /receipt-drafts/from-image (POST)\n", ""));
    assert.equal(app.hasRoute({ method: "POST", url: "/receipt-drafts/from-observations" }), true);
    assert.equal(app.hasRoute({ method: "POST", url: "/receipt-drafts/from-image" }), false);
    assert.equal(app.hasRoute({ method: "POST", url: "/receipt-drafts/from-fixture" }), false);
  } finally {
    await app.close();
  }
});

test("production API composition preserves the route inventory and excludes fixture routes", async () => {
  const db = await createTestDatabase();
  const app = await createApiApp(db, {
    routeDependencies: createNodeP1RouteDependencies({}, {}, "darwin"),
  });

  try {
    await app.ready();

    assert.equal(app.printRoutes({ commonPrefix: false }), productionRouteTree);
    assert.equal(app.hasRoute({ method: "POST", url: "/receipt-drafts/from-fixture" }), false);

    const health = await app.inject({ method: "GET", url: "/health" });
    assert.equal(health.statusCode, 200, health.body);
    assert.deepEqual(health.json(), {
      status: "ok",
      service: "groceries-api",
      phase: "P2",
      database: "pglite",
    });

    const ready = await app.inject({ method: "GET", url: "/ready" });
    assert.equal(ready.statusCode, 200, ready.body);
    assert.deepEqual(ready.json(), {
      status: "ready",
      service: "groceries-api",
      database: "pglite",
    });
  } finally {
    await app.close();
  }
});

test("readiness stays unavailable while the database schema is unmigrated", async () => {
  const db = await openDatabase("pglite:");
  const app = await createApiApp(db);

  try {
    const health = await app.inject({ method: "GET", url: "/health" });
    assert.equal(health.statusCode, 200, health.body);

    const ready = await app.inject({ method: "GET", url: "/ready" });
    assert.equal(ready.statusCode, 503, ready.body);
    assert.deepEqual(ready.json(), {
      status: "unavailable",
      service: "groceries-api",
      database: "pglite",
    });
  } finally {
    await app.close();
  }
});

test("readiness returns a privacy-safe 503 while liveness stays available when the database is down", async () => {
  const closeCalls: number[] = [];
  const db = {
    kind: "postgres" as const,
    async query() {
      throw new Error("sensitive database failure detail");
    },
    async exec() {},
    async transaction<T>() {
      throw new Error("transaction should not run");
    },
    async close() {
      closeCalls.push(1);
    },
  };
  const app = await createApiApp(db);

  try {
    const health = await app.inject({ method: "GET", url: "/health" });
    assert.equal(health.statusCode, 200, health.body);

    const ready = await app.inject({ method: "GET", url: "/ready" });
    assert.equal(ready.statusCode, 503, ready.body);
    assert.deepEqual(ready.json(), {
      status: "unavailable",
      service: "groceries-api",
      database: "postgres",
    });
    assert.equal(ready.body.includes("sensitive database failure detail"), false);
  } finally {
    await app.close();
  }
  assert.equal(closeCalls.length, 1);
});

test("production API composition accepts multipart receipt uploads and retains their source", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-api-app-test-"));
  const mediaStore = createLocalReceiptMediaStore(mediaRoot);
  const bytes = pngUploadBytes("synthetic receipt image bytes");
  const boundary = "----groceries-api-app-test";
  const app = await createApiApp(db, {
    routeDependencies: {
      receiptExtractor: async (_imagePath, draftId) => ({
        ...edekaReceipt,
        id: draftId,
        parser: { provider: "api-app-test", version: "test-v1" },
        lines: edekaReceipt.lines.map((line) => ({ ...line })),
      } satisfies ReceiptDraft),
      receiptExtractorIdentity: { provider: "api-app-test", parserVersion: "test-v1" },
      receiptMediaStore: mediaStore,
    },
  });

  try {
    const response = await app.inject({
      method: "POST",
      url: "/receipt-drafts/from-image?intakeId=api-app-upload-001",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: multipartReceiptPayload(bytes, boundary),
    });

    assert.equal(response.statusCode, 200, response.body);
    const draft = response.json<{ draft: ReceiptDraft }>().draft;
    assert.equal(draft.parser.provider, "api-app-test");

    const intake = await db.query<{
      media_storage_key: string;
      sha256: string;
    } & Record<string, unknown>>(
      `SELECT source.media_storage_key, source.sha256
         FROM receipt_intakes AS intake
         JOIN receipt_sources AS source ON source.id=intake.source_id
        WHERE intake.client_intake_id=$1`,
      ["api-app-upload-001"],
    );
    const storedIntake = intake.rows[0];
    assert.ok(storedIntake);
    assert.deepEqual(await mediaStore.read(storedIntake.media_storage_key, storedIntake.sha256), bytes);
  } finally {
    await app.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("production API rejects repeated receipt upload query identities before durable or media effects", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-api-app-query-validation-"));
  const localStore = createLocalReceiptMediaStore(mediaRoot);
  let persistCalls = 0;
  const app = await createApiApp(db, {
    routeDependencies: {
      receiptExtractor: async (_imagePath, draftId) => ({
        ...edekaReceipt,
        id: draftId,
        parser: { provider: "api-app-query-validation", version: "test-v1" },
        lines: edekaReceipt.lines.map((line) => ({ ...line })),
      } satisfies ReceiptDraft),
      receiptExtractorIdentity: { provider: "api-app-query-validation", parserVersion: "test-v1" },
      receiptMediaStore: {
        async persist(buffer, expectedSha256) {
          persistCalls += 1;
          return localStore.persist(buffer, expectedSha256);
        },
        read: localStore.read,
        readStream: localStore.readStream,
      },
    },
  });
  const boundary = "----groceries-api-app-query-validation";
  const bytes = pngUploadBytes("query validation receipt image");
  const multipartBody = multipartReceiptPayload(bytes, boundary);
  const headers = { "content-type": `multipart/form-data; boundary=${boundary}` };

  try {
    const repeatedIntake = await app.inject({
      method: "POST",
      url: "/receipt-drafts/from-image?intakeId=query-intake-001&intakeId=query-intake-002",
      headers,
      payload: multipartBody,
    });
    assert.equal(repeatedIntake.statusCode, 400, repeatedIntake.body);
    assert.equal(persistCalls, 0);
    const rejectedIntakes = await db.query<{ count: number | string } & Record<string, unknown>>(
      "SELECT count(*)::int AS count FROM receipt_intakes",
    );
    assert.equal(Number(rejectedIntakes.rows[0]?.count), 0);
    const rejectedSources = await db.query<{ count: number | string } & Record<string, unknown>>(
      "SELECT count(*)::int AS count FROM receipt_sources",
    );
    assert.equal(Number(rejectedSources.rows[0]?.count), 0);

    const accepted = await app.inject({
      method: "POST",
      url: "/receipt-drafts/from-image?intakeId=query-intake-accepted-001",
      headers,
      payload: multipartBody,
    });
    assert.equal(accepted.statusCode, 200, accepted.body);
    const draft = accepted.json<{ draft: ReceiptDraft }>().draft;
    assert.equal(persistCalls, 1);

    const repeatedPhoto = await app.inject({
      method: "POST",
      url: `/receipt-drafts/${encodeURIComponent(draft.id)}/recovery-photos?photoId=query-photo-001&photoId=query-photo-002`,
      headers,
      payload: multipartBody,
    });
    assert.equal(repeatedPhoto.statusCode, 400, repeatedPhoto.body);
    assert.equal(persistCalls, 1);
    const rejectedPhotos = await db.query<{ count: number | string } & Record<string, unknown>>(
      "SELECT count(*)::int AS count FROM receipt_recovery_photos",
    );
    assert.equal(Number(rejectedPhotos.rows[0]?.count), 0);
  } finally {
    await app.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("production API composition enforces the 25 MiB receipt upload boundary", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-api-app-limit-test-"));
  const mediaStore = createLocalReceiptMediaStore(mediaRoot);
  const app = await createApiApp(db, {
    routeDependencies: {
      receiptExtractor: async (_imagePath, draftId) => ({
        ...edekaReceipt,
        id: draftId,
        parser: { provider: "api-app-limit-test", version: "test-v1" },
        lines: edekaReceipt.lines.map((line) => ({ ...line })),
      } satisfies ReceiptDraft),
      receiptExtractorIdentity: { provider: "api-app-limit-test", parserVersion: "test-v1" },
      receiptMediaStore: mediaStore,
    },
  });
  const boundary = "----groceries-api-app-limit-test";
  const maxBytes = Buffer.alloc(receiptUploadLimitBytes);
  pngUploadBytes("").copy(maxBytes);
  const oversizedBytes = Buffer.alloc(receiptUploadLimitBytes + 1);
  pngUploadBytes("").copy(oversizedBytes);

  try {
    const accepted = await app.inject({
      method: "POST",
      url: "/receipt-drafts/from-image?intakeId=api-app-limit-accepted-001",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: multipartReceiptPayload(maxBytes, boundary),
    });
    assert.equal(accepted.statusCode, 200, accepted.body);

    const rejected = await app.inject({
      method: "POST",
      url: "/receipt-drafts/from-image?intakeId=api-app-limit-rejected-001",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: multipartReceiptPayload(oversizedBytes, boundary),
    });
    assert.equal(rejected.statusCode, 413, rejected.body);
  } finally {
    await app.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("Linux without server OCR supports manual intake without exposing image or test routes", async () => {
  const db = await createTestDatabase();
  const app = await createFastifyApiApp(db, {
    requiredMigrationNames,
    routeDependencies: createNodeP1RouteDependencies({}, {}, "linux"),
  });
  try {
    await app.ready();
    assert.equal(app.hasRoute({ method: "POST", url: "/receipt-drafts/manual" }), true);
    assert.equal(app.hasRoute({ method: "POST", url: "/receipt-drafts/from-image" }), false);
    assert.equal(app.hasRoute({ method: "POST", url: "/receipt-drafts/from-fixture" }), false);
  } finally {
    await app.close();
  }
});
