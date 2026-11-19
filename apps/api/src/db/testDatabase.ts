import { readdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Database } from "./client.js";

const migrationsDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../../db/migrations");

export async function createTestDatabase(): Promise<Database> {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "pglite:";
  let db: Database;
  try {
    const { openDatabase } = await import("./client.js");
    db = await openDatabase();
  } finally {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  }

  try {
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
