import multipart from "@fastify/multipart";
import Fastify from "fastify";
import { apiHealthStatus, apiReadinessStatus } from "./apiStatus.js";
import type { Database } from "./db/database.js";
import { registerP1Routes, type P1RouteDependencies } from "./p1.js";

export interface FastifyApiAppOptions {
  logger?: boolean;
  pluginTimeout?: number;
  requiredMigrationNames: readonly string[];
  routeDependencies: P1RouteDependencies;
}

export async function createFastifyApiApp(db: Database, options: FastifyApiAppOptions) {
  const app = Fastify({
    logger: options.logger ?? false,
    forceCloseConnections: "idle",
    ...(options.pluginTimeout !== undefined ? { pluginTimeout: options.pluginTimeout } : {}),
  });

  // Set this before authentication, parsing or routing can return an error.
  app.addHook("onRequest", async (_request, reply) => {
    reply.header("cache-control", "no-store");
  });
  await app.register(multipart, {
    limits: { files: 1, fileSize: 25 * 1024 * 1024 },
  });
  app.get("/health", async () => apiHealthStatus(db.kind));
  app.get("/ready", async (_request, reply) => {
    const readiness = await apiReadinessStatus(db, options.requiredMigrationNames);
    return reply.code(readiness.statusCode).send(readiness.body);
  });
  registerP1Routes(app, db, options.routeDependencies);
  app.addHook("onClose", async () => db.close());

  return app;
}
