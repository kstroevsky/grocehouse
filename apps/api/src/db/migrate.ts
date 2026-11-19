import { readdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase } from "./client.js";

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, "../../db/migrations");
const db = await openDatabase();
try {
  await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const files = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();
  for (const name of files) {
    const seen = await db.query<{ name: string }>("SELECT name FROM schema_migrations WHERE name=$1", [name]);
    if (seen.rows.length > 0) continue;
    const sql = await readFile(resolve(migrationsDir, name), "utf8");
    await db.exec("BEGIN");
    try {
      await db.exec(sql);
      await db.query("INSERT INTO schema_migrations(name) VALUES($1)", [name]);
      await db.exec("COMMIT");
      console.log(`applied ${name} via ${db.kind}`);
    } catch (error) {
      await db.exec("ROLLBACK");
      throw error;
    }
  }
} finally {
  await db.close();
}
