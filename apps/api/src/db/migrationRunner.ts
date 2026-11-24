import { readdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Database, DatabaseSession } from "./client.js";

const migrationsDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../../db/migrations");
const migrationLockNamespace = 0x47524f43; // GROC
const migrationLockId = 0x4d494752; // MIGR

interface Migration {
  name: string;
  sql: string;
}

export class MigrationApplyError extends Error {
  readonly migrationName: string;

  constructor(migrationName: string, cause: unknown) {
    super(
      `Migration ${migrationName} could not be applied while its schema_migrations marker is absent. `
      + "The database may contain untracked DDL from an interrupted legacy migration. "
      + `Preserve the database, restore from a verified backup or compare the live schema and data with ${migrationName}, `
      + "then reconcile the schema before rerunning db:migrate. Only record the marker after the migration's full schema and data effects have been verified.",
      { cause },
    );
    this.name = "MigrationApplyError";
    this.migrationName = migrationName;
  }
}

export async function loadMigrationNames(directory = migrationsDirectory): Promise<string[]> {
  return (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort();
}

async function loadMigrations(directory: string): Promise<Migration[]> {
  const names = await loadMigrationNames(directory);
  return Promise.all(names.map(async (name) => ({
    name,
    sql: await readFile(resolve(directory, name), "utf8"),
  })));
}

async function acquireMigrationLock(session: DatabaseSession): Promise<void> {
  if (session.kind !== "postgres") return;
  await session.query("SELECT pg_advisory_xact_lock($1, $2)", [migrationLockNamespace, migrationLockId]);
}

export async function runMigrations(
  db: Database,
  directory = migrationsDirectory,
): Promise<string[]> {
  const migrations = await loadMigrations(directory);

  return db.transaction(async (session) => {
    await acquireMigrationLock(session);
    await session.exec(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );

    const applied: string[] = [];
    for (const migration of migrations) {
      const seen = await session.query<{ name: string }>(
        "SELECT name FROM schema_migrations WHERE name=$1",
        [migration.name],
      );
      if (seen.rows.length > 0) continue;

      try {
        await session.exec(migration.sql);
        await session.query("INSERT INTO schema_migrations(name) VALUES($1)", [migration.name]);
      } catch (error) {
        throw new MigrationApplyError(migration.name, error);
      }
      applied.push(migration.name);
    }
    return applied;
  });
}
