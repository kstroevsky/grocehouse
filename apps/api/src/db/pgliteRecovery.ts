import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { databaseUrl } from "./client.js";

const workspaceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

function pgliteDataPath(url: string): string {
  if (!url.startsWith("pglite:")) {
    throw new Error("PGlite recovery commands require DATABASE_URL to use the pglite: scheme");
  }
  const rawPath = url.slice("pglite:".length);
  if (!rawPath) {
    throw new Error("In-memory PGlite databases cannot be backed up or restored");
  }
  return resolve(rawPath);
}

async function assertSourceDirectory(path: string): Promise<void> {
  const details = await stat(path);
  if (!details.isDirectory()) throw new Error(`PGlite data path is not a directory: ${path}`);
}

async function assertRestoreTargetEmpty(path: string): Promise<void> {
  try {
    const entries = await readdir(path);
    if (entries.length > 0) {
      throw new Error(`PGlite restore target must be empty: ${path}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function defaultArchivePath(): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  return resolve(workspaceRoot, "backups", `pglite-${timestamp}.tgz`);
}

async function backupPGlite(archivePathArgument?: string): Promise<void> {
  const dataPath = pgliteDataPath(databaseUrl);
  await assertSourceDirectory(dataPath);
  const archivePath = resolve(archivePathArgument ?? defaultArchivePath());
  await mkdir(dirname(archivePath), { recursive: true, mode: 0o700 });

  const db = new PGlite(dataPath);
  await db.waitReady;
  try {
    const archive = await db.dumpDataDir("gzip");
    await writeFile(archivePath, new Uint8Array(await archive.arrayBuffer()), { mode: 0o600 });
  } finally {
    await db.close();
  }
  console.log(`PGlite backup written to ${archivePath}`);
}

async function restorePGlite(archivePathArgument?: string, targetPathArgument?: string): Promise<void> {
  if (!archivePathArgument) throw new Error("PGlite restore requires an archive path");
  if (!targetPathArgument) throw new Error("PGlite restore requires a target data directory");

  const archivePath = resolve(archivePathArgument);
  const targetPath = resolve(targetPathArgument);
  await assertRestoreTargetEmpty(targetPath);
  await mkdir(dirname(targetPath), { recursive: true });

  const archiveBytes = await readFile(archivePath);
  const db = await PGlite.create(targetPath, {
    loadDataDir: new globalThis.Blob([archiveBytes], { type: "application/gzip" }),
  });
  await db.close();
  console.log(`PGlite backup restored to ${targetPath}`);
}

const [mode, firstArgument, secondArgument] = process.argv.slice(2);
if (mode === "backup") {
  await backupPGlite(firstArgument);
} else if (mode === "restore") {
  await restorePGlite(firstArgument, secondArgument);
} else {
  throw new Error("Usage: pgliteRecovery.ts <backup [archive-path] | restore <archive-path> <target-data-directory>>");
}
