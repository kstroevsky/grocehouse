import { invalidReviewReferences, reviewColumns, reviewTables, validateStocktakeReview, type ReviewTable } from "./stocktakeTransfer.js";
import type { Database, DatabaseSession } from "../db/client.js";
import { LEGACY_HOUSEHOLD_ID, LEGACY_MEMBER_ID } from "./accessContext.js";
import type { ReceiptMediaStore } from "../receipts/receiptMediaStore.js";
import { canonicalJson } from "../canonicalJson.js";
import {
  backupFieldOwner,
  HOUSEHOLD_BACKUP_TABLES,
  type HouseholdBackupRow,
  type HouseholdBackupTable,
  type HouseholdBackupV1,
} from "./householdBackup.js";
import {
  HOUSEHOLD_TRANSFER_STOCKTAKE_OBSERVATION_TABLE,
  HOUSEHOLD_TRANSFER_V3_STOCKTAKE_OBSERVATION_COLUMNS,
  householdTransferLogicalBackup,
  validateHouseholdTransferMedia,
  validateDepartures,
  householdTransferStocktakeObservations,
  type HouseholdTransferBackup,
} from "./householdTransferBackup.js";
import { HOUSEHOLD_BACKUP_V1_TABLE_SCHEMAS } from "./householdBackupV1Schema.js";
import { StagedRetainedMediaPayload, streamStagedRetainedMedia } from "./householdTransferImportJson.js";
import type { HouseholdTransferImportReader } from "./householdTransferStoreShared.js";

interface LiveTableSchema {
  columns: Set<string>;
  columnTypes: Map<string, string>;
  primaryKey: string[];
}

export interface HouseholdBackupImportResult {
  insertedRecords: number;
  existingRecords: number;
  insertedByTable: Record<HouseholdBackupTable, number>;
  existingByTable: Record<HouseholdBackupTable, number>;
}

export interface HouseholdTransferImportResult extends HouseholdBackupImportResult {
  legacyStocktakeEvidenceMissing?: true;
  insertedByTable: HouseholdBackupImportResult["insertedByTable"] & {
    stocktake_observations: number;
    stocktake_photo_proposals: number;
    stocktake_found_items: number;
  };
  existingByTable: HouseholdBackupImportResult["existingByTable"] & {
    stocktake_observations: number;
    stocktake_photo_proposals: number;
    stocktake_found_items: number;
  };
}

export class HouseholdBackupImportConflictError extends Error {}
export class HouseholdBackupSchemaError extends Error {}

async function collectMediaStream(chunks: AsyncIterable<Buffer>, expectedSizeBytes: number): Promise<Buffer> {
  const buffers: Buffer[] = [];
  let sizeBytes = 0;
  for await (const chunk of chunks) {
    sizeBytes += chunk.length;
    if (sizeBytes > expectedSizeBytes) {
      throw new HouseholdBackupSchemaError("Transfer media stream exceeds its declared size");
    }
    buffers.push(Buffer.from(chunk));
  }
  if (sizeBytes !== expectedSizeBytes) {
    throw new HouseholdBackupSchemaError("Transfer media stream does not match its declared size");
  }
  return Buffer.concat(buffers, sizeBytes);
}

function blankCounts(): Record<HouseholdBackupTable, number> {
  return Object.fromEntries(HOUSEHOLD_BACKUP_TABLES.map((table) => [table, 0])) as unknown as Record<
    HouseholdBackupTable,
    number
  >;
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

async function loadTableSchemas(db: DatabaseSession): Promise<Record<HouseholdBackupTable, LiveTableSchema>> {
  const columns = await db.query<{
    table_name: string;
    column_name: string;
    data_type: string;
    ordinal_position: number;
  }>(
    `SELECT table_name,column_name,data_type,ordinal_position
       FROM information_schema.columns
      WHERE table_schema='public' AND table_name=ANY($1::text[])
      ORDER BY table_name,ordinal_position`,
    [HOUSEHOLD_BACKUP_TABLES],
  );
  const primaryKeys = await db.query<{
    table_name: string;
    column_name: string;
    ordinal_position: number;
  }>(
    `SELECT tc.table_name,kcu.column_name,kcu.ordinal_position
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON kcu.constraint_name=tc.constraint_name
        AND kcu.constraint_schema=tc.constraint_schema
        AND kcu.table_name=tc.table_name
      WHERE tc.table_schema='public'
        AND tc.constraint_type='PRIMARY KEY'
        AND tc.table_name=ANY($1::text[])
      ORDER BY tc.table_name,kcu.ordinal_position`,
    [HOUSEHOLD_BACKUP_TABLES],
  );

  const schemas = {} as Record<HouseholdBackupTable, LiveTableSchema>;
  for (const table of HOUSEHOLD_BACKUP_TABLES) {
    schemas[table] = { columns: new Set(), columnTypes: new Map(), primaryKey: [] };
  }
  for (const row of columns.rows) {
    if (HOUSEHOLD_BACKUP_TABLES.includes(row.table_name as HouseholdBackupTable)) {
      const schema = schemas[row.table_name as HouseholdBackupTable];
      schema.columns.add(row.column_name);
      schema.columnTypes.set(row.column_name, row.data_type);
    }
  }
  for (const row of primaryKeys.rows) {
    if (HOUSEHOLD_BACKUP_TABLES.includes(row.table_name as HouseholdBackupTable)) {
      schemas[row.table_name as HouseholdBackupTable].primaryKey.push(row.column_name);
    }
  }
  for (const table of HOUSEHOLD_BACKUP_TABLES) {
    const live = schemas[table];
    const frozen = HOUSEHOLD_BACKUP_V1_TABLE_SCHEMAS[table];
    if (live.columns.size === 0) throw new HouseholdBackupSchemaError(`Backup table ${table} is missing`);
    const missingColumns = frozen.columns.filter((column) => !live.columns.has(column));
    if (missingColumns.length > 0) {
      throw new HouseholdBackupSchemaError(
        `Backup table ${table} is missing format-v1 columns: ${missingColumns.join(",")}`,
      );
    }
    if (
      live.primaryKey.length !== frozen.primaryKey.length ||
      live.primaryKey.some((column, index) => column !== frozen.primaryKey[index])
    ) {
      throw new HouseholdBackupSchemaError(`Backup table ${table} primary key is incompatible with format v1`);
    }
  }
  return schemas;
}

function validateRowShape(table: HouseholdBackupTable, row: HouseholdBackupRow, index: number): void {
  const actual = Object.keys(row).sort();
  const expected = [...HOUSEHOLD_BACKUP_V1_TABLE_SCHEMAS[table].columns].sort();
  if (actual.length !== expected.length || actual.some((column, position) => column !== expected[position])) {
    throw new HouseholdBackupSchemaError(`Backup ${table}[${index}] columns do not match format v1`);
  }
}

function primaryKeyValues(table: HouseholdBackupTable, row: HouseholdBackupRow): unknown[] {
  return HOUSEHOLD_BACKUP_V1_TABLE_SCHEMAS[table].primaryKey.map((column) => {
    const value = row[column];
    if (value === null || value === undefined) {
      throw new HouseholdBackupSchemaError(`Backup ${table}.${column} primary key is missing`);
    }
    return value;
  });
}

function primaryKeyLabel(table: HouseholdBackupTable, row: HouseholdBackupRow): string {
  return HOUSEHOLD_BACKUP_V1_TABLE_SCHEMAS[table].primaryKey
    .map((column) => `${column}=${String(row[column])}`)
    .join(",");
}

function orderSelfReferentialRows(
  table: HouseholdBackupTable,
  rows: readonly HouseholdBackupRow[],
  referenceField: string,
): HouseholdBackupRow[] {
  const byId = new Map<string, HouseholdBackupRow>();
  for (const row of rows) {
    if (typeof row.id === "string") byId.set(row.id, row);
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const ordered: HouseholdBackupRow[] = [];

  function visit(row: HouseholdBackupRow): void {
    const id = typeof row.id === "string" ? row.id : undefined;
    if (!id || visited.has(id)) return;
    if (visiting.has(id)) throw new HouseholdBackupSchemaError(`Backup ${table} contains a cyclic ${referenceField} chain`);
    visiting.add(id);
    const reference = row[referenceField];
    if (typeof reference === "string") {
      const dependency = byId.get(reference);
      if (dependency) visit(dependency);
    }
    visiting.delete(id);
    visited.add(id);
    ordered.push(row);
  }

  for (const row of rows) visit(row);
  return ordered;
}

function rowsForInsert(table: HouseholdBackupTable, rows: readonly HouseholdBackupRow[]): readonly HouseholdBackupRow[] {
  if (table === "receipt_drafts") return orderSelfReferentialRows(table, rows, "duplicate_match_draft_id");
  if (table === "stock_movements") return orderSelfReferentialRows(table, rows, "reverses_movement_id");
  return rows;
}

async function pristineLegacySeedDestination(db: DatabaseSession): Promise<boolean> {
  const identity = await db.query<{
    household_count: number | string;
    household_display_name: string | null;
    member_count: number | string;
    member_display_name: string | null;
    membership_count: number | string;
  }>(
    `SELECT
       (SELECT count(*)::int FROM households) AS household_count,
       (SELECT display_name FROM households WHERE id=$1) AS household_display_name,
       (SELECT count(*)::int FROM members) AS member_count,
       (SELECT display_name FROM members WHERE id=$2) AS member_display_name,
       (SELECT count(*)::int FROM household_memberships) AS membership_count`,
    [LEGACY_HOUSEHOLD_ID, LEGACY_MEMBER_ID],
  );
  const row = identity.rows[0];
  if (
    !row
    || Number(row.household_count) !== 1
    || row.household_display_name !== "Legacy household"
    || Number(row.member_count) !== 1
    || row.member_display_name !== "Legacy member"
    || Number(row.membership_count) !== 1
  ) {
    return false;
  }

  const membership = await db.query<{ present: boolean }>(
    `SELECT EXISTS(
       SELECT 1 FROM household_memberships WHERE household_id=$1 AND member_id=$2
     ) AS present`,
    [LEGACY_HOUSEHOLD_ID, LEGACY_MEMBER_ID],
  );
  if (!membership.rows[0]?.present) return false;

  for (const table of HOUSEHOLD_BACKUP_TABLES) {
    if (table === "households" || table === "members" || table === "household_memberships") continue;
    const populated = await db.query<{ present: boolean }>(
      `SELECT EXISTS(SELECT 1 FROM ${quoteIdentifier(table)}) AS present`,
    );
    if (populated.rows[0]?.present) return false;
  }
  return true;
}

async function replacePristineLegacySeedRows(db: DatabaseSession, backup: HouseholdBackupV1): Promise<void> {
  if (backup.householdId !== LEGACY_HOUSEHOLD_ID || !(await pristineLegacySeedDestination(db))) return;

  const household = backup.tables.households.find((row) => row.id === LEGACY_HOUSEHOLD_ID);
  const member = backup.tables.members.find((row) => row.id === LEGACY_MEMBER_ID);
  const membership = backup.tables.household_memberships.find(
    (row) => row.household_id === LEGACY_HOUSEHOLD_ID && row.member_id === LEGACY_MEMBER_ID,
  );
  if (!household || !member || !membership) return;

  await db.query(
    "UPDATE households SET display_name=$1, created_at=$2 WHERE id=$3",
    [household.display_name, household.created_at, LEGACY_HOUSEHOLD_ID],
  );
  await db.query(
    "UPDATE members SET display_name=$1, created_at=$2 WHERE id=$3",
    [member.display_name, member.created_at, LEGACY_MEMBER_ID],
  );
  await db.query(
    "UPDATE household_memberships SET joined_at=$1 WHERE household_id=$2 AND member_id=$3",
    [membership.joined_at, LEGACY_HOUSEHOLD_ID, LEGACY_MEMBER_ID],
  );
}

async function existingRow(
  db: DatabaseSession,
  table: HouseholdBackupTable,
  row: HouseholdBackupRow,
): Promise<HouseholdBackupRow | undefined> {
  const schema = HOUSEHOLD_BACKUP_V1_TABLE_SCHEMAS[table];
  const where = schema.primaryKey.map((column, index) => `${quoteIdentifier(column)}=$${index + 1}`).join(" AND ");
  const columns = (table === "enrichment_fields" ? [...schema.columns, "household_id"] : schema.columns).map(quoteIdentifier).join(",");
  const result = await db.query<{ data: HouseholdBackupRow }>(
    `SELECT to_jsonb(existing_v1) AS data
       FROM (SELECT ${columns} FROM ${quoteIdentifier(table)} WHERE ${where}) existing_v1`,
    primaryKeyValues(table, row),
  );
  const existing = result.rows[0]?.data;
  if (table === "enrichment_fields" && existing?.provider === "manual" && existing.household_id === null) {
    existing.household_id = existing.provider_record_id;
  }
  return existing;
}

async function insertRow(
  db: DatabaseSession,
  table: HouseholdBackupTable,
  row: HouseholdBackupRow,
  liveSchema: LiveTableSchema,
): Promise<void> {
  const frozen = HOUSEHOLD_BACKUP_V1_TABLE_SCHEMAS[table].columns;
  const columns = table === "enrichment_fields" ? [...frozen, "household_id"] : frozen;
  const placeholders = columns.map((column, index) => {
    const type = liveSchema.columnTypes.get(column);
    return type === "json" || type === "jsonb"
      ? `$${index + 1}::${type}`
      : `$${index + 1}`;
  }).join(",");
  await db.query(
    `INSERT INTO ${quoteIdentifier(table)}(${columns.map(quoteIdentifier).join(",")}) VALUES(${placeholders})`,
    columns.map((column) => {
      const value = row[column];
      const type = liveSchema.columnTypes.get(column);
      return (type === "json" || type === "jsonb") && value !== null && value !== undefined
        ? JSON.stringify(value)
        : value;
    }),
  );
}

function validateStocktakeObservationImportRow(row: HouseholdBackupRow, index: number): void {
  const actual = Object.keys(row).sort();
  const expected = [...HOUSEHOLD_TRANSFER_V3_STOCKTAKE_OBSERVATION_COLUMNS].sort();
  if (actual.length !== expected.length || actual.some((column, position) => column !== expected[position])) {
    throw new HouseholdBackupSchemaError(
      `Backup ${HOUSEHOLD_TRANSFER_STOCKTAKE_OBSERVATION_TABLE}[${index}] columns do not match format v3`,
    );
  }
  if (row.id === null || row.id === undefined) {
    throw new HouseholdBackupSchemaError(
      `Backup ${HOUSEHOLD_TRANSFER_STOCKTAKE_OBSERVATION_TABLE}.id primary key is missing`,
    );
  }
}

async function loadStocktakeObservationSchema(db: DatabaseSession): Promise<LiveTableSchema> {
  const columns = await db.query<{ column_name: string; data_type: string; ordinal_position: number }>(
    `SELECT column_name,data_type,ordinal_position
       FROM information_schema.columns
      WHERE table_schema='public' AND table_name=$1
      ORDER BY ordinal_position`,
    [HOUSEHOLD_TRANSFER_STOCKTAKE_OBSERVATION_TABLE],
  );
  const primaryKeys = await db.query<{ column_name: string; ordinal_position: number }>(
    `SELECT kcu.column_name,kcu.ordinal_position
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON kcu.constraint_name=tc.constraint_name
        AND kcu.constraint_schema=tc.constraint_schema
        AND kcu.table_name=tc.table_name
      WHERE tc.table_schema='public'
        AND tc.constraint_type='PRIMARY KEY'
        AND tc.table_name=$1
      ORDER BY kcu.ordinal_position`,
    [HOUSEHOLD_TRANSFER_STOCKTAKE_OBSERVATION_TABLE],
  );
  const schema: LiveTableSchema = {
    columns: new Set(columns.rows.map((row) => row.column_name)),
    columnTypes: new Map(columns.rows.map((row) => [row.column_name, row.data_type])),
    primaryKey: primaryKeys.rows.map((row) => row.column_name),
  };
  if (schema.columns.size === 0) {
    throw new HouseholdBackupSchemaError(
      `Backup table ${HOUSEHOLD_TRANSFER_STOCKTAKE_OBSERVATION_TABLE} is missing`,
    );
  }
  const missingColumns = HOUSEHOLD_TRANSFER_V3_STOCKTAKE_OBSERVATION_COLUMNS.filter(
    (column) => !schema.columns.has(column),
  );
  if (missingColumns.length > 0) {
    throw new HouseholdBackupSchemaError(
      `Backup table ${HOUSEHOLD_TRANSFER_STOCKTAKE_OBSERVATION_TABLE} is missing format-v3 columns: ${missingColumns.join(",")}`,
    );
  }
  if (schema.primaryKey.length !== 1 || schema.primaryKey[0] !== "id") {
    throw new HouseholdBackupSchemaError(
      `Backup table ${HOUSEHOLD_TRANSFER_STOCKTAKE_OBSERVATION_TABLE} primary key is incompatible with format v3`,
    );
  }
  return schema;
}

async function existingStocktakeObservation(
  db: DatabaseSession,
  row: HouseholdBackupRow,
): Promise<HouseholdBackupRow | undefined> {
  const columns = HOUSEHOLD_TRANSFER_V3_STOCKTAKE_OBSERVATION_COLUMNS.map(quoteIdentifier).join(",");
  const result = await db.query<{ data: HouseholdBackupRow }>(
    `SELECT to_jsonb(existing_v3) AS data
       FROM (
         SELECT ${columns}
           FROM ${quoteIdentifier(HOUSEHOLD_TRANSFER_STOCKTAKE_OBSERVATION_TABLE)}
          WHERE id=$1
       ) existing_v3`,
    [row.id],
  );
  return result.rows[0]?.data;
}

async function assertStocktakeObservationIdentityAvailable(
  db: DatabaseSession,
  row: HouseholdBackupRow,
): Promise<void> {
  const existing = await db.query<{ id: string }>(
    `SELECT id
       FROM stocktake_observations
      WHERE session_id=$1 AND client_observation_id=$2`,
    [row.session_id, row.client_observation_id],
  );
  const existingId = existing.rows[0]?.id;
  if (existingId && existingId !== row.id) {
    throw new HouseholdBackupImportConflictError(
      `Backup stocktake_observations conflicts with existing session_id=${String(row.session_id)},client_observation_id=${String(row.client_observation_id)}`,
    );
  }
}

async function insertStocktakeObservation(
  db: DatabaseSession,
  row: HouseholdBackupRow,
): Promise<void> {
  const columns = HOUSEHOLD_TRANSFER_V3_STOCKTAKE_OBSERVATION_COLUMNS;
  const placeholders = columns.map((_, index) => `$${index + 1}`).join(",");
  await db.query(
    `INSERT INTO ${quoteIdentifier(HOUSEHOLD_TRANSFER_STOCKTAKE_OBSERVATION_TABLE)}
       (${columns.map(quoteIdentifier).join(",")})
     VALUES(${placeholders})`,
    columns.map((column) => row[column]),
  );
}

async function importStocktakeObservations(
  db: DatabaseSession,
  rows: readonly HouseholdBackupRow[],
): Promise<{ inserted: number; existing: number }> {
  if (rows.length === 0) return { inserted: 0, existing: 0 };
  await loadStocktakeObservationSchema(db);
  const seenIds = new Set<string>();
  const missing: HouseholdBackupRow[] = [];
  let existingCount = 0;
  for (const [index, row] of rows.entries()) {
    validateStocktakeObservationImportRow(row, index);
    const id = String(row.id);
    if (seenIds.has(id)) {
      throw new HouseholdBackupSchemaError("Backup stocktake_observations contains a duplicate primary key");
    }
    seenIds.add(id);
    const existing = await existingStocktakeObservation(db, row);
    if (existing) {
      if (canonicalJson(existing) !== canonicalJson(row)) {
        throw new HouseholdBackupImportConflictError(`Backup stocktake_observations conflicts with existing id=${id}`);
      }
      existingCount += 1;
      continue;
    }
    await assertStocktakeObservationIdentityAvailable(db, row);
    missing.push(row);
  }
  for (const row of missing) await insertStocktakeObservation(db, row);
  return { inserted: missing.length, existing: existingCount };
}

async function importHouseholdBackupTransaction(
  tx: DatabaseSession,
  backup: HouseholdBackupV1,
  beforeCommit?: () => Promise<void>,
): Promise<HouseholdBackupImportResult> {
    const liveSchemas = await loadTableSchemas(tx);
    await replacePristineLegacySeedRows(tx, backup);
    const existingByTable = blankCounts();
    const insertedByTable = blankCounts();
    const missing = new Map<HouseholdBackupTable, HouseholdBackupRow[]>();

    for (const table of HOUSEHOLD_BACKUP_TABLES) {
      const seenPrimaryKeys = new Set<string>();
      const missingRows: HouseholdBackupRow[] = [];
      for (const [index, row] of backup.tables[table].entries()) {
        validateRowShape(table, row, index);
        const key = canonicalJson(primaryKeyValues(table, row));
        if (seenPrimaryKeys.has(key)) {
          throw new HouseholdBackupSchemaError(`Backup ${table} contains a duplicate primary key`);
        }
        seenPrimaryKeys.add(key);
        const restored = table === "enrichment_fields"
          ? { ...row, household_id: backupFieldOwner(row, backup.householdId) } : row;
        const existing = await existingRow(tx, table, row);
        if (!existing) {
          missingRows.push(restored);
          continue;
        }
        if (canonicalJson(existing) !== canonicalJson(restored)) {
          throw new HouseholdBackupImportConflictError(
            `Backup ${table} conflicts with existing ${primaryKeyLabel(table, row)}`,
          );
        }
        existingByTable[table] += 1;
      }
      missing.set(table, missingRows);
    }

    // Check both the incoming set and other IDs already in the catalog.
    const codes = missing.get("products")?.flatMap(row => typeof row.barcode === "string" ? [row.barcode] : []);
    if (codes?.length) {
      const conflicts = await tx.query(`
        WITH incoming AS (
          SELECT code, product_global_gtin(code) AS gtin FROM unnest($1::text[]) AS code
        )
        SELECT 1 FROM incoming i
        WHERE EXISTS (SELECT 1 FROM products p WHERE p.barcode=i.code OR product_global_gtin(p.barcode)=i.gtin)
        UNION ALL
        SELECT 1 FROM incoming GROUP BY gtin, CASE WHEN gtin IS NULL THEN code END HAVING count(*) > 1
        LIMIT 1`, [codes]);
      if (conflicts.rows.length) {
        throw new HouseholdBackupImportConflictError("Different product IDs share a barcode. Review before importing.");
      }
    }

    // Confirmed receipt candidates reference operation intents. Preserve the
    // versioned backup table order for serialization, but insert their parent first.
    const insertOrder: HouseholdBackupTable[] = HOUSEHOLD_BACKUP_TABLES.filter((table) => table !== "operation_intents");
    insertOrder.splice(insertOrder.indexOf("receipt_line_candidates"), 0, "operation_intents");
    for (const table of insertOrder) {
      const rows = rowsForInsert(table, missing.get(table) ?? []);
      for (const row of rows) {
        await insertRow(tx, table, row, liveSchemas[table]);
        insertedByTable[table] += 1;
      }
    }

    await beforeCommit?.();

    return {
      insertedRecords: Object.values(insertedByTable).reduce((total, count) => total + count, 0),
      existingRecords: Object.values(existingByTable).reduce((total, count) => total + count, 0),
      insertedByTable,
      existingByTable,
    };
}

export async function importHouseholdBackup(db: Database, backup: HouseholdBackupV1): Promise<HouseholdBackupImportResult> {
  return db.transaction(async (tx) => {
    await tx.exec("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
    await tx.query("SELECT id FROM households WHERE id=$1 FOR UPDATE", [backup.householdId]);
    return importHouseholdBackupTransaction(tx, backup);
  });
}

async function importReviewRows(tx: DatabaseSession, table: ReviewTable, rows: HouseholdBackupRow[]) {
  const columns = reviewColumns[table].join(",");
  const input = `jsonb_populate_recordset(NULL::${table}, $1::jsonb)`;
  const same = reviewColumns[table].map(column => `stored.${column} IS NOT DISTINCT FROM src.${column}`).join(" AND ");
  const identity = table === "stocktake_found_items"
    ? "stored.id=src.id"
    : "stored.session_id=src.session_id AND stored.proposal_id=src.proposal_id";
  let inserted = 0;
  for (let start = 0; start < rows.length; start += 64) {
    const batch = rows.slice(start, start + 64);
    const params = [JSON.stringify(batch)];
    const result = await tx.query(
      `INSERT INTO ${table} (${columns}) SELECT ${columns} FROM ${input} ON CONFLICT DO NOTHING RETURNING 1`,
      params,
    );
    inserted += result.rows.length;
    if (result.rows.length === batch.length) continue;
    // A conflict may be on an alternate active-item key. Only exact replays are safe.
    const conflict = await tx.query(
      `SELECT 1 FROM ${input} src WHERE NOT EXISTS (
         SELECT 1 FROM ${table} stored WHERE ${identity} AND ${same}
       ) LIMIT 1`, params,
    );
    if (conflict.rows.length) throw new HouseholdBackupImportConflictError(`Backup ${table} conflicts with existing review`);
  }
  return inserted;
}

export async function importHouseholdTransferBackup(
  db: Database,
  mediaStore: ReceiptMediaStore,
  backup: HouseholdTransferBackup,
  staged?: { archive: HouseholdTransferImportReader; recheckAccess(tx: DatabaseSession): Promise<void> },
): Promise<HouseholdTransferImportResult> {
  const review = backup.formatVersion >= 6
    ? validateStocktakeReview(backup.householdId, backup.tables, backup.recordCounts)
    : { stocktake_photo_proposals: [], stocktake_found_items: [] };
  const logical = householdTransferLogicalBackup(backup);
  const departed = backup.formatVersion === 7
    ? validateDepartures(backup.departedMemberIds, logical.tables.household_memberships, backup.pendingState.memberId) : [];
  const stocktakeObservations = householdTransferStocktakeObservations(backup);
  // Validate all objects before external writes. Content-addressed media may be
  // safely reused on retry if a later persistence or database operation fails.
  validateHouseholdTransferMedia(backup);
  for (const object of backup.media.objects) {
    let persisted;
    if (object.bytesBase64 instanceof StagedRetainedMediaPayload) {
      if (!staged) {
        throw new HouseholdBackupSchemaError("Staged transfer media requires its source archive reader");
      }
      const chunks = streamStagedRetainedMedia(staged.archive, object.bytesBase64);
      persisted = mediaStore.persistStream
        ? await mediaStore.persistStream(chunks, object.sha256, object.sizeBytes)
        : await mediaStore.persist(await collectMediaStream(chunks, object.sizeBytes), object.sha256);
    } else {
      persisted = await mediaStore.persist(Buffer.from(object.bytesBase64, "base64"), object.sha256);
    }
    if (persisted.storageKey !== object.storageKey || persisted.sizeBytes !== object.sizeBytes) {
      throw new HouseholdBackupSchemaError("Transfer media store did not preserve the archive media identity");
    }
  }
  return db.transaction(async (tx) => {
    await tx.exec("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
    await tx.query("SELECT id FROM households WHERE id=$1 FOR UPDATE", [logical.householdId]);
    // A staged upload may have outlived its caller's access while restoring media.
    if (staged) await staged.recheckAccess(tx);
    // A transfer can restore historical members but cannot revoke live access.
    if (departed.length) {
      const active = await tx.query(
        "SELECT 1 FROM active_household_memberships WHERE household_id=$1 AND member_id=ANY($2::text[]) LIMIT 1",
        [logical.householdId, departed],
      );
      if (active.rows.length) throw new HouseholdBackupImportConflictError("Departed member is active at destination");
    }
    const inserted = { stocktake_observations: 0, stocktake_photo_proposals: 0, stocktake_found_items: 0 };
    const existing = { ...inserted };
    const base = await importHouseholdBackupTransaction(tx, logical, async () => {
      if (departed.length) {
        await tx.query(
          `INSERT INTO household_departures(household_id,member_id)
           SELECT $1,id FROM unnest($2::text[]) AS ids(id) ON CONFLICT DO NOTHING`,
          [logical.householdId, departed],
        );
      }
      const observations = await importStocktakeObservations(tx, stocktakeObservations);
      inserted.stocktake_observations = observations.inserted;
      existing.stocktake_observations = observations.existing;
      for (const table of reviewTables) {
        inserted[table] = await importReviewRows(tx, table, review[table]);
        existing[table] = review[table].length - inserted[table];
      }
      if (backup.formatVersion >= 6 && logical.tables.stocktake_sessions.length
        && await invalidReviewReferences(tx, logical.householdId, logical.tables.stocktake_sessions.map(row => row.id))) {
        throw new HouseholdBackupImportConflictError("Backup conflicts with existing stocktake evidence");
      }
    });
    return {
      ...(backup.formatVersion < 6 && logical.tables.stocktake_sessions.length
        ? { legacyStocktakeEvidenceMissing: true as const } : {}),
      insertedRecords: base.insertedRecords + Object.values(inserted).reduce((a, b) => a + b),
      existingRecords: base.existingRecords + Object.values(existing).reduce((a, b) => a + b),
      insertedByTable: { ...base.insertedByTable, ...inserted },
      existingByTable: { ...base.existingByTable, ...existing },
    };
  });
}
