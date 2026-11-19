import assert from "node:assert/strict";
import test from "node:test";
import { createTestDatabase } from "./db/testDatabase.js";
import {
  loadProductDetail,
  persistOpenFoodFactsProduct,
  persistOpenPrices,
  readLookupCache,
  writeLookupCache,
} from "./productCatalog.js";
import type { OpenFoodFactsProduct } from "./productData.js";

const barcode = "8711327624511";

function openFoodFactsProduct(overrides: Partial<OpenFoodFactsProduct> = {}): OpenFoodFactsProduct {
  return {
    barcode,
    displayName: "Green ice tea strawberry",
    brand: "Lipton",
    quantityText: "1,5 l",
    packageQuantity: { value: 1.5, unit: "l" },
    ingredients: "Water, tea extract",
    allergens: "en:unknown",
    nutriments: { energy_kcal_100g: 19 },
    ...overrides,
  };
}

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

    const detail = await loadProductDetail(db, persisted.id);
    assert.ok(detail);
    assert.equal(detail.product.barcode, barcode);
    assert.equal(detail.fields.find((field) => field.fieldName === "barcode")?.value, barcode);
    assert.equal(detail.fields.find((field) => field.fieldName === "brand")?.value, "My corrected brand");
    assert.equal(detail.fields.find((field) => field.fieldName === "brand")?.userOverride, true);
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

    const detail = await loadProductDetail(db, product.id);
    assert.equal(detail?.publicPrices.length, 1);
    assert.equal(detail?.publicPrices[0]?.id, "open-price:price-good");
    assert.equal(detail?.publicPrices[0]?.price, 1.79);
    assert.equal(detail?.publicPrices[0]?.provider, "open_prices");
  } finally {
    await db.close();
  }
});
