import { householdScopedId } from "./accessContext.js";
import type { Database, DatabaseCursor, DatabaseSession } from "../db/client.js";
import {
  HOUSEHOLD_BACKUP_TABLES,
  HOUSEHOLD_BACKUP_V1_TABLE_SCHEMAS,
  type HouseholdBackupTable,
} from "./householdBackupV1Schema.js";

export { HOUSEHOLD_BACKUP_TABLES } from "./householdBackupV1Schema.js";
export type { HouseholdBackupTable } from "./householdBackupV1Schema.js";

export const HOUSEHOLD_BACKUP_KIND = "groceries.household.logical-backup";
export const HOUSEHOLD_BACKUP_FORMAT_VERSION = 1;
export const HOUSEHOLD_BACKUP_MEDIA_CONTENT = "descriptors_only";
export type HouseholdBackupRow = Record<string, unknown>;

export interface HouseholdBackupV1 {
  kind: typeof HOUSEHOLD_BACKUP_KIND;
  formatVersion: typeof HOUSEHOLD_BACKUP_FORMAT_VERSION;
  exportedAt: string;
  householdId: string;
  media: {
    content: typeof HOUSEHOLD_BACKUP_MEDIA_CONTENT;
  };
  recordCounts: Record<HouseholdBackupTable, number>;
  tables: Record<HouseholdBackupTable, HouseholdBackupRow[]>;
}

interface TableQuery {
  table: Exclude<HouseholdBackupTable, "products" | "enrichment_fields">;
  sql: string;
}

const TABLE_QUERIES: readonly TableQuery[] = [
  { table: "households", sql: "SELECT * FROM households WHERE id=$1 ORDER BY id" },
  {
    table: "members",
    sql: `SELECT m.* FROM members m
           JOIN household_memberships hm ON hm.member_id=m.id
          WHERE hm.household_id=$1 ORDER BY m.id`,
  },
  {
    table: "household_memberships",
    sql: "SELECT * FROM household_memberships WHERE household_id=$1 ORDER BY member_id",
  },
  { table: "receipt_sources", sql: "SELECT * FROM receipt_sources WHERE household_id=$1 ORDER BY id" },
  { table: "receipt_drafts", sql: "SELECT * FROM receipt_drafts WHERE household_id=$1 ORDER BY id" },
  {
    table: "receipt_line_candidates",
    sql: `SELECT c.* FROM receipt_line_candidates c
           JOIN receipt_drafts d ON d.id=c.draft_id
          WHERE d.household_id=$1 ORDER BY c.draft_id,c.sequence,c.id`,
  },
  { table: "operation_intents", sql: "SELECT * FROM operation_intents WHERE household_id=$1 ORDER BY id" },
  { table: "purchases", sql: "SELECT * FROM purchases WHERE household_id=$1 ORDER BY id" },
  {
    table: "purchase_lines",
    sql: `SELECT l.* FROM purchase_lines l
           JOIN purchases p ON p.id=l.purchase_id
          WHERE p.household_id=$1 ORDER BY l.purchase_id,l.sequence,l.id`,
  },
  { table: "price_observations", sql: "SELECT * FROM price_observations WHERE household_id=$1 ORDER BY id" },
  { table: "stock_lots", sql: "SELECT * FROM stock_lots WHERE household_id=$1 ORDER BY id" },
  { table: "stock_movements", sql: "SELECT * FROM stock_movements WHERE household_id=$1 ORDER BY id" },
  { table: "product_aliases", sql: "SELECT * FROM product_aliases WHERE household_id=$1 ORDER BY id" },
  {
    table: "product_alias_rejections",
    sql: "SELECT * FROM product_alias_rejections WHERE household_id=$1 ORDER BY id",
  },
  {
    table: "matching_session_metrics",
    sql: "SELECT * FROM matching_session_metrics WHERE household_id=$1 ORDER BY receipt_draft_id",
  },
  {
    table: "receipt_import_identities",
    sql: "SELECT * FROM receipt_import_identities WHERE household_id=$1 ORDER BY draft_id",
  },
  { table: "receipt_intakes", sql: "SELECT * FROM receipt_intakes WHERE household_id=$1 ORDER BY id" },
  {
    table: "receipt_extraction_attempts",
    sql: "SELECT * FROM receipt_extraction_attempts WHERE household_id=$1 ORDER BY intake_id,attempt_number,id",
  },
  {
    table: "receipt_recovery_photos",
    sql: "SELECT * FROM receipt_recovery_photos WHERE household_id=$1 ORDER BY id",
  },
  {
    table: "receipt_recovery_candidates",
    sql: `SELECT c.* FROM receipt_recovery_candidates c
           JOIN receipt_recovery_photos p ON p.id=c.recovery_photo_id
          WHERE p.household_id=$1 ORDER BY c.recovery_photo_id,c.id`,
  },
  {
    table: "receipt_recovery_assignments",
    sql: `SELECT a.* FROM receipt_recovery_assignments a
           JOIN receipt_recovery_candidates c ON c.id=a.recovery_candidate_id
           JOIN receipt_recovery_photos p ON p.id=c.recovery_photo_id
          WHERE p.household_id=$1 ORDER BY a.id`,
  },
  {
    table: "product_conversion_edges",
    sql: "SELECT * FROM product_conversion_edges WHERE household_id=$1 ORDER BY product_id,id",
  },
  {
    table: "product_unit_preferences",
    sql: "SELECT * FROM product_unit_preferences WHERE household_id=$1 ORDER BY product_id",
  },
  { table: "stocktake_sessions", sql: "SELECT * FROM stocktake_sessions WHERE household_id=$1 ORDER BY id" },
  {
    table: "stocktake_items",
    sql: `SELECT i.* FROM stocktake_items i
           JOIN stocktake_sessions s ON s.id=i.session_id
          WHERE s.household_id=$1 ORDER BY i.session_id,i.id`,
  },
  { table: "stock_lot_events", sql: "SELECT * FROM stock_lot_events WHERE household_id=$1 ORDER BY id" },
  { table: "stock_lot_evidence", sql: "SELECT * FROM stock_lot_evidence WHERE household_id=$1 ORDER BY id" },
  { table: "recipe_versions", sql: "SELECT * FROM recipe_versions WHERE household_id=$1 ORDER BY id,version" },
  {
    table: "recipe_ingredients",
    sql: "SELECT * FROM recipe_ingredients WHERE household_id=$1 ORDER BY recipe_id,recipe_version,position,id",
  },
  {
    table: "recipe_substitutions",
    sql: "SELECT * FROM recipe_substitutions WHERE household_id=$1 ORDER BY recipe_id,recipe_version,ingredient_id,position,id",
  },
  { table: "recipe_preparations", sql: "SELECT * FROM recipe_preparations WHERE household_id=$1 ORDER BY id" },
  {
    table: "recipe_preparation_inputs",
    sql: `SELECT i.* FROM recipe_preparation_inputs i
           JOIN recipe_preparations p ON p.id=i.preparation_id
          WHERE p.household_id=$1 ORDER BY i.preparation_id,i.position`,
  },
  {
    table: "recipe_preparation_evidence",
    sql: `SELECT e.* FROM recipe_preparation_evidence e
           JOIN recipe_preparations p ON p.id=e.preparation_id
          WHERE p.household_id=$1 ORDER BY e.preparation_id`,
  },
  { table: "recipe_meals", sql: "SELECT * FROM recipe_meals WHERE household_id=$1 ORDER BY id" },
  {
    table: "recipe_preparation_closures",
    sql: "SELECT * FROM recipe_preparation_closures WHERE household_id=$1 ORDER BY id",
  },
  { table: "shopping_intents", sql: "SELECT * FROM shopping_intents WHERE household_id=$1 ORDER BY id" },
  {
    table: "shopping_minimum_rules",
    sql: "SELECT * FROM shopping_minimum_rules WHERE household_id=$1 ORDER BY product_id",
  },
] as const;

function blankTables(): Record<HouseholdBackupTable, HouseholdBackupRow[]> {
  return Object.fromEntries(HOUSEHOLD_BACKUP_TABLES.map((table) => [table, []])) as unknown as Record<
    HouseholdBackupTable,
    HouseholdBackupRow[]
  >;
}

export function projectHouseholdBackupV1Row(table: HouseholdBackupTable, row: HouseholdBackupRow): HouseholdBackupRow {
  const projected: HouseholdBackupRow = {};
  for (const column of HOUSEHOLD_BACKUP_V1_TABLE_SCHEMAS[table].columns) {
    if (!Object.prototype.hasOwnProperty.call(row, column)) {
      throw new Error(`Backup format-v1 column ${table}.${column} is missing from the live schema`);
    }
    projected[column] = row[column];
  }
  return projected;
}

async function queryJsonRows(
  db: DatabaseSession,
  table: HouseholdBackupTable,
  sql: string,
  householdId: string,
): Promise<HouseholdBackupRow[]> {
  const result = await db.query<{ data: HouseholdBackupRow }>(`SELECT to_jsonb(row_data) AS data FROM (${sql}) row_data`, [
    householdId,
  ]);
  return result.rows.map((row) => projectHouseholdBackupV1Row(table, row.data));
}

function referencedProductIds(tables: Record<HouseholdBackupTable, HouseholdBackupRow[]>): string[] {
  const ids = new Set<string>();
  for (const rows of Object.values(tables)) {
    for (const row of rows) {
      for (const field of ["product_id", "output_product_id"] as const) {
        const value = row[field];
        if (typeof value === "string" && value) ids.add(value);
      }
      const rejectedProductIds = row.rejected_product_ids;
      if (Array.isArray(rejectedProductIds)) {
        for (const value of rejectedProductIds) if (typeof value === "string" && value) ids.add(value);
      }
    }
  }
  return [...ids].sort();
}

// V1 predates enrichment_fields.household_id. Private providers can only
// be restored to the household owning the archive, never as public facts.
export function backupFieldOwner(row: HouseholdBackupRow, householdId: string): string | null {
  if (row.provider === "keenable") throw backupError("Unreviewed web content cannot be imported");
  if (row.provider === "manual") {
    if (row.provider_record_id !== householdId) throw backupError("Manual correction belongs to another household");
    return householdId;
  }
  if (row.provider === "stocktake_label" || row.provider === "usda_fooddata_central") {
    const expected = row.provider === "stocktake_label"
      ? householdScopedId("enrichment:label", householdId, `${row.product_id}:${row.field_name}:${row.provider_record_id}`)
      : householdScopedId("enrichment:usda:reference", householdId, `${row.product_id}:${row.field_name}`);
    if (row.id !== expected) throw backupError("Package or USDA evidence has no verified household. Export a fresh backup.");
    return householdId;
  }
  if (row.user_override) throw backupError("Product correction is missing its household");
  return null;
}

const ownedField = `(
  (e.household_id=$1 AND e.provider IN ('manual','stocktake_label','usda_fooddata_central'))
  OR (e.household_id IS NULL AND e.provider='manual' AND e.provider_record_id=$1)
)`;
const exportableFields = `${ownedField} OR (e.household_id IS NULL AND NOT e.user_override
  AND e.provider NOT IN ('keenable','manual','stocktake_label','usda_fooddata_central'))`;
const foundProducts = " UNION SELECT product_id FROM stocktake_found_items WHERE household_id=$1 AND product_id IS NOT NULL";
const householdProductFacts = `SELECT product_id FROM enrichment_fields e WHERE ${ownedField}`;

export async function exportHouseholdBackupSnapshot(
  db: DatabaseSession,
  householdId: string,
  exportedAt: Date,
  includeFoundProducts = false,
): Promise<HouseholdBackupV1> {
  const tables = blankTables();
  for (const query of TABLE_QUERIES) {
    tables[query.table] = await queryJsonRows(db, query.table, query.sql, householdId);
  }
  if (tables.households.length !== 1) throw new Error(`Household ${householdId} was not found`);

  const productIds = referencedProductIds(tables);
  const productResult = await db.query<{ data: HouseholdBackupRow }>(
    `SELECT to_jsonb(p) AS data
       FROM products p
      WHERE p.owner_household_id=$1 OR (p.owner_household_id IS NULL AND (p.id=ANY($2::text[]) OR p.id IN (${householdProductFacts}${includeFoundProducts ? foundProducts : ""})))
      ORDER BY p.id`,
    [householdId, productIds],
  );
  tables.products = productResult.rows.map((row) => projectHouseholdBackupV1Row("products", row.data));

  const includedProductIds = tables.products.map((row) => row.id).filter((id): id is string => typeof id === "string");
  const enrichmentResult = await db.query<{ data: HouseholdBackupRow }>(
    `SELECT to_jsonb(e) AS data
       FROM enrichment_fields e
      WHERE (${exportableFields}) AND e.product_id=ANY($2::text[])
      ORDER BY e.id`,
    [householdId, includedProductIds],
  );
  tables.enrichment_fields = enrichmentResult.rows.map((row) => projectHouseholdBackupV1Row("enrichment_fields", row.data));

  const recordCounts = Object.fromEntries(
    HOUSEHOLD_BACKUP_TABLES.map((table) => [table, tables[table].length]),
  ) as Record<HouseholdBackupTable, number>;

  return {
    kind: HOUSEHOLD_BACKUP_KIND,
    formatVersion: HOUSEHOLD_BACKUP_FORMAT_VERSION,
    exportedAt: exportedAt.toISOString(),
    householdId,
    media: { content: HOUSEHOLD_BACKUP_MEDIA_CONTENT },
    recordCounts,
    tables,
  };
}

export async function exportHouseholdBackup(
  db: Database,
  householdId: string,
  exportedAt = new Date(),
): Promise<HouseholdBackupV1> {
  return db.transaction(async (tx) => {
    await tx.exec("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    const departed = await tx.query("SELECT 1 FROM household_departures WHERE household_id=$1 LIMIT 1", [householdId]);
    if (departed.rows.length) throw Object.assign(new Error("Use V7 household transfer to preserve departed members"), { statusCode: 409 });
    return exportHouseholdBackupSnapshot(tx, householdId, exportedAt);
  });
}

export interface HouseholdBackupStreamSnapshot {
  recordCounts: Record<HouseholdBackupTable, number>;
  tableCursors: Record<HouseholdBackupTable, DatabaseCursor<{ data: HouseholdBackupRow }>>;
  close(): Promise<void>;
}

let nextProductReferenceTableId = 0;

function streamingTableSql(table: HouseholdBackupTable, productReferenceTable: string): string {
  if (table === "products") {
    return `SELECT to_jsonb(p) AS data
              FROM products p
             WHERE p.owner_household_id=$1
                OR (p.owner_household_id IS NULL AND EXISTS (
                     SELECT 1 FROM ${productReferenceTable} refs WHERE refs.product_id=p.id
                   ))
             ORDER BY p.id`;
  }
  if (table === "enrichment_fields") {
    return `SELECT to_jsonb(e) AS data
              FROM enrichment_fields e
             WHERE (${exportableFields}) AND EXISTS (
                     SELECT 1
                       FROM products p
                      WHERE p.id=e.product_id
                        AND (
                          p.owner_household_id=$1
                          OR (p.owner_household_id IS NULL AND EXISTS (
                               SELECT 1 FROM ${productReferenceTable} refs WHERE refs.product_id=p.id
                             ))
                        )
                   )
             ORDER BY e.id`;
  }

  const query = TABLE_QUERIES.find((candidate) => candidate.table === table);
  if (!query) throw new Error(`Household backup table ${table} has no export query`);
  return `SELECT to_jsonb(row_data) AS data FROM (${query.sql}) row_data`;
}

function productReferenceSql(): string {
  return TABLE_QUERIES.map(({ sql }) => `
    SELECT product_refs.product_id
      FROM (
        SELECT to_jsonb(row_data) AS data
          FROM (${sql}) row_data
      ) rows
      CROSS JOIN LATERAL (
        SELECT candidates.product_id
          FROM (
            VALUES
              (CASE WHEN jsonb_typeof(rows.data->'product_id')='string' THEN rows.data->>'product_id' END),
              (CASE WHEN jsonb_typeof(rows.data->'output_product_id')='string' THEN rows.data->>'output_product_id' END)
          ) candidates(product_id)
        UNION ALL
        SELECT rejected.value #>> '{}'
          FROM jsonb_array_elements(
            CASE
              WHEN jsonb_typeof(rows.data->'rejected_product_ids')='array'
              THEN rows.data->'rejected_product_ids'
              ELSE '[]'::jsonb
            END
          ) rejected(value)
         WHERE jsonb_typeof(rejected.value)='string'
      ) product_refs
     WHERE product_refs.product_id IS NOT NULL AND product_refs.product_id <> ''
  `).join("\nUNION ALL\n");
}

export async function openHouseholdBackupStreamSnapshot(
  db: DatabaseSession,
  householdId: string,
  signal?: AbortSignal,
  includeFoundProducts = false,
): Promise<HouseholdBackupStreamSnapshot> {
  signal?.throwIfAborted();
  if (!db.openCursor) throw new Error("Database session does not support streaming cursors");

  const productReferenceTable = `household_backup_product_ids_${++nextProductReferenceTableId}`;
  const cursors = {} as Record<HouseholdBackupTable, DatabaseCursor<{ data: HouseholdBackupRow }>>;
  let temporaryTableCreated = false;
  try {
    signal?.throwIfAborted();
    await db.exec(`CREATE TEMP TABLE ${productReferenceTable} (product_id text PRIMARY KEY) ON COMMIT DROP`);
    temporaryTableCreated = true;
    signal?.throwIfAborted();
    await db.query(
      `INSERT INTO ${productReferenceTable}(product_id)
       SELECT DISTINCT product_id FROM (${productReferenceSql()}) referenced_products UNION ${householdProductFacts}${includeFoundProducts ? foundProducts : ""}`,
      [householdId],
    );
    signal?.throwIfAborted();

    const countSql = HOUSEHOLD_BACKUP_TABLES.map((table) => `
      SELECT '${table}' AS table_name, COUNT(*)::text AS count
        FROM (${streamingTableSql(table, productReferenceTable)}) row_data
    `).join("\nUNION ALL\n");
    const countResult = await db.query<{ table_name: HouseholdBackupTable; count: string | number }>(
      countSql,
      [householdId],
    );
    signal?.throwIfAborted();
    const recordCounts = Object.fromEntries(HOUSEHOLD_BACKUP_TABLES.map((table) => [table, 0])) as Record<
      HouseholdBackupTable,
      number
    >;
    for (const row of countResult.rows) {
      const count = Number(row.count);
      if (!Number.isSafeInteger(count) || count < 0) {
        throw new Error(`Household backup table ${row.table_name} has an invalid record count`);
      }
      recordCounts[row.table_name] = count;
    }
    if (countResult.rows.length !== HOUSEHOLD_BACKUP_TABLES.length) {
      throw new Error("Household backup record counts are incomplete");
    }
    if (recordCounts.households !== 1) throw new Error(`Household ${householdId} was not found`);

    for (const table of HOUSEHOLD_BACKUP_TABLES) {
      signal?.throwIfAborted();
      cursors[table] = await db.openCursor<{ data: HouseholdBackupRow }>(
        streamingTableSql(table, productReferenceTable),
        [householdId],
        { batchSize: 64 },
      );
      signal?.throwIfAborted();
    }

    let closePromise: Promise<void> | undefined;
    return {
      recordCounts,
      tableCursors: cursors,
      close() {
        closePromise ??= (async () => {
          const failures: unknown[] = [];
          for (const cursor of Object.values(cursors)) {
            try {
              await cursor.close();
            } catch (error) {
              failures.push(error);
            }
          }
          if (failures.length === 1) throw failures[0];
          if (failures.length > 1) throw new AggregateError(failures, "Household backup cursors could not be closed");
        })();
        return closePromise;
      },
    };
  } catch (error) {
    const failures: unknown[] = [error];
    for (const cursor of Object.values(cursors)) {
      try {
        await cursor.close();
      } catch (closeError) {
        failures.push(closeError);
      }
    }
    if (temporaryTableCreated) {
      try {
        await db.exec(`DROP TABLE IF EXISTS pg_temp.${productReferenceTable}`);
      } catch (dropError) {
        failures.push(dropError);
      }
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, "Household backup snapshot initialization and cleanup failed");
    }
    throw error;
  }
}

function backupError(message: string): Error {
  return new Error(`Invalid household backup: ${message}`);
}

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw backupError(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function requireString(row: HouseholdBackupRow, field: string, label: string): string {
  const value = row[field];
  if (typeof value !== "string" || !value) throw backupError(`${label}.${field} must be a non-empty string`);
  return value;
}

function rowIds(rows: readonly HouseholdBackupRow[], field: string, label: string): Set<string> {
  const ids = new Set<string>();
  rows.forEach((row, index) => {
    const id = requireString(row, field, `${label}[${index}]`);
    if (ids.has(id)) throw backupError(`${label} contains duplicate ${field} ${id}`);
    ids.add(id);
  });
  return ids;
}

function assertReference(
  row: HouseholdBackupRow,
  field: string,
  allowed: ReadonlySet<string>,
  label: string,
  optional = false,
): void {
  const value = row[field];
  if (value === null || value === undefined) {
    if (optional) return;
    throw backupError(`${label}.${field} is required`);
  }
  if (typeof value !== "string" || !allowed.has(value)) throw backupError(`${label}.${field} references data outside this backup`);
}

function assertHouseholdRows(rows: readonly HouseholdBackupRow[], householdId: string, table: string): void {
  rows.forEach((row, index) => {
    if (row.household_id !== householdId) throw backupError(`${table}[${index}] belongs to another household`);
  });
}

function compositeKey(row: HouseholdBackupRow, fields: readonly string[], label: string): string {
  return fields
    .map((field) => {
      const value = row[field];
      if ((typeof value !== "string" || !value) && typeof value !== "number") {
        throw backupError(`${label}.${field} must be a string or number`);
      }
      return `${typeof value}:${value}`;
    })
    .join("\0");
}

function compositeKeys(rows: readonly HouseholdBackupRow[], fields: readonly string[], label: string): Set<string> {
  const keys = new Set<string>();
  rows.forEach((row, index) => {
    const rowLabel = `${label}[${index}]`;
    const key = compositeKey(row, fields, rowLabel);
    if (keys.has(key)) throw backupError(`${label} contains a duplicate composite identity`);
    keys.add(key);
  });
  return keys;
}

function assertCompositeReference(
  row: HouseholdBackupRow,
  fields: readonly string[],
  allowed: ReadonlySet<string>,
  label: string,
): void {
  if (!allowed.has(compositeKey(row, fields, label))) throw backupError(`${label} references data outside this backup`);
}

function assertMemberReference(
  row: HouseholdBackupRow,
  field: string,
  members: ReadonlySet<string>,
  label: string,
  optional = false,
): void {
  assertReference(row, field, members, label, optional);
}

function isProvisionalReceiptProductId(value: unknown): boolean {
  return typeof value === "string" && (value.startsWith("ocr:") || value.startsWith("fixture:"));
}

function validateReferences(backup: HouseholdBackupV1): void {
  const { tables, householdId } = backup;
  if (tables.households.length !== 1 || tables.households[0]?.id !== householdId) {
    throw backupError("households must contain exactly the exported household");
  }

  const directHouseholdTables: readonly HouseholdBackupTable[] = [
    "household_memberships",
    "receipt_sources",
    "receipt_drafts",
    "operation_intents",
    "purchases",
    "price_observations",
    "stock_lots",
    "stock_movements",
    "product_aliases",
    "product_alias_rejections",
    "matching_session_metrics",
    "receipt_import_identities",
    "receipt_intakes",
    "receipt_extraction_attempts",
    "receipt_recovery_photos",
    "product_conversion_edges",
    "product_unit_preferences",
    "stocktake_sessions",
    "stock_lot_events",
    "stock_lot_evidence",
    "recipe_versions",
    "recipe_ingredients",
    "recipe_substitutions",
    "recipe_preparations",
    "recipe_meals",
    "recipe_preparation_closures",
    "shopping_intents",
    "shopping_minimum_rules",
  ];
  for (const table of directHouseholdTables) assertHouseholdRows(tables[table], householdId, table);

  const memberIds = rowIds(tables.members, "id", "members");
  const membershipMemberIds = rowIds(tables.household_memberships, "member_id", "household_memberships");
  if (memberIds.size !== membershipMemberIds.size || [...memberIds].some((id) => !membershipMemberIds.has(id))) {
    throw backupError("members must exactly match household memberships");
  }

  const productIds = rowIds(tables.products, "id", "products");
  tables.products.forEach((row, index) => {
    const owner = row.owner_household_id;
    if (owner !== null && owner !== householdId) throw backupError(`products[${index}] belongs to another household`);
  });
  for (const table of HOUSEHOLD_BACKUP_TABLES) {
    if (table === "products") continue;
    tables[table].forEach((row, index) => {
      if (row.product_id !== null && row.product_id !== undefined) {
        if (table !== "receipt_line_candidates" || !isProvisionalReceiptProductId(row.product_id)) {
          assertReference(row, "product_id", productIds, `${table}[${index}]`);
        }
      }
      if (row.output_product_id !== null && row.output_product_id !== undefined) {
        assertReference(row, "output_product_id", productIds, `${table}[${index}]`);
      }
    });
  }

  const sourceIds = rowIds(tables.receipt_sources, "id", "receipt_sources");
  const sources = new Map(tables.receipt_sources.map(row => [row.id, row]));
  for (const source of tables.receipt_sources) {
    if (source.kind === "image-derivative" && sources.get(`original:${source.id}`)?.kind !== "heic-original") {
      throw backupError("Receipt derivative is missing its original");
    }
    if (source.kind === "heic-original") {
      const id = String(source.id);
      const parent = sources.get(id.slice("original:".length));
      if (!id.startsWith("original:") || parent?.kind !== "image-derivative"
        || source.media_content_type !== "image/heic" || source.sha256 === parent.sha256) {
        throw backupError("Receipt original has no valid processing image");
      }
    }
  }
  for (const row of [...tables.receipt_drafts, ...tables.receipt_intakes]) {
    if (sources.get(row.source_id)?.kind === "heic-original") throw backupError("Original cannot be used as processing image");
  }
  const draftIds = rowIds(tables.receipt_drafts, "id", "receipt_drafts");
  const intakeIds = rowIds(tables.receipt_intakes, "id", "receipt_intakes");
  const purchaseIds = rowIds(tables.purchases, "id", "purchases");
  const purchaseLineIds = rowIds(tables.purchase_lines, "id", "purchase_lines");
  const lineCandidateIds = rowIds(tables.receipt_line_candidates, "id", "receipt_line_candidates");
  const lotIds = rowIds(tables.stock_lots, "id", "stock_lots");
  const movementIds = rowIds(tables.stock_movements, "id", "stock_movements");
  const operationIds = rowIds(tables.operation_intents, "id", "operation_intents");
  const recoveryPhotoIds = rowIds(tables.receipt_recovery_photos, "id", "receipt_recovery_photos");
  const recoveryCandidateIds = rowIds(tables.receipt_recovery_candidates, "id", "receipt_recovery_candidates");
  const stocktakeSessionIds = rowIds(tables.stocktake_sessions, "id", "stocktake_sessions");
  const preparationIds = rowIds(tables.recipe_preparations, "id", "recipe_preparations");
  const recipeVersionKeys = compositeKeys(tables.recipe_versions, ["id", "version"], "recipe_versions");
  const recipeIngredientKeys = compositeKeys(
    tables.recipe_ingredients,
    ["recipe_id", "recipe_version", "id"],
    "recipe_ingredients",
  );

  tables.receipt_drafts.forEach((row, index) => assertReference(row, "source_id", sourceIds, `receipt_drafts[${index}]`));
  tables.receipt_drafts.forEach((row, index) =>
    assertReference(row, "duplicate_match_draft_id", draftIds, `receipt_drafts[${index}]`, true),
  );
  tables.receipt_line_candidates.forEach((row, index) =>
    assertReference(row, "draft_id", draftIds, `receipt_line_candidates[${index}]`),
  );
  tables.purchases.forEach((row, index) => {
    assertReference(row, "receipt_draft_id", draftIds, `purchases[${index}]`);
    assertReference(row, "operation_id", operationIds, `purchases[${index}]`);
  });
  tables.purchase_lines.forEach((row, index) => {
    assertReference(row, "purchase_id", purchaseIds, `purchase_lines[${index}]`);
    assertReference(row, "source_candidate_id", lineCandidateIds, `purchase_lines[${index}]`);
  });
  tables.price_observations.forEach((row, index) =>
    assertReference(row, "purchase_line_id", purchaseLineIds, `price_observations[${index}]`),
  );
  tables.stock_lots.forEach((row, index) =>
    assertReference(row, "purchase_line_id", purchaseLineIds, `stock_lots[${index}]`, true),
  );
  tables.stock_movements.forEach((row, index) => {
    assertReference(row, "lot_id", lotIds, `stock_movements[${index}]`);
    assertReference(row, "operation_id", operationIds, `stock_movements[${index}]`);
    assertReference(row, "purchase_line_id", purchaseLineIds, `stock_movements[${index}]`, true);
    assertReference(row, "reverses_movement_id", movementIds, `stock_movements[${index}]`, true);
  });
  tables.enrichment_fields.forEach((row, index) => {
    assertReference(row, "product_id", productIds, `enrichment_fields[${index}]`);
    backupFieldOwner(row, householdId);
  });
  tables.product_alias_rejections.forEach((row, index) => {
    assertReference(row, "source_draft_id", draftIds, `product_alias_rejections[${index}]`, true);
    assertReference(row, "source_line_id", lineCandidateIds, `product_alias_rejections[${index}]`, true);
  });
  tables.matching_session_metrics.forEach((row, index) =>
    assertReference(row, "receipt_draft_id", draftIds, `matching_session_metrics[${index}]`),
  );
  tables.receipt_import_identities.forEach((row, index) =>
    assertReference(row, "draft_id", draftIds, `receipt_import_identities[${index}]`),
  );
  tables.receipt_intakes.forEach((row, index) => {
    assertReference(row, "source_id", sourceIds, `receipt_intakes[${index}]`);
    // An intake reserves its canonical draft identity before extraction creates the draft.
    if (row.state === "completed") {
      assertReference(row, "draft_id", draftIds, `receipt_intakes[${index}]`);
    } else if (typeof row.client_intake_id !== "string"
      || row.draft_id !== householdScopedId("draft", householdId, row.client_intake_id)
      || draftIds.has(row.draft_id as string)) {
      throw backupError(`receipt_intakes[${index}] has invalid reserved draft identity`);
    }
    assertMemberReference(row, "created_by_member_id", memberIds, `receipt_intakes[${index}]`);
  });
  tables.receipt_extraction_attempts.forEach((row, index) => {
    assertReference(row, "intake_id", intakeIds, `receipt_extraction_attempts[${index}]`);
    assertMemberReference(row, "triggered_by_member_id", memberIds, `receipt_extraction_attempts[${index}]`);
  });
  tables.receipt_recovery_photos.forEach((row, index) => {
    assertReference(row, "receipt_draft_id", draftIds, `receipt_recovery_photos[${index}]`);
    assertMemberReference(row, "created_by_member_id", memberIds, `receipt_recovery_photos[${index}]`);
  });
  tables.receipt_recovery_candidates.forEach((row, index) =>
    assertReference(row, "recovery_photo_id", recoveryPhotoIds, `receipt_recovery_candidates[${index}]`),
  );
  tables.receipt_recovery_assignments.forEach((row, index) => {
    assertReference(row, "recovery_candidate_id", recoveryCandidateIds, `receipt_recovery_assignments[${index}]`);
    assertReference(row, "receipt_line_id", lineCandidateIds, `receipt_recovery_assignments[${index}]`);
    assertMemberReference(row, "confirmed_by_member_id", memberIds, `receipt_recovery_assignments[${index}]`, true);
  });
  tables.stocktake_sessions.forEach((row, index) => {
    assertMemberReference(row, "created_by_member_id", memberIds, `stocktake_sessions[${index}]`);
    assertMemberReference(row, "applied_by_member_id", memberIds, `stocktake_sessions[${index}]`, true);
    assertReference(row, "apply_operation_id", operationIds, `stocktake_sessions[${index}]`, true);
  });
  tables.stocktake_items.forEach((row, index) => {
    assertReference(row, "session_id", stocktakeSessionIds, `stocktake_items[${index}]`);
    assertReference(row, "lot_id", lotIds, `stocktake_items[${index}]`);
    assertMemberReference(row, "reviewed_by_member_id", memberIds, `stocktake_items[${index}]`, true);
  });
  tables.stock_lot_events.forEach((row, index) => {
    assertReference(row, "lot_id", lotIds, `stock_lot_events[${index}]`);
    assertReference(row, "operation_id", operationIds, `stock_lot_events[${index}]`);
    assertMemberReference(row, "created_by_member_id", memberIds, `stock_lot_events[${index}]`);
  });
  tables.stock_lot_evidence.forEach((row, index) => {
    assertReference(row, "lot_id", lotIds, `stock_lot_evidence[${index}]`);
    assertReference(row, "operation_id", operationIds, `stock_lot_evidence[${index}]`);
    assertMemberReference(row, "recorded_by_member_id", memberIds, `stock_lot_evidence[${index}]`);
  });
  tables.recipe_ingredients.forEach((row, index) => {
    assertCompositeReference(row, ["recipe_id", "recipe_version"], recipeVersionKeys, `recipe_ingredients[${index}]`);
    if (row.subrecipe_id !== null && row.subrecipe_id !== undefined) {
      const subrecipe = {
        id: row.subrecipe_id,
        version: row.subrecipe_version,
      };
      assertCompositeReference(subrecipe, ["id", "version"], recipeVersionKeys, `recipe_ingredients[${index}].subrecipe`);
    }
  });
  tables.recipe_substitutions.forEach((row, index) =>
    assertCompositeReference(
      row,
      ["recipe_id", "recipe_version", "ingredient_id"],
      recipeIngredientKeys,
      `recipe_substitutions[${index}]`,
    ),
  );
  tables.recipe_preparations.forEach((row, index) => {
    assertCompositeReference(row, ["recipe_id", "recipe_version"], recipeVersionKeys, `recipe_preparations[${index}]`);
    assertReference(row, "operation_id", operationIds, `recipe_preparations[${index}]`);
    assertReference(row, "output_lot_id", lotIds, `recipe_preparations[${index}]`, true);
    assertReference(row, "output_movement_id", movementIds, `recipe_preparations[${index}]`, true);
    assertMemberReference(row, "prepared_by_member_id", memberIds, `recipe_preparations[${index}]`);
  });
  tables.recipe_preparation_inputs.forEach((row, index) => {
    assertReference(row, "preparation_id", preparationIds, `recipe_preparation_inputs[${index}]`);
    assertReference(row, "lot_id", lotIds, `recipe_preparation_inputs[${index}]`);
    assertReference(row, "movement_id", movementIds, `recipe_preparation_inputs[${index}]`);
  });
  tables.recipe_preparation_evidence.forEach((row, index) =>
    assertReference(row, "preparation_id", preparationIds, `recipe_preparation_evidence[${index}]`),
  );
  for (const table of ["recipe_meals", "recipe_preparation_closures"] as const) {
    tables[table].forEach((row, index) => {
      const label = `${table}[${index}]`;
      assertReference(row, "operation_id", operationIds, label);
      assertReference(row, "preparation_id", preparationIds, label);
      assertReference(row, "lot_id", lotIds, label);
      assertReference(row, "movement_id", movementIds, label);
      assertReference(row, "reversal_movement_id", movementIds, label, true);
    });
  }
  tables.recipe_meals.forEach((row, index) => {
    assertMemberReference(row, "member_id", memberIds, `recipe_meals[${index}]`);
    assertMemberReference(row, "recorded_by_member_id", memberIds, `recipe_meals[${index}]`);
  });
  tables.recipe_preparation_closures.forEach((row, index) =>
    assertMemberReference(row, "closed_by_member_id", memberIds, `recipe_preparation_closures[${index}]`),
  );
  tables.shopping_intents.forEach((row, index) => {
    const label = `shopping_intents[${index}]`;
    assertReference(row, "create_operation_id", operationIds, label);
    assertReference(row, "resolve_operation_id", operationIds, label, true);
    assertReference(row, "source_movement_id", movementIds, label, true);
    assertMemberReference(row, "created_by_member_id", memberIds, label);
    assertMemberReference(row, "resolved_by_member_id", memberIds, label, true);
  });
  tables.shopping_minimum_rules.forEach((row, index) => {
    const label = `shopping_minimum_rules[${index}]`;
    assertMemberReference(row, "created_by_member_id", memberIds, label);
    assertMemberReference(row, "updated_by_member_id", memberIds, label);
    assertReference(row, "updated_operation_id", operationIds, label);
  });
}

export function decodeHouseholdBackup(input: unknown, expectedHouseholdId?: string): HouseholdBackupV1 {
  const root = asObject(input, "backup");
  if (root.kind !== HOUSEHOLD_BACKUP_KIND) throw backupError("kind is unsupported");
  if (root.formatVersion !== HOUSEHOLD_BACKUP_FORMAT_VERSION) throw backupError("formatVersion is unsupported");
  if (typeof root.householdId !== "string" || !root.householdId) throw backupError("householdId is required");
  if (expectedHouseholdId !== undefined && root.householdId !== expectedHouseholdId) {
    throw backupError("householdId does not match the current household");
  }
  if (typeof root.exportedAt !== "string" || Number.isNaN(new Date(root.exportedAt).getTime())) {
    throw backupError("exportedAt must be a valid date-time");
  }
  const media = asObject(root.media, "media");
  if (media.content !== HOUSEHOLD_BACKUP_MEDIA_CONTENT) throw backupError("media content mode is unsupported");

  const tablesObject = asObject(root.tables, "tables");
  const countsObject = asObject(root.recordCounts, "recordCounts");
  const expectedTables = new Set<string>(HOUSEHOLD_BACKUP_TABLES);
  for (const name of Object.keys(tablesObject)) if (!expectedTables.has(name)) throw backupError(`unknown table ${name}`);
  for (const name of Object.keys(countsObject)) if (!expectedTables.has(name)) throw backupError(`unknown record count ${name}`);

  const tables = blankTables();
  const recordCounts = {} as Record<HouseholdBackupTable, number>;
  for (const table of HOUSEHOLD_BACKUP_TABLES) {
    const rows = tablesObject[table];
    if (!Array.isArray(rows)) throw backupError(`tables.${table} must be an array`);
    tables[table] = rows.map((row, index) => {
      const decoded = asObject(row, `tables.${table}[${index}]`);
      const actualColumns = Object.keys(decoded).sort();
      const expectedColumns = [...HOUSEHOLD_BACKUP_V1_TABLE_SCHEMAS[table].columns].sort();
      if (
        actualColumns.length !== expectedColumns.length ||
        actualColumns.some((column, position) => column !== expectedColumns[position])
      ) {
        throw backupError(`tables.${table}[${index}] columns do not match formatVersion 1`);
      }
      return decoded;
    });
    const count = countsObject[table];
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count !== rows.length) {
      throw backupError(`recordCounts.${table} does not match tables.${table}`);
    }
    recordCounts[table] = count;
  }

  const backup: HouseholdBackupV1 = {
    kind: HOUSEHOLD_BACKUP_KIND,
    formatVersion: HOUSEHOLD_BACKUP_FORMAT_VERSION,
    exportedAt: root.exportedAt,
    householdId: root.householdId,
    media: { content: HOUSEHOLD_BACKUP_MEDIA_CONTENT },
    recordCounts,
    tables,
  };
  validateReferences(backup);
  return backup;
}

export function householdBackupSummary(backup: HouseholdBackupV1) {
  return {
    kind: backup.kind,
    formatVersion: backup.formatVersion,
    householdId: backup.householdId,
    exportedAt: backup.exportedAt,
    media: backup.media,
    recordCounts: backup.recordCounts,
    totalRecords: Object.values(backup.recordCounts).reduce((total, count) => total + count, 0),
  };
}
