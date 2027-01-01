import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Database, DatabaseCursor, DatabaseCursorOptions, DatabaseSession } from "../../db/client.js";
import { createLocalReceiptMediaStore, type ReceiptMediaStore } from "../../receipts/receiptMediaStore.js";
import { canonicalJson } from "../../canonicalJson.js";
import { nativeReceiptSubmission, nativeReceiptBytes } from "../../testing/nativeReceiptFixture.js";
import { createTestServer } from "../../testing/testServer.js";
import { importHouseholdTransferBackup } from "../householdBackupImport.js";
import {
  decodeHouseholdTransferBackup,
  decodeHouseholdTransferPendingMediaObjects,
  exportHouseholdTransferBackup,
  streamHouseholdTransferBackup,
  householdTransferPendingMedia,
  householdTransferPendingState,
  householdTransferStocktakeObservations,
} from "../householdTransferBackup.js";
import { householdScopedId } from "../accessContext.js";
import { createHouseholdTransferPendingState } from "../householdTransferPendingState.js";
import { HOUSEHOLD_TRANSFER_MAX_MATERIALIZED_JSON_BYTES, readHouseholdTransferJson, StagedRetainedMediaPayload } from "../householdTransferImportJson.js";
import { createLocalHouseholdTransferStore } from "../householdTransferStore.js";
import { HouseholdTransferArchiveTooLargeError, type HouseholdTransferImportReader } from "../householdTransferStoreShared.js";

const householdId = "household:transfer";
const memberId = "member:transfer";
const sourceId = "source:transfer";
const legacyHouseholdId = "household:legacy";
const legacyMemberId = "member:legacy";

function withoutReviewTables(archive: unknown) {
  const copy = JSON.parse(JSON.stringify(archive));
  for (const section of [copy.tables, copy.recordCounts]) {
    delete section.stocktake_found_items;
    delete section.stocktake_photo_proposals;
  }
  return copy;
}

function emptyPendingState(targetMemberId = memberId) {
  return createHouseholdTransferPendingState(targetMemberId, []);
}

function sha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function pendingPayloadDigest(payloadJson: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < payloadJson.length; index += 1) {
    hash ^= payloadJson.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `fnv1a32:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

async function seedRetainedSource(db: Database, mediaStore: ReceiptMediaStore, bytes: Buffer) {
  const digest = sha256(bytes);
  const persisted = await mediaStore.persist(bytes, digest);
  await db.query("INSERT INTO households(id, display_name) VALUES($1,'Transfer household')", [householdId]);
  await db.query("INSERT INTO members(id, display_name) VALUES($1,'Transfer member')", [memberId]);
  await db.query("INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2)", [householdId, memberId]);
  await db.query(
    `INSERT INTO receipt_sources(
       id, household_id, kind, original_name, sha256, retention_state,
       media_storage_key, media_content_type, media_size_bytes, created_at
     ) VALUES($1,$2,'image','receipt.jpg',$3,'active',$4,'image/jpeg',$5,'2026-11-26T01:00:00Z')`,
    [sourceId, householdId, digest, persisted.storageKey, persisted.sizeBytes],
  );
  return { digest, persisted };
}

test("full transfer backup restores retained receipt bytes into a separate installation and replays idempotently", async (context) => {
  const source = await createTestServer();
  const target = await createTestServer();
  const sourceMediaRoot = await mkdtemp(join(tmpdir(), "groceries-transfer-source-"));
  const targetMediaRoot = await mkdtemp(join(tmpdir(), "groceries-transfer-target-"));
  context.after(async () => {
    await Promise.all([source.app.close(), target.app.close()]);
    await Promise.all([
      rm(sourceMediaRoot, { recursive: true, force: true }),
      rm(targetMediaRoot, { recursive: true, force: true }),
    ]);
  });

  const sourceMediaStore = createLocalReceiptMediaStore(sourceMediaRoot);
  const targetMediaStore = createLocalReceiptMediaStore(targetMediaRoot);
  const receiptBytes = Buffer.alloc(384 * 1024 + 1, 0xab);
  const { digest, persisted } = await seedRetainedSource(source.db, sourceMediaStore, receiptBytes);
  const observationBytes = Buffer.alloc(384 * 1024 + 2, 0xcd);
  const observationDigest = sha256(observationBytes);
  const observationPersisted = await sourceMediaStore.persist(observationBytes, observationDigest);
  await source.db.query(
    `INSERT INTO receipt_sources(id, household_id, kind, original_name, sha256, retention_state, created_at)
     VALUES
       ('source:fixture-transfer',$1,'fixture','fixture-transfer.json','fixture:transfer','active','2026-11-26T01:30:00Z'),
       ('source:fixture-reference-transfer',$1,'fixture-reference','fixture-reference-transfer.json','fixture-reference:transfer','active','2026-11-26T01:31:00Z')`,
    [householdId],
  );
  await source.db.query(
    `INSERT INTO receipt_drafts(
       id, household_id, source_id, store_name, purchased_at, currency, printed_total_minor,
       parser_provider, parser_version, status
     ) VALUES('draft:fixture-transfer',$1,'source:fixture-transfer','Käse 🧀','2026-11-26T01:30:00Z','EUR',111,'test','1','needs_review')`,
    [householdId],
  );
  await source.db.query(
    `INSERT INTO receipt_line_candidates(
       id, draft_id, sequence, raw_text, role, paid_minor, currency,
       acquisition_quantity, acquisition_unit, product_id
     ) VALUES('candidate:fixture-transfer','draft:fixture-transfer',0,'Fixture pending','stock',111,'EUR',1,'piece','fixture:pending')`,
  );
  await source.db.query(
    `INSERT INTO stocktake_sessions(
       id, household_id, client_session_id, location_scope, state, created_by_member_id, created_at, updated_at
     ) VALUES(
       'stocktake:transfer',$1,'client-stocktake:transfer','pantry','open',$2,
       '2026-11-26T01:40:00Z','2026-11-26T01:41:00Z'
     )`,
    [householdId, memberId],
  );
  await source.db.query(
    `INSERT INTO stocktake_observations(
       id, household_id, session_id, client_observation_id, view_type, media_storage_key,
       original_name, content_type, size_bytes, sha256, captured_at, created_by_member_id, created_at
     ) VALUES(
       'stocktake-observation:transfer',$1,'stocktake:transfer','client-observation:transfer','overview',$2,
       'pantry-overview.png','image/png',$3,$4,'2026-11-26T01:39:00Z',$5,'2026-11-26T01:42:00Z'
     )`,
    [householdId, observationPersisted.storageKey, observationPersisted.sizeBytes, observationDigest, memberId],
  );

  const pendingBytes = Buffer.alloc(64 * 1024 + 5, 0x7f);
  const pendingPayloadJson = JSON.stringify({
    originalName: "pending-receipt.jpg",
    sessionId: "pending-session:transfer",
    uri: "file:///source-installation/receipt-sources/pending-receipt.jpg",
  });
  const pendingOperation = {
    operationId: "pending-receipt:transfer",
    kind: "receipt_draft_create",
    payloadJson: pendingPayloadJson,
    payloadHash: pendingPayloadDigest(pendingPayloadJson),
    eventAt: "2026-11-26T01:50:00.000Z",
    state: "pending" as const,
    attempts: 1,
    lastError: "offline",
    createdAt: "2026-11-26T01:50:00.000Z",
  };
  const retryPayloadJson = JSON.stringify({ action: "queued_changes" });
  const retryOperation = {
    operationId: "receipt-retry:transfer",
    kind: "receipt_retry_action",
    payloadJson: retryPayloadJson,
    payloadHash: pendingPayloadDigest(retryPayloadJson),
    eventAt: "2026-11-26T01:51:00.000Z",
    state: "pending" as const,
    attempts: 0,
    lastError: null,
    createdAt: "2026-11-26T01:51:00.000Z",
  };
  const controlPressPayloadJson = JSON.stringify({ action: "save_reviewed_amount", draftId: "draft-transfer" });
  const controlPressOperation = {
    operationId: "receipt-review-control:transfer",
    kind: "receipt_review_control_press",
    payloadJson: controlPressPayloadJson,
    payloadHash: pendingPayloadDigest(controlPressPayloadJson),
    eventAt: "2026-11-26T01:52:00.000Z",
    state: "pending" as const,
    attempts: 0,
    lastError: null,
    createdAt: "2026-11-26T01:52:00.000Z",
  };
  const pendingState = createHouseholdTransferPendingState(memberId, [
    pendingOperation,
    retryOperation,
    controlPressOperation,
  ]);
  const pendingMedia = [{
    operationId: pendingOperation.operationId,
    kind: "receipt_draft_create" as const,
    sha256: sha256(pendingBytes),
    sizeBytes: pendingBytes.length,
    bytesBase64: pendingBytes.toString("base64"),
  }];
  const exported = await exportHouseholdTransferBackup(
    source.db,
    sourceMediaStore,
    householdId,
    pendingState,
    new Date("2026-11-26T02:00:00Z"),
    pendingMedia,
  );
  const chunkedMediaStore: ReceiptMediaStore = {
    persist: sourceMediaStore.persist,
    async read() {
      throw new Error("streamed transfer must not use buffered media reads");
    },
    async *readStream(storageKey, expectedSha256, expectedSizeBytes) {
      const chunkSizes = [1, 2, 4, 5, 3];
      let chunkIndex = 0;
      let sizeBytes = 0;
      for await (const bytes of sourceMediaStore.readStream(storageKey, expectedSha256, expectedSizeBytes)) {
        let offset = 0;
        while (offset < bytes.length) {
          const length = Math.min(chunkSizes[chunkIndex % chunkSizes.length]!, bytes.length - offset);
          yield bytes.subarray(offset, offset + length);
          offset += length;
          sizeBytes += length;
          chunkIndex += 1;
        }
      }
      assert.equal(sizeBytes, expectedSizeBytes);
    },
  };
  const streamedParts: Buffer[] = [];
  for await (const part of streamHouseholdTransferBackup(
    source.db, chunkedMediaStore, householdId, pendingState,
    new Date("2026-11-26T02:00:00Z"), pendingMedia,
  )) streamedParts.push(part);
  const streamed = Buffer.concat(streamedParts);
  assert.deepEqual(streamed, Buffer.from(JSON.stringify(exported), "utf8"));
  assert.deepEqual(decodeHouseholdTransferBackup(JSON.parse(streamed.toString("utf8")), householdId), exported);

  const pendingArchiveBytes = Buffer.from(JSON.stringify({
    pendingMedia: {
      objects: [{
        operationId: pendingOperation.operationId,
        kind: "receipt_draft_create",
        sha256: sha256(pendingBytes),
        sizeBytes: pendingBytes.length,
        bytesBase64: pendingBytes.toString("base64"),
      }],
    },
  }));
  const pendingArchive: HouseholdTransferImportReader = {
    sizeBytes: pendingArchiveBytes.length,
    chunks: (async function* () { yield pendingArchiveBytes; })(),
    async *readRange(start, end) {
      for (let offset = start; offset < end;) {
        const next = Math.min(offset + 997, end);
        yield pendingArchiveBytes.subarray(offset, next);
        offset = next;
      }
    },
  };
  const stagedPendingBackup = await readHouseholdTransferJson(pendingArchive) as {
    pendingMedia: { objects: unknown[] };
  };
  const stagedStreamParts: Buffer[] = [];
  for await (const part of streamHouseholdTransferBackup(
    source.db, chunkedMediaStore, householdId, pendingState,
    new Date("2026-11-26T02:00:00Z"), stagedPendingBackup.pendingMedia.objects, pendingArchive,
  )) stagedStreamParts.push(part);
  assert.deepEqual(Buffer.concat(stagedStreamParts), Buffer.from(JSON.stringify(exported), "utf8"));

  assert.equal(exported.formatVersion, 7);
  assert.deepEqual(exported.pendingState, pendingState);
  assert.deepEqual(exported.pendingMedia.objects, pendingMedia);
  assert.equal(exported.media.content, "embedded_base64");
  assert.equal(exported.media.objects.length, 2);
  assert.equal(
    exported.media.objects.find((object) => object.storageKey === persisted.storageKey)?.bytesBase64,
    receiptBytes.toString("base64"),
  );
  assert.equal(
    exported.media.objects.find((object) => object.storageKey === observationPersisted.storageKey)?.bytesBase64,
    observationBytes.toString("base64"),
  );
  assert.equal(exported.tables.receipt_sources.length, 3);
  assert.equal(exported.tables.stocktake_observations.length, 1);
  assert.equal(exported.recordCounts.stocktake_observations, 1);

  const legacyV5 = withoutReviewTables(exported);
  const decodedV5 = decodeHouseholdTransferBackup({ ...legacyV5, formatVersion: 5 }, householdId);
  assert.deepEqual(householdTransferPendingMedia(decodedV5), exported.pendingMedia.objects);
  assert.deepEqual(householdTransferPendingState(decodedV5), exported.pendingState);
  assert.equal(householdTransferStocktakeObservations(decodedV5).length, 1);

  const legacyV3WithObservation = withoutReviewTables(exported) as {
    formatVersion: number;
    pendingState?: unknown;
    pendingMedia?: unknown;
  };
  legacyV3WithObservation.formatVersion = 3;
  delete legacyV3WithObservation.pendingState;
  delete legacyV3WithObservation.pendingMedia;
  const decodedLegacyV3WithObservation = decodeHouseholdTransferBackup(legacyV3WithObservation, householdId);
  assert.equal(householdTransferStocktakeObservations(decodedLegacyV3WithObservation).length, 1);

  const legacyV4 = withoutReviewTables(exported) as {
    formatVersion: number;
    pendingState: unknown;
    pendingMedia?: unknown;
  };
  legacyV4.formatVersion = 4;
  delete legacyV4.pendingMedia;
  assert.throws(
    () => decodeHouseholdTransferBackup(legacyV4, householdId),
    /format 4 cannot restore media-backed pending operations/,
  );
  legacyV4.pendingState = emptyPendingState();
  const decodedLegacyV4 = decodeHouseholdTransferBackup(legacyV4, householdId);
  assert.deepEqual(householdTransferPendingState(decodedLegacyV4), emptyPendingState());
  assert.deepEqual(householdTransferPendingMedia(decodedLegacyV4), []);

  const missingObservationMedia = JSON.parse(JSON.stringify(exported)) as {
    media: { objects: Array<{ storageKey: string }> };
  };
  missingObservationMedia.media.objects = missingObservationMedia.media.objects.filter(
    (object) => object.storageKey !== observationPersisted.storageKey,
  );
  assert.throws(
    () => decodeHouseholdTransferBackup(missingObservationMedia, householdId),
    /media objects do not cover every retained household media reference/,
  );

  const decoded = decodeHouseholdTransferBackup(JSON.parse(JSON.stringify(exported)), householdId);
  assert.deepEqual(householdTransferPendingMedia(decoded, memberId), pendingMedia);
  let persistedCount = 0;
  const observedStore: ReceiptMediaStore = {
    async persist(buffer, sha256) {
      const persisted = await targetMediaStore.persist(buffer, sha256);
      persistedCount += 1;
      return persisted;
    },
    read: targetMediaStore.read,
    readStream: targetMediaStore.readStream,
  };
  let transactionCount = 0;
  const observedDb: Database = {
    kind: target.db.kind,
    query: target.db.query.bind(target.db),
    exec: target.db.exec.bind(target.db),
    close: target.db.close.bind(target.db),
    async transaction(work) {
      assert.equal(persistedCount, decoded.media.objects.length);
      transactionCount += 1;
      return target.db.transaction(work);
    },
  };
  const invalidMedia = structuredClone(decoded);
  const sortedMedia = [...invalidMedia.media.objects].sort((a, b) => a.storageKey.localeCompare(b.storageKey));
  assert.equal(sortedMedia.length, 2);
  sortedMedia[1]!.bytesBase64 = Buffer.from("corrupted later media").toString("base64");
  await assert.rejects(importHouseholdTransferBackup(observedDb, observedStore, invalidMedia), /does not match embedded bytes/);
  assert.equal(persistedCount, 0);
  assert.equal(transactionCount, 0);
  const invalidStorageKey = structuredClone(decoded);
  const sourceRow = invalidStorageKey.tables.receipt_sources.find((row) => row.id === sourceId)!;
  sourceRow.media_storage_key = "not-a-canonical-key";
  await assert.rejects(importHouseholdTransferBackup(observedDb, observedStore, invalidStorageKey), /media_storage_key does not match its SHA-256 digest/);
  assert.equal(persistedCount, 0);
  assert.equal(transactionCount, 0);
  const imported = await importHouseholdTransferBackup(observedDb, observedStore, decoded);
  assert.equal(transactionCount, 1);
  assert.equal(imported.insertedRecords > 0, true);

  const restoredSource = await target.db.query<{
    media_storage_key: string;
    media_size_bytes: number | string;
    sha256: string;
  }>("SELECT media_storage_key,media_size_bytes,sha256 FROM receipt_sources WHERE id=$1", [sourceId]);
  assert.deepEqual(restoredSource.rows[0], {
    media_storage_key: persisted.storageKey,
    media_size_bytes: receiptBytes.length,
    sha256: digest,
  });
  assert.deepEqual(await targetMediaStore.read(persisted.storageKey, digest), receiptBytes);
  const restoredObservation = await target.db.query<{
    household_id: string;
    session_id: string;
    client_observation_id: string;
    view_type: string;
    media_storage_key: string;
    original_name: string;
    content_type: string;
    size_bytes: number | string;
    sha256: string;
    created_by_member_id: string;
  }>(
    `SELECT household_id,session_id,client_observation_id,view_type,media_storage_key,
            original_name,content_type,size_bytes,sha256,created_by_member_id
       FROM stocktake_observations
      WHERE id='stocktake-observation:transfer'`,
  );
  assert.deepEqual(restoredObservation.rows[0], {
    household_id: householdId,
    session_id: "stocktake:transfer",
    client_observation_id: "client-observation:transfer",
    view_type: "overview",
    media_storage_key: observationPersisted.storageKey,
    original_name: "pantry-overview.png",
    content_type: "image/png",
    size_bytes: observationBytes.length,
    sha256: observationDigest,
    created_by_member_id: memberId,
  });
  assert.deepEqual(
    await targetMediaStore.read(observationPersisted.storageKey, observationDigest),
    observationBytes,
  );
  const restoredStocktake = await target.db.query<{ state: string; location_scope: string | null }>(
    "SELECT state,location_scope FROM stocktake_sessions WHERE id='stocktake:transfer'",
  );
  assert.deepEqual(restoredStocktake.rows[0], { state: "open", location_scope: "pantry" });
  const restoredDescriptors = await target.db.query<{ id: string; kind: string; media_storage_key: string | null }>(
    `SELECT id,kind,media_storage_key FROM receipt_sources
     WHERE id IN ('source:fixture-transfer','source:fixture-reference-transfer') ORDER BY id`,
  );
  assert.deepEqual(restoredDescriptors.rows, [
    { id: "source:fixture-reference-transfer", kind: "fixture-reference", media_storage_key: null },
    { id: "source:fixture-transfer", kind: "fixture", media_storage_key: null },
  ]);
  const restoredCandidate = await target.db.query<{ product_id: string | null }>(
    "SELECT product_id FROM receipt_line_candidates WHERE id='candidate:fixture-transfer'",
  );
  assert.equal(restoredCandidate.rows[0]?.product_id, "fixture:pending");
  const provisionalProduct = await target.db.query<{ id: string }>("SELECT id FROM products WHERE id='fixture:pending'");
  assert.equal(provisionalProduct.rows.length, 0);

  const replay = await importHouseholdTransferBackup(target.db, targetMediaStore, decoded);
  assert.equal(replay.insertedRecords, 0);
  assert.equal(replay.existingByTable.stocktake_observations, 1);
  assert.equal(replay.existingRecords, Object.values(decoded.recordCounts).reduce((total, count) => total + count, 0));
});

test("oversized media is rejected before emitting any archive bytes or reading originals", async context => {
  const source = await createTestServer();
  context.after(() => source.app.close());
  // Only metadata is needed. The 16 distinct originals fit as raw bytes but exceed
  // the archive limit after encoding. A reference shared by two tables counts once.
  await source.db.query(
    `INSERT INTO receipt_sources(id, household_id, kind, original_name, sha256, retention_state,
       media_storage_key, media_content_type, media_size_bytes, created_at)
     SELECT 'large-' || n, $1, 'image', 'photo.jpg', digest, 'active', 'sha256/00/' || digest, 'image/jpeg', 6363318, now()
       FROM (SELECT n, lpad(n::text,64,'0') AS digest FROM generate_series(1,16) n) images`,
    [legacyHouseholdId],
  );
  let reads = 0;
  const store: ReceiptMediaStore = {
    ...createLocalReceiptMediaStore(tmpdir()),
    async *readStream() { reads++; throw new Error("unexpected original read"); },
  };
  const stream = () => streamHouseholdTransferBackup(
    source.db, store, legacyHouseholdId, emptyPendingState(legacyMemberId),
  );
  await assert.rejects(stream().next(), (error: unknown) =>
    error instanceof HouseholdTransferArchiveTooLargeError && /128 MiB/.test(error.message));
  assert.equal(reads, 0);

  await source.db.exec(`DELETE FROM receipt_sources WHERE id='large-16';
    INSERT INTO stocktake_sessions(id,household_id,client_session_id,location_scope,state,created_by_member_id)
    VALUES('session','household:legacy','client-session','pantry','open','member:legacy');
    INSERT INTO stocktake_observations(id,household_id,session_id,client_observation_id,view_type,media_storage_key,
      original_name,content_type,size_bytes,sha256,captured_at,created_by_member_id)
    SELECT 'photo',household_id,'session','client-observation','overview',media_storage_key,
      original_name,media_content_type,media_size_bytes,sha256,now(),'member:legacy' FROM receipt_sources WHERE id='large-1'`);
  const withinLimit = stream();
  try {
    assert.equal((await withinLimit.next()).done, false);
  } finally {
    await withinLimit.return(undefined);
  }

  // Pending bytes are stored separately even when their digest matches an original.
  const payloadJson = JSON.stringify({
    originalName: "pending.jpg", sessionId: "pending-session:transfer", uri: "file:///receipt-sources/pending.jpg",
  });
  const operationId = "pending-receipt:transfer";
  const kind = "receipt_draft_create";
  const time = "2026-11-26T01:50:00.000Z";
  const pending = createHouseholdTransferPendingState(legacyMemberId, [{
    operationId, kind, payloadJson, payloadHash: pendingPayloadDigest(payloadJson),
    eventAt: time, state: "pending", attempts: 0, lastError: null, createdAt: time,
  }]);
  const digest = "1".padStart(64, "0");
  const sizeBytes = 6_363_318;
  const bytesBase64 = new StagedRetainedMediaPayload(0, Math.ceil(sizeBytes / 3) * 4, sizeBytes, digest);
  const withPending = streamHouseholdTransferBackup(source.db, store, legacyHouseholdId, pending, undefined,
    [{ operationId, kind, sha256: digest, sizeBytes, bytesBase64 }]);
  await assert.rejects(withPending.next(), HouseholdTransferArchiveTooLargeError);
  assert.equal(reads, 0);
});

test("streamed export rejects metadata exceeding the import budget before publishing", async (context) => {
  const source = await createTestServer();
  const root = await mkdtemp(join(tmpdir(), "groceries-transfer-metadata-limit-"));
  context.after(async () => {
    await source.app.close();
    await rm(root, { recursive: true, force: true });
  });
  const mediaStore = createLocalReceiptMediaStore(join(root, "media"));
  const transferRoot = join(root, "transfer");
  const store = createLocalHouseholdTransferStore(transferRoot);
  await seedRetainedSource(source.db, mediaStore, Buffer.from("receipt"));
  await source.db.query("UPDATE households SET display_name=$1 WHERE id=$2", [
    "x".repeat(HOUSEHOLD_TRANSFER_MAX_MATERIALIZED_JSON_BYTES / 2 + 1), householdId,
  ]);

  await assert.rejects(store.createExport(householdId, streamHouseholdTransferBackup(
    source.db, mediaStore, householdId, emptyPendingState(),
  )), (error: unknown) => error instanceof HouseholdTransferArchiveTooLargeError
    && /materialized JSON data exceeds/.test(error.message));
  assert.deepEqual(await readdir(transferRoot), []);
  const cursors = await source.db.query<{ count: number }>(
    "SELECT COUNT(*)::integer AS count FROM pg_cursors WHERE name LIKE 'grocehouse_cursor_%'",
  );
  assert.equal(cursors.rows[0]?.count, 0);
});

test("streamed export rejects excessive JSON nodes and nesting before publishing", async (context) => {
  const source = await createTestServer();
  const root = await mkdtemp(join(tmpdir(), "groceries-transfer-json-limits-"));
  context.after(async () => {
    await source.app.close();
    await rm(root, { recursive: true, force: true });
  });
  const mediaStore = createLocalReceiptMediaStore(join(root, "media"));
  const transferRoot = join(root, "transfer");
  const store = createLocalHouseholdTransferStore(transferRoot);
  await seedRetainedSource(source.db, mediaStore, Buffer.from("receipt"));

  const excessiveNodes = {
    ...emptyPendingState(),
    operations: Array.from({ length: 40_000 }, (_, index) => ({
      operationId: `node-budget-${index}`,
      kind: "unrelated",
    })),
  } as unknown as ReturnType<typeof emptyPendingState>;
  let deeplyNested: unknown = null;
  for (let depth = 0; depth < 127; depth += 1) deeplyNested = [deeplyNested];
  const excessiveDepth = {
    ...emptyPendingState(),
    extra: deeplyNested,
  } as unknown as ReturnType<typeof emptyPendingState>;

  for (const [pendingState, expectedMessage] of [
    [excessiveNodes, /JSON value and key count exceeds/],
    [excessiveDepth, /JSON nesting exceeds the supported depth/],
  ] as const) {
    await assert.rejects(store.createExport(householdId, streamHouseholdTransferBackup(
      source.db, mediaStore, householdId, pendingState,
    )), (error: unknown) => error instanceof HouseholdTransferArchiveTooLargeError
      && expectedMessage.test(error.message));
    assert.deepEqual(await readdir(transferRoot), []);
    const cursors = await source.db.query<{ count: number }>(
      "SELECT COUNT(*)::integer AS count FROM pg_cursors WHERE name LIKE 'grocehouse_cursor_%'",
    );
    assert.equal(cursors.rows[0]?.count, 0);
  }
});

test("local export removes a session when cancelled immediately after publication", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "groceries-transfer-publish-abort-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const controller = new AbortController();
  const reason = new Error("export disconnected during publication");
  const originalCheck = controller.signal.throwIfAborted.bind(controller.signal);
  let observedPublication = false;
  Object.defineProperty(controller.signal, "throwIfAborted", {
    value() {
      if (readdirSync(root).some((entry) => !entry.startsWith("."))) {
        observedPublication = true;
        controller.abort(reason);
      }
      originalCheck();
    },
  });
  const store = createLocalHouseholdTransferStore(root);
  await assert.rejects(store.createExport(householdId, Buffer.from("archive"), controller.signal),
    (error: unknown) => error === reason);
  assert.equal(observedPublication, true);
  assert.deepEqual(await readdir(root), []);
});

test("streamed transfer releases the database snapshot on cancellation and producer failure", async (context) => {
  const source = await createTestServer();
  const root = await mkdtemp(join(tmpdir(), "groceries-transfer-cancel-"));
  context.after(async () => {
    await source.app.close();
    await rm(root, { recursive: true, force: true });
  });
  const localStore = createLocalReceiptMediaStore(root);
  const bytes = Buffer.alloc(96 * 1024, 0xab);
  await seedRetainedSource(source.db, localStore, bytes);
  let mediaActive = false;
  let mediaClosed = 0;
  let failMedia = false;
  const mediaStore: ReceiptMediaStore = {
    ...localStore,
    async *readStream() {
      mediaActive = true;
      try {
        yield bytes.subarray(0, 48 * 1024);
        if (failMedia) throw new Error("injected media read failure");
        yield bytes.subarray(48 * 1024);
      } finally {
        mediaActive = false;
        mediaClosed += 1;
      }
    },
  };
  const stream = () => streamHouseholdTransferBackup(source.db, mediaStore, householdId, emptyPendingState());
  async function assertDatabaseReleased() {
    const result = await source.db.query<{ count: number }>(
      "SELECT COUNT(*)::integer AS count FROM pg_cursors WHERE name LIKE 'grocehouse_cursor_%'",
    );
    assert.equal(result.rows[0]?.count, 0);
  }

  const beforeMedia = stream();
  assert.equal((await beforeMedia.next()).done, false);
  await beforeMedia.return(undefined);
  await beforeMedia.return(undefined);
  assert.equal(mediaClosed, 0);
  await assertDatabaseReleased();

  const duringMedia = stream();
  while (!mediaActive) assert.equal((await duringMedia.next()).done, false);
  await duringMedia.return(undefined);
  assert.equal(mediaActive, false);
  assert.equal(mediaClosed, 1);
  await assertDatabaseReleased();

  failMedia = true;
  await assert.rejects(async () => {
    for await (const _part of stream()) { /* drain the stream */ }
  }, /injected media read failure/);
  assert.equal(mediaActive, false);
  assert.equal(mediaClosed, 2);
  await assertDatabaseReleased();
});

test("aborting an active media read closes its reader after releasing the manifest transaction", async (context) => {
  const source = await createTestServer();
  const root = await mkdtemp(join(tmpdir(), "groceries-transfer-signal-cancel-"));
  context.after(async () => {
    await source.app.close();
    await rm(root, { recursive: true, force: true });
  });
  const localStore = createLocalReceiptMediaStore(root);
  const bytes = Buffer.alloc(96 * 1024, 0xab);
  await seedRetainedSource(source.db, localStore, bytes);
  const controller = new AbortController();
  const reason = new Error("client disconnected while reading media");
  let activeTransactions = 0;
  const trackingDb: Database = {
    kind: source.db.kind,
    query: source.db.query.bind(source.db),
    exec: source.db.exec.bind(source.db),
    async transaction<T>(work: (session: DatabaseSession) => Promise<T>): Promise<T> {
      activeTransactions += 1;
      try {
        return await source.db.transaction(work);
      } finally {
        activeTransactions -= 1;
      }
    },
    close: source.db.close.bind(source.db),
  };
  let reading!: () => void;
  const readStarted = new Promise<void>((resolve) => { reading = resolve; });
  let readerClosed = false;
  const mediaStore: ReceiptMediaStore = {
    ...localStore,
    async *readStream(_key, _hash, _size, signal) {
      assert.equal(signal, controller.signal);
      assert.equal(activeTransactions, 0, "media storage reads must not hold a database transaction");
      try {
        yield bytes.subarray(0, 48 * 1024);
        reading();
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(signal?.reason);
          signal?.addEventListener("abort", onAbort, { once: true });
          if (signal?.aborted) onAbort();
        });
      } finally {
        readerClosed = true;
      }
    },
  };
  const archive = streamHouseholdTransferBackup(
    trackingDb, mediaStore, householdId, emptyPendingState(), undefined, [], undefined, controller.signal,
  );
  const consuming = (async () => {
    for await (const _chunk of archive) { /* consume until cancellation */ }
  })();
  await readStarted;
  controller.abort(reason);
  await assert.rejects(consuming, (error: unknown) => error === reason);
  assert.equal(readerClosed, true);
  const cursors = await source.db.query<{ count: number }>(
    "SELECT COUNT(*)::integer AS count FROM pg_cursors WHERE name LIKE 'grocehouse_cursor_%'",
  );
  assert.equal(cursors.rows[0]?.count, 0);
});

test("streamed transfer detects retained media manifest changes after reading media outside a transaction", async (context) => {
  const source = await createTestServer();
  const root = await mkdtemp(join(tmpdir(), "groceries-transfer-manifest-change-"));
  context.after(async () => {
    await source.app.close();
    await rm(root, { recursive: true, force: true });
  });

  const localStore = createLocalReceiptMediaStore(root);
  await seedRetainedSource(source.db, localStore, Buffer.from("media manifest consistency fixture"));
  let activeTransactions = 0;
  let mediaReadCompleted = false;
  const trackingDb: Database = {
    kind: source.db.kind,
    query: source.db.query.bind(source.db),
    exec: source.db.exec.bind(source.db),
    async transaction<T>(work: (session: DatabaseSession) => Promise<T>): Promise<T> {
      activeTransactions += 1;
      try {
        return await source.db.transaction(work);
      } finally {
        activeTransactions -= 1;
      }
    },
    close: source.db.close.bind(source.db),
  };
  const changingMediaStore: ReceiptMediaStore = {
    ...localStore,
    async *readStream(storageKey, digest, sizeBytes, signal) {
      assert.equal(activeTransactions, 0);
      yield* localStore.readStream(storageKey, digest, sizeBytes, signal);
      await source.db.query(
        "UPDATE receipt_sources SET media_size_bytes=media_size_bytes+1 WHERE id=$1 AND household_id=$2",
        [sourceId, householdId],
      );
      mediaReadCompleted = true;
    },
  };

  await assert.rejects(async () => {
    for await (const _chunk of streamHouseholdTransferBackup(
      trackingDb, changingMediaStore, householdId, emptyPendingState(),
    )) {
      // Drain the export until the second snapshot detects the changed manifest.
    }
  }, /retained media references changed during export/);
  assert.equal(mediaReadCompleted, true);
  assert.equal(activeTransactions, 0);
});

test("table streaming applies backpressure and releases its snapshot when the consumer stops early", async (context) => {
  const source = await createTestServer();
  const root = await mkdtemp(join(tmpdir(), "groceries-transfer-table-backpressure-"));
  context.after(async () => {
    await source.app.close();
    await rm(root, { recursive: true, force: true });
  });

  const localStore = createLocalReceiptMediaStore(root);
  await seedRetainedSource(source.db, localStore, Buffer.from("table backpressure fixture"));
  const largeDisplayName = "x".repeat(512 * 1024);
  let transactionCount = 0;
  let activeTransactions = 0;
  let householdCursorNextCalls = 0;
  const trackingDb: Database = {
    kind: source.db.kind,
    query: source.db.query.bind(source.db),
    exec: source.db.exec.bind(source.db),
    async transaction<T>(work: (session: DatabaseSession) => Promise<T>): Promise<T> {
      const transactionIndex = ++transactionCount;
      activeTransactions += 1;
      try {
        return await source.db.transaction(async (session) => {
          const instrumentedSession: DatabaseSession = {
            kind: session.kind,
            query: session.query.bind(session),
            exec: session.exec.bind(session),
            commit: session.commit?.bind(session),
            async openCursor<Row extends Record<string, unknown>>(
              sql: string,
              params: unknown[] = [],
              options: DatabaseCursorOptions = {},
            ): Promise<DatabaseCursor<Row>> {
              if (!session.openCursor) throw new Error("Database session does not support streaming cursors");
              const cursor = await session.openCursor<Row>(sql, params, options);
              if (transactionIndex <= 1 || !sql.includes("FROM households")) return cursor;
              const iterator = cursor[Symbol.asyncIterator]();
              return {
                close: () => cursor.close(),
                async *[Symbol.asyncIterator]() {
                  while (true) {
                    householdCursorNextCalls += 1;
                    const next = await iterator.next();
                    if (next.done) return;
                    const row = next.value as Row & { data: Record<string, unknown> };
                    yield {
                      ...row,
                      data: { ...row.data, display_name: largeDisplayName },
                    } as Row;
                  }
                },
              };
            },
          };
          return work(instrumentedSession);
        });
      } finally {
        activeTransactions -= 1;
      }
    },
    close: source.db.close.bind(source.db),
  };

  const iterator = streamHouseholdTransferBackup(
    trackingDb, localStore, householdId, emptyPendingState(),
  )[Symbol.asyncIterator]();
  while (householdCursorNextCalls === 0) {
    const next = await iterator.next();
    assert.equal(next.done, false);
  }
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(householdCursorNextCalls, 1, "the producer must pause before advancing the cursor while output is unread");
  assert.equal(activeTransactions, 1, "the relational snapshot remains active while its cursor is being streamed");

  await iterator.return?.(undefined);
  assert.equal(activeTransactions, 0);
  const openCursors = await source.db.query<{ count: number }>(
    "SELECT COUNT(*)::integer AS count FROM pg_cursors WHERE name LIKE 'grocehouse_cursor_%'",
  );
  assert.equal(openCursors.rows[0]?.count, 0);
});

test("streamed transfer honors cancellation after the relational producer completes", async (context) => {
  const source = await createTestServer();
  const root = await mkdtemp(join(tmpdir(), "groceries-transfer-completed-abort-"));
  context.after(async () => {
    await source.app.close();
    await rm(root, { recursive: true, force: true });
  });

  const localStore = createLocalReceiptMediaStore(root);
  await seedRetainedSource(source.db, localStore, Buffer.from("completed producer cancellation fixture"));
  const controller = new AbortController();
  const reason = new Error("client disconnected after table production");
  let transactionCount = 0;
  let finishRelationalTransaction!: () => void;
  const relationalTransactionFinished = new Promise<void>((resolve) => {
    finishRelationalTransaction = resolve;
  });
  const trackingDb: Database = {
    kind: source.db.kind,
    query: source.db.query.bind(source.db),
    exec: source.db.exec.bind(source.db),
    async transaction<T>(work: (session: DatabaseSession) => Promise<T>): Promise<T> {
      const transactionIndex = ++transactionCount;
      try {
        return await source.db.transaction(work);
      } finally {
        if (transactionIndex === 2) finishRelationalTransaction();
      }
    },
    close: source.db.close.bind(source.db),
  };

  const iterator = streamHouseholdTransferBackup(
    trackingDb,
    localStore,
    householdId,
    emptyPendingState(),
    undefined,
    [],
    undefined,
    controller.signal,
  )[Symbol.asyncIterator]();

  try {
    let next = await iterator.next();
    while (transactionCount < 2) {
      assert.equal(next.done, false);
      next = await iterator.next();
    }
    assert.equal(next.done, false);
    const producerFinished = await Promise.race([
      relationalTransactionFinished.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5_000)),
    ]);
    assert.equal(producerFinished, true, "the small fixture should finish within the bounded output buffer");
    await new Promise<void>((resolve) => setImmediate(resolve));

    controller.abort(reason);
    await assert.rejects(iterator.next(), (error: unknown) => error === reason);
  } finally {
    if (!controller.signal.aborted) controller.abort(reason);
    await iterator.return?.(undefined).catch(() => undefined);
  }
});

test("streamed transfer releases partially opened cursors when snapshot initialization fails", async (context) => {
  const source = await createTestServer();
  const root = await mkdtemp(join(tmpdir(), "groceries-transfer-snapshot-failure-"));
  context.after(async () => {
    await source.app.close();
    await rm(root, { recursive: true, force: true });
  });

  const localStore = createLocalReceiptMediaStore(root);
  await seedRetainedSource(source.db, localStore, Buffer.from("snapshot initialization fixture"));

  let transactionCount = 0;
  let stocktakeCursorOpenAttempted = false;
  let openedCursorCount = 0;
  let cursorCloseAttempts = 0;
  let relationalCursorCloseAttempts = 0;
  const cleanupError = new Error("injected snapshot cursor close failure");
  const failingDb: Database = {
    kind: source.db.kind,
    query: source.db.query.bind(source.db),
    exec: source.db.exec.bind(source.db),
    async transaction<T>(work: (session: DatabaseSession) => Promise<T>): Promise<T> {
      const transactionIndex = ++transactionCount;
      return source.db.transaction(async (session) => {
        const instrumentedSession: DatabaseSession = {
          kind: session.kind,
          query: session.query.bind(session),
          exec: session.exec.bind(session),
          commit: session.commit?.bind(session),
          async openCursor<Row extends Record<string, unknown>>(
            sql: string,
            params: unknown[] = [],
            options: DatabaseCursorOptions = {},
          ): Promise<DatabaseCursor<Row>> {
            const isMediaManifestCursor = sql.includes("media_references");
            if (transactionIndex > 1 && !isMediaManifestCursor && sql.includes("FROM stocktake_observations")) {
              stocktakeCursorOpenAttempted = true;
              throw new Error("injected stocktake cursor setup failure");
            }
            if (!session.openCursor) throw new Error("Database session does not support streaming cursors");
            const cursor = await session.openCursor<Row>(sql, params, options);
            openedCursorCount += 1;
            return {
              async close() {
                cursorCloseAttempts += 1;
                await cursor.close();
                if (transactionIndex > 1 && !isMediaManifestCursor && ++relationalCursorCloseAttempts === 1) {
                  throw cleanupError;
                }
              },
              async *[Symbol.asyncIterator]() {
                for await (const row of cursor) yield row;
              },
            };
          },
        };
        return work(instrumentedSession);
      });
    },
    close: source.db.close.bind(source.db),
  };

  const stream = streamHouseholdTransferBackup(failingDb, localStore, householdId, emptyPendingState());
  await assert.rejects(async () => {
    for await (const _chunk of stream) {
      // The relational snapshot opens after the media phase has completed.
    }
  }, (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.match(String(error.errors[0]), /injected stocktake cursor setup failure/);
    assert.equal(error.errors[1], cleanupError);
    return true;
  });
  assert.equal(stocktakeCursorOpenAttempted, true);
  assert.ok(openedCursorCount > 1);
  assert.equal(cursorCloseAttempts, openedCursorCount);

  const openCursors = await source.db.query<{ count: number }>(
    "SELECT COUNT(*)::integer AS count FROM pg_cursors WHERE name LIKE 'grocehouse_cursor_%'",
  );
  assert.equal(openCursors.rows[0]?.count, 0);

  const temporaryTables = await source.db.query<{ count: number }>(
    "SELECT COUNT(*)::integer AS count FROM pg_class WHERE relname LIKE 'household_backup_product_ids_%'",
  );
  assert.equal(temporaryTables.rows[0]?.count, 0);
});

test("streamed transfer preserves producer errors and aggregates multiple snapshot cursor cleanup failures", async (context) => {
  const source = await createTestServer();
  const root = await mkdtemp(join(tmpdir(), "groceries-transfer-stream-cleanup-failure-"));
  context.after(async () => {
    await source.app.close();
    await rm(root, { recursive: true, force: true });
  });

  const localStore = createLocalReceiptMediaStore(root);
  const bytes = Buffer.from("stream cleanup failure fixture");
  await seedRetainedSource(source.db, localStore, bytes);

  const producerError = new Error("injected transfer media producer failure");
  const cleanupErrors = [
    new Error("injected first cursor close failure"),
    new Error("injected second cursor close failure"),
  ];
  let transactionCount = 0;
  let relationalCursorCloseAttempts = 0;
  let producerFailureInjected = false;
  let openedCursorCount = 0;
  let cursorCloseAttempts = 0;
  const failingDb: Database = {
    kind: source.db.kind,
    query: source.db.query.bind(source.db),
    exec: source.db.exec.bind(source.db),
    async transaction<T>(work: (session: DatabaseSession) => Promise<T>): Promise<T> {
      const transactionIndex = ++transactionCount;
      return source.db.transaction(async (session) => {
        const instrumentedSession: DatabaseSession = {
          kind: session.kind,
          query: session.query.bind(session),
          exec: session.exec.bind(session),
          commit: session.commit?.bind(session),
          async openCursor<Row extends Record<string, unknown>>(
            sql: string,
            params: unknown[] = [],
            options: DatabaseCursorOptions = {},
          ): Promise<DatabaseCursor<Row>> {
            if (!session.openCursor) throw new Error("Database session does not support streaming cursors");
            const cursor = await session.openCursor<Row>(sql, params, options);
            openedCursorCount += 1;
            const isMediaManifestCursor = sql.includes("media_references");
            return {
              async close() {
                cursorCloseAttempts += 1;
                await cursor.close();
                if (transactionIndex > 1 && !isMediaManifestCursor) {
                  const closeIndex = relationalCursorCloseAttempts;
                  relationalCursorCloseAttempts += 1;
                  if (closeIndex < cleanupErrors.length) throw cleanupErrors[closeIndex];
                }
              },
              async *[Symbol.asyncIterator]() {
                for await (const row of cursor) {
                  yield row;
                  if (transactionIndex > 1 && sql.includes("FROM households") && !producerFailureInjected) {
                    producerFailureInjected = true;
                    throw producerError;
                  }
                }
              },
            };
          },
        };
        return work(instrumentedSession);
      });
    },
    close: source.db.close.bind(source.db),
  };

  await assert.rejects(async () => {
    for await (const _part of streamHouseholdTransferBackup(failingDb, localStore, householdId, emptyPendingState())) {
      // Drain the stream to reach the injected producer failure.
    }
  }, (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors[0], producerError);
    assert.ok(error.errors[1] instanceof AggregateError);
    assert.deepEqual(error.errors[1].errors, cleanupErrors);
    return true;
  });

  assert.equal(cursorCloseAttempts, openedCursorCount);
  const openCursors = await source.db.query<{ count: number }>(
    "SELECT COUNT(*)::integer AS count FROM pg_cursors WHERE name LIKE 'grocehouse_cursor_%'",
  );
  assert.equal(openCursors.rows[0]?.count, 0);
});

test("full transfer backup keeps format-v2 archives importable", async (context) => {
  const source = await createTestServer();
  const target = await createTestServer();
  const sourceMediaRoot = await mkdtemp(join(tmpdir(), "groceries-transfer-v2-source-"));
  const targetMediaRoot = await mkdtemp(join(tmpdir(), "groceries-transfer-v2-target-"));
  context.after(async () => {
    await Promise.all([source.app.close(), target.app.close()]);
    await Promise.all([
      rm(sourceMediaRoot, { recursive: true, force: true }),
      rm(targetMediaRoot, { recursive: true, force: true }),
    ]);
  });

  const sourceMediaStore = createLocalReceiptMediaStore(sourceMediaRoot);
  const targetMediaStore = createLocalReceiptMediaStore(targetMediaRoot);
  await seedRetainedSource(source.db, sourceMediaStore, Buffer.from("legacy transfer v2 receipt bytes", "utf8"));
  const current = await exportHouseholdTransferBackup(
    source.db,
    sourceMediaStore,
    householdId,
    emptyPendingState(),
    new Date("2026-11-26T03:00:00Z"),
  );
  const legacyV2 = withoutReviewTables(current) as {
    formatVersion: number;
    pendingState?: unknown;
    pendingMedia?: unknown;
    tables: Record<string, unknown>;
    recordCounts: Record<string, unknown>;
  };
  legacyV2.formatVersion = 2;
  delete legacyV2.pendingState;
  delete legacyV2.pendingMedia;
  delete legacyV2.tables.stocktake_observations;
  delete legacyV2.recordCounts.stocktake_observations;

  const decoded = decodeHouseholdTransferBackup(legacyV2, householdId);
  assert.equal(decoded.formatVersion, 2);
  const imported = await importHouseholdTransferBackup(target.db, targetMediaStore, decoded);
  assert.equal(imported.insertedRecords > 0, true);
  assert.equal(imported.insertedByTable.stocktake_observations, 0);

  const replay = await importHouseholdTransferBackup(target.db, targetMediaStore, decoded);
  assert.equal(replay.insertedRecords, 0);
  assert.equal(replay.existingByTable.stocktake_observations, 0);
});

test("full transfer backup keeps format-v3 archives importable without pending mobile state", async (context) => {
  const source = await createTestServer();
  const target = await createTestServer();
  const sourceMediaRoot = await mkdtemp(join(tmpdir(), "groceries-transfer-v3-source-"));
  const targetMediaRoot = await mkdtemp(join(tmpdir(), "groceries-transfer-v3-target-"));
  context.after(async () => {
    await Promise.all([source.app.close(), target.app.close()]);
    await Promise.all([
      rm(sourceMediaRoot, { recursive: true, force: true }),
      rm(targetMediaRoot, { recursive: true, force: true }),
    ]);
  });

  const sourceMediaStore = createLocalReceiptMediaStore(sourceMediaRoot);
  const targetMediaStore = createLocalReceiptMediaStore(targetMediaRoot);
  await seedRetainedSource(source.db, sourceMediaStore, Buffer.from("legacy transfer v3 receipt bytes", "utf8"));
  const current = await exportHouseholdTransferBackup(
    source.db,
    sourceMediaStore,
    householdId,
    emptyPendingState(),
    new Date("2026-11-26T03:30:00Z"),
  );
  const legacyV3 = withoutReviewTables(current) as {
    formatVersion: number;
    pendingState?: unknown;
    pendingMedia?: unknown;
  };
  legacyV3.formatVersion = 3;
  delete legacyV3.pendingState;
  delete legacyV3.pendingMedia;

  const decoded = decodeHouseholdTransferBackup(legacyV3, householdId);
  assert.equal(decoded.formatVersion, 3);
  assert.equal(householdTransferPendingState(decoded), null);
  const imported = await importHouseholdTransferBackup(target.db, targetMediaStore, decoded);
  assert.equal(imported.insertedRecords > 0, true);

  const replay = await importHouseholdTransferBackup(target.db, targetMediaStore, decoded);
  assert.equal(replay.insertedRecords, 0);
});

test("full transfer backup replaces pristine legacy seed identity in a separate installation", async (context) => {
  const source = await createTestServer();
  const target = await createTestServer();
  const sourceMediaRoot = await mkdtemp(join(tmpdir(), "groceries-transfer-legacy-source-"));
  const targetMediaRoot = await mkdtemp(join(tmpdir(), "groceries-transfer-legacy-target-"));
  context.after(async () => {
    await Promise.all([source.app.close(), target.app.close()]);
    await Promise.all([
      rm(sourceMediaRoot, { recursive: true, force: true }),
      rm(targetMediaRoot, { recursive: true, force: true }),
    ]);
  });

  await source.db.query(
    "UPDATE households SET display_name='Imported household', created_at='2026-11-25T12:00:00Z' WHERE id=$1",
    [legacyHouseholdId],
  );
  await source.db.query(
    "UPDATE members SET display_name='Imported member', created_at='2026-11-25T12:01:00Z' WHERE id=$1",
    [legacyMemberId],
  );
  await source.db.query(
    "UPDATE household_memberships SET joined_at='2026-11-25T12:02:00Z' WHERE household_id=$1 AND member_id=$2",
    [legacyHouseholdId, legacyMemberId],
  );
  await source.db.query(
    `INSERT INTO receipt_sources(id, household_id, kind, original_name, sha256, retention_state, created_at)
     VALUES('source:legacy-transfer',$1,'fixture','legacy-transfer.json','fixture:legacy-transfer','active','2026-11-25T12:03:00Z')`,
    [legacyHouseholdId],
  );

  const sourceMediaStore = createLocalReceiptMediaStore(sourceMediaRoot);
  const targetMediaStore = createLocalReceiptMediaStore(targetMediaRoot);
  const decoded = decodeHouseholdTransferBackup(
    await exportHouseholdTransferBackup(source.db, sourceMediaStore, legacyHouseholdId, emptyPendingState(legacyMemberId)),
    legacyHouseholdId,
  );
  const imported = await importHouseholdTransferBackup(target.db, targetMediaStore, decoded);
  assert.equal(imported.existingByTable.households, 1);
  assert.equal(imported.existingByTable.members, 1);
  assert.equal(imported.existingByTable.household_memberships, 1);

  const restoredIdentity = await target.db.query<{
    household_name: string;
    household_created_at: string;
    member_name: string;
    member_created_at: string;
    joined_at: string;
  }>(
    `SELECT
       household.display_name AS household_name,
       household.created_at::text AS household_created_at,
       member.display_name AS member_name,
       member.created_at::text AS member_created_at,
       membership.joined_at::text AS joined_at
     FROM households household
     JOIN household_memberships membership ON membership.household_id=household.id
     JOIN members member ON member.id=membership.member_id
     WHERE household.id=$1 AND member.id=$2`,
    [legacyHouseholdId, legacyMemberId],
  );
  assert.deepEqual(restoredIdentity.rows[0], {
    household_name: "Imported household",
    household_created_at: "2026-11-25 12:00:00+00",
    member_name: "Imported member",
    member_created_at: "2026-11-25 12:01:00+00",
    joined_at: "2026-11-25 12:02:00+00",
  });

  const replay = await importHouseholdTransferBackup(target.db, targetMediaStore, decoded);
  assert.equal(replay.insertedRecords, 0);
  assert.equal(replay.existingRecords, Object.values(decoded.recordCounts).reduce((total, count) => total + count, 0));
});

test("full transfer backup restores confirmed receipt candidates after their operation intents", async (context) => {
  const source = await createTestServer();
  const target = await createTestServer();
  const sourceMediaRoot = await mkdtemp(join(tmpdir(), "groceries-confirmed-source-"));
  const targetMediaRoot = await mkdtemp(join(tmpdir(), "groceries-confirmed-target-"));
  context.after(async () => {
    await Promise.all([source.app.close(), target.app.close()]);
    await Promise.all([
      rm(sourceMediaRoot, { recursive: true, force: true }),
      rm(targetMediaRoot, { recursive: true, force: true }),
    ]);
  });

  await source.db.query(
    `INSERT INTO receipt_sources(id, household_id, kind, original_name, sha256, retention_state, created_at)
     VALUES('source:confirmed-transfer',$1,'fixture','confirmed.json','fixture:confirmed','active','2026-11-25T13:00:00Z')`,
    [legacyHouseholdId],
  );
  await source.db.query(
    `INSERT INTO receipt_drafts(
       id, household_id, source_id, store_name, purchased_at, currency,
       printed_total_minor, parser_provider, parser_version, status
     ) VALUES(
       'draft:confirmed-transfer',$1,'source:confirmed-transfer','QA Transfer',
       '2026-11-25T13:00:00Z','EUR',199,'fixture','1','confirmed'
     )`,
    [legacyHouseholdId],
  );
  await source.db.query(
    `INSERT INTO operation_intents(
       id, household_id, client_operation_id, kind, payload_hash, state, original_event_at
     ) VALUES(
       'confirm:draft:confirmed-transfer',$1,'confirm-transfer-0001','confirm_purchase',
       'fixture:confirmed','committed','2026-11-25T13:01:00Z'
     )`,
    [legacyHouseholdId],
  );
  await source.db.query(
    `INSERT INTO receipt_line_candidates(
       id, draft_id, sequence, raw_text, role, paid_minor, currency,
       confirmation_state, confirmed_operation_id
     ) VALUES(
       'candidate:confirmed-transfer','draft:confirmed-transfer',0,'QA Transfer Apples',
       'stock',199,'EUR','confirmed','confirm:draft:confirmed-transfer'
     )`,
  );
  await source.db.query(
    `INSERT INTO purchases(
       id, household_id, operation_id, receipt_draft_id, store_name,
       purchased_at, currency, printed_total_minor
     ) VALUES(
       'purchase:confirmed-transfer',$1,'confirm:draft:confirmed-transfer',
       'draft:confirmed-transfer','QA Transfer','2026-11-25T13:00:00Z','EUR',199
     )`,
    [legacyHouseholdId],
  );
  await source.db.query(
    `INSERT INTO purchase_lines(
       id, purchase_id, source_candidate_id, sequence, raw_text, role, paid_minor, currency
     ) VALUES(
       'line:confirmed-transfer','purchase:confirmed-transfer','candidate:confirmed-transfer',
       0,'QA Transfer Apples','stock',199,'EUR'
     )`,
  );

  const decoded = decodeHouseholdTransferBackup(
    await exportHouseholdTransferBackup(
      source.db,
      createLocalReceiptMediaStore(sourceMediaRoot),
      legacyHouseholdId,
      emptyPendingState(legacyMemberId),
    ),
    legacyHouseholdId,
  );
  const targetMediaStore = createLocalReceiptMediaStore(targetMediaRoot);
  const imported = await importHouseholdTransferBackup(target.db, targetMediaStore, decoded);
  assert.equal(imported.insertedByTable.operation_intents, 1);
  assert.equal(imported.insertedByTable.receipt_line_candidates, 1);
  assert.equal(imported.insertedByTable.purchases, 1);
  assert.equal(imported.insertedByTable.purchase_lines, 1);

  const restored = await target.db.query<{ candidate_id: string; operation_id: string; state: string }>(
    `SELECT candidate.id AS candidate_id, intent.id AS operation_id, intent.state
       FROM receipt_line_candidates candidate
       JOIN operation_intents intent ON intent.id=candidate.confirmed_operation_id
       JOIN purchase_lines line ON line.source_candidate_id=candidate.id
       JOIN purchases purchase ON purchase.id=line.purchase_id AND purchase.operation_id=intent.id
      WHERE candidate.id='candidate:confirmed-transfer'`,
  );
  assert.deepEqual(restored.rows, [{
    candidate_id: "candidate:confirmed-transfer",
    operation_id: "confirm:draft:confirmed-transfer",
    state: "committed",
  }]);

  const replay = await importHouseholdTransferBackup(target.db, targetMediaStore, decoded);
  assert.equal(replay.insertedRecords, 0);
  assert.equal(replay.existingByTable.receipt_line_candidates, 1);
  assert.equal(replay.existingByTable.operation_intents, 1);
});

test("full transfer backup keeps legacy seed conflicts when the destination is not pristine", async (context) => {
  const source = await createTestServer();
  const target = await createTestServer();
  const sourceMediaRoot = await mkdtemp(join(tmpdir(), "groceries-transfer-legacy-conflict-source-"));
  const targetMediaRoot = await mkdtemp(join(tmpdir(), "groceries-transfer-legacy-conflict-target-"));
  context.after(async () => {
    await Promise.all([source.app.close(), target.app.close()]);
    await Promise.all([
      rm(sourceMediaRoot, { recursive: true, force: true }),
      rm(targetMediaRoot, { recursive: true, force: true }),
    ]);
  });

  await source.db.query(
    "UPDATE households SET created_at='2026-11-25T12:00:00Z' WHERE id=$1",
    [legacyHouseholdId],
  );
  await target.db.query(
    `INSERT INTO receipt_sources(id, household_id, kind, original_name, sha256, retention_state, created_at)
     VALUES('source:destination-only',$1,'fixture','destination-only.json','fixture:destination-only','active','2026-11-25T12:03:00Z')`,
    [legacyHouseholdId],
  );

  const decoded = decodeHouseholdTransferBackup(
    await exportHouseholdTransferBackup(
      source.db,
      createLocalReceiptMediaStore(sourceMediaRoot),
      legacyHouseholdId,
      emptyPendingState(legacyMemberId),
    ),
    legacyHouseholdId,
  );
  await assert.rejects(
    importHouseholdTransferBackup(target.db, createLocalReceiptMediaStore(targetMediaRoot), decoded),
    /Backup households conflicts with existing id=household:legacy/,
  );
});

test("full transfer backup rejects missing retained source media instead of silently dropping original bytes", async (context) => {
  const source = await createTestServer();
  const sourceMediaRoot = await mkdtemp(join(tmpdir(), "groceries-transfer-missing-"));
  context.after(async () => {
    await source.app.close();
    await rm(sourceMediaRoot, { recursive: true, force: true });
  });

  await source.db.query("INSERT INTO households(id, display_name) VALUES($1,'Transfer household')", [householdId]);
  await source.db.query("INSERT INTO members(id, display_name) VALUES($1,'Transfer member')", [memberId]);
  await source.db.query("INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2)", [householdId, memberId]);
  await source.db.query(
    `INSERT INTO receipt_sources(id, household_id, kind, original_name, sha256, retention_state, created_at)
     VALUES($1,$2,'image','missing.jpg',$3,'active','2026-11-26T01:00:00Z')`,
    [sourceId, householdId, "0".repeat(64)],
  );

  await assert.rejects(
    exportHouseholdTransferBackup(source.db, createLocalReceiptMediaStore(sourceMediaRoot), householdId, emptyPendingState()),
    /media_storage_key must be a non-empty string/,
  );
});

test("failed transfer media persistence rolls back destination database rows", async (context) => {
  const source = await createTestServer();
  const target = await createTestServer();
  const sourceMediaRoot = await mkdtemp(join(tmpdir(), "groceries-transfer-rollback-source-"));
  const targetMediaRoot = await mkdtemp(join(tmpdir(), "groceries-transfer-rollback-target-"));
  context.after(async () => {
    await Promise.all([source.app.close(), target.app.close()]);
    await Promise.all([
      rm(sourceMediaRoot, { recursive: true, force: true }),
      rm(targetMediaRoot, { recursive: true, force: true }),
    ]);
  });

  const sourceMediaStore = createLocalReceiptMediaStore(sourceMediaRoot);
  const targetMediaStore = createLocalReceiptMediaStore(targetMediaRoot);
  await seedRetainedSource(source.db, sourceMediaStore, Buffer.from("rollback receipt bytes", "utf8"));
  const decoded = decodeHouseholdTransferBackup(
    await exportHouseholdTransferBackup(source.db, sourceMediaStore, householdId, emptyPendingState()),
    householdId,
  );
  const failingMediaStore: ReceiptMediaStore = {
    async persist() {
      throw new Error("simulated transfer media failure");
    },
    read: targetMediaStore.read,
    readStream: targetMediaStore.readStream,
  };

  await assert.rejects(
    importHouseholdTransferBackup(target.db, failingMediaStore, decoded),
    /simulated transfer media failure/,
  );
  const households = await target.db.query<{ count: number | string }>(
    "SELECT count(*)::int AS count FROM households WHERE id=$1",
    [householdId],
  );
  const sources = await target.db.query<{ count: number | string }>(
    "SELECT count(*)::int AS count FROM receipt_sources WHERE id=$1",
    [sourceId],
  );
  assert.equal(Number(households.rows[0]?.count), 0);
  assert.equal(Number(sources.rows[0]?.count), 0);
});

test("transfer decoder rejects corrupted embedded bytes before restore", async (context) => {
  const source = await createTestServer();
  const sourceMediaRoot = await mkdtemp(join(tmpdir(), "groceries-transfer-corrupt-"));
  context.after(async () => {
    await source.app.close();
    await rm(sourceMediaRoot, { recursive: true, force: true });
  });

  const sourceMediaStore = createLocalReceiptMediaStore(sourceMediaRoot);
  const original = Buffer.alloc(96 * 1024 + 1, 0x61);
  await seedRetainedSource(source.db, sourceMediaStore, original);
  const exported = await exportHouseholdTransferBackup(source.db, sourceMediaStore, householdId, emptyPendingState());
  assert.deepEqual(decodeHouseholdTransferBackup(exported, householdId), exported);
  const corrupted = structuredClone(exported);
  const changed = Buffer.from(original);
  changed[changed.length - 1] = 0x62;
  corrupted.media.objects[0]!.bytesBase64 = changed.toString("base64");

  assert.throws(() => decodeHouseholdTransferBackup(corrupted, householdId), /sha256 does not match embedded bytes/);
  const nonCanonical = structuredClone(exported);
  const encoded = nonCanonical.media.objects[0]!.bytesBase64;
  assert.ok(typeof encoded === "string");
  nonCanonical.media.objects[0]!.bytesBase64 = `${encoded.slice(0, 65532)}YQ==${encoded.slice(65536)}`;
  assert.throws(() => decodeHouseholdTransferBackup(nonCanonical, householdId), /not canonical base64/);
});


test("pending manual purchase transfer validates identity, evidence and single active creation", () => {
  const payloadJson = JSON.stringify({ evidence: { lines: [{ label: "Apple", paidMinor: 199, quantity: { unit: "piece", value: 1 } }],
    printedTotalMinor: 199, purchasedAt: "2026-12-02T10:00:00.000Z", storeName: "Market" }, sessionId: "intake-manual" });
  const operation = { operationId: "receipt-manual:intake-manual", kind: "receipt_manual_draft_create", payloadJson,
    payloadHash: pendingPayloadDigest(payloadJson), eventAt: "2026-12-02T10:00:00.000Z", createdAt: "2026-12-02T10:00:00.000Z",
    state: "pending", attempts: 0, lastError: null };
  assert.deepEqual(createHouseholdTransferPendingState(memberId, [operation]).operations, [operation]);
  assert.throws(() => createHouseholdTransferPendingState(memberId, [{ ...operation, operationId: "wrong-operation" }]), /invalid manual purchase/);
  const badPayload = payloadJson.replace('"value":1', '"value":0');
  assert.throws(() => createHouseholdTransferPendingState(memberId, [{ ...operation, payloadJson: badPayload, payloadHash: pendingPayloadDigest(badPayload) }]), /invalid manual purchase/);
  const secondPayload = payloadJson.replace('intake-manual', 'intake-other');
  assert.throws(() => createHouseholdTransferPendingState(memberId, [operation, { ...operation, operationId: "receipt-manual:intake-other", payloadJson: secondPayload, payloadHash: pendingPayloadDigest(secondPayload) }]), /multiple active receipt sessions/);
});


test("transfer preserves a failed intake with a reserved draft and pending manual recovery media", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "groceries-recovery-transfer-"));
  const sourceStore = createLocalReceiptMediaStore(join(root, "source"));
  const targetStore = createLocalReceiptMediaStore(join(root, "target"));
  const replayStore = createLocalReceiptMediaStore(join(root, "replay"));
  const source = await createTestServer();
  const target = await createTestServer({ routeDependencies: { receiptMediaStore: targetStore } });
  const replay = await createTestServer({ routeDependencies: { receiptMediaStore: replayStore } });
  context.after(async () => {
    await Promise.all([source.app.close(), target.app.close(), replay.app.close()]);
    await rm(root, { recursive: true, force: true });
  });
  const bytes = Buffer.from("failed receipt source");
  const { digest, persisted } = await seedRetainedSource(source.db, sourceStore, bytes);
  const sessionId = "failed-transfer-session";
  const draftId = householdScopedId("draft", householdId, sessionId);
  await source.db.query(`INSERT INTO receipt_intakes(id,household_id,client_intake_id,source_id,draft_id,created_by_member_id,state,attempt_count,last_error)
    VALUES($1,$2,$3,$4,$5,$6,'failed',1,'unreadable')`, [householdScopedId("intake", householdId, sessionId), householdId, sessionId, sourceId, draftId, memberId]);
  const operationId = `receipt-manual-recovery:${sessionId}`;
  const payloadJson = JSON.stringify({ evidence: { lines: [{ label: "Apple", paidMinor: 199, quantity: { unit: "piece", value: 1 } }], printedTotalMinor: 199, purchasedAt: "2026-12-02T10:00:00.000Z", storeName: "Market" }, originalName: "receipt.jpg", sessionId, uri: "file:///receipt.jpg" });
  const pending = createHouseholdTransferPendingState(memberId, [{ operationId, kind: "receipt_manual_intake_recover", payloadJson, payloadHash: pendingPayloadDigest(payloadJson), eventAt: "2026-12-02T10:00:00.000Z", createdAt: "2026-12-02T10:00:00.000Z", state: "pending", attempts: 0, lastError: null }]);
  const media = [{ operationId, kind: "receipt_manual_intake_recover", sha256: digest, sizeBytes: bytes.length, bytesBase64: bytes.toString("base64") }];
  const archive = await exportHouseholdTransferBackup(source.db, sourceStore, householdId, pending, new Date(), media);
  const decoded = decodeHouseholdTransferBackup(archive, householdId);
  assert.deepEqual(householdTransferPendingMedia(decoded), media);
  assert.equal(archive.tables.receipt_drafts.length, 0);
  assert.equal(archive.tables.receipt_intakes[0]?.draft_id, draftId);
  const broken = structuredClone(archive);
  broken.tables.receipt_intakes[0]!.draft_id = "wrong-draft";
  assert.throws(() => decodeHouseholdTransferBackup(broken, householdId), /invalid reserved draft identity/);
  await importHouseholdTransferBackup(target.db, targetStore, decoded);
  await importHouseholdTransferBackup(target.db, targetStore, decoded);
  assert.deepEqual(await targetStore.read(persisted.storageKey, digest), bytes);
  const restored = await target.db.query(`SELECT state,draft_id FROM receipt_intakes WHERE household_id=$1`, [householdId]);
  assert.deepEqual(restored.rows, [{ state: "failed", draft_id: draftId }]);

  const headers = { "x-groceries-household-id": householdId, "x-groceries-member-id": memberId };
  const request = {
    method: "POST" as const,
    url: `/receipt-intakes/${sessionId}/manual-recovery`,
    headers,
    payload: { operationId, ...JSON.parse(payloadJson).evidence },
  };
  const recovered = await target.app.inject(request);
  assert.equal(recovered.statusCode, 200, recovered.body);
  assert.equal(recovered.json().draft.id, draftId);
  assert.deepEqual((await target.app.inject(request)).json(), recovered.json());

  // A response lost after commit can leave the recovery command in the mobile outbox.
  const committedArchive = await exportHouseholdTransferBackup(target.db, targetStore, householdId, pending, new Date(), media);
  const committed = decodeHouseholdTransferBackup(committedArchive, householdId);
  await importHouseholdTransferBackup(replay.db, replayStore, committed);
  await importHouseholdTransferBackup(replay.db, replayStore, committed);
  await rm(join(root, "replay", persisted.storageKey));
  const repeated = await replay.app.inject(request);
  assert.equal(repeated.statusCode, 200, repeated.body);
  assert.deepEqual(repeated.json(), recovered.json());
  const intents = await replay.db.query(`SELECT kind,state FROM operation_intents WHERE household_id=$1 AND client_operation_id=$2`, [householdId, operationId]);
  assert.deepEqual(intents.rows, [{ kind: "receipt_manual_intake_recover", state: "committed" }]);
  assert.equal((await replay.db.query(`SELECT id FROM receipt_drafts WHERE household_id=$1`, [householdId])).rows.length, 1);
  for (const table of ["purchases", "stock_lots", "stock_movements", "price_observations"]) {
    assert.equal((await replay.db.query(`SELECT id FROM ${table} WHERE household_id=$1`, [householdId])).rows.length, 0, table);
  }
});

test("Transfer binds the pending native command to the original bytes and rejects downgraded payloads", () => {
  const nativeSubmission = nativeReceiptSubmission();
  const sessionId = nativeSubmission.intakeId;
  const payloadJson = canonicalJson({ sessionId, originalName: "receipt.png", uri: "file:///source.png", nativeSubmission });
  const operation = {
    operationId: `receipt-draft:${sessionId}`, kind: "receipt_native_create", payloadJson,
    payloadHash: pendingPayloadDigest(payloadJson), eventAt: "2026-12-19T08:00:00.000Z",
    state: "pending" as const, attempts: 1, lastError: null, createdAt: "2026-12-19T08:00:00.000Z",
  };
  const pending = createHouseholdTransferPendingState(memberId, [operation]);
  const media = {
    operationId: operation.operationId, kind: operation.kind, sha256: sha256(nativeReceiptBytes),
    sizeBytes: nativeReceiptBytes.length, bytesBase64: nativeReceiptBytes.toString("base64"),
  };
  assert.deepEqual(decodeHouseholdTransferPendingMediaObjects([media], pending), [media]);
  const recoveryId = `receipt-manual-recovery:${sessionId}`;
  function recoveryState(intakeId: string) {
    const json = canonicalJson({
      sessionId, originalName: "receipt.png", uri: "file:///source.png",
      nativeSubmission: { ...nativeSubmission, intakeId },
      evidence: { storeName: "Market", purchasedAt: operation.eventAt, printedTotalMinor: 100,
        lines: [{ label: "Milk", paidMinor: 100, quantity: { value: 1, unit: "piece" } }] },
    });
    return createHouseholdTransferPendingState(memberId, [{
      ...operation, kind: "receipt_manual_intake_recover", operationId: recoveryId,
      payloadJson: json, payloadHash: pendingPayloadDigest(json),
    }]);
  }
  const recoveryMedia = { ...media, kind: "receipt_manual_intake_recover", operationId: recoveryId };
  assert.deepEqual(decodeHouseholdTransferPendingMediaObjects([recoveryMedia], recoveryState(sessionId)), [recoveryMedia]);
  assert.throws(() => recoveryState("another-intake"), /invalid manual receipt recovery/);
  assert.throws(() => decodeHouseholdTransferPendingMediaObjects([{
    ...recoveryMedia, sha256: "b".repeat(64),
  }], recoveryState(sessionId)), /native receipt evidence/);
  const original = Buffer.from("paired HEIC bytes");
  const pairJson = canonicalJson({ sessionId, originalName: "receipt.png", nativeSubmission,
    uri: `file:///documents/receipt-sources/receipt-pair.heic-${sha256(original)}.jpg` });
  const paired = createHouseholdTransferPendingState(memberId, [{
    ...operation, payloadJson: pairJson, payloadHash: pendingPayloadDigest(pairJson),
  }]);
  const companion = {
    ...media, operationId: `original:${operation.operationId}`, sha256: sha256(original),
    sizeBytes: original.length, bytesBase64: original.toString("base64"),
  };
  assert.equal(decodeHouseholdTransferPendingMediaObjects([media, companion], paired).length, 2);
  assert.throws(() => decodeHouseholdTransferPendingMediaObjects([media], paired), /do not cover/);
  assert.throws(() => decodeHouseholdTransferPendingMediaObjects([media, { ...companion, sha256: media.sha256 }], paired),
    /original digest mismatch/);
  const other = Buffer.from("another receipt");
  assert.throws(() => decodeHouseholdTransferPendingMediaObjects([{
    ...media, sha256: sha256(other), sizeBytes: other.length, bytesBase64: other.toString("base64"),
  }], pending), /native receipt evidence/);
  assert.throws(() => createHouseholdTransferPendingState(memberId, [
    { ...operation, kind: "receipt_draft_create" },
  ]), /Image-only/);
});
