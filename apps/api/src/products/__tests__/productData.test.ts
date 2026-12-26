import assert from "node:assert/strict";
import test from "node:test";
import {
  fetchExactWebProductSources,
  fetchOpenPrices,
  fetchUsdaFoodDetails,
  lookupOpenFoodFactsProduct,
  normalizeGtin,
  searchOpenFoodFactsProducts,
  searchUsdaFoods,
} from "../productData.js";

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
      countries_tags: ["en:netherlands"],
      quantity: "1,5 l",
      product_quantity: 1.5,
      product_quantity_unit: "l",
      ingredients_text: "Water, tea extract",
      allergens: "en:unknown",
      nutrition_data_per: "serving",
      nutriments: { energy_kcal_100g: 19 },
    },
  }));

  assert.ok(product);
  assert.equal(product.barcode, validBarcode);
  assert.equal(product.displayName, "Green ice tea strawberry");
  assert.equal(product.brand, "Lipton");
  assert.deepEqual(product.marketTags, ["en:netherlands"]);
  assert.deepEqual(product.packageQuantity, { value: 1.5, unit: "l" });
  assert.equal(product.ingredients, "Water, tea extract");
  assert.equal(product.nutriments?.nutrition_data_per, "serving");
});

test("Open Food Facts rejects a provider record whose returned barcode differs", async () => {
  await assert.rejects(lookupOpenFoodFactsProduct(validBarcode, async () => jsonResponse({
    status: "success",
    product: { code: "8711327624528", product_name: "Different product" },
  })), /unverified product data/);
  await assert.rejects(lookupOpenFoodFactsProduct(validBarcode, async () => jsonResponse({
    status: "success", product: { code: validBarcode },
  })), /unverified product data/);
});

test("Open Food Facts missing products return null and HTTP failures remain errors", async () => {
  const missing = await lookupOpenFoodFactsProduct(validBarcode, async () => jsonResponse({ status: "failure", result: { id: "product_not_found" } }));
  assert.equal(missing, null);
  await assert.rejects(
    lookupOpenFoodFactsProduct(validBarcode, async () => jsonResponse({ message: "rate limited" }, 429)),
    /HTTP 429/,
  );
  await assert.rejects(
    lookupOpenFoodFactsProduct(validBarcode, async () => jsonResponse({ message: "upstream failure" }, 503)),
    /HTTP 503/,
  );
});

test("Open Food Facts malformed JSON and malformed search payloads remain provider errors", async () => {
  await assert.rejects(
    lookupOpenFoodFactsProduct(validBarcode, async () => new Response("{", {
      status: 200,
      headers: { "content-type": "application/json" },
    })),
    (error: unknown) => error instanceof SyntaxError,
  );

  await assert.rejects(
    searchOpenFoodFactsProducts("Lipton", async () => jsonResponse({ hits: {} })),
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

test("Open Food Facts search preserves multiple valid matches when the provider result is ambiguous", async () => {
  const products = await searchOpenFoodFactsProducts("Lipton strawberry", async () => jsonResponse({
    hits: [
      { code: validBarcode, product_name: "Lipton strawberry tea", brands: "Lipton" },
      { code: "4006381333931", product_name: "Lipton strawberry zero", brands: "Lipton" },
    ],
  }));

  assert.deepEqual(products.map((product) => product.barcode), [validBarcode, "4006381333931"]);
});

test("Open Prices filters malformed and mismatched observations and reports rate limits", async () => {
  const observations = await fetchOpenPrices(validBarcode, async () => jsonResponse({
    items: [
      {
        id: 101,
        product_code: validBarcode,
        product_name: "Green ice tea strawberry",
        price: 1.79,
        currency: "EUR",
        receipt_quantity: 2,
        location: { osm_name: "Kaufland" },
        proof: { id: "proof-101" },
      },
      { id: 102, product_code: "4006381333931", price: 9.99, currency: "EUR" },
      { id: 103, product_code: validBarcode, price: "1.99", currency: "EUR" },
      { id: 104, product_code: validBarcode, price: 1.99 },
      { product_code: validBarcode, price: 1.99, currency: "EUR" },
    ],
  }));

  assert.deepEqual(observations, [{
    id: "101",
    productCode: validBarcode,
    productName: "Green ice tea strawberry",
    price: 1.79,
    currency: "EUR",
    date: undefined,
    pricePer: undefined,
    receiptQuantity: 2,
    storeName: "Kaufland",
    location: { osm_name: "Kaufland" },
    proof: { id: "proof-101" },
  }]);

  await assert.rejects(
    fetchOpenPrices(validBarcode, async () => jsonResponse({ detail: "rate limited" }, 429)),
    /HTTP 429/,
  );
});

test("USDA search filters malformed candidates and keeps provider failures visible", async () => {
  const candidates = await searchUsdaFoods("rolled oats", "test-key", async () => jsonResponse({
    foods: [
      { fdcId: 123456, description: "Oats, rolled", dataType: "Foundation", foodCategory: "Cereal grains", score: 0.98 },
      { fdcId: 0, description: "Zero id", dataType: "Foundation" },
      { fdcId: "123457", description: "String id", dataType: "Foundation" },
      { fdcId: 123458, description: "", dataType: "Foundation" },
      { fdcId: 123459, description: "Missing type" },
    ],
  }));

  assert.deepEqual(candidates, [{
    fdcId: 123456,
    description: "Oats, rolled",
    dataType: "Foundation",
    foodCategory: "Cereal grains",
    score: 0.98,
  }]);

  await assert.rejects(
    searchUsdaFoods("rolled oats", "test-key", async () => jsonResponse({ message: "unavailable" }, 503)),
    /HTTP 503/,
  );
});

test("provider timeout errors propagate and outbound requests carry an abort signal", async () => {
  await assert.rejects(
    searchUsdaFoods("rolled oats", "test-key", async (_input, init) => {
      assert.ok(init?.signal);
      assert.equal(init.signal.aborted, false);
      const timeout = new Error("provider timed out");
      timeout.name = "TimeoutError";
      throw timeout;
    }),
    (error: unknown) => error instanceof Error && error.name === "TimeoutError",
  );
});

test("exact web enrichment searches by GTIN, validates fetched content, and extracts bounded facts", async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const sources = await fetchExactWebProductSources(validBarcode, async (input, init) => {
    const url = String(input);
    requests.push({ url, init });
    if (url.endsWith("/search/public")) {
      return jsonResponse({
        results: [
          {
            title: "Exact product page",
            url: "https://example.test/products/tea",
            published_at: "2026-10-01",
          },
          {
            title: "Nearby product",
            url: "https://example.test/products/other",
          },
        ],
      });
    }
    return jsonResponse({
      results: [
        {
          url: "https://example.test/products/tea",
          title: "Exact product page",
          content: [
            `GTIN: ${validBarcode}`,
            "Product name: Green tea strawberry",
            "Brand: Example Brand",
            "Net quantity: 1 l",
            "Pack count: 2",
            "Ingredients: Water, tea extract",
            "Allergens: None declared",
            "| Nutrition | per 100 g |",
            "| --- | --- |",
            "| Energy | 22 kcal |",
            "| Protein | 0.1 g |",
            "| Fat | 0 g |",
            "| Carbohydrates | 5.2 g |",
          ].join("\n"),
        },
        {
          url: "https://example.test/products/tea#duplicate",
          content: `GTIN: ${validBarcode}\nBrand: Duplicate exact page`,
        },
        {
          url: "https://example.test/products/other",
          content: "GTIN: 4006381333931\nBrand: Wrong product",
        },
      ],
    });
  });

  assert.equal(requests.length, 2);
  assert.equal(new Headers(requests[0]!.init?.headers).get("x-keenable-title"), "Grocehouse exact product enrichment");
  assert.deepEqual(JSON.parse(String(requests[0]!.init?.body)), {
    query: validBarcode,
    max_results: 5,
    snippet_max_length: 500,
  });
  assert.deepEqual(JSON.parse(String(requests[1]!.init?.body)), {
    urls: ["https://example.test/products/tea", "https://example.test/products/other"],
    content: { max_chars: 12_000 },
    retrieval: { max_age_hours: 0 },
  });
  assert.deepEqual(sources, [{
    url: "https://example.test/products/tea",
    title: "Exact product page",
    sourceDate: "2026-10-01",
    facts: [
      { fieldName: "product_name", value: "Green tea strawberry" },
      { fieldName: "brand", value: "Example Brand" },
      { fieldName: "quantity_text", value: "1 l" },
      { fieldName: "package_quantity", value: { value: 1, unit: "l" } },
      { fieldName: "pack_count", value: 2 },
      { fieldName: "ingredients", value: "Water, tea extract" },
      { fieldName: "allergens", value: "None declared" },
      {
        fieldName: "nutriments",
        value: {
          "energy-kcal_100g": 22,
          proteins_100g: 0.1,
          fat_100g: 0,
          carbohydrates_100g: 5.2,
        },
      },
    ],
  }]);
});

test("exact web enrichment reports provider errors and ignores unusable search results", async () => {
  await assert.rejects(
    fetchExactWebProductSources(validBarcode, async () => jsonResponse({ message: "unavailable" }, 503)),
    /Keenable search returned HTTP 503/,
  );

  const sources = await fetchExactWebProductSources(validBarcode, async () => jsonResponse({
    results: [{ url: "javascript:alert(1)" }, { title: "Missing URL" }],
  }));
  assert.deepEqual(sources, []);

  await assert.rejects(
    fetchExactWebProductSources(validBarcode, async () => jsonResponse({ results: { url: "https://example.test" } })),
    /Keenable search returned an invalid response/,
  );

  let requestCount = 0;
  await assert.rejects(
    fetchExactWebProductSources(validBarcode, async () => {
      requestCount += 1;
      return requestCount === 1
        ? jsonResponse({ results: [{ url: "https://example.test/product" }] })
        : jsonResponse({ results: "invalid" });
    }),
    /Keenable fetch returned an invalid response/,
  );

  let oversizedRequestCount = 0;
  const oversizedSources = await fetchExactWebProductSources(validBarcode, async () => {
    oversizedRequestCount += 1;
    return oversizedRequestCount === 1
      ? jsonResponse({ results: [{ url: "https://example.test/product" }] })
      : jsonResponse({
        results: [{
          url: "https://example.test/product",
          content: `GTIN: ${validBarcode}\nBrand: Oversized response\n${"x".repeat(12_001)}`,
        }],
      });
  });
  assert.deepEqual(oversizedSources, []);
});

test("USDA nutrition details preserve the provider payload and report rate limits", async () => {
  const details = await fetchUsdaFoodDetails(123456, "test-key", async (_input, init) => {
    assert.ok(init?.signal);
    return jsonResponse({
      fdcId: 123456,
      description: "Oats, rolled",
      foodNutrients: [{ nutrient: { name: "Protein" }, amount: 13.2 }],
    });
  });
  assert.deepEqual(details, {
    fdcId: 123456,
    description: "Oats, rolled",
    foodNutrients: [{ nutrient: { name: "Protein" }, amount: 13.2 }],
  });

  await assert.rejects(
    fetchUsdaFoodDetails(123456, "test-key", async () => jsonResponse({ message: "rate limited" }, 429)),
    /HTTP 429/,
  );
});

test("restricted retail codes never reach external providers, including padded forms", async () => {
  let calls = 0;
  const fetcher = async () => { calls++; return jsonResponse({}); };
  for (const code of ["22160195", "0000022160195", "00000022160195", "2000000000008", "0200000000004"]) {
    assert.equal(normalizeGtin(code), code);
    for (const lookup of [lookupOpenFoodFactsProduct, fetchOpenPrices, fetchExactWebProductSources]) {
      await assert.rejects(lookup(code, fetcher), /local|retailer/i);
    }
  }
  assert.equal(calls, 0);
});

test("equivalent UPC-A and padded EAN echo identify one retail item", async () => {
  const product = await lookupOpenFoodFactsProduct("036000291452", async () => jsonResponse({
    status: 1, product: { code: "0036000291452", product_name: "Example" },
  }));
  assert.equal(product?.barcode, "036000291452");
});

test("a related offer cannot validate another product's web facts", async () => {
  const url = "https://example.test/other";
  const sources = await fetchExactWebProductSources(validBarcode, async () => jsonResponse({
    results: [{ url, content: "Product name: Other pack\nBarcode: 3017620422003\nRelated offers\nBarcode: " + validBarcode }],
  }));
  assert.deepEqual(sources, []);
});

test("public prices need exact identity and a usable basis without private metadata", async () => {
  const row = { id: 1, type: "PRODUCT", product_code: validBarcode, price: 2, currency: "EUR" };
  const observations = await fetchOpenPrices(validBarcode, async () => jsonResponse({ items: [
    { ...row, product_code: null }, { ...row, type: "CATEGORY" }, { ...row, duplicate_of: 10 },
    { ...row, price: -1 }, { ...row, price_per: "unknown" }, { ...row, currency: "u" },
    { ...row, receipt_quantity: 0 }, { ...row, id: 2, location: { osm_name: "Market", lat: 1 }, proof: { id: 42, owner: "private" } },
  ] }));
  assert.deepEqual(observations.map(item => item.id), ["2"]);
  assert.equal(observations[0]?.storeName, "Market");
  assert.doesNotMatch(JSON.stringify(observations), /private|lat"/);
});

test("packaged product totals must agree with the text before lookup or search can select them", async () => {
  const product = { code: validBarcode, product_name: "Waffles", quantity: "6 × 90 g",
    product_quantity: 90, product_quantity_unit: "g" };
  const lookup = (fields: Record<string, unknown>) => lookupOpenFoodFactsProduct(validBarcode,
    async () => jsonResponse({ status: "success", product: { ...product, ...fields } }));
  await assert.rejects(lookup({}), /540 g.*90 g.*one item/i);
  assert.deepEqual(await searchOpenFoodFactsProducts("Waffles", async () => jsonResponse({ hits: [product] })), []);
  assert.deepEqual((await lookup({ product_quantity: 540 }))?.packageQuantity, { value: 540, unit: "g" });
  assert.deepEqual((await lookup({ product_quantity: 0.54, product_quantity_unit: "kg" }))?.packageQuantity,
    { value: 0.54, unit: "kg" });
  assert.deepEqual((await lookup({ product_quantity: undefined }))?.packageQuantity, { value: 540, unit: "g" });
  await assert.rejects(lookup({ product_quantity: 540, product_quantity_unit: "ml" }), /package/i);
  for (const quantity of ["300–500 g", "2x3x90 g", "90 g per serving", "400 g drained 240 g", "0 g", "3%", "90 oz"]) {
    assert.equal((await lookup({ quantity }))?.packageQuantity, undefined, quantity);
  }
});

test("catalog keeps an explicit net amount separate from drained and serving declarations", async () => {
  const lookup = (quantity: string, grams: number) => lookupOpenFoodFactsProduct(validBarcode,
    async () => jsonResponse({ status: "success", product: { code: validBarcode, product_name: "Beans",
      quantity, product_quantity: grams, product_quantity_unit: "g" } }));
  const label = "Net 400 g; drained 240 g; 4 servings";
  const product = await lookup(label, 400);
  assert.equal(product?.quantityText, label);
  assert.deepEqual(product?.packageQuantity, { value: 400, unit: "g" });
  await assert.rejects(lookup(label, 240), /400 g.*240 g/);
  await assert.rejects(lookup("400 g (500 g drained)", 400), /exceeds/);
  assert.equal((await lookup("4 servings", 4))?.packageQuantity, undefined);
  assert.equal((await lookup("240 g drained", 240))?.packageQuantity, undefined);
});

test("exact lookup keeps ingredient language, allergen text, trace warnings and label claims separate", async () => {
  const product = await lookupOpenFoodFactsProduct(validBarcode, async input => {
    const fields = new URL(input).searchParams.get("fields")?.split(",");
    for (const field of ["traces", "traces_tags", "labels", "lang"]) assert.ok(fields?.includes(field));
    return jsonResponse({ status: "success", product: {
      code: validBarcode, product_name: "Breakfast bar", lang: "en", ingredients_text: "Oats",
      ingredients_text_de: "Hafer", allergens: "en:unknown", allergens_tags: ["en:unknown"],
      traces: "May contain nuts", traces_tags: ["en:nuts"], labels: "Gluten-free, Organic",
    } });
  });
  assert.equal(product?.ingredients, "Hafer");
  assert.equal(product?.ingredientLanguage, "de");
  assert.equal(product?.allergens, undefined);
  assert.equal(product?.allergenTags, undefined);
  assert.equal(product?.traces, "May contain nuts");
  assert.deepEqual(product?.traceTags, ["en:nuts"]);
  assert.equal(product?.labelClaims, "Gluten-free, Organic");
});
