import { openDatabase } from "./db/client.js";
import { createApiApp } from "./apiApp.js";
import { installGracefulShutdown } from "./serverLifecycle.js";
import { resolveServerConfig } from "./serverConfig.js";

const { host, port, allowLegacyAccess, requireAuthenticatedSession } = resolveServerConfig(process.env);
const db = await openDatabase();
const app = await createApiApp(db, {
  logger: true,
  routeDependencies: { allowLegacyAccess, requireAuthenticatedSession },
});
installGracefulShutdown(app, process, () => {
  process.exitCode = 1;
  app.log.error("Graceful shutdown failed");
});

await app.listen({ host, port });
