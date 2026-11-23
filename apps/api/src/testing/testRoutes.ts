import { edekaReceipt, kauflandReceipt } from "@groceries/testing";
import type { FastifyInstance } from "fastify";
import type { Database } from "../db/client.js";
import { registerP1Routes, type P1RouteDependencies } from "../p1.js";

const receiptFixtures = {
  edeka: edekaReceipt,
  kaufland: kauflandReceipt,
} satisfies NonNullable<P1RouteDependencies["fixtureReceipts"]>;

export function registerTestP1Routes(
  app: FastifyInstance,
  db: Database,
  dependencies: Omit<P1RouteDependencies, "fixtureReceipts"> = {},
) {
  registerP1Routes(app, db, { ...dependencies, fixtureReceipts: receiptFixtures });
}
