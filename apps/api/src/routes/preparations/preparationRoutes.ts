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
  listPreparedDishPage,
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
  app.get<{ Querystring: { state?: string; limit?: string; cursor?: string; q?: string } }>("/preparations", async (request) => {
    const access = accessFor(request);
    const { state, limit, cursor, q } = request.query;
    if (state === undefined && limit === undefined && cursor === undefined && q === undefined) {
      return { preparations: await listPreparedDishes(db, access.householdId) };
    }
    if (state !== "active" && state !== "completed") {
      throw apiError(400, "A valid preparation state is required");
    }
    const pageLimit = limit === undefined ? undefined : Number(limit);
    if (limit !== undefined && (!/^[1-9]\d*$/.test(limit) || !Number.isInteger(pageLimit) || pageLimit! > 50)) {
      throw apiError(400, "Preparation page limit must be between 1 and 50");
    }
    if (state === "completed" && pageLimit === undefined) {
      throw apiError(400, "Completed preparations require a page limit");
    }
    const search = typeof q === "string" ? q.trim() : undefined;
    if (q !== undefined && (typeof q !== "string" || state !== "completed" || !search || q.length > 100)) {
      throw apiError(400, "Completed-dish search must contain 1 to 100 characters");
    }
    if (cursor !== undefined && (pageLimit === undefined || cursor.length > 1500)) {
      throw apiError(400, "A valid preparation page cursor and limit are required");
    }
    let before: { preparedAt: string; preparationId: string } | undefined;
    if (cursor !== undefined) {
      let tuple: unknown;
      try {
        tuple = JSON.parse(cursor);
      } catch {
        throw apiError(400, "Invalid preparation page cursor");
      }
      if (!Array.isArray(tuple) || tuple.length !== 2 ||
          typeof tuple[0] !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(tuple[0]) ||
          !Number.isFinite(Date.parse(tuple[0])) ||
          new Date(tuple[0]).toISOString() !== `${tuple[0].slice(0, 23)}Z` ||
          typeof tuple[1] !== "string" || tuple[1].length === 0 || tuple[1].length > 500) {
        throw apiError(400, "Invalid preparation page cursor");
      }
      before = { preparedAt: tuple[0], preparationId: tuple[1] };
    }
    return listPreparedDishPage(db, access.householdId, {
      state,
      ...(pageLimit !== undefined ? { limit: pageLimit } : {}),
      ...(search ? { search } : {}),
      ...(before ? { before } : {}),
    });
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
