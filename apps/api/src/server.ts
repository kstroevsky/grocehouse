import { openDatabase } from "./db/client.js";
import { createApiApp } from "./apiApp.js";
import { installGracefulShutdown } from "./serverLifecycle.js";

const db = await openDatabase();
const app = await createApiApp(db, { logger: true });
installGracefulShutdown(app, process, () => {
  process.exitCode = 1;
  app.log.error("Graceful shutdown failed");
});

const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 4310);
await app.listen({ host, port });
