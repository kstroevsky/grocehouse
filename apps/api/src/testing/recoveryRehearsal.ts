import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { openDatabase, type Database } from "../db/client.js";
import { inspectRestoredAccess } from "../db/restoredAccess.js";
import { issueHouseholdSession } from "../household/sessionAccess.js";
import { issueInvitation, inviteNewMember, prepareInvitation } from "../household/invitations.js";
import { endMembership, registerHouseholdMember, revokeMemberSessions, setHouseholdOwner } from "../household/memberAdmin.js";
import { runMigrations } from "../db/migrationRunner.js";
import { operationStorageId, type AccessContext } from "../household/accessContext.js";
import {
  listMinimumStockRules,
  refreshMinimumStockIntents,
  upsertMinimumStockRule,
} from "../inventory/minimumStock.js";
import { createLocalReceiptMediaStore } from "../receipts/receiptMediaStore.js";
import { createExplicitShoppingIntent, listShoppingIntents } from "../shopping/shoppingList.js";

const householdId = "household:recovery-rehearsal";
const memberId = "member:recovery-rehearsal";
const productId = "product:recovery-rehearsal";
const sourceId = "source:recovery-rehearsal";
const lotId = "lot:recovery-rehearsal";
const fixtureTime = "2026-01-01T00:00:00.000Z";
const historicalTime = "2020-01-01T00:00:00.000Z";
const receiptBytes = Buffer.from("grocehouse recovery rehearsal receipt\n", "utf8");
const receiptSha256 = createHash("sha256").update(receiptBytes).digest("hex");
const access: AccessContext = { householdId, memberId };

type DatabaseKind = Database["kind"];

async function requireDatabaseKind(databaseUrl: string, expectedKind: DatabaseKind): Promise<Database> {
  const db = await openDatabase(databaseUrl);
  assert.equal(db.kind, expectedKind, `recovery rehearsal requires ${expectedKind}`);
  return db;
}

async function requirePostgres(databaseUrl: string): Promise<Database> {
  return requireDatabaseKind(databaseUrl, "postgres");
}

async function seedIdentityAndProduct(db: Database): Promise<void> {
  await db.query("INSERT INTO households(id,display_name,created_at) VALUES($1,$2,$3)", [
    householdId,
    "Recovery rehearsal household",
    fixtureTime,
  ]);
  await db.query("INSERT INTO members(id,display_name,created_at) VALUES($1,$2,$3)", [
    memberId,
    "Recovery rehearsal member",
    fixtureTime,
  ]);
  await db.query("INSERT INTO household_memberships(household_id,member_id,joined_at) VALUES($1,$2,$3)", [
    householdId,
    memberId,
    fixtureTime,
  ]);
  await db.query(
    "INSERT INTO products(id,kind,display_name,owner_household_id,created_at) VALUES($1,'generic',$2,$3,$4)",
    [productId, "Recovery apples", householdId, fixtureTime],
  );
}

async function insertCommittedOperation(
  db: Database,
  clientOperationId: string,
  kind: string,
  eventAt: string,
): Promise<string> {
  const storageOperationId = operationStorageId(householdId, clientOperationId);
  await db.query(
    `INSERT INTO operation_intents
      (id,household_id,client_operation_id,kind,payload_hash,state,result_json,original_event_at,created_at,updated_at)
     VALUES($1,$2,$3,$4,$5,'committed',$6::jsonb,$7,$7,$7)`,
    [
      storageOperationId,
      householdId,
      clientOperationId,
      kind,
      `recovery-rehearsal:${clientOperationId}`,
      JSON.stringify({ fixture: true }),
      eventAt,
    ],
  );
  return storageOperationId;
}

async function seedLedger(db: Database): Promise<void> {
  const purchaseOperationId = await insertCommittedOperation(
    db,
    "recovery-ledger-purchase-0001",
    "recovery_rehearsal_purchase",
    fixtureTime,
  );
  const consumeOperationId = await insertCommittedOperation(
    db,
    "recovery-ledger-consume-0001",
    "recovery_rehearsal_consume",
    fixtureTime,
  );
  await db.query(
    `INSERT INTO stock_lots
      (id,product_id,acquired_quantity,remaining_quantity,normalized_unit,created_at,household_id)
     VALUES($1,$2,10,2,'piece',$3,$4)`,
    [lotId, productId, fixtureTime, householdId],
  );
  await db.query(
    `INSERT INTO stock_movements
      (id,operation_id,kind,lot_id,quantity,normalized_unit,occurred_at,household_id)
     VALUES($1,$2,'purchase',$3,10,'piece',$4,$5)`,
    ["movement:recovery-purchase", purchaseOperationId, lotId, fixtureTime, householdId],
  );
  await db.query(
    `INSERT INTO stock_movements
      (id,operation_id,kind,lot_id,quantity,normalized_unit,occurred_at,household_id)
     VALUES($1,$2,'consume',$3,8,'piece',$4,$5)`,
    ["movement:recovery-consume", consumeOperationId, lotId, fixtureTime, householdId],
  );
}

async function seedMedia(db: Database, mediaRoot: string): Promise<void> {
  const mediaStore = createLocalReceiptMediaStore(mediaRoot);
  const media = await mediaStore.persist(receiptBytes, receiptSha256);
  await db.query(
    `INSERT INTO receipt_sources
      (id,kind,original_name,sha256,retention_state,created_at,household_id,
       media_storage_key,media_content_type,media_size_bytes)
     VALUES($1,'image-upload','recovery-receipt.jpg',$2,'active',$3,$4,$5,'image/jpeg',$6)`,
    [sourceId, receiptSha256, fixtureTime, householdId, media.storageKey, media.sizeBytes],
  );
}

async function seedCurrent(databaseUrl: string, mediaRoot: string, expectedKind: DatabaseKind): Promise<void> {
  const db = await requireDatabaseKind(databaseUrl, expectedKind);
  try {
    await seedIdentityAndProduct(db);
    await setHouseholdOwner(db, access);
    await registerHouseholdMember(db, { householdId, memberId: "former" }, "Former member");
    assert.equal(await endMembership(db, access, "former"), "ended");
    await issueHouseholdSession(db, access, new Date(Date.now() + 3600000));
    const invitation = await issueInvitation(db, access, 1);
    assert.ok(await prepareInvitation(db, invitation.code));
    assert.equal(typeof await inviteNewMember(db, access, "Guest"), "object");
    assert.deepEqual(await inspectRestoredAccess(db), { sessions: 1, invitations: 2, owners: 1 });
    await seedLedger(db);
    await seedMedia(db, mediaRoot);
    await insertCommittedOperation(
      db,
      "recovery-historical-operation-0001",
      "recovery_rehearsal_historical",
      historicalTime,
    );
    await upsertMinimumStockRule(db, access, productId, {
      operationId: "recovery-minimum-rule-0001",
      minimum: { value: 5, unit: "piece" },
      target: { value: 7, unit: "piece" },
      eventAt: fixtureTime,
    });
    await refreshMinimumStockIntents(db, access, {
      operationId: "recovery-minimum-refresh-0001",
      eventAt: fixtureTime,
    });
    await createExplicitShoppingIntent(db, access, {
      operationId: "recovery-explicit-intent-0001",
      productId,
      quantity: { value: 3, unit: "piece" },
      note: "recovery rehearsal",
      eventAt: fixtureTime,
    });
  } finally {
    await db.close();
  }
}

async function verifyMedia(db: Database, mediaRoot: string): Promise<void> {
  const source = await db.query<{
    media_storage_key: string;
    media_size_bytes: number | string;
    sha256: string;
  }>(
    "SELECT media_storage_key,media_size_bytes,sha256 FROM receipt_sources WHERE id=$1 AND household_id=$2",
    [sourceId, householdId],
  );
  const row = source.rows[0];
  assert.ok(row);
  assert.equal(row.sha256, receiptSha256);
  assert.equal(Number(row.media_size_bytes), receiptBytes.length);
  assert.deepEqual(await createLocalReceiptMediaStore(mediaRoot).read(row.media_storage_key, row.sha256), receiptBytes);
}

async function verifyLedgerAndReferences(db: Database): Promise<void> {
  const lot = await db.query<{ acquired: number | string; remaining: number | string }>(
    "SELECT acquired_quantity AS acquired,remaining_quantity AS remaining FROM stock_lots WHERE id=$1 AND household_id=$2",
    [lotId, householdId],
  );
  assert.equal(Number(lot.rows[0]?.acquired), 10);
  assert.equal(Number(lot.rows[0]?.remaining), 2);

  const movements = await db.query<{ kind: string; quantity: number | string }>(
    "SELECT kind,quantity FROM stock_movements WHERE lot_id=$1 AND household_id=$2 ORDER BY kind",
    [lotId, householdId],
  );
  assert.deepEqual(
    movements.rows.map((row) => [row.kind, Number(row.quantity)]),
    [["consume", 8], ["purchase", 10]],
  );

  const references = await db.query<{ count: number }>(
    `SELECT count(*)::int AS count
       FROM shopping_intents intent
       JOIN products product ON product.id=intent.product_id
       JOIN operation_intents operation ON operation.id=intent.create_operation_id
      WHERE intent.household_id=$1`,
    [householdId],
  );
  assert.equal(references.rows[0]?.count, 2);
}

async function verifyHistoricalOperation(db: Database): Promise<void> {
  const operation = await db.query<{ original_event_at: string | Date; state: string }>(
    "SELECT original_event_at,state FROM operation_intents WHERE household_id=$1 AND client_operation_id=$2",
    [householdId, "recovery-historical-operation-0001"],
  );
  assert.equal(operation.rows[0]?.state, "committed");
  assert.equal(new Date(operation.rows[0]!.original_event_at).toISOString(), historicalTime);
}

async function verifyCurrent(databaseUrl: string, mediaRoot: string, expectedKind: DatabaseKind): Promise<void> {
  const db = await requireDatabaseKind(databaseUrl, expectedKind);
  try {
    assert.deepEqual(await inspectRestoredAccess(db), { sessions: 0, invitations: 0, owners: 1 });
    assert.equal((await db.query("SELECT 1 FROM household_departures WHERE household_id=$1 AND member_id='former'", [householdId])).rows.length, 1);
    assert.equal((await db.query("SELECT 1 FROM active_household_memberships WHERE household_id=$1 AND member_id='former'", [householdId])).rows.length, 0);
    const rules = await listMinimumStockRules(db, householdId);
    assert.equal(rules.length, 1);
    assert.deepEqual(rules[0]?.minimum, { value: 5, unit: "piece" });
    assert.deepEqual(rules[0]?.target, { value: 7, unit: "piece" });

    const beforeRefresh = await listShoppingIntents(db, householdId, true);
    assert.equal(beforeRefresh.filter((intent) => intent.origin.kind === "minimum_stock").length, 1);
    assert.equal(beforeRefresh.filter((intent) => intent.origin.kind === "explicit_user").length, 1);
    const minimumBefore = beforeRefresh.find((intent) => intent.origin.kind === "minimum_stock");
    assert.deepEqual(minimumBefore?.quantity, { value: 5, unit: "piece" });

    await verifyLedgerAndReferences(db);
    await verifyHistoricalOperation(db);
    await verifyMedia(db, mediaRoot);

    await refreshMinimumStockIntents(db, access, {
      operationId: "recovery-minimum-refresh-after-restore-0001",
      eventAt: "2026-01-02T00:00:00.000Z",
    });
    const afterRefresh = await listShoppingIntents(db, householdId, true);
    assert.equal(afterRefresh.filter((intent) => intent.origin.kind === "minimum_stock").length, 1);
    assert.equal(afterRefresh.filter((intent) => intent.origin.kind === "explicit_user").length, 1);
    assert.deepEqual(
      afterRefresh.find((intent) => intent.origin.kind === "minimum_stock")?.quantity,
      { value: 5, unit: "piece" },
    );
  } finally {
    await db.close();
  }
}

async function seedLegacy(databaseUrl: string, mediaRoot: string): Promise<void> {
  const db = await requirePostgres(databaseUrl);
  try {
    await seedIdentityAndProduct(db);
    await seedLedger(db);
    await seedMedia(db, mediaRoot);
    const explicitOperationId = await insertCommittedOperation(
      db,
      "legacy-explicit-intent-0001",
      "shopping_intent_create_explicit",
      historicalTime,
    );
    await insertCommittedOperation(
      db,
      "recovery-historical-operation-0001",
      "recovery_rehearsal_historical",
      historicalTime,
    );
    await db.query(
      `INSERT INTO shopping_intents
        (id,household_id,create_operation_id,product_id,origin_kind,origin_json,
         quantity,unit,quantity_status,state,created_by_member_id,created_at,updated_at)
       VALUES($1,$2,$3,$4,'explicit_user',$5::jsonb,3,'piece','exact','active',$6,$7,$7)`,
      [
        "shopping:legacy-recovery-intent",
        householdId,
        explicitOperationId,
        productId,
        JSON.stringify({ kind: "explicit_user", note: "legacy recovery rehearsal" }),
        memberId,
        historicalTime,
      ],
    );
  } finally {
    await db.close();
  }
}

async function verifyLegacy(databaseUrl: string, mediaRoot: string): Promise<void> {
  const db = await requirePostgres(databaseUrl);
  try {
    const migrations = await db.query<{ name: string }>(
      "SELECT name FROM schema_migrations WHERE name IN ('021_minimum_stock_rules.sql','022_depletion_shopping_intents.sql') ORDER BY name",
    );
    assert.deepEqual(migrations.rows.map((row) => row.name), [
      "021_minimum_stock_rules.sql",
      "022_depletion_shopping_intents.sql",
    ]);
    const legacyIntent = await listShoppingIntents(db, householdId, true);
    assert.equal(legacyIntent.length, 1);
    assert.equal(legacyIntent[0]?.origin.kind, "explicit_user");
    await verifyMedia(db, mediaRoot);
    await verifyHistoricalOperation(db);

    await upsertMinimumStockRule(db, access, productId, {
      operationId: "legacy-restored-minimum-rule-0001",
      minimum: { value: 5, unit: "piece" },
      target: { value: 7, unit: "piece" },
      eventAt: "2026-01-02T00:00:00.000Z",
    });
    await refreshMinimumStockIntents(db, access, {
      operationId: "legacy-restored-minimum-refresh-0001",
      eventAt: "2026-01-02T00:00:00.000Z",
    });
    const restoredIntents = await listShoppingIntents(db, householdId, true);
    assert.equal(restoredIntents.filter((intent) => intent.origin.kind === "explicit_user").length, 1);
    assert.equal(restoredIntents.filter((intent) => intent.origin.kind === "minimum_stock").length, 1);
  } finally {
    await db.close();
  }
}

async function verifyMediaFailure(
  databaseUrl: string,
  mediaRoot: string,
  mode: "missing" | "corrupt",
  expectedKind: DatabaseKind,
): Promise<void> {
  const db = await requireDatabaseKind(databaseUrl, expectedKind);
  try {
    const source = await db.query<{ media_storage_key: string; sha256: string }>(
      "SELECT media_storage_key,sha256 FROM receipt_sources WHERE id=$1 AND household_id=$2",
      [sourceId, householdId],
    );
    const row = source.rows[0];
    assert.ok(row);
    const path = resolve(mediaRoot, row.media_storage_key);
    if (mode === "missing") await unlink(path);
    else await writeFile(path, "corrupt receipt media", "utf8");

    try {
      await createLocalReceiptMediaStore(mediaRoot).read(row.media_storage_key, row.sha256);
      assert.fail(`expected ${mode} media verification to fail`);
    } catch (error) {
      if (mode === "missing") {
        assert.equal((error as NodeJS.ErrnoException).code, "ENOENT");
      } else {
        assert.match(error instanceof Error ? error.message : String(error), /failed hash verification/i);
      }
    }
  } finally {
    await db.close();
  }
}

async function migrateDirectory(databaseUrl: string, directory: string): Promise<void> {
  const db = await requirePostgres(databaseUrl);
  try {
    await runMigrations(db, directory);
  } finally {
    await db.close();
  }
}

const [mode, databaseUrl, argument, databaseKindArgument = "postgres"] = process.argv.slice(2);
assert.ok(mode, "recovery rehearsal mode is required");
assert.ok(databaseUrl, "recovery rehearsal database URL is required");
assert.ok(argument, "recovery rehearsal media root or migration directory is required");
assert.ok(
  databaseKindArgument === "postgres" || databaseKindArgument === "pglite",
  "recovery rehearsal database kind must be postgres or pglite",
);
const databaseKind: DatabaseKind = databaseKindArgument;

switch (mode) {
  case "seed-current":
    await seedCurrent(databaseUrl, argument, databaseKind);
    break;
  case "revoke-after-snapshot":
  case "verify-restored-access": {
    const db = await requireDatabaseKind(databaseUrl, databaseKind);
    try {
      if (mode === "revoke-after-snapshot") {
        assert.equal(await revokeMemberSessions(db, access), 1);
        assert.deepEqual(await inspectRestoredAccess(db), { sessions: 0, invitations: 0, owners: 1 });
      } else {
        assert.deepEqual(await inspectRestoredAccess(db), { sessions: 1, invitations: 2, owners: 1 });
        assert.equal((await db.query("SELECT 1 FROM household_invitations WHERE claim_hash IS NOT NULL")).rows.length, 1);
      }
    } finally {
      await db.close();
    }
    break;
  }
  case "verify-current":
    await verifyCurrent(databaseUrl, argument, databaseKind);
    break;
  case "seed-legacy":
    await seedLegacy(databaseUrl, argument);
    break;
  case "verify-legacy":
    await verifyLegacy(databaseUrl, argument);
    break;
  case "verify-media-missing":
    await verifyMediaFailure(databaseUrl, argument, "missing", databaseKind);
    break;
  case "verify-media-corrupt":
    await verifyMediaFailure(databaseUrl, argument, "corrupt", databaseKind);
    break;
  case "migrate-directory":
    await migrateDirectory(databaseUrl, argument);
    break;
  default:
    throw new Error(`Unknown recovery rehearsal mode: ${mode}`);
}

console.log(`recovery rehearsal ${mode} passed`);
