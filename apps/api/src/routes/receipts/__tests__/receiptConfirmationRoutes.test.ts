import assert from "node:assert/strict";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import type { ReceiptDraft } from "@groceries/domain";
import {
  lookupExactOpenFoodFactsProduct,
  persistOpenFoodFactsProduct,
} from "../../../products/productCatalog.js";
import { createTestServer } from "../../../testing/testServer.js";

type ReviewedDraft = ReceiptDraft & { status: string };
type TestDatabase = Awaited<ReturnType<typeof createTestServer>>["db"];

const barcode = "4006381333931";
const productId = `gtin:${barcode}`;

async function createDraft(app: FastifyInstance): Promise<ReviewedDraft> {
  const response = await app.inject({
    method: "POST",
    url: "/receipt-drafts/from-fixture",
    payload: {
      intakeId: `confirmation-enrichment-${crypto.randomUUID()}`,
      fixtureId: "edeka",
      originalName: "receipt-fixture.png",
    },
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<{ draft: ReviewedDraft }>().draft;
}

async function assignGtinProduct(db: TestDatabase, draft: ReviewedDraft): Promise<void> {
  const line = draft.lines.find((candidate) => candidate.role === "stock");
  assert.ok(line);
  await db.query(
    `INSERT INTO products(id, kind, display_name)
     VALUES($1,'packaged','Confirmed packaged product')`,
    [productId],
  );
  await db.query(
    "UPDATE receipt_line_candidates SET product_id=$1 WHERE id=$2 AND draft_id=$3",
    [productId, line.id, draft.id],
  );
}

function confirmationPayload(draft: ReviewedDraft, operationId: string) {
  return {
    operationId,
    reviewRevision: draft.reviewRevision ?? 0,
    productMatchRevision: draft.productMatchRevision ?? 0,
  };
}

async function persistFixtureEnrichment(
  db: Parameters<typeof lookupExactOpenFoodFactsProduct>[0],
  rawBarcode: string,
) {
  const product = {
    barcode: rawBarcode,
    displayName: "Confirmed packaged product",
    brand: "Fixture Brand",
    packageQuantity: { value: 500, unit: "g" as const },
    ingredients: "water, oats",
    nutriments: { energyKcal100g: 42 },
    lastModified: "2026-11-28T12:00:00.000Z",
  };
  const persistedProduct = await db.transaction((tx) => persistOpenFoodFactsProduct(tx, product));
  return { barcode: rawBarcode, product, persistedProduct, cacheHit: false };
}

test("confirmation enriches reliable GTIN products with provider provenance", async (context) => {
  const lookups: string[] = [];
  const lookup: typeof lookupExactOpenFoodFactsProduct = async (db, rawBarcode) => {
    lookups.push(rawBarcode);
    return persistFixtureEnrichment(db, rawBarcode);
  };
  const { app, db } = await createTestServer({
    routeDependencies: { lookupExactOpenFoodFactsProduct: lookup },
  });
  context.after(() => app.close());
  const draft = await createDraft(app);
  await assignGtinProduct(db, draft);
  const payload = confirmationPayload(draft, "confirm-enrichment-success");

  const response = await app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`,
    payload,
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(lookups, [barcode]);

  const product = await db.query<{ barcode: string | null }>(
    "SELECT barcode FROM products WHERE id=$1",
    [productId],
  );
  assert.equal(product.rows[0]?.barcode, barcode);
  const enrichment = await db.query<{
    field_name: string;
    provider: string;
    provider_record_id: string | null;
    fetched_at: string | Date;
  }>(
    `SELECT field_name, provider, provider_record_id, fetched_at
       FROM enrichment_fields
      WHERE product_id=$1
      ORDER BY field_name`,
    [productId],
  );
  assert.ok(enrichment.rows.some((row) => row.field_name === "package_quantity"));
  assert.ok(enrichment.rows.some((row) => row.field_name === "ingredients"));
  assert.ok(enrichment.rows.some((row) => row.field_name === "nutriments"));
  assert.ok(enrichment.rows.some((row) => row.field_name === "provider_last_modified"));
  assert.ok(enrichment.rows.every((row) => row.provider === "openfoodfacts"));
  assert.ok(enrichment.rows.every((row) => row.provider_record_id === barcode));
  assert.ok(enrichment.rows.every((row) => Number.isFinite(new Date(row.fetched_at).getTime())));

  const countBeforeReplay = enrichment.rows.length;
  const replay = await app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`,
    payload,
  });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(lookups, [barcode, barcode]);
  const countAfterReplay = await db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM enrichment_fields WHERE product_id=$1",
    [productId],
  );
  assert.equal(countAfterReplay.rows[0]?.count, countBeforeReplay);
});

test("confirmation stays committed when enrichment fails and replay retries without duplicate stock", async (context) => {
  let attempts = 0;
  const lookup: typeof lookupExactOpenFoodFactsProduct = async (db, rawBarcode) => {
    attempts += 1;
    if (attempts === 1) throw new Error("provider unavailable");
    return persistFixtureEnrichment(db, rawBarcode);
  };
  const { app, db } = await createTestServer({
    routeDependencies: { lookupExactOpenFoodFactsProduct: lookup },
  });
  context.after(() => app.close());
  const draft = await createDraft(app);
  await assignGtinProduct(db, draft);
  const payload = confirmationPayload(draft, "confirm-enrichment-retry");
  const url = `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`;

  const first = await app.inject({ method: "POST", url, payload });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(attempts, 1);
  const purchasesAfterFailure = await db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM purchases WHERE receipt_draft_id=$1",
    [draft.id],
  );
  assert.equal(purchasesAfterFailure.rows[0]?.count, 1);
  const enrichmentAfterFailure = await db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM enrichment_fields WHERE product_id=$1",
    [productId],
  );
  assert.equal(enrichmentAfterFailure.rows[0]?.count, 0);

  const replay = await app.inject({ method: "POST", url, payload });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal(attempts, 2);
  assert.deepEqual(replay.json().confirmation, first.json().confirmation);
  const purchasesAfterReplay = await db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM purchases WHERE receipt_draft_id=$1",
    [draft.id],
  );
  assert.equal(purchasesAfterReplay.rows[0]?.count, 1);
  const enrichmentAfterReplay = await db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM enrichment_fields WHERE product_id=$1",
    [productId],
  );
  assert.ok((enrichmentAfterReplay.rows[0]?.count ?? 0) > 0);
});

test("confirmation skips products without a reliable GTIN identity", async (context) => {
  const lookups: string[] = [];
  const lookup: typeof lookupExactOpenFoodFactsProduct = async (_db, rawBarcode) => {
    lookups.push(rawBarcode);
    throw new Error("unexpected lookup");
  };
  const { app } = await createTestServer({
    routeDependencies: { lookupExactOpenFoodFactsProduct: lookup },
  });
  context.after(() => app.close());
  const draft = await createDraft(app);

  const response = await app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`,
    payload: confirmationPayload(draft, "confirm-enrichment-skip"),
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(lookups, []);
});

test("full confirmation rejects a low-confidence stock line with explicit or omitted lineIds", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());

  const validDraft = await createDraft(app);
  const validControl = await app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(validDraft.id)}/confirm`,
    payload: confirmationPayload(validDraft, "confirm-low-confidence-valid-control"),
  });
  assert.equal(validControl.statusCode, 200, validControl.body);
  const purchases = await db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM purchases WHERE receipt_draft_id=$1",
    [validDraft.id],
  );
  assert.equal(purchases.rows[0]?.count, 1);

  for (const includeLineIds of [true, false]) {
    const draft = await createDraft(app);
    const stockLine = draft.lines.find((line) => line.role === "stock");
    assert.ok(stockLine);
    await db.query(
      "UPDATE receipt_line_candidates SET confidence=$1 WHERE id=$2 AND draft_id=$3",
      [0.2, stockLine.id, draft.id],
    );

    const refreshedResponse = await app.inject({
      method: "GET",
      url: `/receipt-drafts/${encodeURIComponent(draft.id)}`,
    });
    assert.equal(refreshedResponse.statusCode, 200, refreshedResponse.body);
    const refreshed = refreshedResponse.json<{ draft: ReviewedDraft }>().draft;
    assert.equal(refreshed.lines.find((line) => line.id === stockLine.id)?.confidence, 0.2);

    const before = await db.query<Record<string, number>>(
      `SELECT
         (SELECT count(*)::int FROM products) AS products,
         (SELECT count(*)::int FROM purchases) AS purchases,
         (SELECT count(*)::int FROM purchase_lines) AS purchase_lines,
         (SELECT count(*)::int FROM stock_lots) AS stock_lots,
         (SELECT count(*)::int FROM stock_movements) AS stock_movements,
         (SELECT count(*)::int FROM price_observations) AS price_observations,
         (SELECT count(*)::int FROM product_aliases) AS product_aliases,
         (SELECT count(*)::int FROM operation_intents) AS operation_intents`,
    );
    const response = await app.inject({
      method: "POST",
      url: `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`,
      payload: {
        ...confirmationPayload(refreshed, `confirm-low-confidence-${includeLineIds}`),
        ...(includeLineIds ? { lineIds: refreshed.lines.map((line) => line.id) } : {}),
      },
    });
    assert.equal(response.statusCode, 409, response.body);
    assert.match(response.body, new RegExp(`${stockLine.id} \\(requires_review\\)`));

    const after = await db.query<Record<string, number>>(
      `SELECT
         (SELECT count(*)::int FROM products) AS products,
         (SELECT count(*)::int FROM purchases) AS purchases,
         (SELECT count(*)::int FROM purchase_lines) AS purchase_lines,
         (SELECT count(*)::int FROM stock_lots) AS stock_lots,
         (SELECT count(*)::int FROM stock_movements) AS stock_movements,
         (SELECT count(*)::int FROM price_observations) AS price_observations,
         (SELECT count(*)::int FROM product_aliases) AS product_aliases,
         (SELECT count(*)::int FROM operation_intents) AS operation_intents`,
    );
    assert.deepEqual(after.rows, before.rows);
  }
});
