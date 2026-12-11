import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  createDepletionShoppingIntentRequestSchema,
  createShoppingIntentRequestSchema,
  deleteMinimumStockRuleRequestSchema,
  minimumStockRuleRequestSchema,
  refreshMinimumStockRequestSchema,
  resolveShoppingIntentRequestSchema,
  updateShoppingIntentRequestSchema,
} from "@groceries/contracts";
import type { AccessContext } from "../../household/accessContext.js";
import type { Database } from "../../db/client.js";
import {
  deleteMinimumStockRule,
  listMinimumStockRules,
  refreshMinimumStockIntents,
  upsertMinimumStockRule,
} from "../../inventory/minimumStock.js";
import {
  createDepletionShoppingIntent,
  createExplicitShoppingIntent,
  listShoppingIntents,
  resolveShoppingIntent,
  updateShoppingIntent,
} from "../../shopping/shoppingList.js";
import { listRecurringShoppingSuggestions } from "../../shopping/recurringShopping.js";

interface ShoppingRouteDependencies {
  db: Database;
  accessFor(request: FastifyRequest): AccessContext;
  apiError(statusCode: number, message: string): Error & { statusCode: number };
}

export function registerShoppingRoutes(
  app: FastifyInstance,
  { db, accessFor, apiError }: ShoppingRouteDependencies,
): void {
  app.get<{ Querystring: { includeResolved?: string } }>("/shopping/intents", async (request) => {
    const access = accessFor(request);
    const includeResolved = request.query.includeResolved === "true";
    return { intents: await listShoppingIntents(db, access.householdId, includeResolved) };
  });

  app.get<{ Querystring: { asOf?: string } }>("/shopping/recurring-suggestions", async (request) => {
    const access = accessFor(request);
    const asOf = request.query.asOf === undefined ? new Date() : new Date(request.query.asOf);
    if (Number.isNaN(asOf.getTime())) throw apiError(400, "Recurring-shopping asOf must be a valid date-time");
    return { suggestions: await listRecurringShoppingSuggestions(db, access.householdId, asOf) };
  });

  app.post("/shopping/intents", async (request) => {
    const access = accessFor(request);
    const parsed = createShoppingIntentRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid shopping intent request");
    return { result: await createExplicitShoppingIntent(db, access, parsed.data) };
  });

  app.post<{ Params: { movementId: string } }>("/movements/:movementId/shopping-intent", async (request) => {
    const access = accessFor(request);
    const movementId = request.params.movementId.trim();
    if (!movementId || movementId.length > 500) throw apiError(400, "A stock movement id is required");
    const parsed = createDepletionShoppingIntentRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid depletion shopping request");
    return { result: await createDepletionShoppingIntent(db, access, movementId, parsed.data) };
  });

  app.post<{ Params: { intentId: string } }>("/shopping/intents/:intentId/resolve", async (request) => {
    const access = accessFor(request);
    const intentId = request.params.intentId.trim();
    if (!intentId || intentId.length > 500) throw apiError(400, "A shopping intent id is required");
    const parsed = resolveShoppingIntentRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid shopping intent resolution");
    return { result: await resolveShoppingIntent(db, access, intentId, parsed.data) };
  });

  app.patch<{ Params: { intentId: string } }>("/shopping/intents/:intentId", async (request) => {
    const access = accessFor(request);
    const intentId = request.params.intentId.trim();
    if (!intentId || intentId.length > 500) throw apiError(400, "A shopping intent id is required");
    const parsed = updateShoppingIntentRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid shopping intent edit");
    return { result: await updateShoppingIntent(db, access, intentId, parsed.data) };
  });

  app.get("/shopping/minimum-stock-rules", async (request) => {
    const access = accessFor(request);
    return { rules: await listMinimumStockRules(db, access.householdId) };
  });

  app.put<{ Params: { productId: string } }>("/products/:productId/minimum-stock", async (request) => {
    const access = accessFor(request);
    const productId = request.params.productId.trim();
    if (!productId || productId.length > 500) throw apiError(400, "A product id is required");
    const parsed = minimumStockRuleRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid minimum-stock rule");
    return { result: await upsertMinimumStockRule(db, access, productId, parsed.data) };
  });

  app.delete<{ Params: { productId: string } }>("/products/:productId/minimum-stock", async (request) => {
    const access = accessFor(request);
    const productId = request.params.productId.trim();
    if (!productId || productId.length > 500) throw apiError(400, "A product id is required");
    const parsed = deleteMinimumStockRuleRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid minimum-stock rule deletion");
    return { result: await deleteMinimumStockRule(db, access, productId, parsed.data) };
  });

  app.post("/shopping/minimum-stock/refresh", async (request) => {
    const access = accessFor(request);
    const parsed = refreshMinimumStockRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid minimum-stock refresh");
    return { result: await refreshMinimumStockIntents(db, access, parsed.data) };
  });
}
