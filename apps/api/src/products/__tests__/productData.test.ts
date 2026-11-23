import assert from "node:assert/strict";
import test from "node:test";
import { lookupOpenFoodFactsProduct, normalizeGtin, searchOpenFoodFactsProducts } from "../productData.js";

const validBarcode = "8711327624511";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("GTIN normalization validates supported lengths and check digits", () => {
  assert.equal(normalizeGtin(validBarcode), validBarcode);
  assert.equal(normalizeGtin("4006 3813-33931"), "4006381333931");
  assert.throws(() => normalizeGtin("4006381333932"), /check digit/);
  assert.throws(() => normalizeGtin("1234567"), /EAN-8/);
  assert.throws(() => normalizeGtin("871132762451X"), /barcode/);
});

test("UPC-E scanner values expand to the equivalent UPC-A GTIN across compression rules", () => {
  const checkDigit = (body: string) => {
    const sum = [...body].reduce(
      (total, digit, index) => total + Number(digit) * (index % 2 === 0 ? 3 : 1),
      0,
    );
    return String((10 - sum % 10) % 10);
  };
  const cases = [
    { upce: "04252614", upca: "042100005264" },
    ...["01230000045", "01234000005", "01234500006"].map((body, index) => {
      const compressed = ["123453", "123454", "123456"][index]!;
      const check = checkDigit(body);
      return { upce: `0${compressed}${check}`, upca: `${body}${check}` };
    }),
  ];

  for (const barcode of cases) {
    assert.equal(normalizeGtin(barcode.upce, "upc_e"), barcode.upca);
  }
  assert.throws(() => normalizeGtin("04252615", "upc_e"), /check digit/);
  assert.throws(() => normalizeGtin("24252614", "upc_e"), /number system/);
  assert.throws(() => normalizeGtin("04252614"), /check digit/);
});

test("Open Food Facts v3 success response resolves the exact requested barcode", async () => {
  const product = await lookupOpenFoodFactsProduct(validBarcode, async () => jsonResponse({
    status: "success",
    product: {
      code: validBarcode,
      product_name_de: "Green ice tea strawberry",
      brands: "Lipton",
      quantity: "1,5 l",
      product_quantity: 1.5,
      product_quantity_unit: "l",
      ingredients_text: "Water, tea extract",
      allergens: "en:unknown",
      nutriments: { energy_kcal_100g: 19 },
    },
  }));

  assert.ok(product);
  assert.equal(product.barcode, validBarcode);
  assert.equal(product.displayName, "Green ice tea strawberry");
  assert.equal(product.brand, "Lipton");
  assert.deepEqual(product.packageQuantity, { value: 1.5, unit: "l" });
  assert.equal(product.ingredients, "Water, tea extract");
});

test("Open Food Facts rejects a provider record whose returned barcode differs", async () => {
  const product = await lookupOpenFoodFactsProduct(validBarcode, async () => jsonResponse({
    status: "success",
    product: { code: "8711327624528", product_name: "Different product" },
  }));
  assert.equal(product, null);
});

test("Open Food Facts missing products return null and HTTP failures remain errors", async () => {
  const missing = await lookupOpenFoodFactsProduct(validBarcode, async () => jsonResponse({ status: "failure" }));
  assert.equal(missing, null);
  await assert.rejects(
    lookupOpenFoodFactsProduct(validBarcode, async () => jsonResponse({ message: "upstream failure" }, 503)),
    /HTTP 503/,
  );
});

test("Open Food Facts search requires every query token to match a candidate and accepts brand arrays", async () => {
  let requestBody: Record<string, unknown> | undefined;
  const products = await searchOpenFoodFactsProducts("Lipton strawberry", async (input, init) => {
    assert.equal(String(input), "https://search.openfoodfacts.org/search");
    assert.equal(init?.method, "POST");
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return jsonResponse({
      hits: [
        { code: validBarcode, product_name: "Green ice tea strawberry", brands: ["Lipton"], quantity: "1,5 l" },
        { code: "8711327624528", product_name: "Strawberry yogurt", brands: ["Milky" ] },
        { code: "8711327624535", product_name: "Green tea", brands: ["Lipton"] },
        { code: "4006381333932", product_name: "Lipton strawberry", brands: ["Lipton"] },
        { code: "4006381333931" },
      ],
    });
  });

  assert.equal(products.length, 1);
  assert.equal(products[0]?.barcode, validBarcode);
  assert.equal(products[0]?.brand, "Lipton");
  assert.deepEqual(products[0]?.packageQuantity, { value: 1.5, unit: "l" });
  assert.equal(typeof requestBody?.q, "string");
  assert.match(String(requestBody?.q), /brands:lipton\*/);
  assert.match(String(requestBody?.q), /product_name\.en:strawberry\*/);
});

test("Open Food Facts search reports provider failures and rejects punctuation-only queries", async () => {
  await assert.rejects(
    searchOpenFoodFactsProducts("Lipton", async () => jsonResponse({ message: "unavailable" }, 503)),
    /HTTP 503/,
  );
  await assert.rejects(searchOpenFoodFactsProducts("---"), /product name or brand/);
});
