import { createHash } from "node:crypto";
import type { Database, DatabaseSession } from "../db/client.js";
import { manualFieldRevision } from "./manualProductFields.js";
import { catalogChanges, resolveLabelEvidence } from "./catalogEvidence.js";
import { resolveNutrition } from "./nutritionEvidence.js";
import { staleProductEvidenceSql, visibleProductEvidenceSql, type EffectiveEnrichmentFieldRow } from "./effectiveEnrichment.js";
import { householdScopedId, type AccessContext } from "../household/accessContext.js";
import {
  labelText,
  lookupOpenFoodFactsProduct,
  globalGtin,
  ProductIdentityError,
  sameTradeItem,
  usablePrice,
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
  fetchedAt = new Date(),
): Promise<void> {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error("Lookup cache TTL must be positive.");
  await db.query(
    `INSERT INTO external_lookup_cache(provider, lookup_key, result_status, response_json, fetched_at, expires_at)
     VALUES($1,$2,$3,$4::jsonb,$5,$6)
     ON CONFLICT(provider, lookup_key)
     DO UPDATE SET result_status=EXCLUDED.result_status,
                   response_json=EXCLUDED.response_json,
                   fetched_at=EXCLUDED.fetched_at,
                   expires_at=EXCLUDED.expires_at
     WHERE external_lookup_cache.fetched_at <= EXCLUDED.fetched_at`,
    [provider, lookupKey, status, JSON.stringify(response), fetchedAt.toISOString(), new Date(fetchedAt.getTime() + ttlMs).toISOString()],
  );
}

export async function persistOpenFoodFactsProduct(
  tx: DatabaseSession,
  candidate: OpenFoodFactsProduct,
  fetchedAt = new Date().toISOString(),
): Promise<PersistedProduct> {
  const barcode = globalGtin(candidate.barcode);
  const product = { ...candidate, barcode };
  const id = `gtin:${barcode}`;
  // Legacy catalog rows may use the equivalent longer representation. Never
  // select a private row or guess which of two existing histories should win.
  async function findExisting() {
    const { rows } = await tx.query<ProductRow & { owner_household_id: string | null }>(
      `SELECT id, kind, display_name, barcode, owner_household_id FROM products
        WHERE product_global_gtin(barcode)=$1 OR id=$2 ORDER BY id FOR UPDATE`,
      [barcode.padStart(14, "0"), id],
    );
    const row = rows[0];
    if (rows.length > 1 || row?.owner_household_id || (row && row.kind !== "packaged")
      || (row?.barcode && !sameTradeItem(row.barcode, barcode))) {
      throw apiError(409, "Conflicting catalog identity. Choose a product manually.");
    }
    return row;
  }
  let row = await findExisting();
  if (!row) {
    await tx.query(
      `INSERT INTO products(id, kind, display_name, barcode) VALUES($1,'packaged',$2,$3)
       ON CONFLICT DO NOTHING`, [id, product.displayName, barcode],
    );
    row = await findExisting();
  }
  if (!row) throw new Error("Unable to resolve catalog identity");
  if (!row.barcode) {
    await tx.query("UPDATE products SET barcode=$2 WHERE id=$1", [row.id, barcode]);
    row.barcode = barcode;
  }
  // The field primary key contains the existing product ID. Keep its original
  // provider key too, even when this lookup used an equivalent shorter code.
  const providerKey = row.barcode;
  const previous = await tx.query<{ fetched_at: Date | string | null; modified: string | null; facts: Record<string, unknown> | null }>(
    `SELECT max(fetched_at) AS fetched_at, jsonb_object_agg(field_name, value_json) AS facts,
            max(value_json #>> '{}') FILTER (WHERE field_name='provider_last_modified') AS modified
       FROM enrichment_fields WHERE product_id=$1 AND provider='openfoodfacts'
        AND provider_record_id=$2 AND household_id IS NULL AND NOT user_override`, [row.id, providerKey]);
  const last = previous.rows[0];
  if (last && ((last.fetched_at && new Date(last.fetched_at).getTime() > Date.parse(fetchedAt))
    || (last.modified && product.lastModified && Date.parse(last.modified) > Date.parse(product.lastModified)))) {
    return { id: row.id, kind: row.kind, displayName: row.display_name, barcode: row.barcode };
  }
  const changes = catalogChanges(last?.facts ?? {}, product);
  const fields: Array<{ name: string; value: unknown }> = [
    { name: "last_catalog_change", value: changes.length ? changes : undefined },
    { name: "product_name", value: product.displayName },
    { name: "barcode", value: providerKey },
    { name: "brand", value: product.brand },
    { name: "market_tags", value: product.marketTags },
    { name: "quantity_text", value: product.quantityText },
    { name: "package_quantity", value: product.packageQuantity },
    { name: "ingredients", value: product.ingredients },
    { name: "ingredient_language", value: product.ingredientLanguage },
    { name: "traces", value: product.traces },
    { name: "trace_tags", value: product.traceTags },
    { name: "label_claims", value: product.labelClaims },
    { name: "allergens", value: labelText(product.allergens) },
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
       WHERE enrichment_fields.user_override=false AND enrichment_fields.fetched_at <= EXCLUDED.fetched_at`,
      [`enrichment:off:${row.id}:${field.name}`, row.id, field.name, JSON.stringify(field.value), providerKey, fetchedAt],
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
  householdId: string,
  productId: string,
  field: ProductEnrichmentFieldInput,
): Promise<void> {
  if (field.provider !== "stocktake_label") throw apiError(422, "Only stocktake label evidence can be saved here.");
  await db.query(
    `INSERT INTO enrichment_fields
      (id, product_id, field_name, value_json, provider, provider_record_id, fetched_at, confidence, user_override, household_id)
     SELECT $1,p.id,$3,$4::jsonb,$5,$6,$7,$8,false,$9 FROM products p
      WHERE p.id=$2 AND (p.owner_household_id IS NULL OR p.owner_household_id=$9)
     ON CONFLICT(product_id, field_name, provider, provider_record_id)
     DO UPDATE SET value_json=EXCLUDED.value_json,
                   fetched_at=EXCLUDED.fetched_at,
                   confidence=EXCLUDED.confidence
     WHERE enrichment_fields.user_override=false AND enrichment_fields.household_id=EXCLUDED.household_id
       AND enrichment_fields.fetched_at <= EXCLUDED.fetched_at`,
    [
      householdScopedId("enrichment:label", householdId, `${productId}:${field.fieldName}:${field.providerRecordId}`),
      productId,
      field.fieldName,
      JSON.stringify(field.value),
      field.provider,
      field.providerRecordId,
      field.fetchedAt,
      field.confidence ?? null,
      householdId,
    ],
  );
}

// Only share public provider reads within the same database lifetime.
// Every caller still authorizes and commits its own selection.
const pendingLookups = new WeakMap<Database, Map<string, ReturnType<typeof readCatalogCandidate>>>();

export async function fetchCatalogCandidate(db: Database, rawBarcode: string) {
  const barcode = globalGtin(rawBarcode);
  let pending = pendingLookups.get(db);
  if (!pending) {
    pending = new Map();
    pendingLookups.set(db, pending);
  }
  const existing = pending.get(barcode);
  if (existing) return existing;
  const lookup = readCatalogCandidate(db, barcode);
  pending.set(barcode, lookup);
  try {
    return await lookup;
  } finally {
    pending.delete(barcode);
  }
}

async function readCatalogCandidate(db: Database, barcode: string) {
  const provider = "openfoodfacts_exact_v6";
  const cached = await readLookupCache<OpenFoodFactsProduct | null>(db, provider, barcode);
  if (cached) {
    const product = cached.status === "found" ? cached.response : null;
    if (cached.status === "found" && (!product || !sameTradeItem(product.barcode, barcode))) {
      throw new ProductIdentityError("Cached product identity is unusable");
    }
    return { barcode, product, cacheHit: true, fetchedAt: cached.fetchedAt };
  }
  const product = await lookupOpenFoodFactsProduct(barcode);
  const fetchedAt = new Date().toISOString();
  await writeLookupCache(db, provider, barcode, product ? "found" : "not_found", product,
    product ? OPEN_FOOD_FACTS_FOUND_LOOKUP_TTL_MS : OPEN_FOOD_FACTS_NOT_FOUND_LOOKUP_TTL_MS, new Date(fetchedAt));
  return { barcode, product, cacheHit: false, fetchedAt };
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
  const { barcode, product, cacheHit, fetchedAt } = await fetchCatalogCandidate(db, rawBarcode);
  if (!product) return { barcode, product, cacheHit };
  if (product.marketTags?.length && !product.marketTags.includes("en:germany")) {
    throw new ProductIdentityError("German market unconfirmed. Verify the package and select a product manually.");
  }
  const persistedProduct = await db.transaction(tx => persistOpenFoodFactsProduct(tx, product, fetchedAt));
  return { barcode, product, persistedProduct, cacheHit };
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
  const result = await db.query<{ barcode: string | null }>(
    "SELECT barcode FROM products WHERE id=$1 AND kind='packaged' AND owner_household_id IS NULL", [productId],
  );
  const stored = result.rows[0]?.barcode;
  if (!stored || !sameTradeItem(stored, barcode)) return;
  for (const observation of observations) {
    if (!usablePrice(observation, barcode)) continue;
    await db.query(
      `INSERT INTO public_price_observations
        (id, provider, provider_record_id, product_id, product_code, price, currency,
         observed_on, price_per, receipt_quantity, store_name, location_json, proof_json, fetched_at)
       VALUES($1,'open_prices',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13)
       ON CONFLICT(provider, provider_record_id)
       DO UPDATE SET price=EXCLUDED.price,
                     currency=EXCLUDED.currency,
                     observed_on=EXCLUDED.observed_on,
                     price_per=EXCLUDED.price_per,
                     receipt_quantity=EXCLUDED.receipt_quantity,
                     store_name=EXCLUDED.store_name,
                     location_json=EXCLUDED.location_json,
                     proof_json=EXCLUDED.proof_json,
                     fetched_at=EXCLUDED.fetched_at
       WHERE public_price_observations.product_id=EXCLUDED.product_id
         AND public_price_observations.product_code=EXCLUDED.product_code`,
      [
        `open-price:${observation.id}`,
        observation.id,
        productId,
        stored,
        observation.price,
        observation.currency,
        observation.date ?? null,
        observation.pricePer ?? null,
        observation.receiptQuantity ?? null,
        observation.storeName ?? null,
        observation.storeName ? JSON.stringify({ osm_name: observation.storeName }) : null,
        typeof observation.proof?.id === "string" || typeof observation.proof?.id === "number"
          ? JSON.stringify({ id: observation.proof.id }) : null,
        fetchedAt,
      ],
    );
  }
}

export async function usdaReferenceRevision(db: DatabaseSession, householdId: string, productId: string) {
  const result = await db.query<{ revision: string }>(
    `SELECT provider_record_id || ':' || extract(epoch FROM fetched_at)::text AS revision
       FROM enrichment_fields
      WHERE household_id=$1 AND product_id=$2 AND provider='usda_fooddata_central' AND field_name='usda_fdc_id'`,
    [householdId, productId],
  );
  return result.rows[0]?.revision ?? null;
}

export async function persistUsdaFoodMapping(
  db: Database,
  { householdId, memberId }: AccessContext,
  productId: string,
  fdcId: number,
  food: Record<string, unknown>,
  fetchedAt: string,
  expectedRevision: string | null,
): Promise<void> {
  if (food.fdcId !== fdcId) throw apiError(502, "USDA returned a different food identifier.");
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
    const product = await tx.query(
      `SELECT p.id FROM products p JOIN active_household_memberships m ON m.household_id=$2 AND m.member_id=$3
        WHERE p.id=$1 AND p.kind='generic' AND (p.owner_household_id IS NULL OR p.owner_household_id=$2)
        FOR UPDATE OF p FOR SHARE OF m`, [productId, householdId, memberId]);
    if (!product.rows.length) throw apiError(404, "Generic product is no longer available.");
    if (await usdaReferenceRevision(tx, householdId, productId) !== expectedRevision) {
      throw apiError(409, "The household reference changed during lookup. Review it before selecting again.");
    }
    // Replace this household's entire reference. A different food may omit fields.
    await tx.query(
      `DELETE FROM enrichment_fields WHERE product_id=$1 AND household_id=$2
        AND provider='usda_fooddata_central' AND NOT user_override`, [productId, householdId]);
    const record = householdScopedId("fdc", householdId, String(fdcId));
    for (const field of fields) {
      if (field.value === undefined || field.value === null) continue;
      await tx.query(
        `INSERT INTO enrichment_fields
          (id, product_id, field_name, value_json, provider, provider_record_id, fetched_at, household_id)
         VALUES($1,$2,$3,$4::jsonb,'usda_fooddata_central',$5,$6,$7)`,
        [householdScopedId("enrichment:usda:reference", householdId, `${productId}:${field.name}`),
          productId, field.name, JSON.stringify(field.value), record, fetchedAt, householdId],
      );
    }
  });
}

export async function loadProductDetail(db: DatabaseSession, householdId: string, productId: string) {
  const productResult = await db.query<ProductRow>(
    `SELECT id, kind, display_name, barcode FROM products WHERE id=$1 AND (owner_household_id IS NULL OR owner_household_id=$2) LIMIT 1`,
    [productId, householdId],
  );
  const product = productResult.rows[0];
  if (!product) return undefined;

  const fieldsResult = await db.query<EffectiveEnrichmentFieldRow & { field_name: string; stale: boolean; revision_time: string }>(
    `SELECT id, product_id, field_name, value_json, provider, provider_record_id, fetched_at, confidence, user_override,
            extract(epoch FROM fetched_at)::text AS revision_time, ${staleProductEvidenceSql} AS stale
       FROM enrichment_fields f
      WHERE product_id=$1 AND ${visibleProductEvidenceSql}
      ORDER BY field_name,
               user_override DESC,
               CASE WHEN user_override AND household_id=$2 THEN 1 ELSE 0 END DESC,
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

  const manualRevision = (name: string) => manualFieldRevision(householdId, productId, name,
    fieldsResult.rows.find(f => f.provider === "manual" && f.provider_record_id === householdId && f.field_name === name));
  const fields = fieldsResult.rows.filter(f => !(f.provider === "manual" && f.value_json
    && typeof f.value_json === "object" && !Object.keys(f.value_json).length));
  const labelDecisions = resolveLabelEvidence(fields);
  return {
    manualRevisions: {
      ingredients: manualRevision("ingredients"), allergens: manualRevision("allergens"), nutriments: manualRevision("nutriments"),
    },
    product: {
      id: product.id,
      kind: product.kind,
      displayName: product.display_name,
      barcode: product.barcode,
    },
    nutrition: resolveNutrition(fields.filter(row => !row.stale && row.field_name === "nutriments")),
    fields: fields.map((field) => ({
      fieldName: field.field_name,
      ...labelDecisions.get(field.id),
      ...(field.stale ? { stale: true } : {}),
      value: field.field_name === "barcode" || labelDecisions.get(field.id)?.decision ? String(field.value_json)
        : field.provider === "manual" ? field.value_json : jsonValue(field.value_json),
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
