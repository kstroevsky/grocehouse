import assert from "node:assert/strict";
import test from "node:test";
import type { Database } from "../../db/client.js";
import type { HouseholdBackupV1 } from "../householdBackup.js";
import { createTestServer } from "../../testing/testServer.js";

const householdOne = "household:backup-one";
const householdTwo = "household:backup-two";
const memberOne = "member:backup-one";
const memberTwo = "member:backup-two";

function headers(householdId = householdOne, memberId = memberOne) {
  return {
    "x-groceries-household-id": householdId,
    "x-groceries-member-id": memberId,
  };
}

async function seed(db: Database) {
  await db.query(
    "INSERT INTO households(id, display_name) VALUES($1,'Backup one'),($2,'Backup two')",
    [householdOne, householdTwo],
  );
  await db.query(
    "INSERT INTO members(id, display_name) VALUES($1,'Backup one'),($2,'Backup two')",
    [memberOne, memberTwo],
  );
  await db.query(
    "INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2),($3,$4)",
    [householdOne, memberOne, householdTwo, memberTwo],
  );
  await db.query(
    `INSERT INTO products(id, kind, display_name, owner_household_id)
     VALUES('product:backup-shared','generic','Shared referenced',NULL),
           ('product:backup-unrelated','generic','Shared unrelated',NULL),
           ('product:backup-private-one','generic','Private one',$1),
           ('product:backup-private-two','generic','Private two',$2)`,
    [householdOne, householdTwo],
  );
  await db.query(
    `INSERT INTO enrichment_fields(id, product_id, field_name, value_json, provider, fetched_at)
     VALUES('enrichment:backup-shared','product:backup-shared','ingredients','["milk"]'::jsonb,'test','2026-11-21T10:00:00Z'),
           ('enrichment:backup-unrelated','product:backup-unrelated','ingredients','["other"]'::jsonb,'test','2026-11-21T10:00:00Z')`,
  );

  await addPurchase(db, householdOne, "one", "product:backup-shared");
  await addPurchase(db, householdTwo, "two", "product:backup-private-two");
}

async function addPurchase(db: Database, householdId: string, suffix: string, productId: string) {
  const sourceId = `source:backup-${suffix}`;
  const draftId = `draft:backup-${suffix}`;
  const candidateId = `candidate:backup-${suffix}`;
  const operationId = `operation:backup-${suffix}`;
  const purchaseId = `purchase:backup-${suffix}`;
  const lineId = `line:backup-${suffix}`;

  await db.query(
    `INSERT INTO receipt_sources(id, household_id, kind, original_name, sha256, created_at)
     VALUES($1,$2,'image',$3,$4,'2026-11-21T10:00:00Z')`,
    [sourceId, householdId, `${suffix}.jpg`, `sha:${suffix}`],
  );
  await db.query(
    `INSERT INTO receipt_drafts(
       id, household_id, source_id, store_name, purchased_at, currency, printed_total_minor,
       parser_provider, parser_version, status
     ) VALUES($1,$2,$3,'Backup store','2026-11-21T10:00:00Z','EUR',199,'test','1','reviewed')`,
    [draftId, householdId, sourceId],
  );
  await db.query(
    `INSERT INTO receipt_line_candidates(
       id, draft_id, sequence, raw_text, role, paid_minor, currency, acquisition_quantity, acquisition_unit, product_id
     ) VALUES($1,$2,0,'Milk','stock',199,'EUR',1,'piece',$3)`,
    [candidateId, draftId, productId],
  );
  await db.query(
    `INSERT INTO operation_intents(
       id, household_id, client_operation_id, kind, payload_hash, state, original_event_at
     ) VALUES($1,$2,$3,'confirm_receipt','backup-test','committed','2026-11-21T10:00:00Z')`,
    [operationId, householdId, `client:${suffix}`],
  );
  await db.query(
    `INSERT INTO purchases(
       id, household_id, operation_id, receipt_draft_id, store_name, purchased_at, currency, printed_total_minor
     ) VALUES($1,$2,$3,$4,'Backup store','2026-11-21T10:00:00Z','EUR',199)`,
    [purchaseId, householdId, operationId, draftId],
  );
  await db.query(
    `INSERT INTO purchase_lines(
       id, purchase_id, source_candidate_id, sequence, raw_text, role, paid_minor, currency,
       product_id, acquisition_quantity, acquisition_unit
     ) VALUES($1,$2,$3,0,'Milk','stock',199,'EUR',$4,1,'piece')`,
    [lineId, purchaseId, candidateId, productId],
  );
}

test("logical household backup is versioned, isolated, and includes referenced product evidence", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);

  const response = await app.inject({ method: "GET", url: "/household/backup", headers: headers() });
  assert.equal(response.statusCode, 200, response.body);
  const backup = response.json<{ backup: HouseholdBackupV1 }>().backup;

  assert.equal(backup.kind, "groceries.household.logical-backup");
  assert.equal(backup.formatVersion, 1);
  assert.equal(backup.householdId, householdOne);
  assert.equal(backup.media.content, "descriptors_only");
  assert.deepEqual(backup.tables.households.map((row) => row.id), [householdOne]);
  assert.deepEqual(backup.tables.members.map((row) => row.id), [memberOne]);
  assert.deepEqual(backup.tables.receipt_sources.map((row) => row.id), ["source:backup-one"]);
  assert.deepEqual(backup.tables.purchases.map((row) => row.id), ["purchase:backup-one"]);
  assert.deepEqual(
    backup.tables.products.map((row) => row.id),
    ["product:backup-private-one", "product:backup-shared"],
  );
  assert.deepEqual(backup.tables.enrichment_fields.map((row) => row.id), ["enrichment:backup-shared"]);
  assert.equal(backup.recordCounts.products, 2);
  assert.equal(backup.recordCounts.purchases, 1);

  const validation = await app.inject({
    method: "POST",
    url: "/household/backup/validate",
    headers: headers(),
    payload: backup,
  });
  assert.equal(validation.statusCode, 200, validation.body);
  assert.equal(validation.json().valid, true);
  assert.equal(validation.json().summary.totalRecords > 0, true);
});

test("backup validator rejects cross-household, unsupported, and internally inconsistent payloads", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);

  const exported = await app.inject({ method: "GET", url: "/household/backup", headers: headers() });
  const backup = exported.json<{ backup: HouseholdBackupV1 }>().backup;

  const crossHousehold = structuredClone(backup);
  crossHousehold.householdId = householdTwo;
  const crossHouseholdResponse = await app.inject({
    method: "POST",
    url: "/household/backup/validate",
    headers: headers(),
    payload: crossHousehold,
  });
  assert.equal(crossHouseholdResponse.statusCode, 400, crossHouseholdResponse.body);

  const unsupported = structuredClone(backup) as Omit<HouseholdBackupV1, "formatVersion"> & { formatVersion: number };
  unsupported.formatVersion = 2;
  const unsupportedResponse = await app.inject({
    method: "POST",
    url: "/household/backup/validate",
    headers: headers(),
    payload: unsupported,
  });
  assert.equal(unsupportedResponse.statusCode, 400, unsupportedResponse.body);

  const badCount = structuredClone(backup);
  badCount.recordCounts.purchases += 1;
  const badCountResponse = await app.inject({
    method: "POST",
    url: "/household/backup/validate",
    headers: headers(),
    payload: badCount,
  });
  assert.equal(badCountResponse.statusCode, 400, badCountResponse.body);

  const foreignProduct = structuredClone(backup);
  foreignProduct.tables.products.push({
    id: "product:foreign",
    kind: "generic",
    display_name: "Foreign",
    owner_household_id: householdTwo,
  });
  foreignProduct.recordCounts.products += 1;
  const foreignProductResponse = await app.inject({
    method: "POST",
    url: "/household/backup/validate",
    headers: headers(),
    payload: foreignProduct,
  });
  assert.equal(foreignProductResponse.statusCode, 400, foreignProductResponse.body);

  const extraColumn = structuredClone(backup);
  extraColumn.tables.purchase_lines[0]!.future_column = "future";
  const extraColumnResponse = await app.inject({
    method: "POST",
    url: "/household/backup/validate",
    headers: headers(),
    payload: extraColumn,
  });
  assert.equal(extraColumnResponse.statusCode, 400, extraColumnResponse.body);
});

test("household backup import restores missing rows atomically and replays idempotently", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);

  const exported = await app.inject({ method: "GET", url: "/household/backup", headers: headers() });
  assert.equal(exported.statusCode, 200, exported.body);
  const backup = exported.json<{ backup: HouseholdBackupV1 }>().backup;

  await db.query("DELETE FROM purchase_lines WHERE id='line:backup-one'");
  await db.query("DELETE FROM enrichment_fields WHERE id='enrichment:backup-shared'");

  const imported = await app.inject({
    method: "POST",
    url: "/household/backup/import",
    headers: headers(),
    payload: backup,
  });
  assert.equal(imported.statusCode, 200, imported.body);
  assert.equal(imported.json().result.insertedRecords, 2);
  assert.equal(imported.json().result.insertedByTable.purchase_lines, 1);
  assert.equal(imported.json().result.insertedByTable.enrichment_fields, 1);

  const restoredLine = await db.query<{ id: string }>("SELECT id FROM purchase_lines WHERE id='line:backup-one'");
  assert.equal(restoredLine.rows[0]?.id, "line:backup-one");
  const restoredEnrichment = await db.query<{ id: string }>(
    "SELECT id FROM enrichment_fields WHERE id='enrichment:backup-shared'",
  );
  assert.equal(restoredEnrichment.rows[0]?.id, "enrichment:backup-shared");

  const replay = await app.inject({
    method: "POST",
    url: "/household/backup/import",
    headers: headers(),
    payload: backup,
  });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal(replay.json().result.insertedRecords, 0);
  assert.equal(replay.json().result.existingRecords, Object.values(backup.recordCounts).reduce((a, b) => a + b, 0));
});

test("format-v1 backup remains importable after additive live-schema columns", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);

  const exported = await app.inject({ method: "GET", url: "/household/backup", headers: headers() });
  assert.equal(exported.statusCode, 200, exported.body);
  const oldBackup = exported.json<{ backup: HouseholdBackupV1 }>().backup;

  await db.query(
    "ALTER TABLE purchase_lines ADD COLUMN backup_future_note text NOT NULL DEFAULT 'future-default'",
  );

  const newExport = await app.inject({ method: "GET", url: "/household/backup", headers: headers() });
  assert.equal(newExport.statusCode, 200, newExport.body);
  const newBackup = newExport.json<{ backup: HouseholdBackupV1 }>().backup;
  assert.equal(Object.prototype.hasOwnProperty.call(newBackup.tables.purchase_lines[0], "backup_future_note"), false);

  await db.query("DELETE FROM purchase_lines WHERE id='line:backup-one'");
  const imported = await app.inject({
    method: "POST",
    url: "/household/backup/import",
    headers: headers(),
    payload: oldBackup,
  });
  assert.equal(imported.statusCode, 200, imported.body);
  assert.equal(imported.json().result.insertedByTable.purchase_lines, 1);

  const restored = await db.query<{ backup_future_note: string }>(
    "SELECT backup_future_note FROM purchase_lines WHERE id='line:backup-one'",
  );
  assert.equal(restored.rows[0]?.backup_future_note, "future-default");

  const replay = await app.inject({
    method: "POST",
    url: "/household/backup/import",
    headers: headers(),
    payload: oldBackup,
  });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal(replay.json().result.insertedRecords, 0);
});

test("household backup import detects every conflict before inserting any missing row", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);

  const exported = await app.inject({ method: "GET", url: "/household/backup", headers: headers() });
  const backup = exported.json<{ backup: HouseholdBackupV1 }>().backup;

  await db.query("DELETE FROM enrichment_fields WHERE id='enrichment:backup-shared'");
  await db.query("UPDATE receipt_drafts SET store_name='Changed after backup' WHERE id='draft:backup-one'");

  const imported = await app.inject({
    method: "POST",
    url: "/household/backup/import",
    headers: headers(),
    payload: backup,
  });
  assert.equal(imported.statusCode, 409, imported.body);

  const stillMissing = await db.query<{ id: string }>(
    "SELECT id FROM enrichment_fields WHERE id='enrichment:backup-shared'",
  );
  assert.equal(stillMissing.rows.length, 0);
  const changedDraft = await db.query<{ store_name: string }>(
    "SELECT store_name FROM receipt_drafts WHERE id='draft:backup-one'",
  );
  assert.equal(changedDraft.rows[0]?.store_name, "Changed after backup");
});
