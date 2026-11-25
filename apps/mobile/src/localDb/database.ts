import * as SQLite from "expo-sqlite";
import { migrateLocalDatabase } from "./localDbMigrations";

export async function openLocalDatabase(): Promise<SQLite.SQLiteDatabase> {
  const db = await SQLite.openDatabaseAsync("groceries.db");
  try {
    await migrateLocalDatabase(db);
    return db;
  } catch (reason) {
    try {
      await db.closeAsync();
    } catch {
      // Preserve the migration failure that made the database unusable.
    }
    throw reason;
  }
}
