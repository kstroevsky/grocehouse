import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  productConversionEdgeRequestSchema,
  productUnitPreferencesRequestSchema,
} from "@groceries/contracts";
import type { AccessContext } from "../../household/accessContext.js";
import type { Database, DatabaseSession } from "../../db/client.js";
import {
  deleteProductConversionEdge,
  loadProductConversionSettings,
  saveProductUnitPreferences,
  upsertProductConversionEdge,
} from "../../products/productConversions.js";

interface ProductConversionRouteDependencies {
  db: Database;
  accessFor(request: FastifyRequest): AccessContext;
  requireAccessibleProduct(db: DatabaseSession, householdId: string, productId: string): Promise<void>;
  apiError(statusCode: number, message: string): Error & { statusCode: number };
}

export function registerProductConversionRoutes(
  app: FastifyInstance,
  { db, accessFor, requireAccessibleProduct, apiError }: ProductConversionRouteDependencies,
): void {
  app.get<{ Params: { productId: string } }>("/products/:productId/conversions", async (request) => {
    const access = accessFor(request);
    await requireAccessibleProduct(db, access.householdId, request.params.productId);
    return { settings: await loadProductConversionSettings(db, access.householdId, request.params.productId) };
  });

  app.put<{ Params: { productId: string } }>("/products/:productId/conversions", async (request) => {
    const access = accessFor(request);
    await requireAccessibleProduct(db, access.householdId, request.params.productId);
    const parsed = productConversionEdgeRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid conversion edge");
    await upsertProductConversionEdge(db, access.householdId, request.params.productId, parsed.data);
    return { settings: await loadProductConversionSettings(db, access.householdId, request.params.productId) };
  });

  app.delete<{ Params: { productId: string; edgeId: string } }>(
    "/products/:productId/conversions/:edgeId",
    async (request) => {
      const access = accessFor(request);
      await requireAccessibleProduct(db, access.householdId, request.params.productId);
      const edgeId = request.params.edgeId.trim();
      if (!edgeId || edgeId.length > 200) throw apiError(400, "A conversion edge id is required");
      await deleteProductConversionEdge(db, access.householdId, request.params.productId, edgeId);
      return { settings: await loadProductConversionSettings(db, access.householdId, request.params.productId) };
    },
  );

  app.put<{ Params: { productId: string } }>("/products/:productId/unit-preferences", async (request) => {
    const access = accessFor(request);
    await requireAccessibleProduct(db, access.householdId, request.params.productId);
    const parsed = productUnitPreferencesRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid unit preferences");
    await saveProductUnitPreferences(db, access.householdId, request.params.productId, parsed.data);
    return { settings: await loadProductConversionSettings(db, access.householdId, request.params.productId) };
  });
}
