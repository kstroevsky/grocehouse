import { apiHealthStatus, apiReadinessStatus } from "./apiStatus.js";
import type { Database } from "./db/database.js";

export interface WorkerApiAppOptions {
  requiredMigrationNames: readonly string[];
}

function jsonResponse(body: unknown, status = 200, includeBody = true): Response {
  return new Response(includeBody ? JSON.stringify(body) : null, {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export function createWorkerApiApp(db: Database, options: WorkerApiAppOptions) {
  return {
    async fetch(request: Request): Promise<Response> {
      const { pathname } = new URL(request.url);
      if ((request.method === "GET" || request.method === "HEAD") && pathname === "/health") {
        return jsonResponse(apiHealthStatus(db.kind), 200, request.method !== "HEAD");
      }
      if ((request.method === "GET" || request.method === "HEAD") && pathname === "/ready") {
        const readiness = await apiReadinessStatus(db, options.requiredMigrationNames);
        return jsonResponse(readiness.body, readiness.statusCode, request.method !== "HEAD");
      }
      return jsonResponse({ statusCode: 404, error: "Not Found", message: "Route not found" }, 404);
    },
  };
}
