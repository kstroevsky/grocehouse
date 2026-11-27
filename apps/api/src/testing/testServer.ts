import { readdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import multipart from "@fastify/multipart";
import Fastify from "fastify";
import { openDatabase } from "../db/client.js";
import type { P1RouteDependencyOverrides } from "../p1.js";
import { registerTestP1Routes } from "./testRoutes.js";

const here = dirname(fileURLToPath(import.meta.url));

interface TestServerOptions {
  databaseUrl?: string;
  resetDatabase?: boolean;
  applyMigrations?: boolean;
  routeDependencies?: Omit<P1RouteDependencyOverrides, "fixtureReceipts">;
}

export async function createTestServer(options: TestServerOptions = {}) {
  if (options.resetDatabase && options.applyMigrations === false) {
    throw new Error("applyMigrations cannot be disabled when resetDatabase is enabled");
  }

  const db = await openDatabase(options.databaseUrl ?? "pglite:");
  try {
    if (options.resetDatabase) {
      if (db.kind !== "postgres") {
        throw new Error("resetDatabase is only supported for PostgreSQL test databases");
      }
      await db.exec("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
    }

    if (options.applyMigrations !== false) {
      const migrationsDir = resolve(here, "../../db/migrations");
      const migrations = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();
      for (const migration of migrations) {
        await db.exec(await readFile(resolve(migrationsDir, migration), "utf8"));
      }
    }

    const app = Fastify({ logger: false });
    await app.register(multipart, {
      limits: { files: 1, fileSize: 25 * 1024 * 1024 },
    });
    registerTestP1Routes(app, db, options.routeDependencies);
    app.addHook("onClose", async () => db.close());
    await app.ready();
    return { app, db };
  } catch (error) {
    await db.close();
    throw error;
  }
}
