import { Readable } from "node:stream";
import type { Database } from "./db/database.js";
import { createFastifyApiApp } from "./fastifyApiApp.js";
import type { P1RouteDependencies } from "./p1.js";

export interface WorkerApiAppOptions {
  requiredMigrationNames: readonly string[];
  routeDependencies: P1RouteDependencies;
}

function requestHeaders(request: Request): Record<string, string> {
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return headers;
}

function responseHeaders(input: Record<string, string | string[] | number | undefined>): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(input)) {
    if (Array.isArray(value)) {
      for (const entry of value) headers.append(key, entry);
    } else if (value !== undefined) {
      headers.set(key, String(value));
    }
  }
  return headers;
}

function responseHasBody(method: string, statusCode: number): boolean {
  return method !== "HEAD" && statusCode !== 204 && statusCode !== 205 && statusCode !== 304;
}

export function createWorkerApiApp(db: Database, options: WorkerApiAppOptions) {
  return {
    async fetch(request: Request): Promise<Response> {
      const workerDb: Database = {
        ...db,
        async close() {},
      };
      const app = await createFastifyApiApp(workerDb, {
        requiredMigrationNames: options.requiredMigrationNames,
        routeDependencies: options.routeDependencies,
      });
      try {
        const url = new URL(request.url);
        const payload = request.body
          ? Readable.fromWeb(request.body as unknown as import("node:stream/web").ReadableStream<Uint8Array>)
          : undefined;
        const injected = await app.inject({
          method: request.method,
          url: `${url.pathname}${url.search}`,
          headers: requestHeaders(request),
          ...(payload ? { payload } : {}),
        });
        const body = responseHasBody(request.method, injected.statusCode)
          ? Uint8Array.from(injected.rawPayload)
          : null;
        return new Response(body, {
          status: injected.statusCode,
          headers: responseHeaders(injected.headers),
        });
      } finally {
        await app.close();
      }
    },
  };
}
