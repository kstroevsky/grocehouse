import { edekaReceipt, kauflandReceipt } from "@groceries/testing";
import type { FastifyInstance } from "fastify";
import type { Database } from "../db/database.js";
import { registerP1Routes, type P1RouteDependencies, type P1RouteDependencyOverrides } from "../p1.js";
import { createNodeP1RouteDependencies } from "../p1NodeDependencies.js";

const receiptFixtures = {
  edeka: edekaReceipt,
  kaufland: kauflandReceipt,
} satisfies NonNullable<P1RouteDependencies["fixtureReceipts"]>;

export function registerTestP1Routes(
  app: FastifyInstance,
  db: Database,
  dependencies: Omit<P1RouteDependencyOverrides, "fixtureReceipts"> = {},
) {
  const routes = createNodeP1RouteDependencies({ ...dependencies, fixtureReceipts: receiptFixtures });
  // Fixture intake shares the image route group. Tests without an OCR provider
  // must still register it, but image extraction requires an explicit test double.
  if (!routes.receiptExtractor && !routes.receiptExtractorIdentity) {
    routes.receiptExtractor = async () => { throw new Error("Provide a receipt extractor for image intake tests"); };
    routes.receiptExtractorIdentity = { provider: "test-only", parserVersion: "unconfigured" };
  }
  registerP1Routes(app, db, routes);
}
