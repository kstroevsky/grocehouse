import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { globalGtin } from "../../products/productData.js";
import { openDatabase, type Database } from "../client.js";
import { requiredMigrationNames } from "../migrationManifest.js";
import { loadMigrationNames, MigrationApplyError, runMigrations } from "../migrationRunner.js";

const productionMigrationsDirectory = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../db/migrations",
);

async function migrationDirectory(context: TestContext, sql: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "grocehouse-migrations-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "001_probe.sql"), sql);
  return directory;
}

async function tableExists(db: Database, name: string): Promise<boolean> {
  const result = await db.query<{ table_name: string }>(
    "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name=$1",
    [name],
  );
  return result.rows.length > 0;
}

async function resetPostgres(db: Database): Promise<void> {
  await db.exec("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
}

async function installHistoricalMigrationState(db: Database, throughName: string): Promise<void> {
  const names = (await readdir(productionMigrationsDirectory))
    .filter((name) => name.endsWith(".sql") && name <= throughName)
    .sort();

  await db.exec(
    "CREATE TABLE schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  for (const name of names) {
    await db.exec(await readFile(resolve(productionMigrationsDirectory, name), "utf8"));
    await db.query("INSERT INTO schema_migrations(name) VALUES($1)", [name]);
  }
}

test("checked-in migration manifest matches production migration files", async () => {
  assert.deepEqual([...requiredMigrationNames], await loadMigrationNames());
});

test("production migrations apply once through the pinned PGlite transaction", async (context) => {
  const db = await openDatabase("pglite:");
  context.after(() => db.close());

  const first = await runMigrations(db);
  assert.equal(first.length, requiredMigrationNames.length);
  assert.equal(await tableExists(db, "schema_migrations"), true);
  assert.equal(await tableExists(db, "stock_movements"), true);
  assert.equal(await tableExists(db, "shopping_minimum_rules"), true);

  const markers = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM schema_migrations");
  assert.equal(markers.rows[0]?.count, requiredMigrationNames.length);
  assert.deepEqual(await runMigrations(db), []);
});

test("photo proposal provenance migration preserves previously reviewed overlap drafts", async (context) => {
  const db = await openDatabase("pglite:");
  context.after(() => db.close());
  await installHistoricalMigrationState(db, "030_stocktake_found_overlap_groups.sql");
  await db.query(
    `INSERT INTO stocktake_sessions(id,household_id,client_session_id,location_scope,created_by_member_id)
      VALUES('stocktake:upgrade','household:legacy','upgrade-stocktake','fridge','member:legacy')`,
  );
  await db.query(
    `INSERT INTO stocktake_found_items(
      id,household_id,session_id,client_item_id,source_proposal_id,overlap_group_id,
      display_name,counted_quantity,normalized_unit,evidence_observation_ids)
     VALUES('found:upgrade','household:legacy','stocktake:upgrade','upgrade-client',
      'upgrade-proposal','upgrade-group','Pears',2,'piece','["upgrade-photo"]'::jsonb)`,
  );

  assert.deepEqual(await runMigrations(db), ["031_stocktake_photo_proposal_provenance.sql", "032_printed_label_reviews.sql", "033_global_gtin_identity.sql", "034_household_invitations.sql", "035_household_owners.sql", "036_household_departures.sql"]);
  const found = await db.query<{
    overlap_group_id: string;
    counted_quantity: number | string;
  }>("SELECT overlap_group_id,counted_quantity FROM stocktake_found_items WHERE id='found:upgrade'");
  assert.equal(found.rows[0]?.overlap_group_id, "upgrade-group");
  assert.equal(Number(found.rows[0]?.counted_quantity), 2);
  assert.equal(await tableExists(db, "stocktake_photo_proposals"), true);
  assert.deepEqual(await runMigrations(db), []);
});

test("historical household, receipt ledger, and shopping data survives the remaining production migrations", async (context) => {
  const db = await openDatabase("pglite:");
  context.after(() => db.close());
  await installHistoricalMigrationState(db, "020_shopping_intents.sql");

  await db.query(
    `INSERT INTO products(id,kind,display_name,owner_household_id)
     VALUES($1,'generic',$2,'household:legacy')`,
    ["product:history", "Historical product"],
  );
  await db.query(
    `INSERT INTO receipt_sources(id,kind,original_name,sha256,created_at,household_id)
     VALUES($1,'image',$2,$3,$4,'household:legacy')`,
    ["source:history", "history.jpg", "history-sha", "2026-01-01T10:00:00.000Z"],
  );
  await db.query(
    `INSERT INTO receipt_drafts(
       id,source_id,store_name,purchased_at,currency,printed_total_minor,parser_provider,parser_version,status,household_id
     ) VALUES($1,$2,$3,$4,'EUR',499,'fixture','1','confirmed','household:legacy')`,
    ["draft:history", "source:history", "History Store", "2026-01-01T10:00:00.000Z"],
  );
  await db.query(
    `INSERT INTO operation_intents(
       id,kind,payload_hash,state,original_event_at,household_id,client_operation_id
     ) VALUES
       ($1,'confirm_purchase','hash-purchase','committed',$3,'household:legacy',$1),
       ($2,'shopping_intent_create','hash-shopping','committed',$3,'household:legacy',$2),
       ('operation:history:date','record_printed_expiry','hash-date','committed',$3,'household:legacy','initial-date')`,
    ["operation:history:purchase", "operation:history:shopping", "2026-01-01T10:00:00.000Z"],
  );
  await db.query(
    `INSERT INTO receipt_line_candidates(
       id,draft_id,sequence,raw_text,role,paid_minor,currency,product_id,confirmation_state,confirmed_operation_id
     ) VALUES($1,$2,0,$3,'stock',499,'EUR',$4,'confirmed',$5)`,
    [
      "candidate:history",
      "draft:history",
      "Historical product",
      "product:history",
      "operation:history:purchase",
    ],
  );
  await db.query(
    `INSERT INTO purchases(
       id,operation_id,receipt_draft_id,store_name,purchased_at,currency,printed_total_minor,household_id
     ) VALUES($1,$2,$3,$4,$5,'EUR',499,'household:legacy')`,
    [
      "purchase:history",
      "operation:history:purchase",
      "draft:history",
      "History Store",
      "2026-01-01T10:00:00.000Z",
    ],
  );
  await db.query(
    `INSERT INTO purchase_lines(
       id,purchase_id,source_candidate_id,sequence,raw_text,role,paid_minor,currency,product_id,acquisition_quantity,acquisition_unit
     ) VALUES($1,$2,$3,0,$4,'stock',499,'EUR',$5,2,'piece')`,
    ["purchase-line:history", "purchase:history", "candidate:history", "Historical product", "product:history"],
  );
  await db.query(
    `INSERT INTO stock_lots(
       id,product_id,purchase_line_id,acquired_quantity,remaining_quantity,normalized_unit,household_id
     ) VALUES($1,$2,$3,2,2,'piece','household:legacy')`,
    ["lot:history", "product:history", "purchase-line:history"],
  );
  await db.query(
    `INSERT INTO stock_lot_evidence(
       id,household_id,lot_id,operation_id,kind,source_kind,value_json,observed_at,recorded_by_member_id
     ) VALUES('history:date','household:legacy','lot:history','operation:history:date','printed_expiry',
       'manual_entry','{"date":"2026-03-01"}'::jsonb,'2026-01-01T10:00:00Z','member:legacy')`,
  );
  await db.query(
    `INSERT INTO stock_movements(
       id,operation_id,kind,lot_id,purchase_line_id,quantity,normalized_unit,occurred_at,household_id
     ) VALUES($1,$2,'purchase',$3,$4,2,'piece',$5,'household:legacy')`,
    [
      "movement:history",
      "operation:history:purchase",
      "lot:history",
      "purchase-line:history",
      "2026-01-01T10:00:00.000Z",
    ],
  );
  await db.query(
    `INSERT INTO shopping_intents(
       id,household_id,create_operation_id,product_id,origin_kind,origin_json,quantity,unit,quantity_status,created_by_member_id,created_at
     ) VALUES($1,'household:legacy',$2,$3,'explicit_user','{}'::jsonb,2,'piece','exact','member:legacy',$4)`,
    [
      "shopping:history",
      "operation:history:shopping",
      "product:history",
      "2026-01-01T10:00:00.000Z",
    ],
  );

  assert.deepEqual(await runMigrations(db), [
    "021_minimum_stock_rules.sql",
    "022_depletion_shopping_intents.sql",
    "023_nullable_receipt_draft_total.sql",
    "024_nullable_purchase_total.sql",
    "025_household_sessions.sql",
    "026_stocktake_observations.sql",
    "027_household_product_overrides.sql",
    "028_lot_movement_history_index.sql",
    "029_stocktake_found_items.sql",
    "030_stocktake_found_overlap_groups.sql",
    "031_stocktake_photo_proposal_provenance.sql",
    "032_printed_label_reviews.sql",
    "033_global_gtin_identity.sql",
    "034_household_invitations.sql",
    "035_household_owners.sql",
    "036_household_departures.sql",
  ]);

  const receipt = await db.query<{ id: string; status: string }>(
    "SELECT id,status FROM receipt_drafts WHERE id=$1",
    ["draft:history"],
  );
  assert.deepEqual(receipt.rows, [{ id: "draft:history", status: "confirmed" }]);
  const movement = await db.query<{ id: string; remaining_quantity: number | string }>(
    `SELECT m.id,l.remaining_quantity
       FROM stock_movements m
       JOIN stock_lots l ON l.id=m.lot_id
      WHERE m.id=$1`,
    ["movement:history"],
  );
  assert.equal(movement.rows[0]?.id, "movement:history");
  assert.equal(Number(movement.rows[0]?.remaining_quantity), 2);
  const oldLabel = await db.query("SELECT value_json FROM stock_lot_evidence WHERE lot_id='lot:history'");
  assert.deepEqual(oldLabel.rows, [{ value_json: { date: "2026-03-01" } }]);
  const shopping = await db.query<{ id: string; source_movement_id: string | null }>(
    "SELECT id,source_movement_id FROM shopping_intents WHERE id=$1",
    ["shopping:history"],
  );
  assert.deepEqual(shopping.rows, [{ id: "shopping:history", source_movement_id: null }]);
  const markers = await db.query<{ name: string }>("SELECT name FROM schema_migrations ORDER BY name");
  assert.equal(markers.rows.length, requiredMigrationNames.length);
  assert.equal(markers.rows.at(-1)?.name, requiredMigrationNames.at(-1));
});

test("PGlite rolls back DDL and marker setup together, then retries cleanly", async (context) => {
  const directory = await migrationDirectory(context, `
    CREATE TABLE migration_atomic_probe (id integer PRIMARY KEY);
    INSERT INTO migration_missing_table(id) VALUES(1);
  `);
  const db = await openDatabase("pglite:");
  context.after(() => db.close());

  await assert.rejects(runMigrations(db, directory), MigrationApplyError);
  assert.equal(await tableExists(db, "migration_atomic_probe"), false);
  assert.equal(await tableExists(db, "schema_migrations"), false);

  await writeFile(join(directory, "001_probe.sql"), "CREATE TABLE migration_atomic_probe (id integer PRIMARY KEY);");
  assert.deepEqual(await runMigrations(db, directory), ["001_probe.sql"]);
  assert.equal(await tableExists(db, "migration_atomic_probe"), true);
});

test("an unmarked pre-existing schema stops with recovery guidance and preserves data", async (context) => {
  const directory = await migrationDirectory(
    context,
    "CREATE TABLE migration_stranded_probe (id integer PRIMARY KEY, value text NOT NULL);",
  );
  const db = await openDatabase("pglite:");
  context.after(() => db.close());
  await db.exec("CREATE TABLE migration_stranded_probe (id integer PRIMARY KEY, value text NOT NULL)");
  await db.query("INSERT INTO migration_stranded_probe(id,value) VALUES(1,$1)", ["preserve-me"]);

  await assert.rejects(
    runMigrations(db, directory),
    (error) => error instanceof MigrationApplyError
      && error.migrationName === "001_probe.sql"
      && /compare the live schema and data/.test(error.message),
  );

  const rows = await db.query<{ value: string }>("SELECT value FROM migration_stranded_probe ORDER BY id");
  assert.deepEqual(rows.rows.map((row) => row.value), ["preserve-me"]);
  assert.equal(await tableExists(db, "schema_migrations"), false);
});

const postgresDatabaseUrl = process.env.GROCERIES_MIGRATION_POSTGRES_URL;

for (const [engine, url] of [["PGlite", "pglite:"], ["PostgreSQL", postgresDatabaseUrl]] as const) {
  test(`${engine} rejects conflicting global GTINs without rewriting historical identities`, { skip: !url }, async context => {
    const db = await openDatabase(url!);
    context.after(() => db.close());
    if (engine === "PostgreSQL") await resetPostgres(db);
    await installHistoricalMigrationState(db, "032_printed_label_reviews.sql");
    await db.exec(`INSERT INTO products(id,kind,display_name,barcode) VALUES
      ('first','packaged','First','036000291452'),('second','packaged','Second','0036000291452')`);
    await assert.rejects(runMigrations(db), MigrationApplyError);
    assert.deepEqual((await db.query("SELECT id, barcode FROM products ORDER BY id")).rows, [
      { id: "first", barcode: "036000291452" }, { id: "second", barcode: "0036000291452" },
    ]);

    // Simulate an explicit correction to a different packaging level, retaining both IDs.
    await db.exec("UPDATE products SET barcode='20000000000004' WHERE id='second'");
    assert.deepEqual(await runMigrations(db), ["033_global_gtin_identity.sql", "034_household_invitations.sql", "035_household_owners.sql", "036_household_departures.sql"]);
    await assert.rejects(db.exec("UPDATE products SET barcode='00-036000291452' WHERE id='second'"),
      /products_global_gtin_unique/);
    const codes = ["036000291452", "0036000291452", "00-036000291452", "20000000000004",
      "96385074", "00000096385074", "2000000000008", "0200000000004", "0400000000008",
      "200000000004", "22160195", "00000022160195", "036000291453", "36000291452", "bad"];
    const keys = await db.query("SELECT product_global_gtin(code) AS key FROM unnest($1::text[]) AS code", [codes]);
    assert.deepEqual(keys.rows.map(row => row.key), codes.map(code => {
      try { return globalGtin(code).padStart(14, "0"); } catch { return null; }
    }));
    assert.deepEqual(await runMigrations(db), []);
  });
}

test("PostgreSQL rollback hides failed migration DDL from an independent session and retry succeeds", { skip: !postgresDatabaseUrl }, async (context) => {
  const directory = await migrationDirectory(context, `
    CREATE TABLE migration_atomic_probe (id integer PRIMARY KEY);
    INSERT INTO migration_missing_table(id) VALUES(1);
  `);
  const runner = await openDatabase(postgresDatabaseUrl!);
  const observer = await openDatabase(postgresDatabaseUrl!);
  context.after(async () => {
    await runner.close();
    await observer.close();
  });
  await resetPostgres(runner);

  await assert.rejects(runMigrations(runner, directory), MigrationApplyError);
  assert.equal(await tableExists(observer, "migration_atomic_probe"), false);
  assert.equal(await tableExists(observer, "schema_migrations"), false);

  await writeFile(join(directory, "001_probe.sql"), "CREATE TABLE migration_atomic_probe (id integer PRIMARY KEY);");
  assert.deepEqual(await runMigrations(runner, directory), ["001_probe.sql"]);
  assert.equal(await tableExists(observer, "migration_atomic_probe"), true);
  const markers = await observer.query<{ count: number }>("SELECT count(*)::int AS count FROM schema_migrations");
  assert.equal(markers.rows[0]?.count, 1);
});

test("competing PostgreSQL migration runners serialize and produce one marker", { skip: !postgresDatabaseUrl }, async (context) => {
  const directory = await migrationDirectory(context, `
    SELECT pg_sleep(0.15);
    CREATE TABLE migration_concurrent_probe (id integer PRIMARY KEY);
  `);
  const firstDb = await openDatabase(postgresDatabaseUrl!);
  const secondDb = await openDatabase(postgresDatabaseUrl!);
  context.after(async () => {
    await firstDb.close();
    await secondDb.close();
  });
  await resetPostgres(firstDb);

  const results = await Promise.all([
    runMigrations(firstDb, directory),
    runMigrations(secondDb, directory),
  ]);

  assert.deepEqual(results.map((result) => result.length).sort(), [0, 1]);
  assert.equal(await tableExists(firstDb, "migration_concurrent_probe"), true);
  const markers = await firstDb.query<{ count: number }>("SELECT count(*)::int AS count FROM schema_migrations");
  assert.equal(markers.rows[0]?.count, 1);
});

test("PostgreSQL preserves a stranded unmarked schema for explicit recovery", { skip: !postgresDatabaseUrl }, async (context) => {
  const directory = await migrationDirectory(
    context,
    "CREATE TABLE migration_stranded_probe (id integer PRIMARY KEY, value text NOT NULL);",
  );
  const db = await openDatabase(postgresDatabaseUrl!);
  context.after(() => db.close());
  await resetPostgres(db);
  await db.exec("CREATE TABLE migration_stranded_probe (id integer PRIMARY KEY, value text NOT NULL)");
  await db.query("INSERT INTO migration_stranded_probe(id,value) VALUES(1,$1)", ["preserve-me"]);

  await assert.rejects(
    runMigrations(db, directory),
    (error) => error instanceof MigrationApplyError && /restore from a verified backup/.test(error.message),
  );

  const rows = await db.query<{ value: string }>("SELECT value FROM migration_stranded_probe ORDER BY id");
  assert.deepEqual(rows.rows.map((row) => row.value), ["preserve-me"]);
  assert.equal(await tableExists(db, "schema_migrations"), false);
});
