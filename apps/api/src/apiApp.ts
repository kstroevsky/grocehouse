import type { Database } from "./db/database.js";
import { loadMigrationNames } from "./db/migrationRunner.js";
import { createFastifyApiApp } from "./fastifyApiApp.js";
import type { P1RouteDependencyOverrides } from "./p1.js";
import { createNodeP1RouteDependencies } from "./p1NodeDependencies.js";

interface ApiAppOptions {
  logger?: boolean;
  routeDependencies?: Omit<P1RouteDependencyOverrides, "fixtureReceipts">;
}

export async function createApiApp(db: Database, options: ApiAppOptions = {}) {
  const requiredMigrationNames = await loadMigrationNames();
  return createFastifyApiApp(db, {
    logger: options.logger,
    requiredMigrationNames,
    routeDependencies: createNodeP1RouteDependencies(options.routeDependencies),
  });
}
