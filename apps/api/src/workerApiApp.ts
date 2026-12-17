import { Readable } from "node:stream";
import type { Database } from "./db/database.js";
import { createFastifyApiApp } from "./fastifyApiApp.js";
import type { P1RouteDependencies } from "./p1.js";

export interface WorkerApiAppOptions {
  requiredMigrationNames: readonly string[];
  routeDependencies: P1RouteDependencies;
  onAppClose?: () => void | Promise<void>;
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

export function workerResponseHasBody(method: string, statusCode: number): boolean {
  return method !== "HEAD" && statusCode !== 204 && statusCode !== 205 && statusCode !== 304;
}

export function createWorkerApiApp(db: Database, options: WorkerApiAppOptions) {
  return {
    async fetch(request: Request): Promise<Response> {
      const workerDb: Database = {
        ...db,
        async close() {
          await options.onAppClose?.();
        },
      };
      const app = await createFastifyApiApp(workerDb, {
        requiredMigrationNames: options.requiredMigrationNames,
        routeDependencies: options.routeDependencies,
      });
      let closePromise: Promise<void> | undefined;
      const closeApp = (): Promise<void> => {
        closePromise ??= app.close();
        return closePromise;
      };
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
          payloadAsStream: true,
          signal: request.signal,
        });
        const headers = responseHeaders(injected.headers);
        if (!workerResponseHasBody(request.method, injected.statusCode)) {
          await closeApp();
          return new Response(null, { status: injected.statusCode, headers });
        }

        // Fastify's injection stream exposes headers when the first bytes are
        // written. Keep the app alive until the consumer finishes or cancels.
        const stream = injected.stream();
        stream.once("close", () => {
          if (!stream.readableEnded) injected.raw.res.destroy();
          void closeApp().catch((error: unknown) => {
            process.emitWarning(error instanceof Error ? error : new Error(String(error)), {
              type: "WorkerApiAppCloseWarning",
            });
          });
        });
        return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
          status: injected.statusCode,
          headers,
        });
      } catch (error) {
        await closeApp();
        throw error;
      }
    },
  };
}
