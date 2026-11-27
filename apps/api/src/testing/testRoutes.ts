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
  registerP1Routes(app, db, createNodeP1RouteDependencies({ ...dependencies, fixtureReceipts: receiptFixtures }));
}
