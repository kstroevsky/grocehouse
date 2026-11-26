import type { Database, DatabaseSession } from "../db/client.js";
import { LEGACY_HOUSEHOLD_ID, LEGACY_MEMBER_ID } from "./accessContext.js";
import type { ReceiptMediaStore } from "../receipts/receiptMediaStore.js";
import { canonicalJson } from "../canonicalJson.js";
import {
  HOUSEHOLD_BACKUP_TABLES,
  type HouseholdBackupRow,
  type HouseholdBackupTable,
  type HouseholdBackupV1,
} from "./householdBackup.js";
import {
  householdTransferLogicalBackup,
  householdTransferMediaBytes,
  type HouseholdBackupV2,
} from "./householdTransferBackup.js";
import { HOUSEHOLD_BACKUP_V1_TABLE_SCHEMAS } from "./householdBackupV1Schema.js";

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

export class HouseholdBackupImportConflictError extends Error {}
export class HouseholdBackupSchemaError extends Error {}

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
  const columns = schema.columns.map(quoteIdentifier).join(",");
  const result = await db.query<{ data: HouseholdBackupRow }>(
    `SELECT to_jsonb(existing_v1) AS data
       FROM (SELECT ${columns} FROM ${quoteIdentifier(table)} WHERE ${where}) existing_v1`,
    primaryKeyValues(table, row),
  );
  return result.rows[0]?.data;
}

async function insertRow(
  db: DatabaseSession,
  table: HouseholdBackupTable,
  row: HouseholdBackupRow,
  liveSchema: LiveTableSchema,
): Promise<void> {
  const columns = HOUSEHOLD_BACKUP_V1_TABLE_SCHEMAS[table].columns;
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
        const existing = await existingRow(tx, table, row);
        if (!existing) {
          missingRows.push(row);
          continue;
        }
        if (canonicalJson(existing) !== canonicalJson(row)) {
          throw new HouseholdBackupImportConflictError(
            `Backup ${table} conflicts with existing ${primaryKeyLabel(table, row)}`,
          );
        }
        existingByTable[table] += 1;
      }
      missing.set(table, missingRows);
    }

    for (const table of HOUSEHOLD_BACKUP_TABLES) {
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

export async function importHouseholdTransferBackup(
  db: Database,
  mediaStore: ReceiptMediaStore,
  backup: HouseholdBackupV2,
): Promise<HouseholdBackupImportResult> {
  const logical = householdTransferLogicalBackup(backup);
  const media = householdTransferMediaBytes(backup);
  return db.transaction(async (tx) => {
    await tx.exec("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
    await tx.query("SELECT id FROM households WHERE id=$1 FOR UPDATE", [logical.householdId]);
    return importHouseholdBackupTransaction(tx, logical, async () => {
      for (const object of media) {
        const persisted = await mediaStore.persist(object.buffer, object.sha256);
        if (persisted.storageKey !== object.storageKey || persisted.sizeBytes !== object.sizeBytes) {
          throw new HouseholdBackupSchemaError("Transfer media store did not preserve the archive media identity");
        }
      }
    });
  });
}
