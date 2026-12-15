import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import type { Database } from "../../../db/client.js";
import { createTestDatabase } from "../../../db/testDatabase.js";
import type { AccessContext } from "../../../household/accessContext.js";
import { historyPurchases, historyPurchasesPage } from "../../../household/historyQueries.js";
import { registerHistoryRoutes } from "../inventoryRoutes.js";

test("purchase pages have a stable ID tie-break, preserve line totals, and isolate household cursors", async () => {
  const db = await createTestDatabase();
  try {
    await db.exec(`
      INSERT INTO households(id, display_name) VALUES ('purchase-a', 'Purchase A'), ('purchase-b', 'Purchase B');
      INSERT INTO receipt_sources(id, kind, original_name, sha256, created_at)
        SELECT 'source-' || n, 'manual', 'manual', 'purchase-sha-' || n, '2026-12-01T10:00:00Z'
          FROM generate_series(1,55) n;
      INSERT INTO receipt_drafts(id, source_id, store_name, purchased_at, currency, printed_total_minor,
                                 parser_provider, parser_version, status, household_id)
        SELECT 'draft-' || n, 'source-' || n, 'Market', '2026-12-01T10:00:00Z', 'EUR', 100,
               'manual', '1', 'confirmed', CASE WHEN n=55 THEN 'purchase-b' ELSE 'purchase-a' END
          FROM generate_series(1,55) n;
      INSERT INTO operation_intents(id, kind, payload_hash, state, original_event_at, household_id)
        SELECT 'operation-' || n, 'receipt_confirm', 'hash-' || n, 'committed', '2026-12-01T10:00:00Z',
               CASE WHEN n=55 THEN 'purchase-b' ELSE 'purchase-a' END
          FROM generate_series(1,55) n;
      INSERT INTO purchases(id, operation_id, receipt_draft_id, store_name, purchased_at, currency,
                            printed_total_minor, household_id, created_at)
        SELECT 'purchase-' || lpad(n::text, 3, '0'), 'operation-' || n, 'draft-' || n,
               'Market', '2026-12-01T10:00:00Z', 'EUR', 100,
               CASE WHEN n=55 THEN 'purchase-b' ELSE 'purchase-a' END, '2026-12-01T11:00:00Z'
          FROM generate_series(1,55) n;
      INSERT INTO receipt_line_candidates(id, draft_id, sequence, raw_text, role, paid_minor, currency)
        SELECT 'candidate-' || n, 'draft-' || n, 1, 'APPLE', 'stock', 100, 'EUR'
          FROM generate_series(1,55) n;
      INSERT INTO purchase_lines(id, purchase_id, source_candidate_id, sequence, raw_text, role, paid_minor, currency)
        SELECT 'line-' || n, 'purchase-' || lpad(n::text, 3, '0'),
               'candidate-' || n, 1, 'APPLE', 'stock', 100, 'EUR'
          FROM generate_series(1,55) n;
      INSERT INTO receipt_line_candidates(id, draft_id, sequence, raw_text, role, paid_minor, currency)
        VALUES ('candidate-extra', 'draft-54', 2, 'EXTRA', 'stock', 0, 'EUR');
      INSERT INTO purchase_lines(id, purchase_id, source_candidate_id, sequence, raw_text, role, paid_minor, currency)
        VALUES ('line-extra', 'purchase-054', 'candidate-extra', 2, 'EXTRA', 'stock', 0, 'EUR');
    `);

    const first = await historyPurchasesPage(db, "purchase-a");
    assert.equal(first.purchases.length, 50);
    assert.equal(first.purchases[0]?.id, "purchase-054");
    assert.equal(first.purchases[0]?.lineCount, 2);
    assert.equal(first.purchases[0]?.printedTotalMinor, 100);
    assert.equal(first.purchases[49]?.id, "purchase-005");
    assert.equal(first.nextBeforePurchaseId, "purchase-005");

    const last = await historyPurchasesPage(db, "purchase-a", first.nextBeforePurchaseId);
    assert.deepEqual(last.purchases.map((purchase) => purchase.id),
      ["purchase-004", "purchase-003", "purchase-002", "purchase-001"]);
    assert.equal(last.nextBeforePurchaseId, undefined);
    const legacy = await historyPurchases(db, "purchase-a");
    assert.equal(legacy.length, 54);
    assert.deepEqual([...first.purchases, ...last.purchases].map((purchase) => purchase.id), legacy.map((purchase) => purchase.id));

    assert.deepEqual((await historyPurchasesPage(db, "purchase-a", "purchase-055")).purchases, []);
    assert.deepEqual((await historyPurchasesPage(db, "purchase-b", "purchase-005")).purchases, []);
    assert.deepEqual((await historyPurchasesPage(db, "purchase-a", "missing-purchase")).purchases, []);
  } finally {
    await db.close();
  }
});

test("purchase History routes preserve legacy payload and validate cursor query", async () => {
  const calls: Array<{ household: string; before?: string }> = [];
  const app = Fastify();
  registerHistoryRoutes(app, {
    db: {} as Database,
    accessFor: (request) => ({ householdId: String(request.headers["x-test-household"]) }) as AccessContext,
    historyPurchases: async () => [{ id: "legacy" }],
    historyPurchasesPage: async (_db, household, before) => {
      calls.push({ household, before });
      return { purchases: [{ id: "page" }], nextBeforePurchaseId: "next" };
    },
    historyMovements: async () => [],
    historyMovementsPage: async () => ({ movements: [] }),
    historyLotMovements: async () => ({ movements: [] }),
    historyPricesPage: async () => ({ prices: [] }),
    householdStatistics: async () => ({}),
    apiError: (statusCode, message) => Object.assign(new Error(message), { statusCode }),
  });
  try {
    const headers = { "x-test-household": "purchase-a" };
    const legacy = await app.inject({ method: "GET", url: "/history/purchases", headers });
    assert.deepEqual(legacy.json(), { purchases: [{ id: "legacy" }] });
    const initial = await app.inject({ method: "GET", url: "/history/purchases/page", headers });
    assert.deepEqual(initial.json(), { purchases: [{ id: "page" }], nextBeforePurchaseId: "next" });
    const older = await app.inject({ method: "GET", url: "/history/purchases/page?before=one%2Ftwo", headers: { "x-test-household": "purchase-b" } });
    assert.equal(older.statusCode, 200);
    assert.deepEqual(calls, [{ household: "purchase-a", before: undefined }, { household: "purchase-b", before: "one/two" }]);
    for (const query of ["?before=", `?before=${"x".repeat(129)}`, "?before=a&before=b"]) {
      const bad = await app.inject({ method: "GET", url: `/history/purchases/page${query}`, headers });
      assert.equal(bad.statusCode, 400);
    }
    assert.equal(calls.length, 2);
  } finally {
    await app.close();
  }
});
