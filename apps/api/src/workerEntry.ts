import { AsyncLocalStorage } from "node:async_hooks";
import { handleAsNodeRequest } from "cloudflare:node";
import { env } from "cloudflare:workers";
import worker, { workerRouteDependencies, type CloudflareWorkerEnv } from "./cloudflareWorker.js";
import { apiUnavailableStatus } from "./apiStatus.js";
import type { Database } from "./db/database.js";
import { openHyperdrivePostgresDatabase } from "./db/hyperdrivePostgresDatabase.js";
import { requiredMigrationNames } from "./db/migrationManifest.js";
import { createFastifyApiApp } from "./fastifyApiApp.js";

// Fastify compiles its routes during startup. Only the router is shared:
// overlapping requests must never share a transaction or PostgreSQL client.
const connections = new AsyncLocalStorage<Database>();
function current(): Database {
  const db = connections.getStore();
  if (!db) throw new Error("Missing Worker request database");
  return db;
}

const database: Database = {
  kind: "postgres",
  query: (sql, params) => current().query(sql, params),
  exec: sql => current().exec(sql),
  transaction: work => current().transaction(work),
  async close() {}, // Owned by fetch, not the isolate-wide Fastify server.
};
const app = await createFastifyApiApp(database, {
  // workerd does not allow timers while registering plugins at module scope.
  pluginTimeout: 0,
  requiredMigrationNames,
  routeDependencies: workerRouteDependencies(env),
});
await app.ready();
const port = 8181;
app.server.listen(port);

export default {
  queue: worker.queue,
  async fetch(request: Request, bindings: CloudflareWorkerEnv): Promise<Response> {
    // Liveness only needs the running router, even during a database outage.
    const url = new URL(request.url);
    if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/health" && !url.search) {
      return handleAsNodeRequest(port, request);
    }
    let db: Database;
    try {
      db = await openHyperdrivePostgresDatabase(bindings.HYPERDRIVE.connectionString);
    } catch {
      // Connection failures happen before Fastify can handle the readiness query.
      const { statusCode, body } = apiUnavailableStatus(database.kind);
      const init = { status: statusCode, headers: { "cache-control": "no-store" } };
      return request.method === "HEAD" ? new Response(null, init) : Response.json(body, init);
    }
    try {
      return await connections.run(db, () => handleAsNodeRequest(port, request));
    } finally {
      await db.close();
    }
  },
};
