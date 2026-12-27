import assert from "node:assert/strict";
import test from "node:test";
import type { Database } from "../../db/client.js";
import { persistHouseholdProductOverride } from "../../products/manualProductFields.js";
import { persistProductEnrichmentField, persistUsdaFoodMapping } from "../../products/productCatalog.js";
import { openHouseholdBackupStreamSnapshot, type HouseholdBackupV1 } from "../householdBackup.js";
import { createTestServer } from "../../testing/testServer.js";

const householdOne = "household:backup-one";
const householdTwo = "household:backup-two";
const memberOne = "member:backup-one";
const memberTwo = "member:backup-two";
const postgresDatabaseUrl = process.env.GROCERIES_HOUSEHOLD_POSTGRES_URL;
const supportedLogicalBackupBytes = 4 * 1024 * 1024;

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

async function seedImportAccess(db: Database, backup: HouseholdBackupV1) {
  const household = backup.tables.households.find((row) => row.id === householdOne);
  const member = backup.tables.members.find((row) => row.id === memberOne);
  const membership = backup.tables.household_memberships.find(
    (row) => row.household_id === householdOne && row.member_id === memberOne,
  );
  assert.ok(household);
  assert.ok(member);
  assert.ok(membership);
  await db.query("INSERT INTO households(id, display_name, created_at) VALUES($1,$2,$3)", [
    household.id,
    household.display_name,
    household.created_at,
  ]);
  await db.query("INSERT INTO members(id, display_name, created_at) VALUES($1,$2,$3)", [
    member.id,
    member.display_name,
    member.created_at,
  ]);
  await db.query("INSERT INTO household_memberships(household_id, member_id, joined_at) VALUES($1,$2,$3)", [
    membership.household_id,
    membership.member_id,
    membership.joined_at,
  ]);
}

async function addLargePrivateProducts(db: Database, count: number) {
  await db.query(
    `INSERT INTO products(id, kind, display_name, owner_household_id)
     SELECT 'product:backup-large-' || value::text,
            'generic',
            repeat('x', 20000) || value::text,
            $1
       FROM generate_series(1,$2::int) AS value`,
    [householdOne, count],
  );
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

test("logical backup round-trips exported bytes above Fastify's default limit into a separate database", async (context) => {
  const source = await createTestServer();
  const target = await createTestServer();
  context.after(() => Promise.all([source.app.close(), target.app.close()]));
  await seed(source.db);
  await addLargePrivateProducts(source.db, 64);

  const exported = await source.app.inject({ method: "GET", url: "/household/backup", headers: headers() });
  assert.equal(exported.statusCode, 200, exported.body);
  const backup = exported.json<{ backup: HouseholdBackupV1 }>().backup;
  await seedImportAccess(target.db, backup);
  assert.equal(exported.body.startsWith('{"backup":'), true);
  assert.equal(exported.body.endsWith("}"), true);
  const rawBackup = exported.body.slice('{"backup":'.length, -1);
  const exportedBytes = Buffer.byteLength(rawBackup);
  assert.equal(exportedBytes > 1024 * 1024, true, `expected export above 1 MiB, got ${exportedBytes}`);
  assert.equal(exportedBytes < supportedLogicalBackupBytes, true, `expected export below 4 MiB, got ${exportedBytes}`);

  const validation = await target.app.inject({
    method: "POST",
    url: "/household/backup/validate",
    headers: { ...headers(), "content-type": "application/json" },
    payload: rawBackup,
  });
  assert.equal(validation.statusCode, 200, validation.body);
  assert.equal(validation.json().valid, true);

  const imported = await target.app.inject({
    method: "POST",
    url: "/household/backup/import",
    headers: { ...headers(), "content-type": "application/json" },
    payload: rawBackup,
  });
  assert.equal(imported.statusCode, 200, imported.body);

  const restoredProducts = await target.db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM products WHERE owner_household_id=$1 AND id LIKE 'product:backup-large-%'",
    [householdOne],
  );
  assert.equal(restoredProducts.rows[0]?.count, 64);
  const restoredPurchase = await target.db.query<{ id: string }>(
    "SELECT id FROM purchases WHERE household_id=$1 AND id='purchase:backup-one'",
    [householdOne],
  );
  assert.equal(restoredPurchase.rows[0]?.id, "purchase:backup-one");
});

test("logical backup envelope rejects just-over-limit payloads without import side effects", async (context) => {
  const source = await createTestServer();
  const target = await createTestServer();
  context.after(() => Promise.all([source.app.close(), target.app.close()]));
  await seed(source.db);

  const exported = await source.app.inject({ method: "GET", url: "/household/backup", headers: headers() });
  assert.equal(exported.statusCode, 200, exported.body);
  const backup = exported.json<{ backup: HouseholdBackupV1 }>().backup;
  await seedImportAccess(target.db, backup);
  const oversized = structuredClone(backup);
  const oversizedProduct = structuredClone(oversized.tables.products.find((row) => row.owner_household_id === householdOne)!);
  oversizedProduct.id = "product:backup-oversized";
  oversizedProduct.display_name = "";
  oversized.tables.products.push(oversizedProduct);
  oversized.recordCounts.products += 1;
  const unpaddedBytes = Buffer.byteLength(JSON.stringify(oversized));
  const paddingBytes = supportedLogicalBackupBytes - unpaddedBytes;
  assert.equal(paddingBytes > 0, true);
  oversizedProduct.display_name = "x".repeat(paddingBytes);
  const rawAtLimit = JSON.stringify(oversized);
  assert.equal(Buffer.byteLength(rawAtLimit), supportedLogicalBackupBytes);
  const atLimit = await target.app.inject({
    method: "POST",
    url: "/household/backup/validate",
    headers: { ...headers(), "content-type": "application/json" },
    payload: rawAtLimit,
  });
  assert.equal(atLimit.statusCode, 200, atLimit.body);

  oversizedProduct.display_name += "x";
  const rawOversized = JSON.stringify(oversized);
  assert.equal(Buffer.byteLength(rawOversized), supportedLogicalBackupBytes + 1);

  const beforeProducts = await target.db.query<{ count: number }>("SELECT count(*)::int AS count FROM products");
  const beforePurchases = await target.db.query<{ count: number }>("SELECT count(*)::int AS count FROM purchases");

  for (const url of ["/household/backup/validate", "/household/backup/import"]) {
    const response = await target.app.inject({
      method: "POST",
      url,
      headers: { ...headers(), "content-type": "application/json" },
      payload: rawOversized,
    });
    assert.equal(response.statusCode, 413, response.body);
    assert.match(response.body, target.db.kind === "pglite" ? /PGlite backup/i : /PostgreSQL backup/i);
  }

  const afterProducts = await target.db.query<{ count: number }>("SELECT count(*)::int AS count FROM products");
  const afterPurchases = await target.db.query<{ count: number }>("SELECT count(*)::int AS count FROM purchases");
  assert.equal(afterProducts.rows[0]?.count, beforeProducts.rows[0]?.count);
  assert.equal(afterPurchases.rows[0]?.count, beforePurchases.rows[0]?.count);

  await addLargePrivateProducts(source.db, 210);
  const oversizedExport = await source.app.inject({ method: "GET", url: "/household/backup", headers: headers() });
  assert.equal(oversizedExport.statusCode, 413);
  assert.match(oversizedExport.body, source.db.kind === "pglite" ? /PGlite backup/i : /PostgreSQL backup/i);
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

test(
  "PostgreSQL public backup round-trip preserves JSONB values and replays idempotently",
  { skip: postgresDatabaseUrl ? false : "requires GROCERIES_HOUSEHOLD_POSTGRES_URL" },
  async () => {
    const source = await createTestServer({ databaseUrl: postgresDatabaseUrl!, resetDatabase: true });
    let backup: HouseholdBackupV1;
    let rawBackup: string;
    try {
      await seed(source.db);
      await source.db.query(
        `INSERT INTO enrichment_fields(id, product_id, field_name, value_json, provider, fetched_at)
         VALUES('enrichment:backup-empty-array','product:backup-shared','empty-array','[]'::jsonb,'test','2026-11-21T10:00:00Z'),
               ('enrichment:backup-nested','product:backup-shared','nested','{"nested":{"tags":["milk"],"count":2}}'::jsonb,'test','2026-11-21T10:00:00Z'),
               ('enrichment:backup-scalar','product:backup-shared','scalar','"milk"'::jsonb,'test','2026-11-21T10:00:00Z')`,
      );

      const exported = await source.app.inject({ method: "GET", url: "/household/backup", headers: headers() });
      assert.equal(exported.statusCode, 200, exported.body);
      backup = exported.json<{ backup: HouseholdBackupV1 }>().backup;
      assert.equal(exported.body.startsWith('{"backup":'), true);
      assert.equal(exported.body.endsWith("}"), true);
      rawBackup = exported.body.slice('{"backup":'.length, -1);
    } finally {
      await source.app.close();
    }

    const target = await createTestServer({ databaseUrl: postgresDatabaseUrl!, resetDatabase: true });
    try {
      await seedImportAccess(target.db, backup!);
      const imported = await target.app.inject({
        method: "POST",
        url: "/household/backup/import",
        headers: { ...headers(), "content-type": "application/json" },
        payload: rawBackup!,
      });
      assert.equal(imported.statusCode, 200, imported.body);

      const restored = await target.db.query<{
        id: string;
        value_json: unknown;
        json_type: string;
        provider_record_id: string | null;
      }>(
        `SELECT id, value_json, jsonb_typeof(value_json) AS json_type, provider_record_id
           FROM enrichment_fields
          WHERE id IN ('enrichment:backup-empty-array','enrichment:backup-nested','enrichment:backup-scalar')
          ORDER BY id`,
      );
      assert.deepEqual(restored.rows, [
        { id: "enrichment:backup-empty-array", value_json: [], json_type: "array", provider_record_id: null },
        {
          id: "enrichment:backup-nested",
          value_json: { nested: { count: 2, tags: ["milk"] } },
          json_type: "object",
          provider_record_id: null,
        },
        { id: "enrichment:backup-scalar", value_json: "milk", json_type: "string", provider_record_id: null },
      ]);

      const replay = await target.app.inject({
        method: "POST",
        url: "/household/backup/import",
        headers: { ...headers(), "content-type": "application/json" },
        payload: rawBackup!,
      });
      assert.equal(replay.statusCode, 200, replay.body);
      assert.equal(replay.json().result.insertedRecords, 0);
      assert.equal(replay.json().result.existingRecords, Object.values(backup!.recordCounts).reduce((a, b) => a + b, 0));
    } finally {
      await target.app.close();
    }
  },
);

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

test("restore holds equivalent GTINs for review without disclosing or replacing unrelated products", async context => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  await db.query("UPDATE products SET barcode='036000291452' WHERE id='product:backup-unrelated'");
  const exported = await app.inject({ method: "GET", url: "/household/backup", headers: headers() });
  const backup = exported.json<{ backup: HouseholdBackupV1 }>().backup;
  const product = backup.tables.products.find(row => row.id === "product:backup-private-one")!;
  product.barcode = "0036000291452";
  await db.query("DELETE FROM products WHERE id='product:backup-private-one'");
  const restore = () => app.inject({
    method: "POST", url: "/household/backup/import", headers: headers(), payload: backup,
  });
  const response = await restore();
  assert.equal(response.statusCode, 409, response.body);
  assert.match(response.body, /share a barcode/);
  assert.doesNotMatch(response.body, /backup-unrelated/);
  assert.deepEqual((await db.query("SELECT id FROM products WHERE barcode IS NOT NULL")).rows,
    [{ id: "product:backup-unrelated" }]);

  await db.query("UPDATE products SET barcode=NULL WHERE id='product:backup-unrelated'");
  const duplicate = { ...product, id: "product:backup-duplicate", barcode: "036000291452" };
  backup.tables.products.push(duplicate);
  backup.recordCounts.products += 1;
  const internal = await restore();
  assert.equal(internal.statusCode, 409, internal.body);
  assert.match(internal.body, /share a barcode/);
  duplicate.barcode = "20000000000004";
  const corrected = await restore();
  assert.equal(corrected.statusCode, 200, corrected.body);
  assert.equal((await db.query("SELECT id FROM products WHERE barcode IS NOT NULL")).rows.length, 2);
});

for (const databaseUrl of [undefined, ...(postgresDatabaseUrl ? [postgresDatabaseUrl] : [])]) {
  test(`${databaseUrl ? "PostgreSQL" : "PGlite"} logical and streamed backups isolate private product facts and restore their ownership`, async context => {
    const { db, app } = await createTestServer(databaseUrl ? { databaseUrl, resetDatabase: true } : {});
    context.after(() => app.close());
    await seed(db);
    const shared = "product:backup-shared";
    const fetchedAt = "2026-01-03T00:00:00Z";
    for (const owner of [householdOne, householdTwo]) {
      await persistHouseholdProductOverride(db, owner, shared, "ingredients", owner);
      await persistProductEnrichmentField(db, owner, shared, {
        fieldName: "brand", value: owner, provider: "stocktake_label", providerRecordId: owner, fetchedAt,
      });
      await persistUsdaFoodMapping(db, { householdId: owner, memberId: owner === householdOne ? memberOne : memberTwo },
        "product:backup-unrelated", 123, { fdcId: 123, description: owner }, fetchedAt, null);
    }
    await db.query(`INSERT INTO enrichment_fields(id,product_id,field_name,value_json,provider,fetched_at)
      VALUES('web',$1,'ingredients','"historical"','keenable',now()),('old',$1,'usda_description','"unscoped"','usda_fooddata_central',now())`, [shared]);
    await db.query("UPDATE enrichment_fields SET household_id=NULL WHERE provider='manual'");
    const exported = await app.inject({ method: "GET", url: "/household/backup", headers: headers() });
    assert.equal(exported.statusCode, 200, exported.body);
    const backup = exported.json<{ backup: HouseholdBackupV1 }>().backup;
    assert.doesNotMatch(exported.body, /backup-two|historical|unscoped/);
    const rows = backup.tables.enrichment_fields;
    assert.equal(rows.length, 7); // Two public facts plus five private facts.
    await db.transaction(async tx => {
      const snapshot = await openHouseholdBackupStreamSnapshot(tx, householdOne);
      try {
        const ids = [];
        for await (const row of snapshot.tableCursors.enrichment_fields) ids.push(row.data.id);
        assert.deepEqual(ids, rows.map(row => row.id));
        assert.equal(snapshot.recordCounts.enrichment_fields, ids.length);
      } finally { await snapshot.close(); }
    });
    const restore = (payload: HouseholdBackupV1) => app.inject({
      method: "POST", url: "/household/backup/import", headers: headers(), payload,
    });
    const forged = structuredClone(backup);
    forged.tables.enrichment_fields.find(row => row.provider === "manual")!.provider_record_id = householdTwo;
    assert.equal((await restore(forged)).statusCode, 400);
    const web = structuredClone(backup);
    web.tables.enrichment_fields[0]!.provider = "keenable";
    assert.equal((await restore(web)).statusCode, 400);
    const replay = await restore(backup);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(replay.json().result.insertedRecords, 0);
    await db.query("UPDATE enrichment_fields SET household_id=provider_record_id WHERE provider='manual'");
    await db.query("DELETE FROM enrichment_fields WHERE household_id=$1", [householdOne]);
    for (const expected of [5, 0]) {
      const result = await restore(backup);
      assert.equal(result.statusCode, 200, result.body);
      assert.equal(result.json().result.insertedByTable.enrichment_fields, expected);
    }
    const owners = await db.query("SELECT household_id, count(*)::int AS n FROM enrichment_fields WHERE household_id IS NOT NULL GROUP BY household_id ORDER BY household_id");
    assert.deepEqual(owners.rows, [{ household_id: householdOne, n: 5 }, { household_id: householdTwo, n: 5 }]);
  });
}
