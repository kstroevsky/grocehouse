import assert from "node:assert/strict";
import test from "node:test";
import { LEGACY_HOUSEHOLD_ID } from "../../household/accessContext.js";
import { persistHouseholdProductOverride } from "../manualProductFields.js";
import { loadNutrition } from "../nutritionEvidence.js";
import { createTestDatabase } from "../../db/testDatabase.js";
import {
  fetchCatalogCandidate,
  loadProductDetail,
  loadProducts,
  persistOpenFoodFactsProduct,
  persistProductEnrichmentField,
  persistOpenPrices,
  readLookupCache,
  requireAccessibleProduct,
  writeLookupCache,
} from "../productCatalog.js";
import type { OpenFoodFactsProduct } from "../productData.js";
import { createTestServer } from "../../testing/testServer.js";

const barcode = "8711327624511";

test("Open Food Facts name search caches positive and empty results without creating catalog or Shopping state", async (context) => {
  const queries: string[] = [];
  const { app, db } = await createTestServer({
    routeDependencies: {
      searchOpenFoodFactsProducts: async (query) => {
        queries.push(query);
        if (query === "Unavailable") throw new Error("Open Food Facts provider unavailable");
        return query.toLocaleLowerCase("de-DE") === "lipton strawberry" ? [openFoodFactsProduct()] : [];
      },
    },
  });
  context.after(() => app.close());

  const search = (query: string) => app.inject({
    method: "POST",
    url: "/products/open-food-facts/search",
    payload: { query },
  });
  const found = await search("Lipton strawberry");
  assert.equal(found.statusCode, 200, found.body);
  assert.deepEqual(found.json(), { products: [openFoodFactsProduct()], cacheHit: false });
  const cached = await search("  LIPTON strawberry  ");
  assert.equal(cached.statusCode, 200, cached.body);
  assert.deepEqual(cached.json(), { products: [openFoodFactsProduct()], cacheHit: true });
  const missing = await search("Unknown snack");
  assert.deepEqual(missing.json(), { products: [], cacheHit: false });
  assert.deepEqual((await search("unknown snack")).json(), { products: [], cacheHit: true });
  assert.deepEqual(queries, ["Lipton strawberry", "Unknown snack"]);

  const products = await app.inject({ method: "GET", url: "/products" });
  assert.equal(products.statusCode, 200, products.body);
  assert.deepEqual(products.json<{ products: unknown[] }>().products, []);
  const shopping = await db.query<{ count: string }>("SELECT COUNT(*) AS count FROM shopping_intents");
  assert.equal(Number(shopping.rows[0]?.count), 0);
  const metrics = await db.query<{ count: string }>("SELECT COUNT(*) AS count FROM matching_session_metrics");
  assert.equal(Number(metrics.rows[0]?.count), 0);

  for (const query of ["", "x", "x".repeat(101)]) {
    const invalid = await search(query);
    assert.equal(invalid.statusCode, 400, invalid.body);
  }
  const failed = await search("Unavailable");
  assert.equal(failed.statusCode, 502, failed.body);
  assert.match(failed.json<{ message: string }>().message, /provider unavailable/);
});

test("Open Food Facts name search requires authenticated household access", async (context) => {
  const { app } = await createTestServer({ routeDependencies: { requireAuthenticatedSession: true } });
  context.after(() => app.close());
  const response = await app.inject({
    method: "POST",
    url: "/products/open-food-facts/search",
    payload: { query: "Lipton strawberry" },
  });
  assert.equal(response.statusCode, 401, response.body);
});

function openFoodFactsProduct(overrides: Partial<OpenFoodFactsProduct> = {}): OpenFoodFactsProduct {
  return {
    barcode,
    displayName: "Green ice tea strawberry",
    brand: "Lipton",
    marketTags: ["en:netherlands"],
    quantityText: "1,5 l",
    packageQuantity: { value: 1.5, unit: "l" },
    ingredients: "Water, tea extract",
    allergens: "en:unknown",
    nutriments: { energy_kcal_100g: 19 },
    ...overrides,
  };
}

test("product catalog reads match public routes and stay household-scoped", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());

  const otherHouseholdId = "household:catalog-other";
  const otherMemberId = "member:catalog-other";
  await db.query("INSERT INTO households(id, display_name) VALUES($1,$2)", [otherHouseholdId, "Catalog other"]);
  await db.query("INSERT INTO members(id, display_name) VALUES($1,$2)", [otherMemberId, "Catalog other member"]);
  await db.query(
    "INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2)",
    [otherHouseholdId, otherMemberId],
  );
  await db.query(
    `INSERT INTO products(id, kind, display_name, barcode, owner_household_id)
     VALUES
       ('gtin:catalog-global','packaged','Catalog Alpha','9900000000001',NULL),
       ('product:catalog-legacy','generic','Catalog beta',NULL,$1),
       ('product:catalog-other','generic','Catalog Gamma',NULL,$2),
       ('ocr:catalog-hidden','generic','Catalog hidden OCR',NULL,$1),
       ('fixture:catalog-hidden','generic','Catalog hidden fixture',NULL,$1)`,
    [LEGACY_HOUSEHOLD_ID, otherHouseholdId],
  );

  const legacyDirect = await loadProducts(db, LEGACY_HOUSEHOLD_ID);
  const legacyPublic = await app.inject({ method: "GET", url: "/products" });
  assert.equal(legacyPublic.statusCode, 200, legacyPublic.body);
  const legacyWireProjection = JSON.parse(JSON.stringify(legacyDirect)) as typeof legacyDirect;
  assert.deepEqual(legacyPublic.json<{ products: typeof legacyDirect }>().products, legacyWireProjection);
  assert.deepEqual(
    legacyDirect.filter((product) => product.id.includes("catalog-")).map((product) => product.id),
    ["gtin:catalog-global", "product:catalog-legacy"],
  );

  const otherDirect = await loadProducts(db, otherHouseholdId);
  const otherPublic = await app.inject({
    method: "GET",
    url: "/products",
    headers: {
      "x-groceries-household-id": otherHouseholdId,
      "x-groceries-member-id": otherMemberId,
    },
  });
  assert.equal(otherPublic.statusCode, 200, otherPublic.body);
  const otherWireProjection = JSON.parse(JSON.stringify(otherDirect)) as typeof otherDirect;
  assert.deepEqual(otherPublic.json<{ products: typeof otherDirect }>().products, otherWireProjection);
  assert.deepEqual(
    otherDirect.filter((product) => product.id.includes("catalog-")).map((product) => product.id),
    ["gtin:catalog-global", "product:catalog-other"],
  );

  await requireAccessibleProduct(db, LEGACY_HOUSEHOLD_ID, "gtin:catalog-global");
  await requireAccessibleProduct(db, LEGACY_HOUSEHOLD_ID, "product:catalog-legacy");
  await assert.rejects(
    () => requireAccessibleProduct(db, LEGACY_HOUSEHOLD_ID, "product:catalog-other"),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as Error & { statusCode?: number }).statusCode, 404);
      assert.equal(error.message, "Product product:catalog-other was not found");
      return true;
    },
  );

  const inaccessiblePublic = await app.inject({
    method: "GET",
    url: "/products/product%3Acatalog-other",
  });
  assert.equal(inaccessiblePublic.statusCode, 404, inaccessiblePublic.body);
  assert.equal(inaccessiblePublic.json<{ message: string }>().message, "Product product:catalog-other was not found");
});

test("verified Open Food Facts import persists a catalogue product without mutating a receipt draft", async (context) => {
  const lookupCalls: string[] = [];
  const { app } = await createTestServer({
    routeDependencies: {
      lookupExactOpenFoodFactsProduct: async (database, requestedBarcode) => {
        lookupCalls.push(requestedBarcode);
        const product = openFoodFactsProduct({
          barcode: requestedBarcode,
          displayName: "Sprite Zero",
          brand: "Sprite",
          quantityText: "1 l",
          packageQuantity: { value: 1, unit: "l" },
        });
        const persistedProduct = await database.transaction((tx) => persistOpenFoodFactsProduct(tx, product));
        return {
          barcode: requestedBarcode,
          product,
          persistedProduct,
          cacheHit: false,
        };
      },
    },
  });
  context.after(() => app.close());

  const created = await app.inject({
    method: "POST",
    url: "/receipt-drafts/from-fixture",
    payload: {
      intakeId: "catalog-import-no-draft-mutation-001",
      fixtureId: "edeka",
      originalName: "catalog-import-no-draft-mutation-001.png",
    },
  });
  assert.equal(created.statusCode, 200, created.body);
  const draftId = created.json<{ draft: { id: string } }>().draft.id;
  const before = await app.inject({ method: "GET", url: `/receipt-drafts/${encodeURIComponent(draftId)}` });
  assert.equal(before.statusCode, 200, before.body);

  const response = await app.inject({
    method: "POST",
    url: "/products/open-food-facts/import",
    payload: { barcode: "5449000121172" },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), {
    barcode: "5449000121172",
    product: {
      id: "gtin:5449000121172",
      kind: "packaged",
      displayName: "Sprite Zero",
      barcode: "5449000121172",
    },
    cacheHit: false,
  });
  assert.deepEqual(lookupCalls, ["5449000121172"]);

  const catalogue = await app.inject({ method: "GET", url: "/products" });
  assert.equal(catalogue.statusCode, 200, catalogue.body);
  assert.ok(catalogue.json<{ products: Array<{ id: string }> }>().products.some((product) => product.id === "gtin:5449000121172"));

  const after = await app.inject({ method: "GET", url: `/receipt-drafts/${encodeURIComponent(draftId)}` });
  assert.equal(after.statusCode, 200, after.body);
  assert.deepEqual(after.json(), before.json());
});

test("Open Food Facts catalog import expands scanned UPC-E before exact lookup", async (context) => {
  const barcodes: string[] = [];
  const { app } = await createTestServer({
    routeDependencies: {
      lookupExactOpenFoodFactsProduct: async (_database, barcode) => {
        barcodes.push(barcode);
        return { barcode, product: null, cacheHit: false };
      },
    },
  });
  context.after(() => app.close());

  const response = await app.inject({
    method: "POST",
    url: "/products/open-food-facts/import",
    payload: { barcode: "04252614", barcodeType: "upc_e" },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), { barcode: "042100005264", product: null, cacheHit: false });
  assert.deepEqual(barcodes, ["042100005264"]);

  const unsupported = await app.inject({
    method: "POST",
    url: "/products/open-food-facts/import",
    payload: { barcode: "04252614", barcodeType: "ean8" },
  });
  assert.equal(unsupported.statusCode, 400, unsupported.body);
  assert.deepEqual(barcodes, ["042100005264"]);
});

test("Open Food Facts import validates GTINs and reports missing and failed lookups", async (context) => {
  const lookupCalls: string[] = [];
  const { app } = await createTestServer({
    routeDependencies: {
      lookupExactOpenFoodFactsProduct: async (_database, requestedBarcode) => {
        lookupCalls.push(requestedBarcode);
        if (requestedBarcode === "7622300318178") {
          return { barcode: requestedBarcode, product: null, cacheHit: false };
        }
        throw new Error("Open Food Facts provider unavailable");
      },
    },
  });
  context.after(() => app.close());

  const invalid = await app.inject({
    method: "POST",
    url: "/products/open-food-facts/import",
    payload: { barcode: "1234" },
  });
  assert.equal(invalid.statusCode, 400, invalid.body);
  assert.deepEqual(lookupCalls, []);

  const missing = await app.inject({
    method: "POST",
    url: "/products/open-food-facts/import",
    payload: { barcode: "7622300318178" },
  });
  assert.equal(missing.statusCode, 200, missing.body);
  assert.deepEqual(missing.json(), {
    barcode: "7622300318178",
    product: null,
    cacheHit: false,
  });

  const failed = await app.inject({
    method: "POST",
    url: "/products/open-food-facts/import",
    payload: { barcode: "3153126826003" },
  });
  assert.equal(failed.statusCode, 502, failed.body);
  assert.equal(failed.json<{ message: string }>().message, "Open Food Facts provider unavailable");
  assert.deepEqual(lookupCalls, ["7622300318178", "3153126826003"]);
});

test("lookup cache reuses positive and negative results and expires them", async () => {
  const db = await createTestDatabase();
  try {
    await writeLookupCache(db, "openfoodfacts", barcode, "found", { barcode }, 60_000);
    const found = await readLookupCache<{ barcode: string }>(db, "openfoodfacts", barcode);
    assert.equal(found?.status, "found");
    assert.deepEqual(found?.response, { barcode });

    await writeLookupCache(db, "openfoodfacts", "00000000", "not_found", null, 60_000);
    const missing = await readLookupCache<null>(db, "openfoodfacts", "00000000");
    assert.equal(missing?.status, "not_found");
    assert.equal(missing?.response, null);

    await writeLookupCache(db, "openfoodfacts", "4006381333931", "found", { expired: true }, 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(await readLookupCache(db, "openfoodfacts", "4006381333931"), undefined);

    await writeLookupCache(db, "openfoodfacts", "042100005264", "not_found", null, 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(await readLookupCache(db, "openfoodfacts", "042100005264"), undefined);
  } finally {
    await db.close();
  }
});

test("barcode product enrichment persists field provenance without replacing user overrides", async () => {
  const db = await createTestDatabase();
  try {
    const product = openFoodFactsProduct();
    const persisted = await db.transaction((tx) => persistOpenFoodFactsProduct(tx, product));
    assert.equal(persisted.id, `gtin:${barcode}`);
    assert.equal(persisted.barcode, barcode);

    await db.query(
      `UPDATE enrichment_fields
          SET value_json=$2::jsonb, user_override=true
        WHERE product_id=$1 AND field_name='brand' AND provider='openfoodfacts'`,
      [persisted.id, JSON.stringify("My corrected brand")],
    );
    await db.transaction((tx) => persistOpenFoodFactsProduct(tx, openFoodFactsProduct({ brand: "Provider brand" })));

    const detail = await loadProductDetail(db, LEGACY_HOUSEHOLD_ID, persisted.id);
    assert.ok(detail);
    assert.equal(detail.product.barcode, barcode);
    assert.equal(detail.fields.find((field) => field.fieldName === "barcode")?.value, barcode);
    assert.equal(detail.fields.find((field) => field.fieldName === "brand")?.value, "My corrected brand");
    assert.equal(detail.fields.find((field) => field.fieldName === "brand")?.userOverride, true);
    assert.deepEqual(detail.fields.find((field) => field.fieldName === "market_tags")?.value, ["en:netherlands"]);
    assert.equal(detail.fields.find((field) => field.fieldName === "ingredients")?.provider, "openfoodfacts");
    assert.equal(detail.fields.find((field) => field.fieldName === "ingredients")?.providerRecordId, barcode);
  } finally {
    await db.close();
  }
});

test("public price observations remain separate and reject a mismatched product code", async () => {
  const db = await createTestDatabase();
  try {
    const product = await db.transaction((tx) => persistOpenFoodFactsProduct(tx, openFoodFactsProduct()));
    await db.transaction((tx) => persistOpenPrices(tx, product.id, barcode, [
      {
        id: "price-good",
        productCode: barcode,
        price: 1.79,
        currency: "EUR",
        date: "2026-11-14",
        pricePer: "1.5 l",
        storeName: "Kaufland",
      },
      {
        id: "price-wrong",
        productCode: "8711327624528",
        price: 9.99,
        currency: "EUR",
      },
    ]));

    const detail = await loadProductDetail(db, LEGACY_HOUSEHOLD_ID, product.id);
    assert.equal(detail?.publicPrices.length, 1);
    assert.equal(detail?.publicPrices[0]?.id, "open-price:price-good");
    assert.equal(detail?.publicPrices[0]?.price, 1.79);
    assert.equal(detail?.publicPrices[0]?.provider, "open_prices");
  } finally {
    await db.close();
  }
});

test("public product detail preserves numeric and nullable price behavior for existing consumers", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());

  const product = await db.transaction((tx) => persistOpenFoodFactsProduct(tx, openFoodFactsProduct()));
  await db.transaction((tx) => persistOpenPrices(tx, product.id, barcode, [{
    id: "price-legacy-wire",
    productCode: barcode,
    price: 1.25,
    currency: "EUR",
  }]));

  const response = await app.inject({
    method: "GET",
    url: `/products/${encodeURIComponent(product.id)}`,
  });
  assert.equal(response.statusCode, 200, response.body);
  const price = response.json<{
    detail: {
      publicPrices: Array<{
        price: number;
        date: string | null;
        pricePer: string | null;
        receiptQuantity?: number;
        storeName: string | null;
      }>;
    };
  }>().detail.publicPrices[0];
  assert.ok(price);
  assert.equal(typeof price.price, "number");
  assert.equal(price.price, 1.25);
  assert.equal(price.date, null);
  assert.equal(price.pricePer, null);
  assert.equal("receiptQuantity" in price, false);
  assert.equal(price.storeName, null);
});

test("equivalent retail codes share one product and a price cannot migrate to a different product", async context => {
  const db = await createTestDatabase();
  context.after(() => db.close());
  const save = (code: string) => db.transaction(tx => persistOpenFoodFactsProduct(tx, { barcode: code, displayName: "Example" }));
  const a = await save("0036000291452");
  const b = await save("036000291452");
  assert.equal(a.id, b.id);
  await assert.rejects(save("22160195"), /retailer|local/i);
  const c = await save(barcode);
  const price = { id: "public-a", price: 2, currency: "EUR" };
  await persistOpenPrices(db, a.id, "036000291452", [price, { ...price, id: "public-b", productCode: "036000291452" }]);
  await persistOpenPrices(db, c.id, barcode, [{ ...price, id: "public-b", productCode: barcode }]);
  assert.equal((await loadProductDetail(db, LEGACY_HOUSEHOLD_ID, a.id))?.publicPrices.length, 1);
  assert.equal((await loadProductDetail(db, LEGACY_HOUSEHOLD_ID, c.id))?.publicPrices.length, 0);
});

test("private barcode collisions cannot leak product details or receive shared enrichment", async context => {
  const db = await createTestDatabase();
  context.after(() => db.close());
  await db.query(
    "INSERT INTO products(id,kind,display_name,barcode,owner_household_id) VALUES('private','packaged','Private', $1,$2)",
    [barcode, LEGACY_HOUSEHOLD_ID],
  );
  await assert.rejects(db.transaction(tx => persistOpenFoodFactsProduct(tx, openFoodFactsProduct())),
    /Conflicting catalog identity/);
  assert.equal((await db.query("SELECT 1 FROM enrichment_fields WHERE product_id='private'")).rows.length, 0);
});

test("global imports refuse to guess between a legacy barcode and a conflicting generated ID", async context => {
  const db = await createTestDatabase();
  context.after(() => db.close());
  await db.query(`INSERT INTO products(id,kind,display_name,barcode) VALUES
    ('first','packaged','First','036000291452'),('gtin:036000291452','packaged','Second',NULL)`);
  await assert.rejects(db.transaction(tx => persistOpenFoodFactsProduct(tx,
    openFoodFactsProduct({ barcode: "036000291452" }))), /Conflicting catalog identity/);
  assert.equal((await db.query("SELECT id FROM products")).rows.length, 2);
});

test("historical web-only facts cannot supply operational nutrition", async context => {
  const db = await createTestDatabase();
  context.after(() => db.close());
  const product = await db.transaction(tx => persistOpenFoodFactsProduct(tx,
    openFoodFactsProduct({ nutriments: undefined })));
  await assert.rejects(persistProductEnrichmentField(db, LEGACY_HOUSEHOLD_ID, product.id, {
    fieldName: "nutriments", value: { proteins_100g: 5 }, provider: "keenable",
    providerRecordId: "https://example.test/other", fetchedAt: "2026-01-03T00:00:00Z",
  }), /stocktake label/);
  await db.query(`INSERT INTO enrichment_fields(id,product_id,field_name,value_json,provider,fetched_at)
    VALUES('historical-web',$1,'nutriments','{"proteins_100g":5}','keenable',now())`, [product.id]);
  const result = await loadNutrition(db, LEGACY_HOUSEHOLD_ID, [product.id]);
  assert.equal(result.has(product.id), false);
  await persistProductEnrichmentField(db, LEGACY_HOUSEHOLD_ID, product.id, {
    fieldName: "nutriments", value: { proteins_100g: 7 }, provider: "stocktake_label",
    providerRecordId: "label", fetchedAt: "2026-01-03T00:00:00Z",
  });
  const own = await loadNutrition(db, LEGACY_HOUSEHOLD_ID, [product.id]);
  assert.equal(own.get(product.id)?.components.find(n => n.key === "proteinG")?.per100, 7);
  const other = await loadNutrition(db, "other", [product.id]);
  assert.equal(other.has(product.id), false);
  assert.ok((await loadProductDetail(db, "other", product.id))?.fields.every(field => field.fieldName !== "nutriments"));
});

test("refreshing an older padded catalog row retains its provider identity and history", async context => {
  const db = await createTestDatabase();
  context.after(() => db.close());
  const padded = "0036000291452";
  const id = "gtin:" + padded;
  await db.query("INSERT INTO products(id,kind,display_name,barcode) VALUES($1,'packaged','Existing',$2)", [id, padded]);
  await db.query(`INSERT INTO enrichment_fields
    (id,product_id,field_name,value_json,provider,provider_record_id,fetched_at,user_override)
    VALUES($1,$2,'brand','"Before"'::jsonb,'openfoodfacts',$3,'2020-01-01',false)`,
    [`enrichment:off:${id}:brand`, id, padded]);
  const result = await db.transaction(tx => persistOpenFoodFactsProduct(tx,
    openFoodFactsProduct({ barcode: "036000291452", brand: "After" })));
  assert.equal(result.id, id);
  const fields = await db.query("SELECT provider_record_id, value_json FROM enrichment_fields WHERE field_name='brand'");
  assert.deepEqual(fields.rows, [{ provider_record_id: padded, value_json: "After" }]);
});

test("concurrent equivalent lookups share a read and recover after provider failure", async context => {
  const db = await createTestDatabase();
  context.after(() => db.close());
  let calls = 0;
  context.mock.method(globalThis, "fetch", async () => {
    calls++;
    if (calls === 1) return new Response(null, { status: 429, headers: { "Retry-After": "60" } });
    return new Response(null, { status: calls === 2 ? 503 : 404 });
  });
  const readPair = () => ["036000291452", "0036000291452"].map(code => fetchCatalogCandidate(db, code));
  for (const result of await Promise.allSettled(readPair())) {
    assert.equal(result.status, "rejected");
    assert.match(result.reason.message, /HTTP 429/);
  }
  assert.equal(calls, 1);
  const [a, b] = await Promise.all(readPair());
  assert.ok(a && b);
  assert.deepEqual(a, b);
  assert.equal(a.product, null);
  assert.equal(a.cacheHit, false);
  assert.equal(calls, 3);
  assert.deepEqual(await fetchCatalogCandidate(db, a.barcode), { ...a, cacheHit: true });
  assert.equal(calls, 3);
});

test("catalog omissions keep prior evidence inspectable without reviving it on a delayed response", async context => {
  const db = await createTestDatabase();
  context.after(() => db.close());
  const old = "2026-01-01T00:00:00Z";
  const recent = "2026-02-01T00:00:00Z";
  const original = openFoodFactsProduct({ lastModified: old, nutriments: { nutrition_data_per: "100g", proteins_100g: 5 } });
  const item = await db.transaction(tx => persistOpenFoodFactsProduct(tx, original, old));
  const read = () => loadProductDetail(db, LEGACY_HOUSEHOLD_ID, item.id);
  assert.equal((await read())?.nutrition.components.find(n => n.key === "proteinG")?.per100, 5);
  await db.transaction(tx => persistOpenFoodFactsProduct(tx,
    { ...original, lastModified: recent, nutriments: undefined, ingredients: undefined }, recent));
  await db.transaction(tx => persistOpenFoodFactsProduct(tx, original, "2026-03-01T00:00:00Z"));
  await db.transaction(tx => persistOpenFoodFactsProduct(tx, { ...original, lastModified: recent }, old));
  const detail = await read();
  assert.ok(detail);
  assert.ok(detail.nutrition.components.every(n => n.per100 === null));
  assert.equal(detail.fields.find(f => f.fieldName === "nutriments")?.stale, true);
  assert.equal(detail.fields.find(f => f.fieldName === "ingredients")?.stale, true);
  assert.equal((await loadNutrition(db, LEGACY_HOUSEHOLD_ID, [item.id])).has(item.id), false);
});

test("catalog changes flag known differences without claiming reformulation or changing manual evidence", async context => {
  const db = await createTestDatabase();
  context.after(() => db.close());
  const original = openFoodFactsProduct({
    ingredients: "Oats, Milk", ingredientLanguage: "en", allergens: "Milk", traces: "May contain nuts",
    labelClaims: "Organic", lastModified: "2026-01-01T00:00:00Z",
    quantityText: "6 × 90 g", packageQuantity: { value: 540, unit: "g" },
    nutriments: { nutrition_data_per: "100g", proteins_100g: 5, fat_100g: 0 },
  });
  const save = (product: OpenFoodFactsProduct, day: number) => db.transaction(tx =>
    persistOpenFoodFactsProduct(tx, product, `2026-01-0${day}T00:00:00Z`));
  const { id } = await save(original, 1);
  const fields = async () => (await loadProductDetail(db, LEGACY_HOUSEHOLD_ID, id))!.fields;
  const notice = async () => (await fields()).find(f => f.fieldName === "last_catalog_change");
  assert.equal(await notice(), undefined);
  const same = { ...original, ingredients: " OATS,  milk ", packageQuantity: { value: 0.54, unit: "kg" as const } };
  await save(same, 2);
  assert.equal(await notice(), undefined);
  const changed = { ...original, ingredients: "Oats, Milk, Sugar", quantityText: "3 × 180 g",
    nutriments: { ...original.nutriments, fat_100g: 2 }, lastModified: "2026-01-03T00:00:00Z" };
  await persistHouseholdProductOverride(db, LEGACY_HOUSEHOLD_ID, id, "ingredients", "Reviewed local ingredients");
  await save(changed, 3);
  assert.deepEqual((await notice())?.value, ["package", "ingredients", "nutrition"]);
  await save(changed, 4);
  await save(original, 5);
  assert.equal((await notice())?.fetchedAt, "2026-01-03T00:00:00.000Z");
  assert.equal((await notice())?.stale, undefined);
  const manual = (await fields()).find(f => f.fieldName === "ingredients" && f.userOverride);
  assert.equal(manual?.value, "Reviewed local ingredients");
  assert.equal(manual?.decision, "override");
  const ingredients = (await fields()).find(f => f.fieldName === "ingredients" && !f.userOverride);
  assert.equal(ingredients?.decision, "superseded");
  assert.equal(ingredients?.language, "en");
  assert.equal(ingredients?.sourceDate, changed.lastModified);
  assert.equal(ingredients?.value, changed.ingredients);
  await persistProductEnrichmentField(db, LEGACY_HOUSEHOLD_ID, id, {
    fieldName: "allergens", provider: "stocktake_label", value: "Soy", providerRecordId: "label", fetchedAt: "2026-01-04T00:00:00Z",
  });
  assert.deepEqual((await fields()).filter(f => f.fieldName === "allergens").map(f => f.decision), ["conflict", "conflict"]);
  assert.equal((await fields()).find(f => f.fieldName === "traces")?.decision, "accepted");
  assert.equal((await fields()).find(f => f.fieldName === "label_claims")?.value, "Organic");
  assert.equal((await loadProductDetail(db, "other", id))?.fields.find(f => f.fieldName === "allergens")?.decision, "accepted");
});
