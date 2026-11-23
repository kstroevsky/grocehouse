import * as SQLite from "expo-sqlite";
import { migrateLocalDatabase } from "../localDbMigrations";

export async function openLocalDatabase(): Promise<SQLite.SQLiteDatabase> {
  const db = await SQLite.openDatabaseAsync("groceries.db");
  await migrateLocalDatabase(db);
  return db;
}
