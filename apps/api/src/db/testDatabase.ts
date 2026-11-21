import { readdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase, type Database } from "./client.js";

const migrationsDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../../db/migrations");

interface TestDatabaseOptions {
  databaseUrl?: string;
  resetDatabase?: boolean;
}

export async function createTestDatabase(options: TestDatabaseOptions = {}): Promise<Database> {
  const db = await openDatabase(options.databaseUrl ?? "pglite:");
  try {
    if (options.resetDatabase) {
      if (db.kind !== "postgres") {
        throw new Error("resetDatabase is only supported for PostgreSQL test databases");
      }
      await db.exec("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
    }

    const migrations = (await readdir(migrationsDirectory))
      .filter((name) => name.endsWith(".sql"))
      .sort();
    for (const name of migrations) {
      await db.exec(await readFile(resolve(migrationsDirectory, name), "utf8"));
    }
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
}
