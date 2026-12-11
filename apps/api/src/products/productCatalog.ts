import { createHash } from "node:crypto";
import type { Database, DatabaseSession } from "../db/client.js";
import { householdScopedId } from "../household/accessContext.js";
import {
  lookupOpenFoodFactsProduct,
  normalizeGtin,
  type ExactWebProductSource,
  type OpenFoodFactsProduct,
  type OpenPriceObservation,
} from "./productData.js";

const OPEN_FOOD_FACTS_FOUND_LOOKUP_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const OPEN_FOOD_FACTS_NOT_FOUND_LOOKUP_TTL_MS = 6 * 60 * 60 * 1000;

interface CacheRow extends Record<string, unknown> {
  result_status: "found" | "not_found";
  response_json: unknown;
  fetched_at: string | Date;
  expires_at: string | Date;
}

interface ProductRow extends Record<string, unknown> {
  id: string;
  kind: "packaged" | "generic";
  display_name: string;
  barcode: string | null;
}

export interface ProductEnrichmentFieldInput {
  fieldName: string;
  value: unknown;
  provider: string;
  providerRecordId: string;
  fetchedAt: string;
  confidence?: number;
}

function apiError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

export interface PersistedProduct {
  id: string;
  kind: "packaged" | "generic";
  displayName: string;
  barcode: string | null;
}

function jsonValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

export interface CachedLookup<T> {
  status: "found" | "not_found";
  response: T;
  fetchedAt: string;
}

export async function loadProducts(db: DatabaseSession, householdId: string) {
  const result = await db.query<ProductRow>(
    `SELECT id, kind, display_name, barcode
       FROM products
      WHERE id NOT LIKE 'ocr:%' AND id NOT LIKE 'fixture:%'
        AND (owner_household_id IS NULL OR owner_household_id=$1)
      ORDER BY lower(display_name), id`,
    [householdId],
  );
  return result.rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    displayName: row.display_name,
    barcode: row.barcode ?? undefined,
  }));
}

export async function createManualHouseholdProduct(
  db: DatabaseSession,
  householdId: string,
  rawName: string,
): Promise<{ id: string; kind: "generic"; displayName: string }> {
  const displayName = rawName.trim().replace(/\s+/g, " ");
  const nameHash = createHash("sha256")
    .update(displayName.toLocaleLowerCase("en-US"))
    .digest("hex")
    .slice(0, 32);
  const id = householdScopedId("manual-product", householdId, nameHash);
  await db.query(
    `INSERT INTO products(id, kind, display_name, owner_household_id)
     VALUES($1,'generic',$2,$3)
     ON CONFLICT(id) DO NOTHING`,
    [id, displayName, householdId],
  );
  const existing = await db.query<{
    id: string;
    kind: "generic" | "packaged";
    display_name: string;
  } & Record<string, unknown>>(
    `SELECT id, kind, display_name FROM products
      WHERE id=$1 AND owner_household_id=$2`,
    [id, householdId],
  );
  const row = existing.rows[0];
  if (!row || row.kind !== "generic" || row.display_name.toLocaleLowerCase("en-US") !== displayName.toLocaleLowerCase("en-US")) {
    throw apiError(409, "Household product name conflicts with an existing product");
  }
  return { id: row.id, kind: "generic", displayName: row.display_name };
}

export async function requireAccessibleProduct(
  db: DatabaseSession,
  householdId: string,
  productId: string,
): Promise<void> {
  const product = await db.query<{ id: string } & Record<string, unknown>>(
    `SELECT id
       FROM products
      WHERE id=$1
        AND (owner_household_id IS NULL OR owner_household_id=$2)
      LIMIT 1`,
    [productId, householdId],
  );
  if (!product.rows[0]) throw apiError(404, `Product ${productId} was not found`);
}

export async function readLookupCache<T>(
  db: DatabaseSession,
  provider: string,
  lookupKey: string,
): Promise<CachedLookup<T> | undefined> {
  const result = await db.query<CacheRow>(
    `SELECT result_status, response_json, fetched_at, expires_at
       FROM external_lookup_cache
      WHERE provider=$1 AND lookup_key=$2 AND expires_at > now()`,
    [provider, lookupKey],
  );
  const row = result.rows[0];
  if (!row) return undefined;
  return {
    status: row.result_status,
    response: jsonValue(row.response_json) as T,
    fetchedAt: row.fetched_at instanceof Date ? row.fetched_at.toISOString() : new Date(row.fetched_at).toISOString(),
  };
}

export async function writeLookupCache(
  db: DatabaseSession,
  provider: string,
  lookupKey: string,
  status: "found" | "not_found",
  response: unknown,
  ttlMs: number,
): Promise<void> {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error("Lookup cache TTL must be positive.");
  const fetchedAt = new Date();
  await db.query(
    `INSERT INTO external_lookup_cache(provider, lookup_key, result_status, response_json, fetched_at, expires_at)
     VALUES($1,$2,$3,$4::jsonb,$5,$6)
     ON CONFLICT(provider, lookup_key)
     DO UPDATE SET result_status=EXCLUDED.result_status,
                   response_json=EXCLUDED.response_json,
                   fetched_at=EXCLUDED.fetched_at,
                   expires_at=EXCLUDED.expires_at`,
    [provider, lookupKey, status, JSON.stringify(response), fetchedAt.toISOString(), new Date(fetchedAt.getTime() + ttlMs).toISOString()],
  );
}

export async function persistOpenFoodFactsProduct(
  tx: DatabaseSession,
  product: OpenFoodFactsProduct,
): Promise<PersistedProduct> {
  const existing = await tx.query<ProductRow>(
    `SELECT id, kind, display_name, barcode FROM products WHERE barcode=$1 LIMIT 1`,
    [product.barcode],
  );
  let row = existing.rows[0];

  if (!row) {
    const id = `gtin:${product.barcode}`;
    const byId = await tx.query<ProductRow>(
      `SELECT id, kind, display_name, barcode FROM products WHERE id=$1 LIMIT 1`,
      [id],
    );
    if (byId.rows[0]) {
      if (byId.rows[0].barcode && byId.rows[0].barcode !== product.barcode) {
        throw new Error(`Product ID ${id} is already bound to another barcode.`);
      }
      const updated = await tx.query<ProductRow>(
        `UPDATE products SET barcode=$2 WHERE id=$1 AND barcode IS NULL
         RETURNING id, kind, display_name, barcode`,
        [id, product.barcode],
      );
      row = updated.rows[0] ?? byId.rows[0];
    } else {
      const inserted = await tx.query<ProductRow>(
        `INSERT INTO products(id, kind, display_name, barcode)
         VALUES($1,'packaged',$2,$3)
         ON CONFLICT (barcode) WHERE barcode IS NOT NULL DO NOTHING
         RETURNING id, kind, display_name, barcode`,
        [id, product.displayName, product.barcode],
      );
      row = inserted.rows[0];
    }
  }

  if (!row) {
    const recovered = await tx.query<ProductRow>(
      `SELECT id, kind, display_name, barcode FROM products WHERE barcode=$1 LIMIT 1`,
      [product.barcode],
    );
    row = recovered.rows[0];
  }
  if (!row) throw new Error(`Could not persist product barcode ${product.barcode}`);
  if (row.barcode !== product.barcode) throw new Error(`Product ${row.id} is not bound to barcode ${product.barcode}.`);

  const fetchedAt = new Date().toISOString();
  const fields: Array<{ name: string; value: unknown }> = [
    { name: "product_name", value: product.displayName },
    { name: "barcode", value: product.barcode },
    { name: "brand", value: product.brand },
    { name: "market_tags", value: product.marketTags },
    { name: "quantity_text", value: product.quantityText },
    { name: "package_quantity", value: product.packageQuantity },
    { name: "ingredients", value: product.ingredients },
    { name: "allergens", value: product.allergens },
    { name: "allergen_tags", value: product.allergenTags },
    { name: "nutriments", value: product.nutriments },
    { name: "image_url", value: product.imageUrl },
    { name: "categories", value: product.categories },
    { name: "nutri_score", value: product.nutriScore },
    { name: "nova_group", value: product.novaGroup },
    { name: "provider_last_modified", value: product.lastModified },
  ];

  for (const field of fields) {
    if (field.value === undefined || field.value === null || field.value === "") continue;
    await tx.query(
      `INSERT INTO enrichment_fields
        (id, product_id, field_name, value_json, provider, provider_record_id, fetched_at, confidence, user_override)
       VALUES($1,$2,$3,$4::jsonb,'openfoodfacts',$5,$6,NULL,false)
       ON CONFLICT(product_id, field_name, provider, provider_record_id)
       DO UPDATE SET value_json=EXCLUDED.value_json,
                     fetched_at=EXCLUDED.fetched_at
       WHERE enrichment_fields.user_override=false`,
      [`enrichment:off:${row.id}:${field.name}`, row.id, field.name, JSON.stringify(field.value), product.barcode, fetchedAt],
    );
  }

  return {
    id: row.id,
    kind: row.kind,
    displayName: row.display_name,
    barcode: row.barcode,
  };
}

export async function persistProductEnrichmentField(
  db: DatabaseSession,
  productId: string,
  field: ProductEnrichmentFieldInput,
): Promise<void> {
  await db.query(
    `INSERT INTO enrichment_fields
      (id, product_id, field_name, value_json, provider, provider_record_id, fetched_at, confidence, user_override)
     VALUES($1,$2,$3,$4::jsonb,$5,$6,$7,$8,false)
     ON CONFLICT(product_id, field_name, provider, provider_record_id)
     DO UPDATE SET value_json=EXCLUDED.value_json,
                   fetched_at=EXCLUDED.fetched_at,
                   confidence=EXCLUDED.confidence
     WHERE enrichment_fields.user_override=false`,
    [
      `enrichment:${field.provider}:${productId}:${field.fieldName}:${field.providerRecordId}`,
      productId,
      field.fieldName,
      JSON.stringify(field.value),
      field.provider,
      field.providerRecordId,
      field.fetchedAt,
      field.confidence ?? null,
    ],
  );
}

export async function persistExactWebProductSources(
  tx: DatabaseSession,
  productId: string,
  sources: ExactWebProductSource[],
  fetchedAt = new Date().toISOString(),
): Promise<number> {
  let fieldsPersisted = 0;
  for (const source of sources) {
    const fields: ProductEnrichmentFieldInput[] = [
      ...source.facts.map((fact) => ({
        fieldName: fact.fieldName,
        value: fact.value,
        provider: "keenable",
        providerRecordId: source.url,
        fetchedAt,
      })),
      {
        fieldName: "source_url",
        value: source.url,
        provider: "keenable",
        providerRecordId: source.url,
        fetchedAt,
      },
      ...(source.sourceDate ? [{
        fieldName: "source_date",
        value: source.sourceDate,
        provider: "keenable",
        providerRecordId: source.url,
        fetchedAt,
      }] : []),
    ];
    for (const field of fields) {
      await persistProductEnrichmentField(tx, productId, field);
      fieldsPersisted += 1;
    }
  }
  return fieldsPersisted;
}

export async function persistHouseholdProductOverride(
  db: DatabaseSession,
  householdId: string,
  productId: string,
  fieldName: string,
  value: unknown,
): Promise<void> {
  await db.query(
    `INSERT INTO enrichment_fields
      (id, product_id, field_name, value_json, provider, provider_record_id, fetched_at, confidence, user_override, household_id)
     VALUES($1,$2,$3,$4::jsonb,'manual',$5,now(),NULL,true,$5)
     ON CONFLICT(product_id, field_name, provider, provider_record_id)
     DO UPDATE SET value_json=EXCLUDED.value_json,
                   fetched_at=EXCLUDED.fetched_at,
                   confidence=NULL,
                   user_override=true,
                   household_id=EXCLUDED.household_id`,
    [
      `enrichment:manual:${householdId}:${productId}:${fieldName}`,
      productId,
      fieldName,
      JSON.stringify(value),
      householdId,
    ],
  );
}

export async function lookupExactOpenFoodFactsProduct(
  db: Database,
  rawBarcode: string,
): Promise<{
  barcode: string;
  product: OpenFoodFactsProduct | null;
  persistedProduct?: PersistedProduct;
  cacheHit: boolean;
}> {
  const barcode = normalizeGtin(rawBarcode);
  const cached = await readLookupCache<OpenFoodFactsProduct | null>(db, "openfoodfacts", barcode);
  if (cached?.status === "not_found") {
    return { barcode, product: null, cacheHit: true };
  }

  const product = cached?.status === "found"
    ? cached.response
    : await lookupOpenFoodFactsProduct(barcode);
  if (!product) {
    if (!cached) {
      await writeLookupCache(
        db,
        "openfoodfacts",
        barcode,
        "not_found",
        null,
        OPEN_FOOD_FACTS_NOT_FOUND_LOOKUP_TTL_MS,
      );
    }
    return { barcode, product: null, cacheHit: Boolean(cached) };
  }

  const persistedProduct = await db.transaction(async (tx) => {
    const persisted = await persistOpenFoodFactsProduct(tx, product);
    if (!cached) {
      await writeLookupCache(
        tx,
        "openfoodfacts",
        barcode,
        "found",
        product,
        OPEN_FOOD_FACTS_FOUND_LOOKUP_TTL_MS,
      );
    }
    return persisted;
  });

  return {
    barcode,
    product,
    persistedProduct,
    cacheHit: Boolean(cached),
  };
}

export async function persistOpenFoodFactsProducts(
  db: Database,
  products: OpenFoodFactsProduct[],
): Promise<PersistedProduct[]> {
  return db.transaction(async (tx) => {
    const persisted = [];
    for (const product of products) {
      const row = await persistOpenFoodFactsProduct(tx, product);
      persisted.push(row);
    }
    return persisted;
  });
}

export async function persistOpenPrices(
  db: DatabaseSession,
  productId: string,
  barcode: string,
  observations: OpenPriceObservation[],
): Promise<void> {
  const fetchedAt = new Date().toISOString();
  for (const observation of observations) {
    if (observation.productCode && observation.productCode !== barcode) continue;
    await db.query(
      `INSERT INTO public_price_observations
        (id, provider, provider_record_id, product_id, product_code, price, currency,
         observed_on, price_per, receipt_quantity, store_name, location_json, proof_json, fetched_at)
       VALUES($1,'open_prices',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13)
       ON CONFLICT(provider, provider_record_id)
       DO UPDATE SET product_id=EXCLUDED.product_id,
                     price=EXCLUDED.price,
                     currency=EXCLUDED.currency,
                     observed_on=EXCLUDED.observed_on,
                     price_per=EXCLUDED.price_per,
                     receipt_quantity=EXCLUDED.receipt_quantity,
                     store_name=EXCLUDED.store_name,
                     location_json=EXCLUDED.location_json,
                     proof_json=EXCLUDED.proof_json,
                     fetched_at=EXCLUDED.fetched_at`,
      [
        `open-price:${observation.id}`,
        observation.id,
        productId,
        observation.productCode ?? barcode,
        observation.price,
        observation.currency,
        observation.date ?? null,
        observation.pricePer ?? null,
        observation.receiptQuantity ?? null,
        observation.storeName ?? null,
        observation.location ? JSON.stringify(observation.location) : null,
        observation.proof ? JSON.stringify(observation.proof) : null,
        fetchedAt,
      ],
    );
  }
}

export async function persistUsdaFoodMapping(
  db: Database,
  productId: string,
  fdcId: number,
  food: Record<string, unknown>,
): Promise<void> {
  const fetchedAt = new Date().toISOString();
  const nutrients = Array.isArray(food.foodNutrients)
    ? food.foodNutrients.flatMap((entry) => {
      if (typeof entry !== "object" || entry === null) return [];
      const record = entry as Record<string, unknown>;
      const nutrient = typeof record.nutrient === "object" && record.nutrient !== null
        ? record.nutrient as Record<string, unknown>
        : record;
      const name = typeof nutrient.name === "string" ? nutrient.name : undefined;
      const value = typeof record.amount === "number"
        ? record.amount
        : typeof record.value === "number"
          ? record.value
          : undefined;
      const unit = typeof nutrient.unitName === "string" ? nutrient.unitName : undefined;
      return name && value !== undefined ? [{ name, value, unit }] : [];
    })
    : [];
  const fields: Array<{ name: string; value: unknown }> = [
    { name: "usda_fdc_id", value: fdcId },
    { name: "usda_description", value: food.description },
    { name: "usda_data_type", value: food.dataType },
    { name: "usda_food_category", value: food.foodCategory },
    { name: "usda_nutrients", value: nutrients },
  ];
  await db.transaction(async (tx) => {
    for (const field of fields) {
      if (field.value === undefined || field.value === null) continue;
      await tx.query(
        `INSERT INTO enrichment_fields
          (id, product_id, field_name, value_json, provider, provider_record_id, fetched_at, confidence, user_override)
         VALUES($1,$2,$3,$4::jsonb,'usda_fooddata_central',$5,$6,NULL,false)
         ON CONFLICT(product_id, field_name, provider, provider_record_id)
         DO UPDATE SET value_json=EXCLUDED.value_json, fetched_at=EXCLUDED.fetched_at
         WHERE enrichment_fields.user_override=false`,
        [`enrichment:usda:${productId}:${field.name}`, productId, field.name, JSON.stringify(field.value), String(fdcId), fetchedAt],
      );
    }
  });
}

export async function loadProductDetail(db: DatabaseSession, householdId: string, productId: string) {
  const productResult = await db.query<ProductRow>(
    `SELECT id, kind, display_name, barcode FROM products WHERE id=$1 LIMIT 1`,
    [productId],
  );
  const product = productResult.rows[0];
  if (!product) return undefined;

  const fieldsResult = await db.query<{
    field_name: string;
    value_json: unknown;
    provider: string;
    provider_record_id: string | null;
    fetched_at: string | Date;
    confidence: number | string | null;
    user_override: boolean;
  } & Record<string, unknown>>(
    `SELECT field_name, value_json, provider, provider_record_id, fetched_at, confidence, user_override
       FROM enrichment_fields
      WHERE product_id=$1
        AND (household_id IS NULL OR household_id=$2)
      ORDER BY field_name,
               user_override DESC,
               CASE WHEN household_id=$2 THEN 1 ELSE 0 END DESC,
               provider,
               fetched_at DESC,
               id DESC`,
    [productId, householdId],
  );
  const pricesResult = await db.query<{
    id: string;
    price: number | string;
    currency: string;
    observed_on: string | Date | null;
    price_per: string | null;
    receipt_quantity: number | string | null;
    store_name: string | null;
    provider: string;
    provider_record_id: string;
  } & Record<string, unknown>>(
    `SELECT id, price, currency, observed_on, price_per, receipt_quantity, store_name, provider, provider_record_id
       FROM public_price_observations WHERE product_id=$1 ORDER BY observed_on DESC NULLS LAST, id`,
    [productId],
  );

  return {
    product: {
      id: product.id,
      kind: product.kind,
      displayName: product.display_name,
      barcode: product.barcode,
    },
    fields: fieldsResult.rows.map((field) => ({
      fieldName: field.field_name,
      value: field.field_name === "barcode" ? String(field.value_json) : jsonValue(field.value_json),
      provider: field.provider,
      providerRecordId: field.provider_record_id,
      fetchedAt: field.fetched_at instanceof Date ? field.fetched_at.toISOString() : new Date(field.fetched_at).toISOString(),
      confidence: field.confidence === null ? undefined : Number(field.confidence),
      userOverride: field.user_override,
    })),
    publicPrices: pricesResult.rows.map((price) => ({
      id: price.id,
      price: Number(price.price),
      currency: price.currency,
      date: price.observed_on instanceof Date ? price.observed_on.toISOString().slice(0, 10) : price.observed_on,
      pricePer: price.price_per,
      receiptQuantity: price.receipt_quantity === null ? undefined : Number(price.receipt_quantity),
      storeName: price.store_name,
      provider: price.provider,
      providerRecordId: price.provider_record_id,
    })),
  };
}
