import multipart from "@fastify/multipart";
import Fastify from "fastify";
import type { Database } from "./db/database.js";
import { registerP1Routes, type P1RouteDependencies } from "./p1.js";

export interface FastifyApiAppOptions {
  logger?: boolean;
  requiredMigrationNames: readonly string[];
  routeDependencies: P1RouteDependencies;
}

export async function createFastifyApiApp(db: Database, options: FastifyApiAppOptions) {
  const app = Fastify({ logger: options.logger ?? false, forceCloseConnections: "idle" });

  await app.register(multipart, {
    limits: { files: 1, fileSize: 25 * 1024 * 1024 },
  });
  app.get("/health", async () => ({ status: "ok", service: "groceries-api", phase: "P2", database: db.kind }));
  app.get("/ready", async (_request, reply) => {
    try {
      const applied = await db.query<{ count: number | string }>(
        "SELECT count(*)::int AS count FROM schema_migrations WHERE name=ANY($1::text[])",
        [options.requiredMigrationNames],
      );
      if (Number(applied.rows[0]?.count) !== options.requiredMigrationNames.length) {
        return reply.code(503).send({ status: "unavailable", service: "groceries-api", database: db.kind });
      }
      return { status: "ready", service: "groceries-api", database: db.kind };
    } catch {
      return reply.code(503).send({ status: "unavailable", service: "groceries-api", database: db.kind });
    }
  });
  registerP1Routes(app, db, options.routeDependencies);
  app.addHook("onClose", async () => db.close());

  return app;
}
