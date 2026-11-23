import type { SQLiteDatabase } from "expo-sqlite";

export async function schemaVersion(db: SQLiteDatabase): Promise<string> {
  const row = await db.getFirstAsync<{ value: string }>(`SELECT value FROM local_meta WHERE key='schema_version'`);
  return row?.value ?? "missing";
}
