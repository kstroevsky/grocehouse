import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import type { Database } from "../../../db/client.js";
import { createTestDatabase } from "../../../db/testDatabase.js";
import type { AccessContext } from "../../../household/accessContext.js";
import { historyPrices, historyPricesPage } from "../../../household/historyQueries.js";
import { registerHistoryRoutes } from "../inventoryRoutes.js";

test("price pages keep immutable same-time observations in order and scope cursors to their household", async () => {
  const db = await createTestDatabase();
  try {
    await db.exec(`
      INSERT INTO households(id, display_name) VALUES ('price-house-a', 'Price House A'), ('price-house-b', 'Price House B');
      INSERT INTO receipt_sources(id, kind, original_name, sha256, created_at)
        VALUES ('price-source', 'manual', 'manual', 'price-source-sha', '2026-12-01T10:00:00Z');
      INSERT INTO receipt_drafts(id, source_id, store_name, purchased_at, currency, printed_total_minor, parser_provider,
                                 parser_version, status, household_id)
        VALUES ('price-draft', 'price-source', 'Recorded Store', '2026-12-01T10:00:00Z', 'EUR', 20200,
                'manual', '1', 'confirmed', 'price-house-a');
      INSERT INTO products(id, kind, display_name) VALUES ('price-product', 'generic', 'Wholegrain oats');
      INSERT INTO operation_intents(id, kind, payload_hash, state, original_event_at, household_id)
        VALUES ('price-operation', 'receipt_confirm', 'price-hash', 'committed', '2026-12-01T10:00:00Z', 'price-house-a');
      INSERT INTO purchases(id, operation_id, receipt_draft_id, store_name, purchased_at, currency, printed_total_minor, household_id)
        VALUES ('price-purchase', 'price-operation', 'price-draft', 'Recorded Store', '2026-12-01T10:00:00Z', 'EUR', 20200, 'price-house-a');
      INSERT INTO receipt_line_candidates(id, draft_id, sequence, raw_text, role, paid_minor, currency)
        SELECT 'price-candidate-' || lpad(n::text, 3, '0'), 'price-draft', n, 'OATS', 'stock', 100, 'EUR'
          FROM generate_series(1, 202) n;
      INSERT INTO purchase_lines(id, purchase_id, source_candidate_id, sequence, raw_text, role, paid_minor, currency, product_id)
        SELECT 'price-line-' || lpad(n::text, 3, '0'), 'price-purchase',
               'price-candidate-' || lpad(n::text, 3, '0'), n, 'OATS', 'stock', 100, 'EUR', 'price-product'
          FROM generate_series(1, 202) n;
      INSERT INTO price_observations(id, purchase_line_id, product_id, store_name, observed_at, paid_minor, currency, basis_json, household_id)
        SELECT 'price-' || lpad(n::text, 3, '0'), 'price-line-' || lpad(n::text, 3, '0'),
               'price-product', 'Recorded Store', '2026-12-01T10:00:00Z', 100, 'EUR',
               '{"kind":"line","paid":{"minor":100,"currency":"EUR"}}'::jsonb, 'price-house-a'
          FROM generate_series(1, 202) n;
      INSERT INTO receipt_sources(id, kind, original_name, sha256, created_at)
        VALUES ('price-source-b', 'manual', 'manual', 'price-source-sha-b', '2026-12-01T10:00:00Z');
      INSERT INTO receipt_drafts(id, source_id, store_name, purchased_at, currency, printed_total_minor, parser_provider,
                                 parser_version, status, household_id)
        VALUES ('price-draft-b', 'price-source-b', 'Recorded Store', '2026-12-01T10:00:00Z', 'EUR', 100,
                'manual', '1', 'confirmed', 'price-house-b');
      INSERT INTO operation_intents(id, kind, payload_hash, state, original_event_at, household_id)
        VALUES ('price-operation-b', 'receipt_confirm', 'price-hash-b', 'committed', '2026-12-01T10:00:00Z', 'price-house-b');
      INSERT INTO purchases(id, operation_id, receipt_draft_id, store_name, purchased_at, currency, printed_total_minor, household_id)
        VALUES ('price-purchase-b', 'price-operation-b', 'price-draft-b', 'Recorded Store', '2026-12-01T10:00:00Z', 'EUR', 100, 'price-house-b');
      INSERT INTO receipt_line_candidates(id, draft_id, sequence, raw_text, role, paid_minor, currency)
        VALUES ('price-candidate-b', 'price-draft-b', 1, 'OATS', 'stock', 100, 'EUR');
      INSERT INTO purchase_lines(id, purchase_id, source_candidate_id, sequence, raw_text, role, paid_minor, currency, product_id)
        VALUES ('price-line-b', 'price-purchase-b', 'price-candidate-b', 1, 'OATS', 'stock', 100, 'EUR', 'price-product');
      INSERT INTO price_observations(id, purchase_line_id, product_id, store_name, observed_at, paid_minor, currency, basis_json, household_id)
        VALUES ('price-b-001', 'price-line-b', 'price-product', 'Recorded Store', '2026-12-01T10:00:00Z', 100, 'EUR',
                '{"kind":"line","paid":{"minor":100,"currency":"EUR"}}'::jsonb, 'price-house-b');
    `);

    const first = await historyPricesPage(db, "price-house-a");
    assert.equal(first.prices.length, 200);
    assert.equal(first.prices[0]?.id, "price-202");
    assert.equal(first.prices[199]?.id, "price-003");
    assert.equal(first.nextBeforePriceId, "price-003");
    assert.deepEqual(first.prices[0]?.basis, { kind: "line", paid: { minor: 100, currency: "EUR" } });
    assert.equal(first.prices[0]?.purchaseId, "price-purchase");
    assert.equal(first.prices[0]?.purchaseLineId, "price-line-202");
    const next = await historyPricesPage(db, "price-house-a", first.nextBeforePriceId);
    assert.deepEqual(next.prices.map((price) => price.id), ["price-002", "price-001"]);
    assert.equal(next.nextBeforePriceId, undefined);
    assert.deepEqual((await historyPrices(db, "price-house-a")).map((price) => price.id), first.prices.map((price) => price.id));

    assert.deepEqual((await historyPricesPage(db, "price-house-b")).prices.map((price) => price.id), ["price-b-001"]);
    assert.equal((await historyPricesPage(db, "price-house-b")).prices[0]?.purchaseId, "price-purchase-b");
    assert.deepEqual((await historyPricesPage(db, "price-house-b", "price-003")).prices, []);
    assert.deepEqual((await historyPricesPage(db, "price-house-a", "missing-cursor")).prices, []);
  } finally {
    await db.close();
  }
});

test("price history route scopes each page and rejects repeated or invalid cursors", async () => {
  const calls: Array<{ household: string; before?: string }> = [];
  const app = Fastify();
  registerHistoryRoutes(app, {
    db: {} as Database,
    accessFor: (request) => ({ householdId: String(request.headers["x-test-household"]) }) as AccessContext,
    historyPurchases: async () => [],
    historyPurchaseDetail: async () => null,
    historyPurchasesPage: async () => ({ purchases: [] }),
    historyMovements: async () => [],
    historyMovementsPage: async () => ({ movements: [] }),
    historyLotMovements: async () => ({ movements: [] }),
    historyPricesPage: async (_db, household, before) => {
      calls.push({ household, before });
      return { prices: [{ id: "price-one" }], nextBeforePriceId: "next-cursor" };
    },
    householdStatistics: async () => ({}),
    apiError: (statusCode, message) => Object.assign(new Error(message), { statusCode }),
  });
  try {
    const first = await app.inject({ method: "GET", url: "/history/prices", headers: { "x-test-household": "price-house-a" } });
    assert.equal(first.statusCode, 200);
    assert.deepEqual(first.json(), { prices: [{ id: "price-one" }], nextBeforePriceId: "next-cursor" });
    const second = await app.inject({ method: "GET", url: "/history/prices?before=price%2F002", headers: { "x-test-household": "price-house-b" } });
    assert.equal(second.statusCode, 200);
    assert.deepEqual(calls, [{ household: "price-house-a", before: undefined }, { household: "price-house-b", before: "price/002" }]);
    for (const query of ["?before=", `?before=${"x".repeat(129)}`, "?before=a&before=b"]) {
      const bad = await app.inject({ method: "GET", url: `/history/prices${query}`, headers: { "x-test-household": "price-house-a" } });
      assert.equal(bad.statusCode, 400);
    }
    assert.equal(calls.length, 2);
  } finally {
    await app.close();
  }
});
