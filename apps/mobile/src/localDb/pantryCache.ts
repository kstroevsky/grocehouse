import type { SQLiteDatabase } from "expo-sqlite";
import type { PantryItem } from "../api";
import type { AccessContext } from "../household/accessContext";
import { parseCachedPantryItem } from "../inventory/pantryCache";
import { householdSnapshotRevisionKey, householdSyncRevisionKey } from "./keys";

export async function replacePantryCacheRows(
  db: SQLiteDatabase,
  access: AccessContext,
  items: PantryItem[],
): Promise<void> {
  const updatedAt = new Date().toISOString();
  await db.runAsync(
    `DELETE FROM pantry_cache WHERE household_id=? AND member_id=?`,
    access.householdId,
    access.memberId,
  );
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    await db.runAsync(
      `INSERT INTO pantry_cache(household_id,member_id,lot_id,sort_index,payload_json,updated_at)
       VALUES(?,?,?,?,?,?)`,
      access.householdId,
      access.memberId,
      item.lotId,
      index,
      JSON.stringify(item),
      updatedAt,
    );
  }
}

export async function replacePantryCache(
  db: SQLiteDatabase,
  access: AccessContext,
  items: PantryItem[],
): Promise<void> {
  await db.withExclusiveTransactionAsync(async (transaction) => {
    await replacePantryCacheRows(transaction, access, items);
    await transaction.runAsync(`DELETE FROM local_meta WHERE key=?`, householdSnapshotRevisionKey(access));
  });
}

export async function replacePantryCacheFromSync(
  db: SQLiteDatabase,
  access: AccessContext,
  items: PantryItem[],
  revision: string,
): Promise<void> {
  await db.withExclusiveTransactionAsync(async (transaction) => {
    await replacePantryCacheRows(transaction, access, items);
    await transaction.runAsync(
      `INSERT OR REPLACE INTO local_meta(key,value) VALUES(?,?)`,
      householdSyncRevisionKey(access),
      revision,
    );
    await transaction.runAsync(`DELETE FROM local_meta WHERE key=?`, householdSnapshotRevisionKey(access));
  });
}

export async function readPantryCache(
  db: SQLiteDatabase,
  access: AccessContext,
): Promise<PantryItem[]> {
  const rows = await db.getAllAsync<{ payload_json: string }>(
    `SELECT payload_json
       FROM pantry_cache
      WHERE household_id=? AND member_id=?
      ORDER BY sort_index`,
    access.householdId,
    access.memberId,
  );
  return rows.flatMap((row) => {
    const item = parseCachedPantryItem(row.payload_json);
    return item ? [item] : [];
  });
}
