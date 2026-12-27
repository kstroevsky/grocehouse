import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  createManualProductRequestSchema,
  externalProductImportRequestSchema,
  externalProductSearchRequestSchema,
  manualProductFieldRequestSchema,
  manualProductFieldCommandSchema,
  usdaMapRequestSchema,
  usdaSearchRequestSchema,
} from "@groceries/contracts";
import { saveManualField } from "../../products/manualProductFields.js";
import type { AccessContext } from "../../household/accessContext.js";
import type { Database, DatabaseSession } from "../../db/client.js";
import {
  fetchExactWebProductSources,
  fetchOpenPrices,
  fetchUsdaFoodDetails,
  globalGtin,
  OPEN_FOOD_FACTS_SEARCH_CACHE_PROVIDER,
  ProductIdentityError,
  searchOpenFoodFactsProducts,
  type OpenFoodFactsProduct,
  searchUsdaFoods,
  type OpenPriceObservation,
  type UsdaFoodCandidate,
} from "../../products/productData.js";
import {
  createManualHouseholdProduct,
  loadProductDetail,
  lookupExactOpenFoodFactsProduct,
  persistOpenPrices,
  persistUsdaFoodMapping,
  usdaReferenceRevision,
  readLookupCache,
  writeLookupCache,
} from "../../products/productCatalog.js";

const OPEN_PRICES_LOOKUP_TTL_MS = 12 * 60 * 60 * 1000;
const USDA_FOUND_LOOKUP_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const USDA_NOT_FOUND_LOOKUP_TTL_MS = 24 * 60 * 60 * 1000;
const SEARCH_FOUND_LOOKUP_TTL_MS = 24 * 60 * 60 * 1000;
const SEARCH_NOT_FOUND_LOOKUP_TTL_MS = 6 * 60 * 60 * 1000;

interface ProductRouteDependencies {
  db: Database;
  accessFor(request: FastifyRequest): AccessContext;
  requireAccessibleProduct(db: DatabaseSession, householdId: string, productId: string): Promise<void>;
  loadProducts(db: DatabaseSession, householdId: string): Promise<unknown[]>;
  matchingMetricsSummary(db: DatabaseSession, householdId: string): Promise<unknown>;
  lookupExactOpenFoodFactsProduct: typeof lookupExactOpenFoodFactsProduct;
  searchOpenFoodFactsProducts: typeof searchOpenFoodFactsProducts;
  apiError(statusCode: number, message: string): Error & { statusCode: number };
}

type ProductDetailRouteDependencies = Pick<
  ProductRouteDependencies,
  "db" | "accessFor" | "requireAccessibleProduct" | "apiError"
>;

type ExternalProductDataRouteDependencies = Pick<
  ProductRouteDependencies,
  "db" | "accessFor" | "apiError"
>;

type ProductCatalogRouteDependencies = Pick<
  ProductRouteDependencies,
  "db" | "accessFor" | "loadProducts" | "matchingMetricsSummary" | "lookupExactOpenFoodFactsProduct" | "searchOpenFoodFactsProducts" | "apiError"
>;

export function registerProductDetailRoutes(
  app: FastifyInstance,
  { db, accessFor, requireAccessibleProduct, apiError }: ProductDetailRouteDependencies,
): void {
  app.get<{ Params: { productId: string } }>("/products/:productId", async (request) => {
    const access = accessFor(request);
    await requireAccessibleProduct(db, access.householdId, request.params.productId);
    const detail = await loadProductDetail(db, access.householdId, request.params.productId);
    if (!detail) throw apiError(404, `Product ${request.params.productId} was not found`);
    return { detail };
  });

  app.put<{ Params: { productId: string } }>("/products/:productId/manual-field", async (request) => {
    const access = accessFor(request);
    const parsed = manualProductFieldCommandSchema.safeParse(request.body);
    const productId = request.params.productId;
    if (!parsed.success) {
      if (manualProductFieldRequestSchema.safeParse(request.body).success) {
        await requireAccessibleProduct(db, access.householdId, productId);
        throw apiError(409, "Update the app and reopen this product before saving corrections.");
      }
      throw apiError(400, "Invalid product correction or missing revision.");
    }
    return db.transaction(async tx => {
      const receipt = await saveManualField(tx, access, productId, parsed.data);
      const detail = await loadProductDetail(tx, access.householdId, productId);
      if (!detail) throw apiError(404, "Product unavailable");
      return { detail, receipt };
    });
  });
}

export function registerExternalProductDataRoutes(
  app: FastifyInstance,
  { db, accessFor, apiError }: ExternalProductDataRouteDependencies,
): void {
  app.post<{ Params: { productId: string } }>("/products/:productId/web-facts/refresh", async (request) => {
    const access = accessFor(request);
    const productResult = await db.query<{
      id: string;
      kind: "packaged" | "generic";
      barcode: string | null;
    } & Record<string, unknown>>(
      `SELECT id, kind, barcode
         FROM products
        WHERE id=$1
          AND (owner_household_id IS NULL OR owner_household_id=$2)
        LIMIT 1`,
      [request.params.productId, access.householdId],
    );
    const product = productResult.rows[0];
    if (!product) throw apiError(404, `Product ${request.params.productId} was not found`);
    if (product.kind !== "packaged" || !product.barcode) {
      throw apiError(409, "Web product facts require a packaged product with a verified barcode");
    }

    try {
      globalGtin(product.barcode);
    } catch {
      throw apiError(422, "This code needs manual review. Check the package instead.");
    }
    let sources;
    try {
      sources = await fetchExactWebProductSources(product.barcode);
    } catch (error) {
      throw apiError(502, error instanceof Error ? error.message : "Web product lookup failed");
    }
    // A code on a page is discovery evidence only. Keep the results out of the catalog.
    return {
      detail: await loadProductDetail(db, access.householdId, product.id),
      matchedSources: sources.length,
      fieldsPersisted: 0,
      references: sources.map(({ url, sourceDate }) => ({ url, sourceDate })),
    };
  });

  app.post<{ Params: { productId: string } }>("/products/:productId/open-prices/refresh", async (request) => {
    const access = accessFor(request);
    const productResult = await db.query<{
      id: string;
      barcode: string | null;
    } & Record<string, unknown>>(
      `SELECT id, barcode
         FROM products
        WHERE id=$1
          AND (owner_household_id IS NULL OR owner_household_id=$2)
        LIMIT 1`,
      [request.params.productId, access.householdId],
    );
    const product = productResult.rows[0];
    if (!product) throw apiError(404, `Product ${request.params.productId} was not found`);
    if (!product.barcode) throw apiError(409, "Public product prices require a verified barcode");

    try {
      globalGtin(product.barcode);
    } catch {
      throw apiError(422, "This code needs manual review. Public prices are unavailable.");
    }
    const cached = await readLookupCache<OpenPriceObservation[]>(db, "open_prices_v2", product.barcode);
    let observations = cached?.status === "found" ? cached.response : [];
    if (!cached) {
      try {
        observations = await fetchOpenPrices(product.barcode);
      } catch (error) {
        throw apiError(502, error instanceof Error ? error.message : "Open Prices lookup failed");
      }
      await writeLookupCache(
        db,
        "open_prices_v2",
        product.barcode,
        observations.length > 0 ? "found" : "not_found",
        observations,
        OPEN_PRICES_LOOKUP_TTL_MS,
      );
    }
    await db.transaction((tx) => persistOpenPrices(tx, product.id, product.barcode!, observations));
    return { detail: await loadProductDetail(db, access.householdId, product.id), cacheHit: Boolean(cached) };
  });

  app.post<{ Params: { productId: string } }>("/products/:productId/usda/search", async (request) => {
    const access = accessFor(request);
    const parsed = usdaSearchRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "A generic-food search query is required");
    const productResult = await db.query<{
      id: string;
      kind: "packaged" | "generic";
    } & Record<string, unknown>>(
      `SELECT id, kind
         FROM products
        WHERE id=$1
          AND (owner_household_id IS NULL OR owner_household_id=$2)
        LIMIT 1`,
      [request.params.productId, access.householdId],
    );
    const product = productResult.rows[0];
    if (!product) throw apiError(404, `Product ${request.params.productId} was not found`);
    if (product.kind !== "generic") throw apiError(409, "USDA mapping is intended for generic foods");
    const apiKey = process.env.USDA_FDC_API_KEY?.trim();
    if (!apiKey) throw apiError(503, "USDA_FDC_API_KEY is not configured");

    const query = parsed.data.query.trim();
    const lookupKey = query.toLocaleLowerCase("en-US");
    const cached = await readLookupCache<UsdaFoodCandidate[]>(db, "usda_fooddata_central_search", lookupKey);
    if (cached?.status === "not_found") return { candidates: [], cacheHit: true };
    if (cached?.status === "found") return { candidates: cached.response, cacheHit: true };
    try {
      const candidates = await searchUsdaFoods(query, apiKey);
      await writeLookupCache(
        db,
        "usda_fooddata_central_search",
        lookupKey,
        candidates.length > 0 ? "found" : "not_found",
        candidates,
        candidates.length > 0 ? USDA_FOUND_LOOKUP_TTL_MS : USDA_NOT_FOUND_LOOKUP_TTL_MS,
      );
      return { candidates, cacheHit: false };
    } catch (error) {
      throw apiError(502, error instanceof Error ? error.message : "USDA search failed");
    }
  });

  app.post<{ Params: { productId: string } }>("/products/:productId/usda/map", async (request) => {
    const access = accessFor(request);
    const parsed = usdaMapRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "A USDA food ID is required");
    const productResult = await db.query<{
      id: string;
      kind: "packaged" | "generic";
    } & Record<string, unknown>>(
      `SELECT id, kind
         FROM products
        WHERE id=$1
          AND (owner_household_id IS NULL OR owner_household_id=$2)
        LIMIT 1`,
      [request.params.productId, access.householdId],
    );
    const product = productResult.rows[0];
    if (!product) throw apiError(404, `Product ${request.params.productId} was not found`);
    if (product.kind !== "generic") throw apiError(409, "USDA mapping is intended for generic foods");
    const apiKey = process.env.USDA_FDC_API_KEY?.trim();
    if (!apiKey) throw apiError(503, "USDA_FDC_API_KEY is not configured");

    const revision = await usdaReferenceRevision(db, access.householdId, product.id);
    const lookupKey = `fdc:${parsed.data.fdcId}`;
    const cached = await readLookupCache<Record<string, unknown>>(db, "usda_fooddata_central_detail", lookupKey);
    let food = cached?.status === "found" ? cached.response : undefined;
    const fetchedAt = food && cached ? cached.fetchedAt : new Date().toISOString();
    if (!food) {
      try {
        food = await fetchUsdaFoodDetails(parsed.data.fdcId, apiKey);
      } catch (error) {
        throw apiError(502, error instanceof Error ? error.message : "USDA food details lookup failed");
      }
      if (food.fdcId !== parsed.data.fdcId) throw apiError(502, "USDA returned a different food identifier.");
      await writeLookupCache(db, "usda_fooddata_central_detail", lookupKey, "found", food, USDA_FOUND_LOOKUP_TTL_MS, new Date(fetchedAt));
    }
    await persistUsdaFoodMapping(db, access, product.id, parsed.data.fdcId, food, fetchedAt, revision);
    return { detail: await loadProductDetail(db, access.householdId, product.id), cacheHit: Boolean(cached) };
  });
}

export function registerProductCatalogRoutes(
  app: FastifyInstance,
  {
    db,
    accessFor,
    loadProducts,
    matchingMetricsSummary,
    lookupExactOpenFoodFactsProduct: lookupExactProduct,
    searchOpenFoodFactsProducts: searchExternalProducts,
    apiError,
  }: ProductCatalogRouteDependencies,
): void {
  app.get("/products", async (request) => {
    const access = accessFor(request);
    return { products: await loadProducts(db, access.householdId) };
  });
  app.post("/products/manual", async (request) => {
    const access = accessFor(request);
    const parsed = createManualProductRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "A product name is required");
    const product = await db.transaction((tx) => createManualHouseholdProduct(
      tx,
      access.householdId,
      parsed.data.displayName,
    ));
    return { product };
  });
  app.post("/products/open-food-facts/search", async (request) => {
    accessFor(request);
    const parsed = externalProductSearchRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "A product search query is required");
    const query = parsed.data.query;
    const lookupKey = query.toLocaleLowerCase("de-DE");
    const cached = await readLookupCache<OpenFoodFactsProduct[]>(db, OPEN_FOOD_FACTS_SEARCH_CACHE_PROVIDER, lookupKey);
    if (cached?.status === "not_found") return { products: [], cacheHit: true };
    if (cached?.status === "found") return { products: cached.response, cacheHit: true };

    try {
      const products = await searchExternalProducts(query);
      await writeLookupCache(
        db,
        OPEN_FOOD_FACTS_SEARCH_CACHE_PROVIDER,
        lookupKey,
        products.length > 0 ? "found" : "not_found",
        products,
        products.length > 0 ? SEARCH_FOUND_LOOKUP_TTL_MS : SEARCH_NOT_FOUND_LOOKUP_TTL_MS,
      );
      return { products, cacheHit: false };
    } catch (error) {
      throw apiError(502, error instanceof Error ? error.message : "Open Food Facts search failed");
    }
  });
  app.post("/products/open-food-facts/import", async (request) => {
    accessFor(request);
    const parsed = externalProductImportRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "A product barcode is required");

    let barcode: string;
    try {
      barcode = globalGtin(parsed.data.barcode, parsed.data.barcodeType);
    } catch (error) {
      throw apiError(400, error instanceof Error ? error.message : "Invalid barcode");
    }

    let lookup: Awaited<ReturnType<typeof lookupExactOpenFoodFactsProduct>>;
    try {
      lookup = await lookupExactProduct(db, barcode);
    } catch (error) {
      if (error instanceof ProductIdentityError) throw error;
      if (error instanceof Error && "statusCode" in error && error.statusCode === 409) throw error;
      throw apiError(502, error instanceof Error ? error.message : "Open Food Facts lookup failed");
    }
    const product = lookup.persistedProduct;
    return {
      barcode: lookup.barcode,
      product: product ? {
        id: product.id,
        kind: product.kind,
        displayName: product.displayName,
        ...(product.barcode ? { barcode: product.barcode } : {}),
      } : null,
      cacheHit: lookup.cacheHit,
    };
  });
  app.get("/matching-metrics", async (request) => {
    const access = accessFor(request);
    return matchingMetricsSummary(db, access.householdId);
  });
}
