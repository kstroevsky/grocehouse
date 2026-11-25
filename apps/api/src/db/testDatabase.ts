import { openDatabase, type Database } from "./client.js";
import { runMigrations } from "./migrationRunner.js";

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

    await runMigrations(db);
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
}
