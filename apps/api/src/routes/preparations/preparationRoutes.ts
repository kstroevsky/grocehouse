import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  preparedDishCloseRequestSchema,
  preparedDishEatRequestSchema,
  preparedDishFreezeRequestSchema,
} from "@groceries/contracts";
import type { AccessContext } from "../../household/accessContext.js";
import type { Database, DatabaseSession } from "../../db/client.js";
import {
  closePreparedDish,
  eatPreparedDish,
  freezePreparedDish,
  listPreparedDishes,
  loadPreparedDish,
} from "../../preparations/preparedDishes.js";

interface PreparationRouteDependencies {
  db: Database;
  accessFor(request: FastifyRequest): AccessContext;
  loadPantry(db: DatabaseSession, householdId: string): Promise<unknown[]>;
  apiError(statusCode: number, message: string): Error & { statusCode: number };
}

export function registerPreparationRoutes(
  app: FastifyInstance,
  { db, accessFor, loadPantry, apiError }: PreparationRouteDependencies,
): void {
  app.get("/preparations", async (request) => {
    const access = accessFor(request);
    return { preparations: await listPreparedDishes(db, access.householdId) };
  });

  app.get<{ Params: { preparationId: string } }>("/preparations/:preparationId", async (request) => {
    const access = accessFor(request);
    const preparationId = request.params.preparationId.trim();
    if (!preparationId || preparationId.length > 500) throw apiError(400, "A preparation id is required");
    const preparation = await loadPreparedDish(db, access.householdId, preparationId);
    if (!preparation) throw apiError(404, `Preparation ${preparationId} was not found`);
    return { preparation };
  });

  app.post<{ Params: { preparationId: string } }>("/preparations/:preparationId/eat", async (request) => {
    const access = accessFor(request);
    const preparationId = request.params.preparationId.trim();
    if (!preparationId || preparationId.length > 500) throw apiError(400, "A preparation id is required");
    const parsed = preparedDishEatRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid prepared dish meal request");
    const result = await eatPreparedDish(db, access, preparationId, parsed.data);
    return { result, pantry: await loadPantry(db, access.householdId) };
  });

  app.post<{ Params: { preparationId: string } }>("/preparations/:preparationId/close", async (request) => {
    const access = accessFor(request);
    const preparationId = request.params.preparationId.trim();
    if (!preparationId || preparationId.length > 500) throw apiError(400, "A preparation id is required");
    const parsed = preparedDishCloseRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid prepared dish close request");
    const result = await closePreparedDish(db, access, preparationId, parsed.data);
    return { result, pantry: await loadPantry(db, access.householdId) };
  });

  app.post<{ Params: { preparationId: string } }>("/preparations/:preparationId/freeze", async (request) => {
    const access = accessFor(request);
    const preparationId = request.params.preparationId.trim();
    if (!preparationId || preparationId.length > 500) throw apiError(400, "A preparation id is required");
    const parsed = preparedDishFreezeRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid prepared dish freeze request");
    const result = await freezePreparedDish(db, access, preparationId, parsed.data);
    return { result, pantry: await loadPantry(db, access.householdId) };
  });
}
