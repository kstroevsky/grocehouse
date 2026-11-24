import Fastify from "fastify";
import multipart from "@fastify/multipart";
import type { Database } from "./db/client.js";
import { registerP1Routes, type P1RouteDependencies } from "./p1.js";

interface ApiAppOptions {
  logger?: boolean;
  routeDependencies?: Omit<P1RouteDependencies, "fixtureReceipts">;
}

export async function createApiApp(db: Database, options: ApiAppOptions = {}) {
  const app = Fastify({ logger: options.logger ?? false, forceCloseConnections: "idle" });

  await app.register(multipart, {
    limits: { files: 1, fileSize: 25 * 1024 * 1024 },
  });
  app.get("/health", async () => ({ status: "ok", service: "groceries-api", phase: "P2", database: db.kind }));
  app.get("/ready", async (_request, reply) => {
    try {
      await db.query("SELECT 1 AS ready");
      return { status: "ready", service: "groceries-api", database: db.kind };
    } catch {
      return reply.code(503).send({ status: "unavailable", service: "groceries-api", database: db.kind });
    }
  });
  registerP1Routes(app, db, options.routeDependencies);
  app.addHook("onClose", async () => db.close());

  return app;
}
