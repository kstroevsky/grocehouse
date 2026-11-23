import type { SQLiteDatabase } from "expo-sqlite";
import type { StocktakeSession } from "@groceries/domain";
import type {
  MatchingMetrics,
  MovementItem,
  PantryItem,
  PriceHistoryItem,
  ProductOption,
  PurchaseItem,
} from "../api";
import type { AccessContext } from "../household/accessContext";
import { householdSnapshotRevisionKey, householdSyncRevisionKey } from "./keys";
import { replacePantryCacheRows } from "./pantryCache";

export interface HouseholdReadSnapshot {
  stocktake: StocktakeSession | null;
  movements: MovementItem[];
  purchases: PurchaseItem[];
  prices: PriceHistoryItem[];
  products: ProductOption[];
  matchingMetrics: MatchingMetrics | null;
}

type HouseholdCacheConnection = Pick<SQLiteDatabase, "getFirstAsync" | "runAsync">;

export async function householdSyncRevision(
  db: SQLiteDatabase,
  access: AccessContext,
): Promise<string | undefined> {
  const row = await db.getFirstAsync<{ value: string }>(
    `SELECT value FROM local_meta WHERE key=?`,
    householdSyncRevisionKey(access),
  );
  return row?.value;
}

export async function householdSnapshotRevision(
  db: SQLiteDatabase,
  access: AccessContext,
): Promise<string | undefined> {
  const row = await db.getFirstAsync<{ value: string }>(
    `SELECT value FROM local_meta WHERE key=?`,
    householdSnapshotRevisionKey(access),
  );
  return row?.value;
}

function parseHouseholdReadSnapshot(payloadJson: string): HouseholdReadSnapshot | null {
  try {
    const parsed = JSON.parse(payloadJson) as Partial<HouseholdReadSnapshot> | null;
    if (!parsed || typeof parsed !== "object") return null;
    if (!Array.isArray(parsed.movements)) return null;
    if (!Array.isArray(parsed.purchases)) return null;
    if (!Array.isArray(parsed.prices)) return null;
    if (!Array.isArray(parsed.products)) return null;
    if (parsed.stocktake !== null && typeof parsed.stocktake !== "object") return null;
    if (parsed.matchingMetrics !== null && typeof parsed.matchingMetrics !== "object") return null;
    return parsed as HouseholdReadSnapshot;
  } catch {
    return null;
  }
}

async function readHouseholdReadCacheFrom(
  db: Pick<HouseholdCacheConnection, "getFirstAsync">,
  access: AccessContext,
): Promise<HouseholdReadSnapshot | null> {
  const row = await db.getFirstAsync<{ payload_json: string }>(
    `SELECT payload_json
       FROM household_read_cache
      WHERE household_id=? AND member_id=?`,
    access.householdId,
    access.memberId,
  );
  return row ? parseHouseholdReadSnapshot(row.payload_json) : null;
}

async function writeHouseholdReadCache(
  db: Pick<HouseholdCacheConnection, "runAsync">,
  access: AccessContext,
  snapshot: HouseholdReadSnapshot,
): Promise<void> {
  await db.runAsync(
    `INSERT OR REPLACE INTO household_read_cache(household_id,member_id,payload_json,updated_at)
     VALUES(?,?,?,?)`,
    access.householdId,
    access.memberId,
    JSON.stringify(snapshot),
    new Date().toISOString(),
  );
  await db.runAsync(`DELETE FROM local_meta WHERE key=?`, householdSnapshotRevisionKey(access));
}

export async function replaceHouseholdReadCache(
  db: SQLiteDatabase,
  access: AccessContext,
  snapshot: HouseholdReadSnapshot,
): Promise<void> {
  await db.withExclusiveTransactionAsync(async (transaction) => {
    await writeHouseholdReadCache(transaction, access, snapshot);
  });
}

export async function replaceHouseholdSnapshotFromSync(
  db: SQLiteDatabase,
  access: AccessContext,
  pantry: PantryItem[],
  snapshot: HouseholdReadSnapshot,
  revision: string,
): Promise<void> {
  await db.withExclusiveTransactionAsync(async (transaction) => {
    await replacePantryCacheRows(transaction, access, pantry);
    await transaction.runAsync(
      `INSERT OR REPLACE INTO household_read_cache(household_id,member_id,payload_json,updated_at)
       VALUES(?,?,?,?)`,
      access.householdId,
      access.memberId,
      JSON.stringify(snapshot),
      new Date().toISOString(),
    );
    await transaction.runAsync(
      `INSERT OR REPLACE INTO local_meta(key,value) VALUES(?,?)`,
      householdSnapshotRevisionKey(access),
      revision,
    );
  });
}

export async function readHouseholdReadCache(
  db: SQLiteDatabase,
  access: AccessContext,
): Promise<HouseholdReadSnapshot | null> {
  return readHouseholdReadCacheFrom(db, access);
}

export async function replaceCachedStocktake(
  db: SQLiteDatabase,
  access: AccessContext,
  stocktake: StocktakeSession | null,
): Promise<void> {
  await db.withExclusiveTransactionAsync(async (transaction) => {
    const cached = await readHouseholdReadCacheFrom(transaction, access) ?? {
      stocktake: null,
      movements: [],
      purchases: [],
      prices: [],
      products: [],
      matchingMetrics: null,
    };
    await writeHouseholdReadCache(transaction, access, { ...cached, stocktake });
  });
}
