import Fastify from "fastify";
import multipart from "@fastify/multipart";
import type { Database } from "./db/client.js";
import { registerP1Routes, type P1RouteDependencies } from "./p1.js";

interface ApiAppOptions {
  logger?: boolean;
  routeDependencies?: Omit<P1RouteDependencies, "fixtureReceipts">;
}

export async function createApiApp(db: Database, options: ApiAppOptions = {}) {
  const app = Fastify({ logger: options.logger ?? false });

  await app.register(multipart, {
    limits: { files: 1, fileSize: 25 * 1024 * 1024 },
  });
  app.get("/health", async () => ({ status: "ok", service: "groceries-api", phase: "P2", database: db.kind }));
  registerP1Routes(app, db, options.routeDependencies);
  app.addHook("onClose", async () => db.close());

  return app;
}
