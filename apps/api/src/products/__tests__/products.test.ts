import assert from "node:assert/strict";
import multipart from "@fastify/multipart";
import Fastify from "fastify";
import test from "node:test";
import { registerTestP1Routes } from "../../testing/testRoutes.js";
import { createTestDatabase } from "../../db/testDatabase.js";
import { LEGACY_HOUSEHOLD_ID } from "../../household/accessContext.js";
import { loadEffectiveEnrichmentFields } from "../effectiveEnrichment.js";

const barcode = "8711327624511";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function createHarness() {
  const db = await createTestDatabase();
  const app = Fastify();
  await app.register(multipart, { limits: { files: 1, fileSize: 1024 * 1024 } });
  registerTestP1Routes(app, db);
  await app.ready();
  return { app, db };
}

test("manual product creation is retry-safe, household-owned and has no Shopping or inventory effects", async () => {
  const { app, db } = await createHarness();
  const secondHouseholdId = "household:manual-product-create";
  const secondMemberId = "member:manual-product-create";
  const secondHeaders = {
    "x-groceries-household-id": secondHouseholdId,
    "x-groceries-member-id": secondMemberId,
  };

  try {
    await db.query("INSERT INTO households(id, display_name) VALUES($1,$2)", [secondHouseholdId, "Second household"]);
    await db.query("INSERT INTO members(id, display_name) VALUES($1,$2)", [secondMemberId, "Second member"]);
    await db.query(
      "INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2)",
      [secondHouseholdId, secondMemberId],
    );

    const create = (displayName: string, headers?: typeof secondHeaders) => app.inject({
      method: "POST", url: "/products/manual", headers, payload: { displayName },
    });
    const first = await create("  Fresh   basil  ");
    assert.equal(first.statusCode, 200, first.body);
    const product = first.json<{ product: { id: string; kind: string; displayName: string } }>().product;
    assert.equal(product.kind, "generic");
    assert.equal(product.displayName, "Fresh basil");

    for (const repeatedName of ["fresh basil", "FRESH BASIL", " Fresh basil "]) {
      const repeated = await create(repeatedName);
      assert.equal(repeated.statusCode, 200, repeated.body);
      assert.deepEqual(repeated.json().product, product);
    }
    const persisted = await db.query<{
      id: string; kind: string; display_name: string; owner_household_id: string;
    } & Record<string, unknown>>(
      "SELECT id, kind, display_name, owner_household_id FROM products WHERE id=$1",
      [product.id],
    );
    assert.equal(persisted.rows.length, 1);
    assert.equal(persisted.rows[0]?.owner_household_id, LEGACY_HOUSEHOLD_ID);

    const second = await create("Fresh basil", secondHeaders);
    assert.equal(second.statusCode, 200, second.body);
    const otherId = second.json<{ product: { id: string } }>().product.id;
    assert.notEqual(otherId, product.id);
    for (const [headers, expectedId, hiddenId] of [
      [undefined, product.id, otherId],
      [secondHeaders, otherId, product.id],
    ] as const) {
      const list = await app.inject({ method: "GET", url: "/products", headers });
      assert.equal(list.statusCode, 200, list.body);
      const ids = list.json<{ products: Array<{ id: string }> }>().products.map((item) => item.id);
      assert.ok(ids.includes(expectedId));
      assert.ok(!ids.includes(hiddenId));
      const inaccessible = await app.inject({
        method: "GET", url: `/products/${encodeURIComponent(hiddenId)}`, headers,
      });
      assert.equal(inaccessible.statusCode, 404, inaccessible.body);
    }

    for (const table of ["shopping_intents", "purchases", "stock_lots", "stock_movements"]) {
      const count = await db.query<{ total: string | number } & Record<string, unknown>>(`SELECT count(*) AS total FROM ${table}`);
      assert.equal(Number(count.rows[0]?.total), 0, table);
    }
  } finally {
    await app.close();
    await db.close();
  }
});

test("manual product creation rejects malformed names and unrecognized payload fields", async () => {
  const { app, db } = await createHarness();
  try {
    for (const payload of [
      {}, { displayName: "" }, { displayName: "   " }, { displayName: "x".repeat(151) },
      { displayName: 7 }, { displayName: "Milk", owner_household_id: "household:other" },
    ]) {
      const result = await app.inject({ method: "POST", url: "/products/manual", payload });
      assert.equal(result.statusCode, 400, JSON.stringify(payload));
    }
    const count = await db.query<{ total: string | number } & Record<string, unknown>>(
      "SELECT count(*) AS total FROM products WHERE id LIKE 'manual-product:%'",
    );
    assert.equal(Number(count.rows[0]?.total), 0);
  } finally {
    await app.close();
    await db.close();
  }
});

async function createKauflandDraft(app: Fastify.FastifyInstance, intakeId: string) {
  const response = await app.inject({
    method: "POST",
    url: "/receipt-drafts/from-fixture",
    payload: { intakeId, fixtureId: "kaufland", originalName: `${intakeId}.jpg` },
  });
  assert.equal(response.statusCode, 200, response.body);
  const draft = response.json<{
    draft: {
      id: string;
      reviewRevision: number;
      productMatchRevision: number;
      lines: Array<{ id: string; rawText: string; productId?: string }>;
    };
  }>().draft;
  const line = draft.lines.find((candidate) => candidate.rawText.toLowerCase().includes("lipton"));
  assert.ok(line, "Kaufland fixture must include an unresolved Lipton line");
  return { draft, line };
}

test("barcode lookup validates GTIN, persists exact identity and reuses the positive cache", async () => {
  const { app, db } = await createHarness();
  const originalFetch = globalThis.fetch;
  let providerCalls = 0;
  globalThis.fetch = (async () => {
    providerCalls += 1;
    return jsonResponse({
      status: "success",
      product: {
        code: barcode,
        product_name_de: "Green ice tea strawberry",
        brands: "Lipton",
        quantity: "1,5 l",
        product_quantity: 1.5,
        product_quantity_unit: "l",
        ingredients_text: "Water, tea extract",
        allergens: "en:unknown",
        nutriments: { energy_kcal_100g: 19 },
      },
    });
  }) as typeof fetch;

  try {
    const first = await createKauflandDraft(app, "barcode-lookup-first");
    const invalid = await app.inject({
      method: "POST",
      url: `/receipt-drafts/${first.draft.id}/lines/${first.line.id}/products/barcode`,
      payload: { barcode: "8711327624512" },
    });
    assert.equal(invalid.statusCode, 400, invalid.body);
    assert.equal(providerCalls, 0);

    const lookup = await app.inject({
      method: "POST",
      url: `/receipt-drafts/${first.draft.id}/lines/${first.line.id}/products/barcode`,
      payload: { barcode },
    });
    assert.equal(lookup.statusCode, 200, lookup.body);
    const resolved = lookup.json<{
      draft: { lines: Array<{ id: string; productId?: string; productResolution?: string }> };
      product: { product: { barcode: string }; fields: Array<{ fieldName: string; provider: string }> };
      cacheHit: boolean;
    }>();
    assert.equal(resolved.draft.lines.find((line) => line.id === first.line.id)?.productId, `gtin:${barcode}`);
    assert.equal(resolved.draft.lines.find((line) => line.id === first.line.id)?.productResolution, "barcode");
    assert.equal(resolved.product.product.barcode, barcode);
    assert.ok(resolved.product.fields.some((field) => field.fieldName === "ingredients" && field.provider === "openfoodfacts"));
    assert.equal(resolved.cacheHit, false);

    const second = await createKauflandDraft(app, "barcode-lookup-second");
    const cached = await app.inject({
      method: "POST",
      url: `/receipt-drafts/${second.draft.id}/lines/${second.line.id}/products/barcode`,
      payload: { barcode },
    });
    assert.equal(cached.statusCode, 200, cached.body);
    assert.equal(cached.json<{ cacheHit: boolean }>().cacheHit, true);
    assert.equal(providerCalls, 1);

    const metrics = await app.inject({ method: "GET", url: "/matching-metrics" });
    assert.equal(metrics.statusCode, 200, metrics.body);
    assert.equal(metrics.json<{ barcodeScans: number; corrections: number }>().barcodeScans, 2);
    assert.equal(metrics.json<{ corrections: number }>().corrections, 2);
  } finally {
    globalThis.fetch = originalFetch;
    await app.close();
    await db.close();
  }
});

test("UPC-E barcode lookup expands the scanner value before exact provider matching", async () => {
  const { app, db } = await createHarness();
  const originalFetch = globalThis.fetch;
  const upce = "04252614";
  const upca = "042100005264";
  let requestedUrl = "";
  globalThis.fetch = (async (input) => {
    requestedUrl = String(input);
    return jsonResponse({
      status: "success",
      product: { code: upca, product_name: "UPC-E test product", brands: "Example" },
    });
  }) as typeof fetch;

  try {
    const { draft, line } = await createKauflandDraft(app, "upce-barcode-lookup");
    const response = await app.inject({
      method: "POST",
      url: `/receipt-drafts/${draft.id}/lines/${line.id}/products/barcode`,
      payload: { barcode: upce, barcodeType: "upc_e" },
    });
    assert.equal(response.statusCode, 200, response.body);
    const result = response.json<{
      draft: { lines: Array<{ id: string; productId?: string; productResolution?: string }> };
      product: { product: { barcode: string; displayName: string } };
    }>();
    assert.equal(new URL(requestedUrl).pathname, `/api/v3/product/${upca}.json`);
    assert.equal(result.product.product.barcode, upca);
    assert.equal(result.product.product.displayName, "UPC-E test product");
    assert.equal(result.draft.lines.find((candidate) => candidate.id === line.id)?.productId, `gtin:${upca}`);
    assert.equal(result.draft.lines.find((candidate) => candidate.id === line.id)?.productResolution, "barcode");
  } finally {
    globalThis.fetch = originalFetch;
    await app.close();
    await db.close();
  }
});

test("transient barcode provider failures do not create a negative cache entry and retries reach the provider", async () => {
  const { app, db } = await createHarness();
  const originalFetch = globalThis.fetch;
  let providerCalls = 0;
  globalThis.fetch = (async () => {
    providerCalls += 1;
    if (providerCalls <= 2) return jsonResponse({ message: "temporarily unavailable" }, 503);
    return jsonResponse({
      status: "success",
      product: { code: barcode, product_name: "Retry tea", brands: "Example" },
    });
  }) as typeof fetch;

  try {
    const { draft, line } = await createKauflandDraft(app, "barcode-transient-retry");
    const url = `/receipt-drafts/${draft.id}/lines/${line.id}/products/barcode`;
    const failed = await app.inject({ method: "POST", url, payload: { barcode } });
    assert.equal(providerCalls, 2);
    assert.equal(failed.statusCode, 502, failed.body);
    assert.match(failed.json<{ message: string }>().message, /HTTP 503/);

    const cacheAfterFailure = await db.query<{ result_status: string }>(
      "SELECT result_status FROM external_lookup_cache WHERE provider=$1 AND lookup_key=$2",
      ["openfoodfacts_exact_v6", barcode],
    );
    assert.equal(cacheAfterFailure.rows.length, 0);

    const retried = await app.inject({ method: "POST", url, payload: { barcode } });
    assert.equal(retried.statusCode, 200, retried.body);
    assert.equal(retried.json<{ cacheHit: boolean }>().cacheHit, false);
    assert.equal(providerCalls, 3);

    const cacheAfterSuccess = await db.query<{ result_status: string }>(
      "SELECT result_status FROM external_lookup_cache WHERE provider=$1 AND lookup_key=$2",
      ["openfoodfacts_exact_v6", barcode],
    );
    assert.deepEqual(cacheAfterSuccess.rows.map((row) => row.result_status), ["found"]);
  } finally {
    globalThis.fetch = originalFetch;
    await app.close();
    await db.close();
  }
});

test("guarded barcode lookup replays committed results and rejects stale receipt revisions", async () => {
  const { app, db } = await createHarness();
  const originalFetch = globalThis.fetch;
  let providerCalls = 0;
  globalThis.fetch = (async () => {
    providerCalls += 1;
    return jsonResponse({
      status: "success",
      product: { code: barcode, product_name: "Guarded barcode product", brands: "Example" },
    });
  }) as typeof fetch;

  try {
    const first = await createKauflandDraft(app, "guarded-barcode-replay");
    const payload = {
      barcode,
      operationId: "receipt-barcode-operation-1",
      reviewRevision: first.draft.reviewRevision,
      productMatchRevision: first.draft.productMatchRevision,
      eventAt: "2026-11-21T16:20:00.000Z",
    };
    const firstResponse = await app.inject({
      method: "POST",
      url: `/receipt-drafts/${first.draft.id}/lines/${first.line.id}/products/barcode`,
      payload,
    });
    assert.equal(firstResponse.statusCode, 200, firstResponse.body);
    const laterEdit = await app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${first.draft.id}/lines/${first.line.id}`,
      payload: { paidMinor: 321 },
    });
    assert.equal(laterEdit.statusCode, 200, laterEdit.body);
    const replay = await app.inject({
      method: "POST",
      url: `/receipt-drafts/${first.draft.id}/lines/${first.line.id}/products/barcode`,
      payload,
    });
    assert.equal(replay.statusCode, 200, replay.body);
    assert.deepEqual(replay.json(), firstResponse.json());
    assert.equal(providerCalls, 1);

    const changedPayload = await app.inject({
      method: "POST",
      url: `/receipt-drafts/${first.draft.id}/lines/${first.line.id}/products/barcode`,
      payload: { ...payload, barcode: "4006381333931" },
    });
    assert.equal(changedPayload.statusCode, 409, changedPayload.body);

    const stale = await createKauflandDraft(app, "guarded-barcode-stale");
    const edit = await app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${stale.draft.id}/lines/${stale.line.id}`,
      payload: { paidMinor: 123 },
    });
    assert.equal(edit.statusCode, 200, edit.body);
    const staleLookup = await app.inject({
      method: "POST",
      url: `/receipt-drafts/${stale.draft.id}/lines/${stale.line.id}/products/barcode`,
      payload: {
        barcode,
        operationId: "receipt-barcode-operation-stale",
        reviewRevision: stale.draft.reviewRevision,
        productMatchRevision: stale.draft.productMatchRevision,
        eventAt: "2026-11-21T16:21:00.000Z",
      },
    });
    assert.equal(staleLookup.statusCode, 409, staleLookup.body);
    assert.match(staleLookup.body, /Receipt draft changed/);
    assert.equal(providerCalls, 1);

    const metrics = await app.inject({ method: "GET", url: "/matching-metrics" });
    assert.equal(metrics.json<{ barcodeScans: number }>().barcodeScans, 1);
  } finally {
    globalThis.fetch = originalFetch;
    await app.close();
    await db.close();
  }
});

test("guarded negative barcode lookup replays without repeating scan telemetry", async () => {
  const { app, db } = await createHarness();
  const originalFetch = globalThis.fetch;
  let providerCalls = 0;
  globalThis.fetch = (async () => {
    providerCalls += 1;
    return jsonResponse({ status: "failure", result: { id: "product_not_found" } });
  }) as typeof fetch;

  try {
    const { draft, line } = await createKauflandDraft(app, "guarded-barcode-negative");
    const payload = {
      barcode,
      operationId: "receipt-barcode-operation-negative",
      reviewRevision: draft.reviewRevision,
      productMatchRevision: draft.productMatchRevision,
      eventAt: "2026-11-21T16:22:00.000Z",
    };
    const firstResponse = await app.inject({
      method: "POST",
      url: `/receipt-drafts/${draft.id}/lines/${line.id}/products/barcode`,
      payload,
    });
    assert.equal(firstResponse.statusCode, 200, firstResponse.body);
    assert.equal(firstResponse.json<{ product?: unknown }>().product, undefined);

    const replay = await app.inject({
      method: "POST",
      url: `/receipt-drafts/${draft.id}/lines/${line.id}/products/barcode`,
      payload,
    });
    assert.equal(replay.statusCode, 200, replay.body);
    assert.deepEqual(replay.json(), firstResponse.json());
    assert.equal(providerCalls, 1);

    const metrics = await app.inject({ method: "GET", url: "/matching-metrics" });
    assert.equal(metrics.json<{ barcodeScans: number }>().barcodeScans, 1);
  } finally {
    globalThis.fetch = originalFetch;
    await app.close();
    await db.close();
  }
});

test("mismatched provider barcode leaves the draft unchanged and a corrected response can retry", async () => {
  const { app, db } = await createHarness();
  const originalFetch = globalThis.fetch;
  let providerCalls = 0;
  globalThis.fetch = (async () => {
    providerCalls += 1;
    return jsonResponse({
      status: "success",
      product: { code: providerCalls === 1 ? "8711327624528" : barcode, product_name: "Different product" },
    });
  }) as typeof fetch;

  try {
    const { draft, line } = await createKauflandDraft(app, "barcode-mismatch");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await app.inject({
        method: "POST",
        url: `/receipt-drafts/${draft.id}/lines/${line.id}/products/barcode`,
        payload: { barcode },
      });
      if (attempt === 0) {
        assert.equal(response.statusCode, 422, response.body);
        assert.match(response.body, /unverified product data/);
        assert.equal((await db.query("SELECT 1 FROM external_lookup_cache")).rows.length, 0);
        const row = await db.query("SELECT product_id FROM receipt_line_candidates WHERE id=$1", [line.id]);
        assert.notEqual(row.rows[0]?.product_id, `gtin:${barcode}`);
      } else {
        assert.equal(response.statusCode, 200, response.body);
        assert.equal(response.json().product.product.barcode, barcode);
      }
    }
    assert.equal(providerCalls, 2);
  } finally {
    globalThis.fetch = originalFetch;
    await app.close();
    await db.close();
  }
});

test("external product search is limited to unresolved receipt lines and selection uses exact barcode lookup", async () => {
  const { app, db } = await createHarness();
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.includes("search.openfoodfacts.org/search")) {
      calls.push(url);
      return jsonResponse({ hits: [
        { code: barcode, product_name: "Green ice tea strawberry", brands: ["Lipton"], quantity: "1,5 l" },
        { code: "4006381333931", product_name: "Strawberry yogurt", brands: ["Milky"] },
      ] });
    }
    return jsonResponse({
      status: "success",
      product: { code: barcode, product_name: "Green ice tea strawberry", brands: "Lipton", quantity: "1,5 l" },
    });
  }) as typeof fetch;

  try {
    const { draft, line } = await createKauflandDraft(app, "external-search");
    await db.query(
      `INSERT INTO external_lookup_cache(provider, lookup_key, result_status, response_json, fetched_at, expires_at)
       VALUES('openfoodfacts_search','lipton strawberry','found',$1::jsonb,now(),now()+interval '1 hour')`,
      [JSON.stringify([{
        barcode: "4006381333931",
        displayName: "Stale pre-filter cache entry",
      }])],
    );
    const search = await app.inject({
      method: "POST",
      url: `/receipt-drafts/${draft.id}/lines/${line.id}/products/search`,
      payload: { query: "Lipton strawberry" },
    });
    assert.equal(search.statusCode, 200, search.body);
    assert.equal(search.json<{ products: Array<{ barcode: string }> }>().products[0]?.barcode, barcode);
    const positiveSearchCache = await db.query<{ ttl_seconds: number } & Record<string, unknown>>(
      `SELECT EXTRACT(EPOCH FROM (expires_at - fetched_at))::integer AS ttl_seconds
         FROM external_lookup_cache
        WHERE provider='openfoodfacts_search_v5' AND lookup_key='lipton strawberry'`,
    );
    assert.equal(Number(positiveSearchCache.rows[0]?.ttl_seconds), 24 * 60 * 60);

    const choosePayload = {
      barcode,
      operationId: "external-product-choose-1",
      reviewRevision: draft.reviewRevision,
      productMatchRevision: draft.productMatchRevision,
      eventAt: "2026-11-21T16:30:00.000Z",
    };
    const choose = await app.inject({
      method: "POST",
      url: `/receipt-drafts/${draft.id}/lines/${line.id}/products/search/choose`,
      payload: choosePayload,
    });
    assert.equal(choose.statusCode, 200, choose.body);
    assert.equal(
      choose.json<{ draft: { lines: Array<{ id: string; productResolution?: string }> } }>().draft.lines
        .find((candidate) => candidate.id === line.id)?.productResolution,
      "external_search",
    );

    const replayChoose = await app.inject({
      method: "POST",
      url: `/receipt-drafts/${draft.id}/lines/${line.id}/products/search/choose`,
      payload: choosePayload,
    });
    assert.equal(replayChoose.statusCode, 200, replayChoose.body);
    assert.deepEqual(replayChoose.json(), choose.json());

    const blockedRepeatSearch = await app.inject({
      method: "POST",
      url: `/receipt-drafts/${draft.id}/lines/${line.id}/products/search`,
      payload: { query: "Lipton strawberry" },
    });
    assert.equal(blockedRepeatSearch.statusCode, 409);
    assert.equal(calls.length, 1);

    const metrics = await app.inject({ method: "GET", url: "/matching-metrics" });
    assert.equal(metrics.json<{ externalSearches: number; manualQueryCharacters: number }>().externalSearches, 1);
    assert.equal(metrics.json<{ manualQueryCharacters: number }>().manualQueryCharacters, "Lipton strawberry".length);
  } finally {
    globalThis.fetch = originalFetch;
    await app.close();
    await db.close();
  }
});

test("external product search caches empty results for the shorter negative TTL", async () => {
  const { app, db } = await createHarness();
  const originalFetch = globalThis.fetch;
  let providerCalls = 0;
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.includes("search.openfoodfacts.org/search")) {
      providerCalls += 1;
      return jsonResponse({ hits: [] });
    }
    return jsonResponse({}, 404);
  }) as typeof fetch;

  try {
    const { draft, line } = await createKauflandDraft(app, "empty-external-search");
    const request = {
      method: "POST" as const,
      url: `/receipt-drafts/${draft.id}/lines/${line.id}/products/search`,
      payload: { query: "No matching product" },
    };
    const firstSearch = await app.inject(request);
    const cachedSearch = await app.inject(request);
    assert.deepEqual(firstSearch.json<{ products: unknown[]; cacheHit: boolean }>(), {
      products: [],
      cacheHit: false,
    });
    assert.deepEqual(cachedSearch.json<{ products: unknown[]; cacheHit: boolean }>(), {
      products: [],
      cacheHit: true,
    });
    assert.equal(providerCalls, 1);
    const negativeSearchCache = await db.query<{ ttl_seconds: number } & Record<string, unknown>>(
      `SELECT EXTRACT(EPOCH FROM (expires_at - fetched_at))::integer AS ttl_seconds
         FROM external_lookup_cache
        WHERE provider='openfoodfacts_search_v5' AND lookup_key='no matching product'`,
    );
    assert.equal(Number(negativeSearchCache.rows[0]?.ttl_seconds), 6 * 60 * 60);
  } finally {
    globalThis.fetch = originalFetch;
    await app.close();
    await db.close();
  }
});

test("Open Prices and USDA enrichment persist provider provenance on the product", async () => {
  const { app, db } = await createHarness();
  const originalFetch = globalThis.fetch;
  const previousApiKey = process.env.USDA_FDC_API_KEY;
  process.env.USDA_FDC_API_KEY = "test-usda-key";
  let openPricesCalls = 0;
  let usdaSearchCalls = 0;
  let usdaDetailsCalls = 0;
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.includes("prices.openfoodfacts.org")) {
      openPricesCalls += 1;
      return jsonResponse({
        items: [{
          id: 44,
          product_code: barcode,
          price: 1.79,
          currency: "EUR",
          date: "2026-11-14",
          price_per: "1.5 l",
          location: { osm_name: "Kaufland" },
          proof: { type: "receipt" },
        }],
      });
    }
    if (url.includes("/foods/search")) {
      usdaSearchCalls += 1;
      return jsonResponse({ foods: [{ fdcId: 123, description: "Tomatoes, red, ripe, raw", dataType: "Foundation" }] });
    }
    if (url.includes("/food/123")) {
      usdaDetailsCalls += 1;
      return jsonResponse({
        fdcId: 123,
        description: "Tomatoes, red, ripe, raw",
        dataType: "Foundation",
        foodCategory: "Vegetables and Vegetable Products",
        foodNutrients: [{ nutrient: { name: "Vitamin C", unitName: "mg" }, amount: 13.7 }],
      });
    }
    return jsonResponse({}, 404);
  }) as typeof fetch;

  try {
    const product = await db.transaction(async (tx) => {
      await tx.query("INSERT INTO products(id, kind, display_name, barcode) VALUES($1,'packaged',$2,$3)", [
        `gtin:${barcode}`,
        "Green ice tea strawberry",
        barcode,
      ]);
      return `gtin:${barcode}`;
    });
    const prices = await app.inject({ method: "POST", url: `/products/${encodeURIComponent(product)}/open-prices/refresh` });
    assert.equal(prices.statusCode, 200, prices.body);
    assert.equal(prices.json<{ detail: { publicPrices: Array<{ provider: string; price: number }> } }>().detail.publicPrices[0]?.provider, "open_prices");
    assert.equal(prices.json<{ detail: { publicPrices: Array<{ price: number }> } }>().detail.publicPrices[0]?.price, 1.79);
    assert.equal(prices.json<{ cacheHit: boolean }>().cacheHit, false);
    const cachedPrices = await app.inject({
      method: "POST",
      url: `/products/${encodeURIComponent(product)}/open-prices/refresh`,
    });
    assert.equal(cachedPrices.statusCode, 200, cachedPrices.body);
    assert.equal(cachedPrices.json<{ cacheHit: boolean }>().cacheHit, true);
    assert.equal(openPricesCalls, 1);

    const genericProductId = "generic:tomatoes";
    await db.query("INSERT INTO products(id, kind, display_name) VALUES($1,'generic',$2)", [genericProductId, "Tomatoes"]);
    const search = await app.inject({
      method: "POST",
      url: `/products/${encodeURIComponent(genericProductId)}/usda/search`,
      payload: { query: "raw tomatoes" },
    });
    assert.equal(search.statusCode, 200, search.body);
    assert.equal(search.json<{ candidates: Array<{ fdcId: number }> }>().candidates[0]?.fdcId, 123);
    assert.equal(search.json<{ cacheHit: boolean }>().cacheHit, false);
    const positiveUsdaCache = await db.query<{ ttl_seconds: number } & Record<string, unknown>>(
      `SELECT EXTRACT(EPOCH FROM (expires_at - fetched_at))::integer AS ttl_seconds
         FROM external_lookup_cache
        WHERE provider='usda_fooddata_central_search' AND lookup_key='raw tomatoes'`,
    );
    assert.equal(Number(positiveUsdaCache.rows[0]?.ttl_seconds), 7 * 24 * 60 * 60);
    const cachedSearch = await app.inject({
      method: "POST",
      url: `/products/${encodeURIComponent(genericProductId)}/usda/search`,
      payload: { query: "raw tomatoes" },
    });
    assert.equal(cachedSearch.statusCode, 200, cachedSearch.body);
    assert.equal(cachedSearch.json<{ cacheHit: boolean }>().cacheHit, true);
    assert.equal(usdaSearchCalls, 1);

    const mapping = await app.inject({
      method: "POST",
      url: `/products/${encodeURIComponent(genericProductId)}/usda/map`,
      payload: { fdcId: 123 },
    });
    assert.equal(mapping.statusCode, 200, mapping.body);
    assert.equal(mapping.json<{ cacheHit: boolean }>().cacheHit, false);
    const detail = mapping.json<{ detail: { fields: Array<{ fieldName: string; provider: string; value: unknown }> } }>().detail;
    assert.equal(detail.fields.find((field) => field.fieldName === "usda_description")?.provider, "usda_fooddata_central");
    assert.deepEqual(detail.fields.find((field) => field.fieldName === "usda_nutrients")?.value, [
      { name: "Vitamin C", value: 13.7, unit: "mg" },
    ]);
    const cachedMapping = await app.inject({
      method: "POST",
      url: `/products/${encodeURIComponent(genericProductId)}/usda/map`,
      payload: { fdcId: 123 },
    });
    assert.equal(cachedMapping.statusCode, 200, cachedMapping.body);
    assert.equal(cachedMapping.json<{ cacheHit: boolean }>().cacheHit, true);
    assert.deepEqual(cachedMapping.json().detail.fields, detail.fields);
    const headers = { "x-groceries-household-id": "second", "x-groceries-member-id": "member-second" };
    await db.exec(`INSERT INTO households(id,display_name) VALUES('second','Second');
      INSERT INTO members(id,display_name) VALUES('member-second','Member');
      INSERT INTO household_memberships(household_id,member_id) VALUES('second','member-second')`);
    const url = `/products/${encodeURIComponent(genericProductId)}`;
    const before = await app.inject({ method: "GET", url, headers });
    assert.deepEqual(before.json().detail.fields, []);
    const other = await app.inject({ method: "POST", url: url + "/usda/map", headers, payload: { fdcId: 123 } });
    assert.equal(other.statusCode, 200, other.body);
    assert.equal(other.json().detail.fields.length, detail.fields.length);
    assert.equal(usdaDetailsCalls, 1);
    globalThis.fetch = async () => jsonResponse({ fdcId: 999, description: "Different food" });
    const mismatch = await app.inject({ method: "POST", url: url + "/usda/map", headers, payload: { fdcId: 456 } });
    assert.equal(mismatch.statusCode, 502);
    globalThis.fetch = async () => jsonResponse({ fdcId: 456, description: "Replacement" });
    const remap = await app.inject({ method: "POST", url: url + "/usda/map", headers, payload: { fdcId: 456 } });
    assert.equal(remap.statusCode, 200, remap.body);
    assert.doesNotMatch(remap.body, /Vitamin C|Foundation|Tomatoes, red/);
    assert.deepEqual((await app.inject({ method: "GET", url })).json().detail.fields, detail.fields);

    // Another writer selects the cached food while the first request waits on the provider.
    globalThis.fetch = async () => {
      const newer = await app.inject({ method: "POST", url: url + "/usda/map", headers, payload: { fdcId: 123 } });
      assert.equal(newer.statusCode, 200);
      return jsonResponse({ fdcId: 789, description: "Delayed" });
    };
    const delayed = await app.inject({ method: "POST", url: url + "/usda/map", headers, payload: { fdcId: 789 } });
    assert.equal(delayed.statusCode, 409, delayed.body);
    assert.deepEqual((await app.inject({ method: "GET", url, headers })).json().detail.fields, other.json().detail.fields);
    globalThis.fetch = async () => {
      await db.query("DELETE FROM household_memberships WHERE household_id='second'");
      return jsonResponse({ fdcId: 987, description: "Revoked" });
    };
    const revoked = await app.inject({ method: "POST", url: url + "/usda/map", headers, payload: { fdcId: 987 } });
    assert.equal(revoked.statusCode, 404, revoked.body);
    const saved = await db.query("SELECT value_json FROM enrichment_fields WHERE household_id='second' AND field_name='usda_fdc_id'");
    assert.deepEqual(saved.rows, [{ value_json: 123 }]);
  } finally {
    globalThis.fetch = originalFetch;
    if (previousApiKey === undefined) delete process.env.USDA_FDC_API_KEY;
    else process.env.USDA_FDC_API_KEY = previousApiKey;
    await app.close();
    await db.close();
  }
});

test("web refresh returns only candidate references and never persists page facts", async () => {
  const { app, db } = await createHarness();
  const originalFetch = globalThis.fetch;
  let exactPage = false;
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.endsWith("/search/public")) {
      return jsonResponse({
        results: [{
          title: "Product source",
          url: "https://example.test/product",
          published_at: "2026-11-20",
        }],
      });
    }
    if (url.endsWith("/fetch/public")) {
      return jsonResponse({
        results: [{
          url: "https://example.test/product",
          content: exactPage
            ? `GTIN: ${barcode}\nBrand: Exact Tea\nNet quantity: 500 ml\nIngredients: Water, tea`
            : "GTIN: 4006381333931\nBrand: Wrong product",
        }],
      });
    }
    return jsonResponse({}, 404);
  }) as typeof fetch;

  const productId = `gtin:${barcode}`;
  try {
    await db.query(
      "INSERT INTO products(id, kind, display_name, barcode) VALUES($1,'packaged',$2,$3)",
      [productId, "Green ice tea strawberry", barcode],
    );

    const rejected = await app.inject({
      method: "POST",
      url: `/products/${encodeURIComponent(productId)}/web-facts/refresh`,
    });
    assert.equal(rejected.statusCode, 200, rejected.body);
    assert.equal(rejected.json<{ matchedSources: number }>().matchedSources, 0);
    assert.equal(rejected.json<{ fieldsPersisted: number }>().fieldsPersisted, 0);
    const rejectedRows = await db.query<{ count: number } & Record<string, unknown>>(
      "SELECT COUNT(*)::integer AS count FROM enrichment_fields WHERE product_id=$1 AND provider='keenable'",
      [productId],
    );
    assert.equal(Number(rejectedRows.rows[0]?.count), 0);

    exactPage = true;
    const accepted = await app.inject({
      method: "POST",
      url: `/products/${encodeURIComponent(productId)}/web-facts/refresh`,
    });
    assert.equal(accepted.statusCode, 200, accepted.body);
    const body = accepted.json<{
      matchedSources: number;
      fieldsPersisted: number;
      references: { url: string; sourceDate: string }[];
      detail: { fields: { provider: string }[] };
    }>();
    assert.equal(body.matchedSources, 1);
    assert.equal(body.fieldsPersisted, 0);
    assert.deepEqual(body.references, [{ url: "https://example.test/product", sourceDate: "2026-11-20" }]);
    assert.ok(body.detail.fields.every(field => field.provider !== "keenable"));
    assert.doesNotMatch(accepted.body, /Exact Tea/);
  } finally {
    globalThis.fetch = originalFetch;
    await app.close();
    await db.close();
  }
});

test("manual product facts are household scoped, update in place, and override provider facts", async () => {
  const { app, db } = await createHarness();
  const productId = "gtin:4006381333931";
  const secondHouseholdId = "household:manual-product-facts";
  const secondMemberId = "member:manual-product-facts";
  const secondHouseholdHeaders = {
    "x-groceries-household-id": secondHouseholdId,
    "x-groceries-member-id": secondMemberId,
  };

  try {
    await db.query(
      `INSERT INTO products(id, kind, display_name, barcode)
       VALUES($1,'packaged','Shared product',$2)`,
      [productId, "4006381333931"],
    );
    await db.query(
      `INSERT INTO enrichment_fields
        (id, product_id, field_name, value_json, provider, provider_record_id, fetched_at, confidence, user_override)
       VALUES($1,$2,'ingredients',$3::jsonb,'openfoodfacts','provider-record',now(),0.9,false)`,
      ["enrichment:provider:ingredients", productId, JSON.stringify("Provider ingredients")],
    );
    await db.query("INSERT INTO households(id, display_name) VALUES($1,$2)", [secondHouseholdId, "Second household"]);
    await db.query("INSERT INTO members(id, display_name) VALUES($1,$2)", [secondMemberId, "Second member"]);
    await db.query(
      "INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2)",
      [secondHouseholdId, secondMemberId],
    );

    const ingredientGuard = async (operationId: string, headers?: Record<string, string>) => {
      const response = await app.inject({ method: "GET", url: `/products/${encodeURIComponent(productId)}`, headers });
      return { operationId, eventAt: "2026-12-01T10:00:00Z", expectedRevision: response.json().detail.manualRevisions.ingredients };
    };
    const firstSave = await app.inject({
      method: "PUT",
      url: `/products/${encodeURIComponent(productId)}/manual-field`,
      payload: { ...await ingredientGuard("legacy-first"), fieldName: "ingredients", value: "Legacy household ingredients" },
    });
    assert.equal(firstSave.statusCode, 200, firstSave.body);
    const firstManualField = firstSave
      .json<{ detail: { fields: Array<{
        fieldName: string;
        value: unknown;
        provider: string;
        providerRecordId: string | null;
        fetchedAt: string;
        confidence?: number;
        userOverride: boolean;
      }> } }>()
      .detail.fields.find((field) => field.fieldName === "ingredients" && field.provider === "manual");
    assert.ok(firstManualField);
    assert.equal(firstManualField.value, "Legacy household ingredients");
    assert.equal(firstManualField.providerRecordId, LEGACY_HOUSEHOLD_ID);
    assert.equal(firstManualField.confidence, undefined);
    assert.equal(firstManualField.userOverride, true);

    const repeatedSave = await app.inject({
      method: "PUT",
      url: `/products/${encodeURIComponent(productId)}/manual-field`,
      payload: { ...await ingredientGuard("legacy-update"), fieldName: "ingredients", value: "Updated legacy ingredients" },
    });
    assert.equal(repeatedSave.statusCode, 200, repeatedSave.body);
    const manualRows = await db.query<{ household_id: string; value_json: unknown } & Record<string, unknown>>(
      `SELECT household_id, value_json
         FROM enrichment_fields
        WHERE product_id=$1 AND field_name='ingredients' AND provider='manual'`,
      [productId],
    );
    assert.equal(manualRows.rows.length, 1);
    assert.equal(manualRows.rows[0]?.household_id, LEGACY_HOUSEHOLD_ID);
    assert.equal(manualRows.rows[0]?.value_json, "Updated legacy ingredients");

    const legacyEffective = await loadEffectiveEnrichmentFields(db, LEGACY_HOUSEHOLD_ID, [productId], "ingredients");
    assert.equal(legacyEffective.get(productId)?.provider, "manual");
    assert.equal(legacyEffective.get(productId)?.value_json, "Updated legacy ingredients");

    // A restore made by the old reader retained only the manual provider ID.
    await db.query("UPDATE enrichment_fields SET household_id=NULL WHERE product_id=$1 AND provider='manual'", [productId]);
    const secondDetail = await app.inject({
      method: "GET",
      url: `/products/${encodeURIComponent(productId)}`,
      headers: secondHouseholdHeaders,
    });
    assert.equal(secondDetail.statusCode, 200, secondDetail.body);
    assert.equal(
      secondDetail
        .json<{ detail: { fields: Array<{ fieldName: string; provider: string }> } }>()
        .detail.fields.some((field) => field.fieldName === "ingredients" && field.provider === "manual"),
      false,
    );
    const secondEffectiveBeforeSave = await loadEffectiveEnrichmentFields(db, secondHouseholdId, [productId], "ingredients");
    assert.equal(secondEffectiveBeforeSave.get(productId)?.provider, "openfoodfacts");
    assert.equal(secondEffectiveBeforeSave.get(productId)?.value_json, "Provider ingredients");
    const restored = await loadEffectiveEnrichmentFields(db, LEGACY_HOUSEHOLD_ID, [productId], "ingredients");
    assert.equal(restored.get(productId)?.value_json, "Updated legacy ingredients");
    await db.query("UPDATE enrichment_fields SET household_id=$2 WHERE product_id=$1 AND provider='manual'", [productId, LEGACY_HOUSEHOLD_ID]);

    await db.query(
      `INSERT INTO enrichment_fields
        (id, product_id, field_name, value_json, provider, provider_record_id, fetched_at, confidence, user_override)
       VALUES($1,$2,'ingredients',$3::jsonb,'manual','legacy-global',now(),NULL,true)`,
      ["enrichment:legacy-global:ingredients", productId, JSON.stringify("Legacy global ingredients")],
    );
    const secondEffectiveWithLegacyOverride = await loadEffectiveEnrichmentFields(
      db,
      secondHouseholdId,
      [productId],
      "ingredients",
    );
    assert.equal(secondEffectiveWithLegacyOverride.get(productId)?.value_json, "Legacy global ingredients");

    const secondSave = await app.inject({
      method: "PUT",
      url: `/products/${encodeURIComponent(productId)}/manual-field`,
      headers: secondHouseholdHeaders,
      payload: { ...await ingredientGuard("second-first", secondHouseholdHeaders), fieldName: "ingredients", value: "Second household ingredients" },
    });
    assert.equal(secondSave.statusCode, 200, secondSave.body);
    const secondManualFields = secondSave
      .json<{ detail: { fields: Array<{ fieldName: string; value: unknown; provider: string; userOverride: boolean }> } }>()
      .detail.fields.filter((field) => field.fieldName === "ingredients" && field.provider === "manual" && field.userOverride);
    assert.equal(secondManualFields[0]?.value, "Second household ingredients");
    assert.equal(secondManualFields[1]?.value, "Legacy global ingredients");

    const legacyEffectiveAfterSecondSave = await loadEffectiveEnrichmentFields(db, LEGACY_HOUSEHOLD_ID, [productId], "ingredients");
    assert.equal(legacyEffectiveAfterSecondSave.get(productId)?.value_json, "Updated legacy ingredients");
    const secondEffectiveAfterSave = await loadEffectiveEnrichmentFields(db, secondHouseholdId, [productId], "ingredients");
    assert.equal(secondEffectiveAfterSave.get(productId)?.provider, "manual");
    assert.equal(secondEffectiveAfterSave.get(productId)?.value_json, "Second household ingredients");

    const invalidAllergens = await app.inject({
      method: "PUT",
      url: `/products/${encodeURIComponent(productId)}/manual-field`,
      payload: { fieldName: "allergens", value: "   " },
    });
    assert.equal(invalidAllergens.statusCode, 400, invalidAllergens.body);

    const privateProductId = "generic:second-household-private";
    await db.query(
      `INSERT INTO products(id, kind, display_name, owner_household_id)
       VALUES($1,'generic','Second household private product',$2)`,
      [privateProductId, secondHouseholdId],
    );
    const inaccessibleSave = await app.inject({
      method: "PUT",
      url: `/products/${encodeURIComponent(privateProductId)}/manual-field`,
      payload: { fieldName: "ingredients", value: "Should not save" },
    });
    assert.equal(inaccessibleSave.statusCode, 404, inaccessibleSave.body);
  } finally {
    await app.close();
    await db.close();
  }
});

test("external product data routes cache empty provider results", async () => {
  const { app, db } = await createHarness();
  const originalFetch = globalThis.fetch;
  const previousApiKey = process.env.USDA_FDC_API_KEY;
  process.env.USDA_FDC_API_KEY = "test-usda-key";
  let openPricesCalls = 0;
  let usdaSearchCalls = 0;
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.includes("prices.openfoodfacts.org")) {
      openPricesCalls += 1;
      return jsonResponse({ items: [] });
    }
    if (url.includes("/foods/search")) {
      usdaSearchCalls += 1;
      return jsonResponse({ foods: [] });
    }
    return jsonResponse({}, 404);
  }) as typeof fetch;

  try {
    await db.query(
      `INSERT INTO products(id, kind, display_name, barcode)
       VALUES('gtin:4006381333931','packaged','Empty price result','4006381333931'),
             ('generic:empty-usda','generic','Empty USDA result',NULL)`,
    );

    const firstPrices = await app.inject({
      method: "POST",
      url: "/products/gtin%3A4006381333931/open-prices/refresh",
    });
    const cachedPrices = await app.inject({
      method: "POST",
      url: "/products/gtin%3A4006381333931/open-prices/refresh",
    });
    assert.equal(firstPrices.statusCode, 200, firstPrices.body);
    assert.equal(firstPrices.json<{ cacheHit: boolean }>().cacheHit, false);
    assert.equal(cachedPrices.statusCode, 200, cachedPrices.body);
    assert.equal(cachedPrices.json<{ cacheHit: boolean }>().cacheHit, true);
    assert.equal(cachedPrices.json<{ detail: { publicPrices: unknown[] } }>().detail.publicPrices.length, 0);
    assert.equal(openPricesCalls, 1);

    const firstSearch = await app.inject({
      method: "POST",
      url: "/products/generic%3Aempty-usda/usda/search",
      payload: { query: "empty oats" },
    });
    const cachedSearch = await app.inject({
      method: "POST",
      url: "/products/generic%3Aempty-usda/usda/search",
      payload: { query: "empty oats" },
    });
    assert.equal(firstSearch.statusCode, 200, firstSearch.body);
    assert.deepEqual(firstSearch.json<{ candidates: unknown[]; cacheHit: boolean }>(), {
      candidates: [],
      cacheHit: false,
    });
    assert.deepEqual(cachedSearch.json<{ candidates: unknown[]; cacheHit: boolean }>(), {
      candidates: [],
      cacheHit: true,
    });
    assert.equal(usdaSearchCalls, 1);
    const negativeUsdaCache = await db.query<{ ttl_seconds: number } & Record<string, unknown>>(
      `SELECT EXTRACT(EPOCH FROM (expires_at - fetched_at))::integer AS ttl_seconds
         FROM external_lookup_cache
        WHERE provider='usda_fooddata_central_search' AND lookup_key='empty oats'`,
    );
    assert.equal(Number(negativeUsdaCache.rows[0]?.ttl_seconds), 24 * 60 * 60);
  } finally {
    globalThis.fetch = originalFetch;
    if (previousApiKey === undefined) delete process.env.USDA_FDC_API_KEY;
    else process.env.USDA_FDC_API_KEY = previousApiKey;
    await app.close();
    await db.close();
  }
});

test("external product data routes enforce product eligibility and map provider failures", async () => {
  const { app, db } = await createHarness();
  const originalFetch = globalThis.fetch;
  const previousApiKey = process.env.USDA_FDC_API_KEY;

  try {
    await db.query("INSERT INTO households(id, display_name) VALUES('household:external-other','External other')");
    await db.query(
      `INSERT INTO products(id, kind, display_name, barcode, owner_household_id)
       VALUES
         ('product:external-private','packaged','Private tea',NULL,'household:external-other'),
         ('product:external-no-barcode','packaged','Unbarcoded tea',NULL,NULL),
         ('product:external-packaged','packaged','Packaged tea',NULL,NULL),
         ('product:external-failure','packaged','Provider failure tea','4006381333931',NULL),
         ('generic:external-private','generic','Private oats',NULL,'household:external-other'),
         ('generic:external-failure','generic','Provider failure oats',NULL,NULL)`,
    );

    const missingProduct = await app.inject({
      method: "POST",
      url: "/products/product%3Amissing/open-prices/refresh",
    });
    assert.equal(missingProduct.statusCode, 404);

    const privateProduct = await app.inject({
      method: "POST",
      url: "/products/product%3Aexternal-private/open-prices/refresh",
    });
    assert.equal(privateProduct.statusCode, 404);

    const privateWebProduct = await app.inject({
      method: "POST",
      url: "/products/product%3Aexternal-private/web-facts/refresh",
    });
    assert.equal(privateWebProduct.statusCode, 404);

    const missingBarcode = await app.inject({
      method: "POST",
      url: "/products/product%3Aexternal-no-barcode/open-prices/refresh",
    });
    assert.equal(missingBarcode.statusCode, 409);

    const missingWebBarcode = await app.inject({
      method: "POST",
      url: "/products/product%3Aexternal-no-barcode/web-facts/refresh",
    });
    assert.equal(missingWebBarcode.statusCode, 409);

    const privateUsdaProduct = await app.inject({
      method: "POST",
      url: "/products/generic%3Aexternal-private/usda/search",
      payload: { query: "private oats" },
    });
    assert.equal(privateUsdaProduct.statusCode, 404);

    const invalidSearch = await app.inject({
      method: "POST",
      url: "/products/generic%3Aexternal-failure/usda/search",
      payload: { query: " " },
    });
    assert.equal(invalidSearch.statusCode, 400);

    const wrongProductKind = await app.inject({
      method: "POST",
      url: "/products/product%3Aexternal-packaged/usda/search",
      payload: { query: "rolled oats" },
    });
    assert.equal(wrongProductKind.statusCode, 409);

    delete process.env.USDA_FDC_API_KEY;
    const missingApiKey = await app.inject({
      method: "POST",
      url: "/products/generic%3Aexternal-failure/usda/search",
      payload: { query: "rolled oats" },
    });
    assert.equal(missingApiKey.statusCode, 503);

    process.env.USDA_FDC_API_KEY = "test-usda-key";
    globalThis.fetch = (async () => {
      throw new Error("provider offline");
    }) as typeof fetch;

    const openPricesFailure = await app.inject({
      method: "POST",
      url: "/products/product%3Aexternal-failure/open-prices/refresh",
    });
    assert.equal(openPricesFailure.statusCode, 502);
    assert.match(openPricesFailure.json<{ message: string }>().message, /provider offline/);

    const webFactsFailure = await app.inject({
      method: "POST",
      url: "/products/product%3Aexternal-failure/web-facts/refresh",
    });
    assert.equal(webFactsFailure.statusCode, 502);
    assert.match(webFactsFailure.json<{ message: string }>().message, /provider offline/);

    const usdaSearchFailure = await app.inject({
      method: "POST",
      url: "/products/generic%3Aexternal-failure/usda/search",
      payload: { query: "provider failure" },
    });
    assert.equal(usdaSearchFailure.statusCode, 502);
    assert.match(usdaSearchFailure.json<{ message: string }>().message, /provider offline/);

    const usdaMapFailure = await app.inject({
      method: "POST",
      url: "/products/generic%3Aexternal-failure/usda/map",
      payload: { fdcId: 123456 },
    });
    assert.equal(usdaMapFailure.statusCode, 502);
    assert.match(usdaMapFailure.json<{ message: string }>().message, /provider offline/);
  } finally {
    globalThis.fetch = originalFetch;
    if (previousApiKey === undefined) delete process.env.USDA_FDC_API_KEY;
    else process.env.USDA_FDC_API_KEY = previousApiKey;
    await app.close();
    await db.close();
  }
});

test("local codes and conflicting package evidence never select a shared receipt product", async context => {
  const { app, db } = await createHarness();
  const original = globalThis.fetch;
  context.after(async () => { globalThis.fetch = original; await app.close(); await db.close(); });
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return jsonResponse({ status: "success", product: { code: barcode, product_name: "Small pack",
      quantity: "5 × 50 g", countries_tags: ["en:france"] } });
  };
  const { draft, line } = await createKauflandDraft(app, "package-guard");
  const url = `/receipt-drafts/${draft.id}/lines/${line.id}/products/barcode`;
  const scan = (barcode: string) => app.inject({ method: "POST", url, payload: { barcode } });
  assert.equal((await scan("22160195")).statusCode, 422);
  assert.equal(calls, 0);
  assert.equal((await db.query("SELECT 1 FROM external_lookup_cache")).rows.length, 0);
  await db.query("UPDATE receipt_line_candidates SET package_quantity=500, package_unit='g' WHERE id=$1", [line.id]);
  assert.match((await scan(barcode)).body, /package differs/);
  await db.query("UPDATE receipt_line_candidates SET package_quantity=250 WHERE id=$1", [line.id]);
  await db.query("UPDATE receipt_line_candidates SET raw_text='Waffles 2 x 125 g' WHERE id=$1", [line.id]);
  assert.match((await scan(barcode)).body, /package differs/);
  await db.query("UPDATE receipt_line_candidates SET raw_text='Waffles 5 x 50 g' WHERE id=$1", [line.id]);
  assert.match((await scan(barcode)).body, /market unconfirmed/);
  assert.equal(calls, 1);
  assert.equal((await db.query("SELECT 1 FROM products WHERE barcode=$1", [barcode])).rows.length, 0);
  assert.equal((await db.query("SELECT 1 FROM stock_movements")).rows.length, 0);
});

test("a draft edit during provider lookup prevents shared catalog persistence", async context => {
  const { app, db } = await createHarness();
  const original = globalThis.fetch;
  context.after(async () => { globalThis.fetch = original; await app.close(); await db.close(); });
  const { draft, line } = await createKauflandDraft(app, "late-barcode-provider");
  globalThis.fetch = async () => {
    await db.query("UPDATE receipt_drafts SET review_revision=review_revision+1 WHERE id=$1", [draft.id]);
    return jsonResponse({ status: "success", product: { code: barcode, product_name: "Unreviewed" } });
  };
  const response = await app.inject({
    method: "POST", url: `/receipt-drafts/${draft.id}/lines/${line.id}/products/barcode`,
    payload: { barcode, operationId: "late-provider-response", reviewRevision: draft.reviewRevision,
      productMatchRevision: draft.productMatchRevision, eventAt: "2026-11-21T16:21:00.000Z" },
  });
  assert.equal(response.statusCode, 409, response.body);
  assert.equal((await db.query("SELECT 1 FROM products WHERE barcode=$1", [barcode])).rows.length, 0);
  assert.equal((await db.query("SELECT 1 FROM operation_intents WHERE client_operation_id='late-provider-response'")).rows.length, 0);
});

test("guarded manual edits isolate nutrients, clear overrides and reject stale writers after replay", async context => {
  const { app, db } = await createHarness();
  context.after(async () => { await app.close(); await db.close(); });
  await db.exec(`INSERT INTO products(id,kind,display_name) VALUES('beans','generic','Beans');
    INSERT INTO enrichment_fields(id,product_id,provider,provider_record_id,field_name,value_json,fetched_at)
      VALUES('source','beans','openfoodfacts','beans','nutriments','{"nutrition_data_per":"100g","proteins_100g":5,"fat_100g":2}',now());
    INSERT INTO members(id,display_name) VALUES('second-person','Other member');
    INSERT INTO household_memberships(household_id,member_id) VALUES('household:legacy','second-person')`);
  const url = "/products/beans/manual-field";
  const get = async () => (await app.inject({ method: "GET", url: "/products/beans" })).json().detail;
  const put = (payload: Record<string, unknown>, second = false) => app.inject({
    method: "PUT", url, payload, headers: second
      ? { "x-groceries-household-id": LEGACY_HOUSEHOLD_ID, "x-groceries-member-id": "second-person" } : {},
  });
  const start = await get();
  const guard = { eventAt: "2026-12-01T10:00:00Z", expectedRevision: start.manualRevisions.nutriments };
  const edit = { ...guard, operationId: "beans-fat-1", fieldName: "nutriments", value: { fat_100g: 0 } };
  const first = await put(edit);
  assert.equal(first.statusCode, 200, first.body);
  const values = (detail: { nutrition: { components: { per100: number | null }[] } }) =>
    detail.nutrition.components.map(n => n.per100);
  assert.deepEqual(values(first.json().detail), [null, 5, 0, null]);
  assert.equal((await put(edit, true)).statusCode, 409);
  assert.equal((await put({ ...edit, value: { fat_100g: 1 } })).statusCode, 409);
  assert.equal((await put({ ...edit, operationId: "beans-stale" }, true)).statusCode, 409);
  const text = await put({ ...edit, fieldName: "ingredients", value: "Beans",
    operationId: "beans-text", expectedRevision: start.manualRevisions.ingredients }, true);
  assert.equal(text.statusCode, 200, text.body);
  assert.equal((await put({ fieldName: "ingredients", value: "Older client" })).statusCode, 409);
  const unknown = await put({ ...edit, operationId: "beans-unknown", value: { proteins_100g: "unknown" },
    expectedRevision: first.json().receipt.revision }, true);
  assert.equal(unknown.statusCode, 200, unknown.body);
  assert.deepEqual(values(unknown.json().detail), [null, null, 0, null]);
  const clear = await put({ ...edit, operationId: "beans-clear", expectedRevision: unknown.json().receipt.revision,
    value: { proteins_100g: "clear", fat_100g: "clear" } });
  assert.equal(clear.statusCode, 200, clear.body);
  assert.deepEqual(values(clear.json().detail), [null, 5, 2, null]);
  assert.notEqual(clear.json().receipt.revision, guard.expectedRevision);
  const replay = await put(edit);
  assert.deepEqual(replay.json().receipt, first.json().receipt);
  assert.deepEqual(values(replay.json().detail), [null, 5, 2, null]);
  assert.equal((await put({ ...edit, operationId: "beans-absent" })).statusCode, 409);
  assert.equal((await db.query("SELECT id FROM operation_intents WHERE kind='product_manual_field'")).rows.length, 4);
  await db.query("DELETE FROM household_memberships WHERE member_id='second-person'");
  assert.equal((await put(edit, true)).statusCode, 404);
});
