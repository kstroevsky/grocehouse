import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Database } from "../../db/client.js";
import { createLocalReceiptMediaStore, type ReceiptMediaStore } from "../../receipts/receiptMediaStore.js";
import { createTestServer } from "../../testing/testServer.js";
import { importHouseholdTransferBackup } from "../householdBackupImport.js";
import {
  decodeHouseholdTransferBackup,
  exportHouseholdTransferBackup,
} from "../householdTransferBackup.js";

const householdId = "household:transfer";
const memberId = "member:transfer";
const sourceId = "source:transfer";
const legacyHouseholdId = "household:legacy";
const legacyMemberId = "member:legacy";

function sha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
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
  const receiptBytes = Buffer.from("retained receipt transfer bytes", "utf8");
  const { digest, persisted } = await seedRetainedSource(source.db, sourceMediaStore, receiptBytes);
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
     ) VALUES('draft:fixture-transfer',$1,'source:fixture-transfer','Fixture store','2026-11-26T01:30:00Z','EUR',111,'test','1','needs_review')`,
    [householdId],
  );
  await source.db.query(
    `INSERT INTO receipt_line_candidates(
       id, draft_id, sequence, raw_text, role, paid_minor, currency,
       acquisition_quantity, acquisition_unit, product_id
     ) VALUES('candidate:fixture-transfer','draft:fixture-transfer',0,'Fixture pending','stock',111,'EUR',1,'piece','fixture:pending')`,
  );

  const exported = await exportHouseholdTransferBackup(
    source.db,
    sourceMediaStore,
    householdId,
    new Date("2026-11-26T02:00:00Z"),
  );
  assert.equal(exported.formatVersion, 2);
  assert.equal(exported.media.content, "embedded_base64");
  assert.equal(exported.media.objects.length, 1);
  assert.equal(exported.media.objects[0]?.storageKey, persisted.storageKey);
  assert.equal(exported.media.objects[0]?.bytesBase64, receiptBytes.toString("base64"));
  assert.equal(exported.tables.receipt_sources.length, 3);

  const decoded = decodeHouseholdTransferBackup(JSON.parse(JSON.stringify(exported)), householdId);
  const imported = await importHouseholdTransferBackup(target.db, targetMediaStore, decoded);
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
  const restoredPath = await targetMediaStore.resolvePath(persisted.storageKey, digest);
  assert.deepEqual(await readFile(restoredPath), receiptBytes);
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
  assert.equal(replay.existingRecords, Object.values(decoded.recordCounts).reduce((total, count) => total + count, 0));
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
    await exportHouseholdTransferBackup(source.db, sourceMediaStore, legacyHouseholdId),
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
    exportHouseholdTransferBackup(source.db, createLocalReceiptMediaStore(sourceMediaRoot), householdId),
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
    await exportHouseholdTransferBackup(source.db, sourceMediaStore, householdId),
    householdId,
  );
  const failingMediaStore: ReceiptMediaStore = {
    async persist() {
      throw new Error("simulated transfer media failure");
    },
    resolvePath: targetMediaStore.resolvePath,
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
  await seedRetainedSource(source.db, sourceMediaStore, Buffer.from("uncorrupted receipt bytes", "utf8"));
  const exported = await exportHouseholdTransferBackup(source.db, sourceMediaStore, householdId);
  const corrupted = structuredClone(exported);
  corrupted.media.objects[0]!.bytesBase64 = Buffer.from("corrupted receipt bytes", "utf8").toString("base64");

  assert.throws(() => decodeHouseholdTransferBackup(corrupted, householdId), /does not match embedded bytes/);
});
