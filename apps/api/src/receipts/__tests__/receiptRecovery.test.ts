import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import multipart from "@fastify/multipart";
import Fastify, { type FastifyInstance } from "fastify";
import { openDatabase, type Database } from "../../db/client.js";
import { createTestDatabase } from "../../db/testDatabase.js";
import type { P1RouteDependencies, P1RouteDependencyOverrides } from "../../p1.js";
import { registerTestP1Routes } from "../../testing/testRoutes.js";
import { jpegUploadBytes, pngUploadBytes } from "../../testing/receiptImageFixtures.js";
import { createLocalReceiptMediaStore } from "../receiptMediaStore.js";
import { recoveryPhotoDetectionRetryAvailable } from "../receiptRecovery.js";

interface Access {
  householdId: string;
  memberId: string;
}

interface DraftLine {
  id: string;
  rawText: string;
  role: string;
  productId?: string;
  productResolution?: string;
  confirmationState?: "pending" | "confirmed";
}

interface Draft {
  id: string;
  status: string;
  reviewRevision: number;
  productMatchRevision: number;
  lines: DraftLine[];
}

interface RecoveryAssignment {
  clientAssignmentId: string;
  lineId: string;
  productId: string;
  state: "accepted" | "rejected" | "superseded";
}

interface RecoveryCandidate {
  clientCandidateId: string;
  provider: string;
  providerVersion?: string;
  label?: string;
  brand?: string;
  barcode?: string;
  confidence?: number;
  productId?: string;
  state: "proposed" | "assigned" | "rejected";
  suggestedLineId?: string;
  suggestedLineScore?: number;
  suggestedLineReasons?: Array<"barcode" | "label" | "brand" | "package_quantity">;
  assignments: RecoveryAssignment[];
}

interface RecoveryPhoto {
  clientPhotoId: string;
  sha256: string;
  detection: {
    state: "unavailable" | "not_started" | "in_progress" | "completed" | "failed";
    error?: string;
    retryAvailable?: boolean;
  };
  candidates: RecoveryCandidate[];
}

const accessA: Access = { householdId: "household:recovery-a", memberId: "member:recovery-a" };
const accessB: Access = { householdId: "household:recovery-b", memberId: "member:recovery-b" };
const postgresDatabaseUrl = process.env.GROCERIES_RECOVERY_POSTGRES_URL;

test("recovery-photo retry eligibility follows the server stale-claim boundary", () => {
  const now = Date.parse("2026-12-13T00:00:00.000Z");
  assert.equal(recoveryPhotoDetectionRetryAvailable(new Date(now - 149_999), now), false);
  assert.equal(recoveryPhotoDetectionRetryAvailable(new Date(now - 150_000), now), true);
  assert.equal(recoveryPhotoDetectionRetryAvailable(new Date(now - 89_999), now, 90_000), false);
  assert.equal(recoveryPhotoDetectionRetryAvailable(new Date(now - 90_000), now, 90_000), true);
  assert.equal(recoveryPhotoDetectionRetryAvailable(new Date(now + 2_000), now), false);
  assert.equal(recoveryPhotoDetectionRetryAvailable("invalid-timestamp", now), true);
  assert.equal(recoveryPhotoDetectionRetryAvailable(null, now), true);
});

function headers(access: Access) {
  return {
    "x-groceries-household-id": access.householdId,
    "x-groceries-member-id": access.memberId,
  };
}

async function seedAccess(db: Database) {
  await db.query(
    `INSERT INTO households(id, display_name) VALUES($1,'Recovery A'),($2,'Recovery B')`,
    [accessA.householdId, accessB.householdId],
  );
  await db.query(
    `INSERT INTO members(id, display_name) VALUES($1,'Recovery A'),($2,'Recovery B')`,
    [accessA.memberId, accessB.memberId],
  );
  await db.query(
    `INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2),($3,$4)`,
    [accessA.householdId, accessA.memberId, accessB.householdId, accessB.memberId],
  );
}

async function createApp(
  db: Database,
  mediaRoot: string,
  dependencies: P1RouteDependencyOverrides = {},
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(multipart, { limits: { files: 1, fileSize: 1024 * 1024 } });
  registerTestP1Routes(app, db, {
    ...dependencies,
    receiptMediaStore: dependencies.receiptMediaStore ?? createLocalReceiptMediaStore(mediaRoot),
  });
  await app.ready();
  return app;
}

function multipartPayload(bytes: Buffer, filename = "packages.jpg", contentType = "image/jpeg") {
  const boundary = "----groceries-recovery-test";
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
      ),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  };
}

async function createDraft(app: FastifyInstance, access: Access, intakeId: string): Promise<Draft> {
  const response = await app.inject({
    method: "POST",
    url: "/receipt-drafts/from-fixture",
    headers: headers(access),
    payload: { intakeId, fixtureId: "kaufland", originalName: `${intakeId}.jpg` },
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<{ draft: Draft }>().draft;
}

async function uploadPhoto(
  app: FastifyInstance,
  access: Access,
  draftId: string,
  photoId: string,
  bytes: Buffer,
  contentType = "image/jpeg",
) {
  const multipartBody = multipartPayload(bytes, "packages.jpg", contentType);
  return app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(draftId)}/recovery-photos?photoId=${encodeURIComponent(photoId)}`,
    headers: { ...headers(access), "content-type": multipartBody.contentType },
    payload: multipartBody.body,
  });
}

async function retryPhotoDetection(
  app: FastifyInstance,
  access: Access,
  draftId: string,
  photoId: string,
) {
  return app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(draftId)}/recovery-photos/${encodeURIComponent(photoId)}/detection`,
    headers: headers(access),
  });
}

async function addCandidate(
  app: FastifyInstance,
  access: Access,
  draftId: string,
  photoId: string,
  payload: Record<string, unknown>,
) {
  return app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(draftId)}/recovery-photos/${encodeURIComponent(photoId)}/candidates`,
    headers: headers(access),
    payload,
  });
}

async function readRecovery(app: FastifyInstance, access: Access, draftId: string): Promise<RecoveryPhoto[]> {
  const response = await app.inject({
    method: "GET",
    url: `/receipt-drafts/${encodeURIComponent(draftId)}/recovery-photos`,
    headers: headers(access),
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<{ recoveryPhotos: RecoveryPhoto[] }>().recoveryPhotos;
}

async function waitForRecoveryPhotoState(
  app: FastifyInstance,
  access: Access,
  draftId: string,
  photoId: string,
  state: RecoveryPhoto["detection"]["state"],
): Promise<RecoveryPhoto> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const photos = await readRecovery(app, access, draftId);
    const photo = photos.find((candidate) => candidate.clientPhotoId === photoId);
    if (photo?.detection.state === state) return photo;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Recovery photo ${photoId} did not reach detection state ${state}`);
}

async function insertProduct(db: Database, id: string, name: string) {
  await db.query(
    `INSERT INTO products(id, kind, display_name, owner_household_id)
     VALUES($1,'packaged',$2,NULL)`,
    [id, name],
  );
}

function stockLine(draft: Draft): DraftLine {
  const line = draft.lines.find((candidate) => candidate.role === "stock");
  assert.ok(line, "Fixture must contain a stock line");
  return line;
}

test("grouped recovery photos are durable, retry-safe, readable, and household scoped", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-recovery-media-"));
  let app = await createApp(db, mediaRoot);
  try {
    await seedAccess(db);
    const draft = await createDraft(app, accessA, "recovery-photo-durable-001");
    const bytes = jpegUploadBytes("grouped package photo bytes");

    const first = await uploadPhoto(app, accessA, draft.id, "photo-durable-001", bytes);
    assert.equal(first.statusCode, 200, first.body);
    const repeated = await uploadPhoto(app, accessA, draft.id, "photo-durable-001", bytes);
    assert.equal(repeated.statusCode, 200, repeated.body);

    const count = await db.query<{ count: number | string } & Record<string, unknown>>(
      `SELECT count(*)::int AS count FROM receipt_recovery_photos WHERE receipt_draft_id=$1`,
      [draft.id],
    );
    assert.equal(Number(count.rows[0]?.count), 1);

    const changedRetry = await uploadPhoto(
      app,
      accessA,
      draft.id,
      "photo-durable-001",
      jpegUploadBytes("different package photo"),
    );
    assert.equal(changedRetry.statusCode, 409, changedRetry.body);

    const media = await app.inject({
      method: "GET",
      url: `/receipt-drafts/${encodeURIComponent(draft.id)}/recovery-photos/photo-durable-001/media`,
      headers: headers(accessA),
    });
    assert.equal(media.statusCode, 200, media.body);
    assert.deepEqual(media.rawPayload, bytes);

    const otherHousehold = await app.inject({
      method: "GET",
      url: `/receipt-drafts/${encodeURIComponent(draft.id)}/recovery-photos`,
      headers: headers(accessB),
    });
    assert.equal(otherHousehold.statusCode, 404, otherHousehold.body);
    const otherHouseholdMedia = await app.inject({
      method: "GET",
      url: `/receipt-drafts/${encodeURIComponent(draft.id)}/recovery-photos/photo-durable-001/media`,
      headers: headers(accessB),
    });
    assert.equal(otherHouseholdMedia.statusCode, 404, otherHouseholdMedia.body);

    await app.close();
    app = await createApp(db, mediaRoot);
    const afterRestart = await readRecovery(app, accessA, draft.id);
    assert.equal(afterRestart.length, 1);
    assert.equal(afterRestart[0]?.clientPhotoId, "photo-durable-001");

    const mediaAfterRestart = await app.inject({
      method: "GET",
      url: `/receipt-drafts/${encodeURIComponent(draft.id)}/recovery-photos/photo-durable-001/media`,
      headers: headers(accessA),
    });
    assert.equal(mediaAfterRestart.statusCode, 200, mediaAfterRestart.body);
    assert.deepEqual(mediaAfterRestart.rawPayload, bytes);
  } finally {
    await app.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("grouped recovery uploads reject unsupported or mismatched image content before persistence", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-recovery-validation-"));
  const app = await createApp(db, mediaRoot);
  try {
    await seedAccess(db);
    const draft = await createDraft(app, accessA, "recovery-photo-validation-001");

    const mismatched = await uploadPhoto(
      app,
      accessA,
      draft.id,
      "photo-validation-jpeg",
      pngUploadBytes("png bytes declared as jpeg"),
    );
    assert.equal(mismatched.statusCode, 415, mismatched.body);

    const junk = await uploadPhoto(
      app,
      accessA,
      draft.id,
      "photo-validation-junk",
      Buffer.from("not jpeg bytes"),
    );
    assert.equal(junk.statusCode, 415, junk.body);

    const unsupported = await uploadPhoto(
      app,
      accessA,
      draft.id,
      "photo-validation-webp",
      jpegUploadBytes("jpeg bytes declared as webp"),
      "image/webp",
    );
    assert.equal(unsupported.statusCode, 415, unsupported.body);

    const empty = await uploadPhoto(
      app,
      accessA,
      draft.id,
      "photo-validation-empty",
      Buffer.alloc(0),
    );
    assert.equal(empty.statusCode, 400, empty.body);

    const count = await db.query<{ count: number | string } & Record<string, unknown>>(
      `SELECT count(*)::int AS count FROM receipt_recovery_photos WHERE receipt_draft_id=$1`,
      [draft.id],
    );
    assert.equal(Number(count.rows[0]?.count), 0);
  } finally {
    await app.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("recovery uploads reject invalid references before writing media and leave no row on storage failure", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-recovery-boundary-"));
  const localStore = createLocalReceiptMediaStore(mediaRoot);
  let persistCalls = 0;
  let app = await createApp(db, mediaRoot, {
    receiptMediaStore: {
      async persist(buffer, expectedSha256) {
        persistCalls += 1;
        return localStore.persist(buffer, expectedSha256);
      },
      read: localStore.read,
      readStream: localStore.readStream,
    },
  });
  try {
    await seedAccess(db);
    const draft = await createDraft(app, accessA, "recovery-photo-boundary-001");
    const first = await uploadPhoto(
      app,
      accessA,
      draft.id,
      "photo-boundary-001",
      jpegUploadBytes("original boundary photo"),
    );
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(persistCalls, 1);

    const changed = await uploadPhoto(
      app,
      accessA,
      draft.id,
      "photo-boundary-001",
      jpegUploadBytes("changed boundary photo"),
    );
    assert.equal(changed.statusCode, 409, changed.body);
    assert.equal(persistCalls, 1);

    const missingDraft = await uploadPhoto(
      app,
      accessA,
      "draft:missing-boundary",
      "photo-boundary-missing",
      jpegUploadBytes("missing draft photo"),
    );
    assert.equal(missingDraft.statusCode, 404, missingDraft.body);
    assert.equal(persistCalls, 1);

    await app.close();
    app = await createApp(db, mediaRoot, {
      receiptMediaStore: {
        async persist() {
          throw Object.assign(new Error("simulated receipt media write failure"), { code: "ENOSPC" });
        },
        read: localStore.read,
        readStream: localStore.readStream,
      },
    });
    const failed = await uploadPhoto(
      app,
      accessA,
      draft.id,
      "photo-boundary-storage-failure",
      jpegUploadBytes("storage failure photo"),
    );
    assert.equal(failed.statusCode, 500, failed.body);

    const failedRows = await db.query<{ count: number | string } & Record<string, unknown>>(
      `SELECT count(*)::int AS count
         FROM receipt_recovery_photos
        WHERE receipt_draft_id=$1 AND client_photo_id=$2`,
      [draft.id, "photo-boundary-storage-failure"],
    );
    assert.equal(Number(failedRows.rows[0]?.count), 0);
  } finally {
    await app.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("grouped recovery uploads persist detector proposals once and replay them after restart", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-recovery-detector-"));
  let detectorCalls = 0;
  const detectorIdentity = { provider: "test-package-vision", providerVersion: "v2" };
  const detector: NonNullable<P1RouteDependencies["recoveryPhotoDetector"]> = async (_imagePath, context) => {
    detectorCalls += 1;
    assert.equal(context.photoId, "photo-detector-001");
    assert.equal(context.contentType, "image/jpeg");
    return [
      {
        label: "Lipton tea",
        brand: "Lipton",
        sourceRegion: { page: 0, x: 0.01, y: 0.02, width: 0.1, height: 0.08 },
        confidence: 0.91,
      },
      {
        label: "Milk",
        sourceRegion: { page: 0, x: 0.13, y: 0.02, width: 0.09, height: 0.08 },
        confidence: 0.82,
      },
    ];
  };
  let app = await createApp(db, mediaRoot, {
    recoveryPhotoDetector: detector,
    recoveryPhotoDetectorIdentity: detectorIdentity,
  });
  try {
    await seedAccess(db);
    const draft = await createDraft(app, accessA, "recovery-detector-001");
    const bytes = jpegUploadBytes("grouped detector photo bytes");

    const first = await uploadPhoto(app, accessA, draft.id, "photo-detector-001", bytes);
    assert.equal(first.statusCode, 200, first.body);
    const firstPhoto = first.json<{ recoveryPhoto: RecoveryPhoto }>().recoveryPhoto;
    assert.equal(detectorCalls, 1);
    assert.equal(firstPhoto.candidates.length, 2);
    assert.deepEqual(
      firstPhoto.candidates
        .map((candidate) => [candidate.provider, candidate.providerVersion, candidate.label])
        .sort((left, right) => String(left[2]).localeCompare(String(right[2]))),
      [
        ["test-package-vision", "v2", "Lipton tea"],
        ["test-package-vision", "v2", "Milk"],
      ],
    );
    assert.ok(firstPhoto.candidates.every((candidate) => candidate.clientCandidateId.startsWith("detected:")));
    const firstCandidateIds = firstPhoto.candidates.map((candidate) => candidate.clientCandidateId);

    const repeated = await uploadPhoto(app, accessA, draft.id, "photo-detector-001", bytes);
    assert.equal(repeated.statusCode, 200, repeated.body);
    assert.equal(detectorCalls, 1);
    assert.deepEqual(
      repeated.json<{ recoveryPhoto: RecoveryPhoto }>().recoveryPhoto.candidates.map((candidate) => candidate.clientCandidateId),
      firstCandidateIds,
    );

    await app.close();
    app = await createApp(db, mediaRoot, {
      recoveryPhotoDetector: async () => {
        detectorCalls += 1;
        throw new Error("committed detection must replay without provider access");
      },
      recoveryPhotoDetectorIdentity: detectorIdentity,
    });
    const afterRestart = await uploadPhoto(app, accessA, draft.id, "photo-detector-001", bytes);
    assert.equal(afterRestart.statusCode, 200, afterRestart.body);
    assert.equal(detectorCalls, 1);
    assert.deepEqual(
      afterRestart.json<{ recoveryPhoto: RecoveryPhoto }>().recoveryPhoto.candidates.map((candidate) => candidate.clientCandidateId),
      firstCandidateIds,
    );

    const operations = await db.query<{
      state: string;
      kind: string;
      result_json: { candidateIds?: string[] } | string | null;
    } & Record<string, unknown>>(
      `SELECT state, kind, result_json
         FROM operation_intents
        WHERE household_id=$1 AND kind='receipt-recovery-photo-detection'`,
      [accessA.householdId],
    );
    assert.equal(operations.rows.length, 1);
    assert.equal(operations.rows[0]?.state, "committed");
  } finally {
    await app.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("detected recovery barcodes enrich exact products without mutating stock and replay after restart", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-recovery-barcode-enrichment-"));
  const exactBarcode = "8711327624511";
  const missingBarcode = "4006381333931";
  const originalFetch = globalThis.fetch;
  let providerCalls = 0;
  let detectorCalls = 0;

  globalThis.fetch = (async (input) => {
    providerCalls += 1;
    const url = String(input);
    if (url.includes(exactBarcode)) {
      return new Response(JSON.stringify({
        status: "success",
        product: {
          code: exactBarcode,
          product_name: "Green ice tea strawberry",
          brands: "Lipton",
          quantity: "1.5 l",
          product_quantity: 1.5,
          product_quantity_unit: "l",
        },
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const detectorIdentity = { provider: "test-package-vision", providerVersion: "barcode-enrichment-v1" };
  const detector: NonNullable<P1RouteDependencies["recoveryPhotoDetector"]> = async () => {
    detectorCalls += 1;
    return [
      { label: "Lipton tea", brand: "Lipton", barcode: exactBarcode, confidence: 0.96 },
      { label: "Unknown package", barcode: missingBarcode, confidence: 0.72 },
      { label: "Unreadable barcode", barcode: "not-a-barcode", confidence: 0.41 },
    ];
  };
  let app = await createApp(db, mediaRoot, {
    recoveryPhotoDetector: detector,
    recoveryPhotoDetectorIdentity: detectorIdentity,
  });

  try {
    await seedAccess(db);
    const draft = await createDraft(app, accessA, "recovery-barcode-enrichment-001");
    const bytes = jpegUploadBytes("barcode enrichment photo bytes");

    const first = await uploadPhoto(app, accessA, draft.id, "photo-barcode-enrichment-001", bytes);
    assert.equal(first.statusCode, 200, first.body);
    const firstPhoto = first.json<{ recoveryPhoto: RecoveryPhoto }>().recoveryPhoto;
    assert.equal(detectorCalls, 1);
    assert.equal(providerCalls, 2);
    assert.equal(firstPhoto.candidates.length, 3);

    const exact = firstPhoto.candidates.find((candidate) => candidate.barcode === exactBarcode);
    const missing = firstPhoto.candidates.find((candidate) => candidate.barcode === missingBarcode);
    const invalid = firstPhoto.candidates.find((candidate) => candidate.barcode === "not-a-barcode");
    assert.equal(exact?.productId, `gtin:${exactBarcode}`);
    assert.equal(missing?.productId, undefined);
    assert.equal(invalid?.productId, undefined);

    const durableMutationCounts = await db.query<{
      purchases: number | string;
      lots: number | string;
      movements: number | string;
      prices: number | string;
    } & Record<string, unknown>>(
      `SELECT (SELECT count(*)::int FROM purchases) AS purchases,
              (SELECT count(*)::int FROM stock_lots) AS lots,
              (SELECT count(*)::int FROM stock_movements) AS movements,
              (SELECT count(*)::int FROM price_observations) AS prices`,
    );
    assert.deepEqual(
      [
        Number(durableMutationCounts.rows[0]?.purchases),
        Number(durableMutationCounts.rows[0]?.lots),
        Number(durableMutationCounts.rows[0]?.movements),
        Number(durableMutationCounts.rows[0]?.prices),
      ],
      [0, 0, 0, 0],
    );

    const persistedBeforeRestart = await db.query<{
      products: number | string;
      enrichment_fields: number | string;
      candidates: number | string;
    } & Record<string, unknown>>(
      `SELECT
         (SELECT count(*)::int FROM products WHERE id=$1) AS products,
         (SELECT count(*)::int FROM enrichment_fields WHERE product_id=$1 AND provider='openfoodfacts') AS enrichment_fields,
         (SELECT count(*)::int
            FROM receipt_recovery_candidates c
            JOIN receipt_recovery_photos p ON p.id=c.recovery_photo_id
           WHERE p.household_id=$2 AND p.receipt_draft_id=$3 AND p.client_photo_id=$4) AS candidates`,
      [`gtin:${exactBarcode}`, accessA.householdId, draft.id, "photo-barcode-enrichment-001"],
    );
    assert.equal(Number(persistedBeforeRestart.rows[0]?.products), 1);
    assert.ok(Number(persistedBeforeRestart.rows[0]?.enrichment_fields) >= 3);
    assert.equal(Number(persistedBeforeRestart.rows[0]?.candidates), 3);

    await app.close();
    globalThis.fetch = (async () => {
      throw new Error("committed recovery enrichment must replay without provider access");
    }) as typeof fetch;
    app = await createApp(db, mediaRoot, {
      recoveryPhotoDetector: async () => {
        detectorCalls += 1;
        throw new Error("committed recovery detection must replay without detector access");
      },
      recoveryPhotoDetectorIdentity: detectorIdentity,
    });

    const afterRestart = await uploadPhoto(app, accessA, draft.id, "photo-barcode-enrichment-001", bytes);
    assert.equal(afterRestart.statusCode, 200, afterRestart.body);
    const replayedPhoto = afterRestart.json<{ recoveryPhoto: RecoveryPhoto }>().recoveryPhoto;
    assert.equal(detectorCalls, 1);
    assert.equal(providerCalls, 2);
    assert.equal(
      replayedPhoto.candidates.find((candidate) => candidate.barcode === exactBarcode)?.productId,
      `gtin:${exactBarcode}`,
    );

    const persistedAfterRestart = await db.query<{
      products: number | string;
      enrichment_fields: number | string;
      candidates: number | string;
    } & Record<string, unknown>>(
      `SELECT
         (SELECT count(*)::int FROM products WHERE id=$1) AS products,
         (SELECT count(*)::int FROM enrichment_fields WHERE product_id=$1 AND provider='openfoodfacts') AS enrichment_fields,
         (SELECT count(*)::int
            FROM receipt_recovery_candidates c
            JOIN receipt_recovery_photos p ON p.id=c.recovery_photo_id
           WHERE p.household_id=$2 AND p.receipt_draft_id=$3 AND p.client_photo_id=$4) AS candidates`,
      [`gtin:${exactBarcode}`, accessA.householdId, draft.id, "photo-barcode-enrichment-001"],
    );
    assert.deepEqual(persistedAfterRestart.rows[0], persistedBeforeRestart.rows[0]);
  } finally {
    globalThis.fetch = originalFetch;
    await app.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("empty recovery detections are durable and do not call the provider again", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-recovery-empty-detector-"));
  let detectorCalls = 0;
  const app = await createApp(db, mediaRoot, {
    recoveryPhotoDetector: async () => {
      detectorCalls += 1;
      return [];
    },
    recoveryPhotoDetectorIdentity: { provider: "test-package-vision", providerVersion: "empty-v1" },
  });
  try {
    await seedAccess(db);
    const draft = await createDraft(app, accessA, "recovery-empty-detector-001");
    const bytes = jpegUploadBytes("photo with no detected packages");

    const first = await uploadPhoto(app, accessA, draft.id, "photo-empty-detector-001", bytes);
    assert.equal(first.statusCode, 200, first.body);
    const firstPhoto = first.json<{ recoveryPhoto: RecoveryPhoto }>().recoveryPhoto;
    assert.equal(firstPhoto.candidates.length, 0);
    assert.deepEqual(firstPhoto.detection, { state: "completed" });
    const repeated = await uploadPhoto(app, accessA, draft.id, "photo-empty-detector-001", bytes);
    assert.equal(repeated.statusCode, 200, repeated.body);
    assert.equal(detectorCalls, 1);

    const operation = await db.query<{ state: string; result_json: { candidateIds?: string[] } | string | null } & Record<string, unknown>>(
      `SELECT state, result_json
         FROM operation_intents
        WHERE household_id=$1 AND kind='receipt-recovery-photo-detection'`,
      [accessA.householdId],
    );
    assert.equal(operation.rows[0]?.state, "committed");
    const result = operation.rows[0]?.result_json;
    const parsed = typeof result === "string" ? JSON.parse(result) as { candidateIds?: string[] } : result;
    assert.deepEqual(parsed?.candidateIds, []);
  } finally {
    await app.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("failed recovery detection keeps the photo durable and can be retried", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-recovery-detector-retry-"));
  let detectorCalls = 0;
  let signalRetryStarted!: () => void;
  let resolveRetryCandidates!: (candidates: Array<{ label: string; confidence: number }>) => void;
  const retryStarted = new Promise<void>((resolve) => {
    signalRetryStarted = resolve;
  });
  const retryCandidates = new Promise<Array<{ label: string; confidence: number }>>((resolve) => {
    resolveRetryCandidates = resolve;
  });
  const app = await createApp(db, mediaRoot, {
    recoveryPhotoDetector: async () => {
      detectorCalls += 1;
      if (detectorCalls === 1) throw new Error("temporary detector failure");
      signalRetryStarted();
      return retryCandidates;
    },
    recoveryPhotoDetectorIdentity: { provider: "test-package-vision", providerVersion: "retry-v1" },
  });
  try {
    await seedAccess(db);
    const draft = await createDraft(app, accessA, "recovery-detector-retry-001");
    const bytes = jpegUploadBytes("retryable recovery photo");

    const failed = await uploadPhoto(app, accessA, draft.id, "photo-detector-retry-001", bytes);
    assert.equal(failed.statusCode, 200, failed.body);
    const failedPhoto = failed.json<{ recoveryPhoto: RecoveryPhoto }>().recoveryPhoto;
    assert.equal(failedPhoto.candidates.length, 0);
    assert.deepEqual(failedPhoto.detection, {
      state: "failed",
      error: "temporary detector failure",
    });
    const retained = await readRecovery(app, accessA, draft.id);
    assert.equal(retained.length, 1);
    assert.equal(retained[0]?.candidates.length, 0);
    assert.deepEqual(retained[0]?.detection, {
      state: "failed",
      error: "temporary detector failure",
    });

    const retried = await retryPhotoDetection(app, accessA, draft.id, "photo-detector-retry-001");
    assert.equal(retried.statusCode, 200, retried.body);
    const retriedPhoto = retried.json<{ recoveryPhoto: RecoveryPhoto }>().recoveryPhoto;
    assert.equal(retriedPhoto.candidates.length, 0);
    assert.deepEqual(retriedPhoto.detection, { state: "in_progress", retryAvailable: false });

    await retryStarted;
    assert.equal(detectorCalls, 2);
    resolveRetryCandidates([{ label: "Recovered package", confidence: 0.77 }]);
    const completedPhoto = await waitForRecoveryPhotoState(
      app,
      accessA,
      draft.id,
      "photo-detector-retry-001",
      "completed",
    );
    assert.equal(completedPhoto.candidates.length, 1);

    const committedRetry = await retryPhotoDetection(app, accessA, draft.id, "photo-detector-retry-001");
    assert.equal(committedRetry.statusCode, 200, committedRetry.body);
    assert.equal(detectorCalls, 2);

    const operation = await db.query<{ state: string } & Record<string, unknown>>(
      `SELECT state
         FROM operation_intents
        WHERE household_id=$1 AND kind='receipt-recovery-photo-detection'`,
      [accessA.householdId],
    );
    assert.equal(operation.rows[0]?.state, "committed");
  } finally {
    await app.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("concurrent recovery photo upload remains retryable while detection is in progress", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-recovery-detector-concurrent-"));
  let detectorCalls = 0;
  let signalDetectorStarted!: () => void;
  let resolveCandidates!: (candidates: Array<{ label: string }>) => void;
  const detectorStarted = new Promise<void>((resolve) => {
    signalDetectorStarted = resolve;
  });
  const detectorResult = new Promise<Array<{ label: string }>>((resolve) => {
    resolveCandidates = resolve;
  });
  const dependencies = {
    recoveryPhotoDetector: async () => {
      detectorCalls += 1;
      signalDetectorStarted();
      return detectorResult;
    },
    recoveryPhotoDetectorIdentity: { provider: "test-package-vision", providerVersion: "concurrent-v1" },
  };
  const app = await createApp(db, mediaRoot, dependencies);
  const restartedApp = await createApp(db, mediaRoot, dependencies);
  let firstUpload: ReturnType<typeof uploadPhoto> | undefined;
  try {
    await seedAccess(db);
    const draft = await createDraft(app, accessA, "recovery-detector-concurrent-001");
    const bytes = jpegUploadBytes("concurrent recovery photo bytes");

    firstUpload = uploadPhoto(app, accessA, draft.id, "photo-detector-concurrent-001", bytes);
    void firstUpload.catch(() => undefined);
    await detectorStarted;
    assert.deepEqual((await readRecovery(app, accessA, draft.id))[0]?.detection, {
      state: "in_progress", retryAvailable: false,
    });

    const concurrent = await uploadPhoto(
      restartedApp,
      accessA,
      draft.id,
      "photo-detector-concurrent-001",
      bytes,
    );
    assert.equal(concurrent.statusCode, 503, concurrent.body);
    assert.match(concurrent.json<{ message: string }>().message, /already in progress/);

    resolveCandidates([{ label: "Recovered package" }]);
    const completed = await firstUpload;
    assert.equal(completed.statusCode, 200, completed.body);
    const retried = await uploadPhoto(
      restartedApp,
      accessA,
      draft.id,
      "photo-detector-concurrent-001",
      bytes,
    );
    assert.equal(retried.statusCode, 200, retried.body);
    assert.equal(detectorCalls, 1);
    assert.equal(retried.json<{ recoveryPhoto: RecoveryPhoto }>().recoveryPhoto.candidates.length, 1);
  } finally {
    resolveCandidates([]);
    if (firstUpload) await firstUpload.catch(() => undefined);
    await app.close();
    await restartedApp.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("an early recovery retry keeps the active detector attempt reusable", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-recovery-detector-early-retry-"));
  let detectorCalls = 0;
  let signalDetectorStarted!: () => void;
  let resolveCandidates!: (candidates: Array<{ label: string }>) => void;
  const detectorStarted = new Promise<void>((resolve) => { signalDetectorStarted = resolve; });
  const candidates = new Promise<Array<{ label: string }>>((resolve) => { resolveCandidates = resolve; });
  const app = await createApp(db, mediaRoot, {
    recoveryPhotoDetector: async () => {
      detectorCalls += 1;
      signalDetectorStarted();
      return candidates;
    },
    recoveryPhotoDetectorIdentity: { provider: "test-package-vision", providerVersion: "early-retry-v1" },
  });
  let firstUpload: ReturnType<typeof uploadPhoto> | undefined;
  let duplicateUpload: ReturnType<typeof uploadPhoto> | undefined;
  try {
    await seedAccess(db);
    const draft = await createDraft(app, accessA, "recovery-detector-early-retry-001");
    const bytes = jpegUploadBytes("early retry recovery detection bytes");

    firstUpload = uploadPhoto(app, accessA, draft.id, "photo-detector-early-retry-001", bytes);
    void firstUpload.catch(() => undefined);
    await detectorStarted;

    const prematureRetry = await retryPhotoDetection(app, accessA, draft.id, "photo-detector-early-retry-001");
    assert.equal(prematureRetry.statusCode, 503, prematureRetry.body);
    assert.match(prematureRetry.json<{ message: string }>().message, /already in progress/);

    duplicateUpload = uploadPhoto(app, accessA, draft.id, "photo-detector-early-retry-001", bytes);
    void duplicateUpload.catch(() => undefined);
    resolveCandidates([{ label: "Recovered package" }]);
    const [first, duplicate] = await Promise.all([firstUpload, duplicateUpload]);
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(duplicate.statusCode, 200, duplicate.body);
    assert.equal(detectorCalls, 1);
  } finally {
    resolveCandidates([]);
    if (firstUpload) await firstUpload.catch(() => undefined);
    if (duplicateUpload) await duplicateUpload.catch(() => undefined);
    await app.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("stale detection retry reclaims an active attempt in the same API instance", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-recovery-detector-stale-local-"));
  let detectorCalls = 0;
  let signalFirstStarted!: () => void;
  let signalSecondStarted!: () => void;
  let resolveFirstCandidates!: (candidates: Array<{ label: string }>) => void;
  let resolveSecondCandidates!: (candidates: Array<{ label: string }>) => void;
  const firstStarted = new Promise<void>((resolve) => { signalFirstStarted = resolve; });
  const secondStarted = new Promise<void>((resolve) => { signalSecondStarted = resolve; });
  const firstCandidates = new Promise<Array<{ label: string }>>((resolve) => { resolveFirstCandidates = resolve; });
  const secondCandidates = new Promise<Array<{ label: string }>>((resolve) => { resolveSecondCandidates = resolve; });
  const app = await createApp(db, mediaRoot, {
    recoveryPhotoDetector: async () => {
      detectorCalls += 1;
      if (detectorCalls === 1) {
        signalFirstStarted();
        return firstCandidates;
      }
      signalSecondStarted();
      return secondCandidates;
    },
    recoveryPhotoDetectorIdentity: { provider: "test-package-vision", providerVersion: "stale-local-v1" },
  });
  let firstUpload: ReturnType<typeof uploadPhoto> | undefined;
  try {
    await seedAccess(db);
    const draft = await createDraft(app, accessA, "recovery-detector-stale-local-001");
    const bytes = jpegUploadBytes("stale local recovery detection bytes");

    firstUpload = uploadPhoto(app, accessA, draft.id, "photo-detector-stale-local-001", bytes);
    void firstUpload.catch(() => undefined);
    await firstStarted;
    await db.query(
      `UPDATE operation_intents
          SET updated_at=now() - interval '3 minutes'
        WHERE household_id=$1 AND kind='receipt-recovery-photo-detection'`,
      [accessA.householdId],
    );

    const retried = await retryPhotoDetection(app, accessA, draft.id, "photo-detector-stale-local-001");
    assert.equal(retried.statusCode, 200, retried.body);
    const secondStartedWithinWindow = await Promise.race([
      secondStarted.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 250)),
    ]);
    assert.equal(secondStartedWithinWindow, true, "a stale retry must start a new detector attempt in the same service");
    assert.equal(detectorCalls, 2);
    assert.deepEqual(retried.json<{ recoveryPhoto: RecoveryPhoto }>().recoveryPhoto.detection, {
      state: "in_progress",
      retryAvailable: false,
    });

    resolveFirstCandidates([{ label: "Stale candidate" }]);
    const superseded = await firstUpload;
    assert.equal(superseded.statusCode, 503, superseded.body);
    assert.match(superseded.json<{ message: string }>().message, /attempt was superseded/);

    resolveSecondCandidates([{ label: "Winning candidate" }]);
    await waitForRecoveryPhotoState(app, accessA, draft.id, "photo-detector-stale-local-001", "completed");
    assert.deepEqual(
      (await readRecovery(app, accessA, draft.id))[0]?.candidates.map((candidate) => candidate.label),
      ["Winning candidate"],
    );
  } finally {
    resolveFirstCandidates([]);
    resolveSecondCandidates([]);
    if (firstUpload) await firstUpload.catch(() => undefined);
    await app.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("stale detection claims supersede older attempts without accepting their candidates", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-recovery-detector-stale-"));
  let signalFirstStarted!: () => void;
  let signalSecondStarted!: () => void;
  let resolveFirstCandidates!: (candidates: Array<{ label: string }>) => void;
  let resolveSecondCandidates!: (candidates: Array<{ label: string }>) => void;
  const firstStarted = new Promise<void>((resolve) => {
    signalFirstStarted = resolve;
  });
  const secondStarted = new Promise<void>((resolve) => {
    signalSecondStarted = resolve;
  });
  const firstCandidates = new Promise<Array<{ label: string }>>((resolve) => {
    resolveFirstCandidates = resolve;
  });
  const secondCandidates = new Promise<Array<{ label: string }>>((resolve) => {
    resolveSecondCandidates = resolve;
  });
  const identity = { provider: "test-package-vision", providerVersion: "stale-claim-v1" };
  const firstApp = await createApp(db, mediaRoot, {
    recoveryPhotoDetector: async () => {
      signalFirstStarted();
      return firstCandidates;
    },
    recoveryPhotoDetectorIdentity: identity,
  });
  const secondApp = await createApp(db, mediaRoot, {
    recoveryPhotoDetector: async () => {
      signalSecondStarted();
      return secondCandidates;
    },
    recoveryPhotoDetectorIdentity: identity,
  });
  let firstUpload: ReturnType<typeof uploadPhoto> | undefined;
  let secondUpload: ReturnType<typeof uploadPhoto> | undefined;
  try {
    await seedAccess(db);
    const draft = await createDraft(firstApp, accessA, "recovery-detector-stale-001");
    const bytes = jpegUploadBytes("stale recovery detection bytes");

    firstUpload = uploadPhoto(firstApp, accessA, draft.id, "photo-detector-stale-001", bytes);
    void firstUpload.catch(() => undefined);
    await firstStarted;
    assert.deepEqual((await readRecovery(firstApp, accessA, draft.id))[0]?.detection, {
      state: "in_progress", retryAvailable: false,
    });
    await db.query(
      `UPDATE operation_intents
          SET updated_at=now() - interval '3 minutes'
        WHERE household_id=$1 AND kind='receipt-recovery-photo-detection'`,
      [accessA.householdId],
    );
    assert.deepEqual((await readRecovery(firstApp, accessA, draft.id))[0]?.detection, {
      state: "in_progress", retryAvailable: true,
    });

    secondUpload = uploadPhoto(secondApp, accessA, draft.id, "photo-detector-stale-001", bytes);
    void secondUpload.catch(() => undefined);
    await secondStarted;
    assert.deepEqual((await readRecovery(secondApp, accessA, draft.id))[0]?.detection, {
      state: "in_progress", retryAvailable: false,
    });

    resolveFirstCandidates([{ label: "Stale candidate" }]);
    const superseded = await firstUpload;
    assert.equal(superseded.statusCode, 503, superseded.body);
    assert.match(superseded.json<{ message: string }>().message, /attempt was superseded/);

    const operationDuringReplacement = await db.query<{
      state: string;
    } & Record<string, unknown>>(
      `SELECT state
         FROM operation_intents
        WHERE household_id=$1 AND kind='receipt-recovery-photo-detection'`,
      [accessA.householdId],
    );
    assert.equal(operationDuringReplacement.rows[0]?.state, "started");

    resolveSecondCandidates([{ label: "Winning candidate" }]);
    const completed = await secondUpload;
    assert.equal(completed.statusCode, 200, completed.body);
    assert.deepEqual(
      (await readRecovery(secondApp, accessA, draft.id))[0]?.candidates.map((candidate) => candidate.label),
      ["Winning candidate"],
    );
  } finally {
    resolveFirstCandidates([]);
    resolveSecondCandidates([]);
    if (firstUpload) await firstUpload.catch(() => undefined);
    if (secondUpload) await secondUpload.catch(() => undefined);
    await firstApp.close();
    await secondApp.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("a late detector failure cannot overwrite a successful replacement attempt", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-recovery-detector-stale-failure-"));
  let signalFirstStarted!: () => void;
  let signalSecondStarted!: () => void;
  let rejectFirstCandidates!: (error: Error) => void;
  let resolveSecondCandidates!: (candidates: Array<{ label: string }>) => void;
  const firstStarted = new Promise<void>((resolve) => {
    signalFirstStarted = resolve;
  });
  const secondStarted = new Promise<void>((resolve) => {
    signalSecondStarted = resolve;
  });
  const firstCandidates = new Promise<Array<{ label: string }>>((_resolve, reject) => {
    rejectFirstCandidates = reject;
  });
  const secondCandidates = new Promise<Array<{ label: string }>>((resolve) => {
    resolveSecondCandidates = resolve;
  });
  const identity = { provider: "test-package-vision", providerVersion: "stale-failure-v1" };
  const firstApp = await createApp(db, mediaRoot, {
    recoveryPhotoDetector: async () => {
      signalFirstStarted();
      return firstCandidates;
    },
    recoveryPhotoDetectorIdentity: identity,
  });
  const secondApp = await createApp(db, mediaRoot, {
    recoveryPhotoDetector: async () => {
      signalSecondStarted();
      return secondCandidates;
    },
    recoveryPhotoDetectorIdentity: identity,
  });
  let firstUpload: ReturnType<typeof uploadPhoto> | undefined;
  let secondUpload: ReturnType<typeof uploadPhoto> | undefined;
  try {
    await seedAccess(db);
    const draft = await createDraft(firstApp, accessA, "recovery-detector-stale-failure-001");
    const bytes = jpegUploadBytes("stale failure recovery detection bytes");

    firstUpload = uploadPhoto(firstApp, accessA, draft.id, "photo-detector-stale-failure-001", bytes);
    void firstUpload.catch(() => undefined);
    await firstStarted;
    await db.query(
      `UPDATE operation_intents
          SET updated_at=now() - interval '3 minutes'
        WHERE household_id=$1 AND kind='receipt-recovery-photo-detection'`,
      [accessA.householdId],
    );

    secondUpload = uploadPhoto(secondApp, accessA, draft.id, "photo-detector-stale-failure-001", bytes);
    void secondUpload.catch(() => undefined);
    await secondStarted;
    resolveSecondCandidates([{ label: "Replacement winner" }]);
    const replacement = await secondUpload;
    assert.equal(replacement.statusCode, 200, replacement.body);

    rejectFirstCandidates(new Error("late failure from superseded detector"));
    const superseded = await firstUpload;
    assert.equal(superseded.statusCode, 503, superseded.body);
    assert.match(superseded.json<{ message: string }>().message, /attempt was superseded/);

    const operation = await db.query<{ state: string } & Record<string, unknown>>(
      `SELECT state
         FROM operation_intents
        WHERE household_id=$1 AND kind='receipt-recovery-photo-detection'`,
      [accessA.householdId],
    );
    assert.equal(operation.rows[0]?.state, "committed");
    const photo = (await readRecovery(secondApp, accessA, draft.id))[0];
    assert.deepEqual(photo?.detection, { state: "completed" });
    assert.deepEqual(photo?.candidates.map((candidate) => candidate.label), ["Replacement winner"]);
  } finally {
    rejectFirstCandidates(new Error("test cleanup"));
    resolveSecondCandidates([]);
    if (firstUpload) await firstUpload.catch(() => undefined);
    if (secondUpload) await secondUpload.catch(() => undefined);
    await firstApp.close();
    await secondApp.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("recovery candidates expose conservative receipt-line suggestions without mutating the draft", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-recovery-suggestion-"));
  const app = await createApp(db, mediaRoot);
  try {
    await seedAccess(db);
    const draft = await createDraft(app, accessA, "recovery-suggestion-001");
    const line = stockLine(draft);
    await db.query(
      `UPDATE receipt_line_candidates
          SET raw_text='LIPTON ICE TEA LEMON 1,5L', package_quantity=1.5, package_unit='l'
        WHERE id=$1`,
      [line.id],
    );
    const photo = await uploadPhoto(app, accessA, draft.id, "photo-suggestion-001", jpegUploadBytes("photo"));
    assert.equal(photo.statusCode, 200, photo.body);
    const candidate = await addCandidate(app, accessA, draft.id, "photo-suggestion-001", {
      candidateId: "candidate-suggestion-001",
      provider: "test-vision",
      label: "Lipton Ice Tea Lemon",
      brand: "Lipton",
      packQuantity: { value: 1.5, unit: "l" },
      confidence: 0.93,
    });
    assert.equal(candidate.statusCode, 200, candidate.body);

    const suggested = (await readRecovery(app, accessA, draft.id))[0]?.candidates[0];
    assert.equal(suggested?.suggestedLineId, line.id);
    assert.ok((suggested?.suggestedLineScore ?? 0) >= 0.55);
    assert.deepEqual(suggested?.suggestedLineReasons, ["label", "brand", "package_quantity"]);

    const unchanged = await db.query<{
      product_id: string | null;
      product_resolution: string | null;
      confirmation_state: string;
    } & Record<string, unknown>>(
      `SELECT product_id, product_resolution, confirmation_state
         FROM receipt_line_candidates
        WHERE id=$1`,
      [line.id],
    );
    assert.equal(unchanged.rows[0]?.product_id, line.productId);
    assert.equal(unchanged.rows[0]?.product_resolution, line.productResolution ?? null);
    assert.equal(unchanged.rows[0]?.confirmation_state, "pending");

    await db.query(
      `INSERT INTO receipt_line_candidates(
         id, draft_id, sequence, raw_text, role, paid_minor, currency,
         acquisition_quantity, acquisition_unit, package_quantity, package_unit,
         explicit_count, product_id, price_basis_json, product_resolution, confirmation_state
       )
       SELECT $1, draft_id, 999, raw_text, role, paid_minor, currency,
              acquisition_quantity, acquisition_unit, package_quantity, package_unit,
              explicit_count, NULL, price_basis_json, NULL, 'pending'
         FROM receipt_line_candidates
        WHERE id=$2`,
      ["recovery-suggestion-duplicate-line", line.id],
    );

    const ambiguous = (await readRecovery(app, accessA, draft.id))[0]?.candidates[0];
    assert.equal(ambiguous?.suggestedLineId, undefined);
    assert.equal(ambiguous?.suggestedLineScore, undefined);
    assert.equal(ambiguous?.suggestedLineReasons, undefined);
  } finally {
    await app.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("receipt recovery matches candidates globally across photos", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-recovery-global-suggestion-"));
  const app = await createApp(db, mediaRoot);
  try {
    await seedAccess(db);
    const draft = await createDraft(app, accessA, "recovery-global-suggestion-001");
    const line = stockLine(draft);
    await db.query(
      `UPDATE receipt_line_candidates
          SET raw_text='LIPTON ICE TEA LEMON 1,5L', package_quantity=1.5, package_unit='l'
        WHERE id=$1`,
      [line.id],
    );

    const firstPhoto = await uploadPhoto(app, accessA, draft.id, "photo-global-strong", jpegUploadBytes("first photo"));
    assert.equal(firstPhoto.statusCode, 200, firstPhoto.body);
    const secondPhoto = await uploadPhoto(app, accessA, draft.id, "photo-global-weak", jpegUploadBytes("second photo"));
    assert.equal(secondPhoto.statusCode, 200, secondPhoto.body);

    const strongCandidate = await addCandidate(app, accessA, draft.id, "photo-global-strong", {
      candidateId: "candidate-global-strong",
      provider: "test-vision",
      label: "Lipton Ice Tea Lemon",
      brand: "Lipton",
      packQuantity: { value: 1.5, unit: "l" },
    });
    assert.equal(strongCandidate.statusCode, 200, strongCandidate.body);
    const weakCandidate = await addCandidate(app, accessA, draft.id, "photo-global-weak", {
      candidateId: "candidate-global-weak",
      provider: "test-vision",
      label: "Lipton Ice Tea Lemon",
    });
    assert.equal(weakCandidate.statusCode, 200, weakCandidate.body);

    const photos = await readRecovery(app, accessA, draft.id);
    const candidates = photos.flatMap((photo) => photo.candidates);
    const strong = candidates.find((candidate) => candidate.clientCandidateId === "candidate-global-strong");
    const weak = candidates.find((candidate) => candidate.clientCandidateId === "candidate-global-weak");
    assert.equal(strong?.suggestedLineId, line.id);
    assert.equal(weak?.suggestedLineId, undefined);
  } finally {
    await app.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("malformed recovery writes return 400 without changing receipt or evidence state", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-recovery-malformed-"));
  const app = await createApp(db, mediaRoot);
  try {
    await seedAccess(db);
    const draft = await createDraft(app, accessA, "recovery-malformed-001");
    const line = stockLine(draft);
    const photoId = "photo-malformed-001";
    const candidateId = "candidate-malformed-001";
    const uploaded = await uploadPhoto(app, accessA, draft.id, photoId, jpegUploadBytes("malformed recovery"));
    assert.equal(uploaded.statusCode, 200, uploaded.body);
    const candidate = await addCandidate(app, accessA, draft.id, photoId, {
      candidateId,
      provider: "test-vision",
      label: "Existing candidate",
      confidence: 0.8,
    });
    assert.equal(candidate.statusCode, 200, candidate.body);
    const recoveryBefore = await readRecovery(app, accessA, draft.id);

    const malformedCandidate = await addCandidate(app, accessA, draft.id, photoId, {
      candidateId: "short",
      provider: "test-vision",
      label: "Invalid candidate",
    });
    const malformedAssignment = await app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${encodeURIComponent(draft.id)}/recovery-photos/${photoId}/candidates/${candidateId}/assignment`,
      headers: headers(accessA),
      payload: {
        action: "assign",
        assignmentId: "assignment-malformed-001",
        lineId: line.id,
        productId: "gtin:0400000000999",
        operationId: "malformed-recovery-assignment-0001",
        reviewRevision: draft.reviewRevision,
      },
    });

    const persistedDraft = await db.query<{
      review_revision: number | string;
      product_match_revision: number | string;
    } & Record<string, unknown>>(
      "SELECT review_revision, product_match_revision FROM receipt_drafts WHERE id=$1",
      [draft.id],
    );
    const persistedLine = await db.query<{
      product_id: string | null;
      product_resolution: string | null;
    } & Record<string, unknown>>(
      "SELECT product_id, product_resolution FROM receipt_line_candidates WHERE id=$1",
      [line.id],
    );
    const persistedMetrics = await db.query<{ correction_count: number | string } & Record<string, unknown>>(
      "SELECT correction_count FROM matching_session_metrics WHERE receipt_draft_id=$1",
      [draft.id],
    );
    const assignmentCount = await db.query<{ count: number | string } & Record<string, unknown>>(
      "SELECT count(*)::int AS count FROM receipt_recovery_assignments",
    );
    const intentCount = await db.query<{ count: number | string } & Record<string, unknown>>(
      "SELECT count(*)::int AS count FROM operation_intents WHERE client_operation_id='malformed-recovery-assignment-0001'",
    );

    assert.deepEqual(await readRecovery(app, accessA, draft.id), recoveryBefore);
    assert.equal(Number(persistedDraft.rows[0]?.review_revision), draft.reviewRevision);
    assert.equal(Number(persistedDraft.rows[0]?.product_match_revision), draft.productMatchRevision);
    assert.equal(persistedLine.rows[0]?.product_id, line.productId ?? null);
    assert.equal(persistedLine.rows[0]?.product_resolution, line.productResolution ?? null);
    assert.equal(Number(persistedMetrics.rows[0]?.correction_count), 0);
    assert.equal(Number(assignmentCount.rows[0]?.count), 0);
    assert.equal(Number(intentCount.rows[0]?.count), 0);
    assert.deepEqual(
      [malformedCandidate.statusCode, malformedAssignment.statusCode],
      [400, 400],
    );
  } finally {
    await app.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("photo candidates stay harmless until explicit assignment and a wrong match can be reassigned", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-recovery-candidate-"));
  const app = await createApp(db, mediaRoot);
  try {
    await seedAccess(db);
    await insertProduct(db, "gtin:0400000000100", "Detected tea");
    const draft = await createDraft(app, accessA, "recovery-assignment-001");
    const line = stockLine(draft);
    const photo = await uploadPhoto(app, accessA, draft.id, "photo-assignment-001", jpegUploadBytes("photo"));
    assert.equal(photo.statusCode, 200, photo.body);

    const proposed = {
      candidateId: "candidate-tea-001",
      provider: "test-vision",
      providerVersion: "v1",
      label: "Lipton tea",
      brand: "Lipton",
      productId: "gtin:0400000000100",
      packQuantity: { value: 1.5, unit: "l" },
      sourceRegion: { page: 0, x: 0.01, y: 0.02, width: 0.1, height: 0.08 },
      confidence: 0.91,
    };
    const firstCandidate = await addCandidate(app, accessA, draft.id, "photo-assignment-001", proposed);
    assert.equal(firstCandidate.statusCode, 200, firstCandidate.body);
    const repeatedCandidate = await addCandidate(app, accessA, draft.id, "photo-assignment-001", proposed);
    assert.equal(repeatedCandidate.statusCode, 200, repeatedCandidate.body);
    const changedCandidate = await addCandidate(app, accessA, draft.id, "photo-assignment-001", {
      ...proposed,
      label: "Changed label",
    });
    assert.equal(changedCandidate.statusCode, 409, changedCandidate.body);

    const extra = await addCandidate(app, accessA, draft.id, "photo-assignment-001", {
      candidateId: "candidate-extra-001",
      provider: "test-vision",
      label: "Unrelated package",
      confidence: 0.55,
    });
    assert.equal(extra.statusCode, 200, extra.body);

    const beforeAssignment = await db.query<{
      purchases: number | string;
      lots: number | string;
      movements: number | string;
    } & Record<string, unknown>>(
      `SELECT (SELECT count(*)::int FROM purchases) AS purchases,
              (SELECT count(*)::int FROM stock_lots) AS lots,
              (SELECT count(*)::int FROM stock_movements) AS movements`,
    );
    assert.deepEqual(
      [
        Number(beforeAssignment.rows[0]?.purchases),
        Number(beforeAssignment.rows[0]?.lots),
        Number(beforeAssignment.rows[0]?.movements),
      ],
      [0, 0, 0],
    );

    const assignPayload = {
      action: "assign",
      assignmentId: "assignment-tea-001",
      lineId: line.id,
      productId: "gtin:0400000000100",
    };
    const assigned = await app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${encodeURIComponent(draft.id)}/recovery-photos/photo-assignment-001/candidates/candidate-tea-001/assignment`,
      headers: headers(accessA),
      payload: assignPayload,
    });
    assert.equal(assigned.statusCode, 200, assigned.body);
    const assignedDraft = assigned.json<{ draft: Draft }>().draft;
    const assignedLine = assignedDraft.lines.find((candidate) => candidate.id === line.id);
    assert.equal(assignedLine?.productId, "gtin:0400000000100");
    assert.equal(assignedLine?.productResolution, "recovery_photo");
    assert.equal(assignedDraft.reviewRevision, draft.reviewRevision + 1);
    assert.equal(assignedDraft.productMatchRevision, draft.productMatchRevision + 1);

    const repeatedAssignment = await app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${encodeURIComponent(draft.id)}/recovery-photos/photo-assignment-001/candidates/candidate-tea-001/assignment`,
      headers: headers(accessA),
      payload: assignPayload,
    });
    assert.equal(repeatedAssignment.statusCode, 200, repeatedAssignment.body);
    const assignmentCount = await db.query<{ count: number | string } & Record<string, unknown>>(
      `SELECT count(*)::int AS count FROM receipt_recovery_assignments`,
    );
    assert.equal(Number(assignmentCount.rows[0]?.count), 1);

    const afterAssignment = await db.query<{
      purchases: number | string;
      lots: number | string;
      movements: number | string;
    } & Record<string, unknown>>(
      `SELECT (SELECT count(*)::int FROM purchases) AS purchases,
              (SELECT count(*)::int FROM stock_lots) AS lots,
              (SELECT count(*)::int FROM stock_movements) AS movements`,
    );
    assert.deepEqual(
      [
        Number(afterAssignment.rows[0]?.purchases),
        Number(afterAssignment.rows[0]?.lots),
        Number(afterAssignment.rows[0]?.movements),
      ],
      [0, 0, 0],
    );

    const rejected = await app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${encodeURIComponent(draft.id)}/lines/${encodeURIComponent(line.id)}/product`,
      headers: headers(accessA),
      payload: { action: "reject" },
    });
    assert.equal(rejected.statusCode, 200, rejected.body);

    const recovery = await readRecovery(app, accessA, draft.id);
    const candidates = recovery[0]?.candidates ?? [];
    const rejectedCandidate = candidates.find((candidate) => candidate.clientCandidateId === "candidate-tea-001");
    const extraCandidate = candidates.find((candidate) => candidate.clientCandidateId === "candidate-extra-001");
    assert.equal(rejectedCandidate?.state, "proposed");
    assert.equal(rejectedCandidate?.assignments[0]?.state, "superseded");
    assert.equal(extraCandidate?.state, "proposed");

    const reassigned = await app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${encodeURIComponent(draft.id)}/recovery-photos/photo-assignment-001/candidates/candidate-tea-001/assignment`,
      headers: headers(accessA),
      payload: {
        action: "assign",
        assignmentId: "assignment-tea-002",
        lineId: line.id,
        productId: "gtin:0400000000100",
      },
    });
    assert.equal(reassigned.statusCode, 200, reassigned.body);
    const reassignedRecovery = await readRecovery(app, accessA, draft.id);
    const reassignedCandidate = reassignedRecovery[0]?.candidates
      .find((candidate) => candidate.clientCandidateId === "candidate-tea-001");
    assert.equal(reassignedCandidate?.state, "assigned");
    assert.deepEqual(
      reassignedCandidate?.assignments.map((assignment) => assignment.state).sort(),
      ["accepted", "superseded"],
    );
  } finally {
    await app.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("guarded recovery assignment and rejection are replay-safe and reject stale or changed operations", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-recovery-guarded-"));
  const app = await createApp(db, mediaRoot);
  try {
    await seedAccess(db);
    await insertProduct(db, "gtin:0400000000209", "Guarded tea");
    await insertProduct(db, "gtin:0400000000216", "Changed tea");
    const draft = await createDraft(app, accessA, "recovery-guarded-001");
    const line = stockLine(draft);
    const photoId = "photo-guarded-001";
    const assignmentCandidateId = "candidate-guarded-assign-001";
    const rejectionCandidateId = "candidate-guarded-reject-001";
    const assignmentUrl = `/receipt-drafts/${encodeURIComponent(draft.id)}/recovery-photos/${photoId}/candidates/${assignmentCandidateId}/assignment`;
    const rejectionUrl = `/receipt-drafts/${encodeURIComponent(draft.id)}/recovery-photos/${photoId}/candidates/${rejectionCandidateId}/assignment`;

    const photo = await uploadPhoto(app, accessA, draft.id, photoId, jpegUploadBytes("guarded photo"));
    assert.equal(photo.statusCode, 200, photo.body);
    for (const candidateId of [assignmentCandidateId, rejectionCandidateId]) {
      const proposed = await addCandidate(app, accessA, draft.id, photoId, {
        candidateId,
        provider: "test-vision",
        label: candidateId,
        confidence: 0.8,
      });
      assert.equal(proposed.statusCode, 200, proposed.body);
    }

    const assignmentPayload = {
      action: "assign",
      assignmentId: "assignment-guarded-001",
      lineId: line.id,
      productId: "gtin:0400000000209",
      operationId: "recovery-assignment-operation-001",
      reviewRevision: draft.reviewRevision,
      productMatchRevision: draft.productMatchRevision,
      eventAt: "2026-11-21T14:00:00.000Z",
    };
    const assigned = await app.inject({
      method: "PATCH",
      url: assignmentUrl,
      headers: headers(accessA),
      payload: assignmentPayload,
    });
    assert.equal(assigned.statusCode, 200, assigned.body);
    const assignedResult = assigned.json<{ draft: Draft; recoveryPhotos: RecoveryPhoto[] }>();

    const assignmentReplay = await app.inject({
      method: "PATCH",
      url: assignmentUrl,
      headers: headers(accessA),
      payload: assignmentPayload,
    });
    assert.equal(assignmentReplay.statusCode, 200, assignmentReplay.body);
    assert.deepEqual(assignmentReplay.json(), assignedResult);

    const changedAssignment = await app.inject({
      method: "PATCH",
      url: assignmentUrl,
      headers: headers(accessA),
      payload: { ...assignmentPayload, productId: "gtin:0400000000216" },
    });
    assert.equal(changedAssignment.statusCode, 409, changedAssignment.body);

    const staleAssignment = await app.inject({
      method: "PATCH",
      url: assignmentUrl,
      headers: headers(accessA),
      payload: { ...assignmentPayload, operationId: "recovery-assignment-stale-001", assignmentId: "assignment-guarded-002" },
    });
    assert.equal(staleAssignment.statusCode, 409, staleAssignment.body);

    const rejectionPayload = {
      action: "reject",
      operationId: "recovery-rejection-operation-001",
      reviewRevision: assignedResult.draft.reviewRevision,
      productMatchRevision: assignedResult.draft.productMatchRevision,
      eventAt: "2026-11-21T14:05:00.000Z",
    };
    const rejected = await app.inject({
      method: "PATCH",
      url: rejectionUrl,
      headers: headers(accessA),
      payload: rejectionPayload,
    });
    assert.equal(rejected.statusCode, 200, rejected.body);
    const rejectedResult = rejected.json<{ draft: Draft; recoveryPhotos: RecoveryPhoto[] }>();
    const rejectionReplay = await app.inject({
      method: "PATCH",
      url: rejectionUrl,
      headers: headers(accessA),
      payload: rejectionPayload,
    });
    assert.equal(rejectionReplay.statusCode, 200, rejectionReplay.body);
    assert.deepEqual(rejectionReplay.json(), rejectedResult);

    const changedRejection = await app.inject({
      method: "PATCH",
      url: assignmentUrl,
      headers: headers(accessA),
      payload: rejectionPayload,
    });
    assert.equal(changedRejection.statusCode, 409, changedRejection.body);

    const persisted = await db.query<{
      client_operation_id: string;
      state: string;
      original_event_at: string | Date;
    } & Record<string, unknown>>(
      `SELECT client_operation_id, state, original_event_at
         FROM operation_intents
        WHERE household_id=$1
          AND client_operation_id IN ($2,$3,$4)
        ORDER BY client_operation_id`,
      [
        accessA.householdId,
        assignmentPayload.operationId,
        rejectionPayload.operationId,
        "recovery-assignment-stale-001",
      ],
    );
    assert.deepEqual(
      persisted.rows.map((row) => [row.client_operation_id, row.state]),
      [
        ["recovery-assignment-operation-001", "committed"],
        ["recovery-rejection-operation-001", "committed"],
      ],
    );
    assert.equal(new Date(persisted.rows[0]!.original_event_at).toISOString(), assignmentPayload.eventAt);
    assert.equal(new Date(persisted.rows[1]!.original_event_at).toISOString(), rejectionPayload.eventAt);
  } finally {
    await app.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("recovery assignment is limited to pending stock lines in the same draft", async () => {
  const db = await createTestDatabase();
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-recovery-line-scope-"));
  const app = await createApp(db, mediaRoot, {
    lookupExactOpenFoodFactsProduct: async (_lookupDb, barcode) => ({
      barcode,
      product: null,
      cacheHit: false,
    }),
  });
  try {
    await seedAccess(db);
    await insertProduct(db, "gtin:0400000000200", "Scoped product");
    const draft = await createDraft(app, accessA, "recovery-scope-001");
    const otherDraft = await createDraft(app, accessA, "recovery-scope-002");
    const line = stockLine(draft);
    const otherLine = stockLine(otherDraft);
    const nonStockLine = draft.lines.find((candidate) => candidate.role !== "stock");
    assert.ok(nonStockLine, "Fixture must contain a non-stock line");

    const photo = await uploadPhoto(app, accessA, draft.id, "photo-scope-001", jpegUploadBytes("scope photo"));
    assert.equal(photo.statusCode, 200, photo.body);
    for (const candidateId of ["candidate-scope-a", "candidate-scope-b", "candidate-scope-c"]) {
      const candidate = await addCandidate(app, accessA, draft.id, "photo-scope-001", {
        candidateId,
        provider: "test-vision",
        productId: "gtin:0400000000200",
      });
      assert.equal(candidate.statusCode, 200, candidate.body);
    }

    const wrongDraft = await app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${encodeURIComponent(draft.id)}/recovery-photos/photo-scope-001/candidates/candidate-scope-a/assignment`,
      headers: headers(accessA),
      payload: {
        action: "assign",
        assignmentId: "assignment-wrong-draft",
        lineId: otherLine.id,
        productId: "gtin:0400000000200",
      },
    });
    assert.equal(wrongDraft.statusCode, 404, wrongDraft.body);

    const nonStock = await app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${encodeURIComponent(draft.id)}/recovery-photos/photo-scope-001/candidates/candidate-scope-b/assignment`,
      headers: headers(accessA),
      payload: {
        action: "assign",
        assignmentId: "assignment-non-stock",
        lineId: nonStockLine.id,
        productId: "gtin:0400000000200",
      },
    });
    assert.equal(nonStock.statusCode, 400, nonStock.body);

    const assigned = await app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${encodeURIComponent(draft.id)}/recovery-photos/photo-scope-001/candidates/candidate-scope-c/assignment`,
      headers: headers(accessA),
      payload: {
        action: "assign",
        assignmentId: "assignment-confirmed-line",
        lineId: line.id,
        productId: "gtin:0400000000200",
      },
    });
    assert.equal(assigned.statusCode, 200, assigned.body);
    const assignedDraft = assigned.json<{ draft: Draft }>().draft;

    const confirmed = await app.inject({
      method: "POST",
      url: `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`,
      headers: headers(accessA),
      payload: {
        operationId: "confirm-recovery-line-001",
        reviewRevision: assignedDraft.reviewRevision,
        productMatchRevision: assignedDraft.productMatchRevision,
        lineIds: [line.id],
      },
    });
    assert.equal(confirmed.statusCode, 200, confirmed.body);

    const fourth = await addCandidate(app, accessA, draft.id, "photo-scope-001", {
      candidateId: "candidate-scope-d",
      provider: "test-vision",
      productId: "gtin:0400000000200",
    });
    assert.equal(fourth.statusCode, 200, fourth.body);
    const confirmedLine = await app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${encodeURIComponent(draft.id)}/recovery-photos/photo-scope-001/candidates/candidate-scope-d/assignment`,
      headers: headers(accessA),
      payload: {
        action: "assign",
        assignmentId: "assignment-after-confirm",
        lineId: line.id,
        productId: "gtin:0400000000200",
      },
    });
    assert.equal(confirmedLine.statusCode, 409, confirmedLine.body);
  } finally {
    await app.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("concurrent PostgreSQL recovery retries stay idempotent and same-line assignments conflict cleanly", { skip: !postgresDatabaseUrl }, async () => {
  const db = await createTestDatabase({ databaseUrl: postgresDatabaseUrl!, resetDatabase: true });
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-recovery-postgres-"));
  const app = await createApp(db, mediaRoot);
  try {
    await seedAccess(db);
    await insertProduct(db, "gtin:0400000000300", "Concurrent product A");
    await insertProduct(db, "gtin:0400000000301", "Concurrent product B");
    const draft = await createDraft(app, accessA, "recovery-postgres-concurrency-001");
    const line = stockLine(draft);

    const photoBytes = jpegUploadBytes("concurrent grouped photo");
    const photoResponses = await Promise.all([
      uploadPhoto(app, accessA, draft.id, "photo-concurrent-001", photoBytes),
      uploadPhoto(app, accessA, draft.id, "photo-concurrent-001", photoBytes),
    ]);
    assert.deepEqual(photoResponses.map((response) => response.statusCode).sort(), [200, 200]);

    const candidatePayload = {
      candidateId: "candidate-concurrent-a",
      provider: "test-vision",
      productId: "gtin:0400000000300",
      confidence: 0.9,
    };
    const candidateResponses = await Promise.all([
      addCandidate(app, accessA, draft.id, "photo-concurrent-001", candidatePayload),
      addCandidate(app, accessA, draft.id, "photo-concurrent-001", candidatePayload),
    ]);
    assert.deepEqual(candidateResponses.map((response) => response.statusCode).sort(), [200, 200]);

    const assignmentUrl = `/receipt-drafts/${encodeURIComponent(draft.id)}/recovery-photos/photo-concurrent-001/candidates/candidate-concurrent-a/assignment`;
    const assignmentPayload = {
      action: "assign",
      assignmentId: "assignment-concurrent-a",
      lineId: line.id,
      productId: "gtin:0400000000300",
    };
    const assignmentResponses = await Promise.all([
      app.inject({ method: "PATCH", url: assignmentUrl, headers: headers(accessA), payload: assignmentPayload }),
      app.inject({ method: "PATCH", url: assignmentUrl, headers: headers(accessA), payload: assignmentPayload }),
    ]);
    assert.deepEqual(assignmentResponses.map((response) => response.statusCode).sort(), [200, 200]);

    const secondDraft = await createDraft(app, accessA, "recovery-postgres-concurrency-002");
    const secondLine = stockLine(secondDraft);
    assert.equal(
      (await uploadPhoto(app, accessA, secondDraft.id, "photo-concurrent-002", jpegUploadBytes("second grouped photo"))).statusCode,
      200,
    );
    for (const [candidateId, productId] of [
      ["candidate-concurrent-b", "gtin:0400000000300"],
      ["candidate-concurrent-c", "gtin:0400000000301"],
    ] as const) {
      const response = await addCandidate(app, accessA, secondDraft.id, "photo-concurrent-002", {
        candidateId,
        provider: "test-vision",
        productId,
      });
      assert.equal(response.statusCode, 200, response.body);
    }

    const competingAssignments = await Promise.all([
      app.inject({
        method: "PATCH",
        url: `/receipt-drafts/${encodeURIComponent(secondDraft.id)}/recovery-photos/photo-concurrent-002/candidates/candidate-concurrent-b/assignment`,
        headers: headers(accessA),
        payload: {
          action: "assign",
          assignmentId: "assignment-concurrent-b",
          lineId: secondLine.id,
          productId: "gtin:0400000000300",
        },
      }),
      app.inject({
        method: "PATCH",
        url: `/receipt-drafts/${encodeURIComponent(secondDraft.id)}/recovery-photos/photo-concurrent-002/candidates/candidate-concurrent-c/assignment`,
        headers: headers(accessA),
        payload: {
          action: "assign",
          assignmentId: "assignment-concurrent-c",
          lineId: secondLine.id,
          productId: "gtin:0400000000301",
        },
      }),
    ]);
    assert.deepEqual(competingAssignments.map((response) => response.statusCode).sort(), [200, 409]);
    assert.ok(
      competingAssignments.find((response) => response.statusCode === 409)?.body.includes("Reject the current product match"),
      "The losing assignment should fail at the API invariant instead of surfacing a database uniqueness error",
    );

    const counts = await db.query<{
      photos: number | string;
      candidates: number | string;
      accepted_assignments: number | string;
    } & Record<string, unknown>>(
      `SELECT
         (SELECT count(*)::int FROM receipt_recovery_photos) AS photos,
         (SELECT count(*)::int FROM receipt_recovery_candidates) AS candidates,
         (SELECT count(*)::int FROM receipt_recovery_assignments WHERE state='accepted') AS accepted_assignments`,
    );
    assert.deepEqual(
      [
        Number(counts.rows[0]?.photos),
        Number(counts.rows[0]?.candidates),
        Number(counts.rows[0]?.accepted_assignments),
      ],
      [2, 3, 2],
    );
  } finally {
    await app.close();
    await db.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});

test("separate PostgreSQL API instances serialize grouped recovery detection claims and reject stale completions", { skip: !postgresDatabaseUrl }, async () => {
  const firstDb = await createTestDatabase({ databaseUrl: postgresDatabaseUrl!, resetDatabase: true });
  const secondDb = await openDatabase(postgresDatabaseUrl!);
  const mediaRoot = await mkdtemp(join(tmpdir(), "groceries-recovery-postgres-detector-"));
  const deferredDetection = () => {
    let signalStarted!: () => void;
    let resolveCandidates!: (candidates: Array<{ label: string }>) => void;
    return {
      started: new Promise<void>((resolve) => {
        signalStarted = resolve;
      }),
      candidates: new Promise<Array<{ label: string }>>((resolve) => {
        resolveCandidates = resolve;
      }),
      signalStarted: () => signalStarted(),
      resolve: (candidates: Array<{ label: string }>) => resolveCandidates(candidates),
    };
  };
  const firstRuns = [deferredDetection(), deferredDetection(), deferredDetection()];
  const secondRun = deferredDetection();
  let firstDetectorCalls = 0;
  let secondDetectorCalls = 0;
  const detectorIdentity = { provider: "test-postgres-vision", providerVersion: "claim-v1" };
  const firstApp = await createApp(firstDb, mediaRoot, {
    recoveryPhotoDetector: async () => {
      const run = firstRuns[firstDetectorCalls++];
      assert.ok(run, "Unexpected first-instance detector invocation");
      run.signalStarted();
      return run.candidates;
    },
    recoveryPhotoDetectorIdentity: detectorIdentity,
  });
  const secondApp = await createApp(secondDb, mediaRoot, {
    recoveryPhotoDetector: async () => {
      secondDetectorCalls += 1;
      secondRun.signalStarted();
      return secondRun.candidates;
    },
    recoveryPhotoDetectorIdentity: detectorIdentity,
  });
  const uploads: Array<ReturnType<typeof uploadPhoto>> = [];
  try {
    await seedAccess(firstDb);
    const draft = await createDraft(firstApp, accessA, "recovery-postgres-detector-001");

    const concurrentUpload = uploadPhoto(
      firstApp,
      accessA,
      draft.id,
      "photo-postgres-concurrent-001",
      jpegUploadBytes("postgres concurrent recovery photo"),
    );
    uploads.push(concurrentUpload);
    void concurrentUpload.catch(() => undefined);
    await firstRuns[0]!.started;

    const inProgressRetry = await uploadPhoto(
      secondApp,
      accessA,
      draft.id,
      "photo-postgres-concurrent-001",
      jpegUploadBytes("postgres concurrent recovery photo"),
    );
    assert.equal(inProgressRetry.statusCode, 503, inProgressRetry.body);
    assert.match(inProgressRetry.json<{ message: string }>().message, /already in progress/);
    assert.equal(secondDetectorCalls, 0);

    firstRuns[0]!.resolve([{ label: "Concurrent winner" }]);
    const concurrentCompleted = await concurrentUpload;
    assert.equal(concurrentCompleted.statusCode, 200, concurrentCompleted.body);
    const committedRetry = await uploadPhoto(
      secondApp,
      accessA,
      draft.id,
      "photo-postgres-concurrent-001",
      jpegUploadBytes("postgres concurrent recovery photo"),
    );
    assert.equal(committedRetry.statusCode, 200, committedRetry.body);
    assert.equal(secondDetectorCalls, 0);

    const agedCurrentUpload = uploadPhoto(
      firstApp,
      accessA,
      draft.id,
      "photo-postgres-aged-current-001",
      jpegUploadBytes("postgres aged current recovery photo"),
    );
    uploads.push(agedCurrentUpload);
    void agedCurrentUpload.catch(() => undefined);
    await firstRuns[1]!.started;
    await secondDb.query(
      `UPDATE operation_intents
          SET updated_at=now() - interval '3 minutes'
        WHERE household_id=$1
          AND kind='receipt-recovery-photo-detection'
          AND state='started'`,
      [accessA.householdId],
    );
    firstRuns[1]!.resolve([{ label: "Still-current winner" }]);
    const agedCurrentCompleted = await agedCurrentUpload;
    assert.equal(agedCurrentCompleted.statusCode, 200, agedCurrentCompleted.body);

    const supersededUpload = uploadPhoto(
      firstApp,
      accessA,
      draft.id,
      "photo-postgres-superseded-001",
      jpegUploadBytes("postgres superseded recovery photo"),
    );
    uploads.push(supersededUpload);
    void supersededUpload.catch(() => undefined);
    await firstRuns[2]!.started;
    await secondDb.query(
      `UPDATE operation_intents
          SET updated_at=now() - interval '3 minutes'
        WHERE household_id=$1
          AND kind='receipt-recovery-photo-detection'
          AND state='started'`,
      [accessA.householdId],
    );

    const replacementUpload = uploadPhoto(
      secondApp,
      accessA,
      draft.id,
      "photo-postgres-superseded-001",
      jpegUploadBytes("postgres superseded recovery photo"),
    );
    uploads.push(replacementUpload);
    void replacementUpload.catch(() => undefined);
    await secondRun.started;

    firstRuns[2]!.resolve([{ label: "Superseded candidate" }]);
    const superseded = await supersededUpload;
    assert.equal(superseded.statusCode, 503, superseded.body);
    const candidatesBeforeReplacement = await firstDb.query<{ count: number | string } & Record<string, unknown>>(
      `SELECT count(*)::int AS count
         FROM receipt_recovery_candidates candidate
         JOIN receipt_recovery_photos photo ON photo.id=candidate.recovery_photo_id
        WHERE photo.receipt_draft_id=$1 AND photo.client_photo_id=$2`,
      [draft.id, "photo-postgres-superseded-001"],
    );
    assert.equal(Number(candidatesBeforeReplacement.rows[0]?.count), 0);

    secondRun.resolve([{ label: "Replacement winner" }]);
    const replacementCompleted = await replacementUpload;
    assert.equal(replacementCompleted.statusCode, 200, replacementCompleted.body);
    const recoveryPhotos = await readRecovery(secondApp, accessA, draft.id);
    assert.deepEqual(
      recoveryPhotos.find((photo) => photo.clientPhotoId === "photo-postgres-superseded-001")?.candidates.map((candidate) => candidate.label),
      ["Replacement winner"],
    );

    const operationCounts = await firstDb.query<{
      operations: number | string;
      committed: number | string;
      candidates: number | string;
    } & Record<string, unknown>>(
      `SELECT
         (SELECT count(*)::int FROM operation_intents WHERE household_id=$1 AND kind='receipt-recovery-photo-detection') AS operations,
         (SELECT count(*)::int FROM operation_intents WHERE household_id=$1 AND kind='receipt-recovery-photo-detection' AND state='committed') AS committed,
         (SELECT count(*)::int
            FROM receipt_recovery_candidates candidate
            JOIN receipt_recovery_photos photo ON photo.id=candidate.recovery_photo_id
           WHERE photo.receipt_draft_id=$2) AS candidates`,
      [accessA.householdId, draft.id],
    );
    assert.deepEqual(
      [
        Number(operationCounts.rows[0]?.operations),
        Number(operationCounts.rows[0]?.committed),
        Number(operationCounts.rows[0]?.candidates),
      ],
      [3, 3, 3],
    );
    assert.equal(firstDetectorCalls, 3);
    assert.equal(secondDetectorCalls, 1);
  } finally {
    for (const run of firstRuns) run.resolve([]);
    secondRun.resolve([]);
    await Promise.all(uploads.map((upload) => upload.catch(() => undefined)));
    await firstApp.close();
    await secondApp.close();
    await firstDb.close();
    await secondDb.close();
    await rm(mediaRoot, { recursive: true, force: true });
  }
});
