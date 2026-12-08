import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Database } from "./database.js";
import { openPGliteDatabase } from "./pgliteDatabase.js";
import { openPostgresDatabase } from "./postgresDatabase.js";

export type { Database, DatabaseCursor, DatabaseCursorOptions, DatabaseSession } from "./database.js";

const workspaceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
export const databaseUrl = process.env.DATABASE_URL ?? `pglite:${resolve(workspaceRoot, ".pglite/p0")}`;

export async function openDatabase(url = databaseUrl): Promise<Database> {
  if (url.startsWith("pglite:")) {
    const rawPath = url.slice("pglite:".length);
    const path = rawPath ? resolve(rawPath) : undefined;
    if (path) {
      await mkdir(dirname(path), { recursive: true });
    }
    return openPGliteDatabase(path);
  }
  return openPostgresDatabase(url);
}
