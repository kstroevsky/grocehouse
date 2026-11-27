import Fastify from "fastify";
import multipart from "@fastify/multipart";
import type { Database } from "./db/database.js";
import { loadMigrationNames } from "./db/migrationRunner.js";
import { registerP1Routes, type P1RouteDependencyOverrides } from "./p1.js";
import { createNodeP1RouteDependencies } from "./p1NodeDependencies.js";

interface ApiAppOptions {
  logger?: boolean;
  routeDependencies?: Omit<P1RouteDependencyOverrides, "fixtureReceipts">;
}

export async function createApiApp(db: Database, options: ApiAppOptions = {}) {
  const app = Fastify({ logger: options.logger ?? false, forceCloseConnections: "idle" });
  const requiredMigrationNames = await loadMigrationNames();

  await app.register(multipart, {
    limits: { files: 1, fileSize: 25 * 1024 * 1024 },
  });
  app.get("/health", async () => ({ status: "ok", service: "groceries-api", phase: "P2", database: db.kind }));
  app.get("/ready", async (_request, reply) => {
    try {
      const applied = await db.query<{ count: number | string }>(
        "SELECT count(*)::int AS count FROM schema_migrations WHERE name=ANY($1::text[])",
        [requiredMigrationNames],
      );
      if (Number(applied.rows[0]?.count) !== requiredMigrationNames.length) {
        return reply.code(503).send({ status: "unavailable", service: "groceries-api", database: db.kind });
      }
      return { status: "ready", service: "groceries-api", database: db.kind };
    } catch {
      return reply.code(503).send({ status: "unavailable", service: "groceries-api", database: db.kind });
    }
  });
  registerP1Routes(app, db, createNodeP1RouteDependencies(options.routeDependencies));
  app.addHook("onClose", async () => db.close());

  return app;
}
