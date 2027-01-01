import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import type { Database } from "../../../db/client.js";
import { createTestDatabase } from "../../../db/testDatabase.js";
import type { AccessContext } from "../../../household/accessContext.js";
import { historyPurchaseDetail, historyPurchases, historyPurchasesPage } from "../../../household/historyQueries.js";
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
      INSERT INTO products(id, kind, display_name) VALUES ('product-apples', 'generic', 'Fresh apples');
      INSERT INTO purchase_lines(id, purchase_id, source_candidate_id, sequence, raw_text, role, paid_minor, currency)
        SELECT 'line-' || n, 'purchase-' || lpad(n::text, 3, '0'),
               'candidate-' || n, 1, 'APPLE', 'stock', 100, 'EUR'
          FROM generate_series(1,55) n;
      INSERT INTO receipt_line_candidates(id, draft_id, sequence, raw_text, role, paid_minor, currency)
        VALUES ('candidate-extra', 'draft-54', 2, 'BOTTLE DEPOSIT', 'deposit', 0, 'EUR');
      INSERT INTO purchase_lines(id, purchase_id, source_candidate_id, sequence, raw_text, role, paid_minor, currency)
        VALUES ('line-extra', 'purchase-054', 'candidate-extra', 2, 'BOTTLE DEPOSIT', 'deposit', 0, 'EUR');
      UPDATE purchase_lines SET product_id='product-apples', acquisition_quantity=2, acquisition_unit='piece',
        package_quantity=500, package_unit='g',
        price_basis_json='{"kind":"line","paid":{"minor":100,"currency":"EUR"}}'
        WHERE id='line-54';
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

    const detail = await historyPurchaseDetail(db, "purchase-a", "purchase-054");
    // The original fixture source belongs to a different household. Do not follow that link.
    assert.equal(detail?.receiptEvidence, undefined);
    await db.exec(`
      UPDATE receipt_sources SET household_id='purchase-a',kind='image-upload',
        original_name='private.jpg',media_storage_key='private-key',sha256=repeat('a',64),
        media_content_type='image/jpeg',media_size_bytes=12345 WHERE id='source-54';
      UPDATE receipt_drafts SET parser_provider='android-mlkit-latin',parser_version='android-test'
        WHERE id='draft-54'`);
    const readEvidence = async () => (await historyPurchaseDetail(db, "purchase-a", "purchase-054"))?.receiptEvidence;
    assert.deepEqual(await readEvidence(), {
      method: "android", parserProvider: "android-mlkit-latin", parserVersion: "android-test",
      upload: { sha256: "a".repeat(64), contentType: "image/jpeg", sizeBytes: 12345 },
    });
    await db.exec(`UPDATE receipt_sources SET kind='image-derivative' WHERE id='source-54';
      INSERT INTO receipt_sources(id,household_id,kind,original_name,sha256,media_content_type,media_size_bytes,created_at)
      VALUES('original:source-54','purchase-b','heic-original','private.heic',repeat('b',64),'image/heic',15000,now())`);
    assert.equal((await readEvidence())?.original, undefined);
    await db.exec("UPDATE receipt_sources SET household_id='purchase-a' WHERE id='original:source-54'");
    assert.deepEqual((await readEvidence())?.original, { sha256: "b".repeat(64), contentType: "image/heic", sizeBytes: 15000 });
    await db.exec("UPDATE receipt_drafts SET parser_provider='manual-entry' WHERE id='draft-54'");
    assert.equal((await readEvidence())?.method, "manual-recovery");
    await db.exec("UPDATE receipt_sources SET media_size_bytes=NULL WHERE id='source-54'");
    assert.equal((await readEvidence())?.upload, undefined);
    await db.exec("UPDATE receipt_sources SET kind='manual-entry', media_size_bytes=12345 WHERE id='source-54'");
    assert.equal((await readEvidence())?.method, "manual");
    assert.equal((await readEvidence())?.upload, undefined);
    await db.exec("UPDATE receipt_sources SET kind='fixture-reference' WHERE id='source-54'");
    assert.equal(await readEvidence(), undefined);
    assert.deepEqual(detail?.purchase, {
      id: "purchase-054", receiptDraftId: "draft-54", storeName: "Market",
      purchasedAt: "2026-12-01T10:00:00.000Z", printedTotalMinor: 100, currency: "EUR", lineCount: 2,
    });
    assert.deepEqual(detail?.lines, [
      {
        id: "line-54", sourceCandidateId: "candidate-54", sequence: 1,
        rawText: "APPLE", role: "stock", paidMinor: 100, currency: "EUR",
        productId: "product-apples", productName: "Fresh apples",
        acquisitionQuantity: 2, acquisitionUnit: "piece", packageQuantity: 500, packageUnit: "g",
        priceBasis: { kind: "line", paid: { minor: 100, currency: "EUR" } },
      },
      { id: "line-extra", sourceCandidateId: "candidate-extra", sequence: 2,
        rawText: "BOTTLE DEPOSIT", role: "deposit", paidMinor: 0, currency: "EUR" },
    ]);
    assert.equal(await historyPurchaseDetail(db, "purchase-a", "purchase-055"), null);
    assert.equal(await historyPurchaseDetail(db, "purchase-b", "purchase-054"), null);
    assert.equal(await historyPurchaseDetail(db, "purchase-a", "unknown"), null);
  } finally {
    await db.close();
  }
});

test("purchase History routes preserve legacy payload and validate cursor query", async () => {
  const calls: Array<{ household: string; before?: string }> = [];
  const details: Array<{ household: string; purchaseId: string }> = [];
  const app = Fastify();
  registerHistoryRoutes(app, {
    db: {} as Database,
    accessFor: (request) => ({ householdId: String(request.headers["x-test-household"]) }) as AccessContext,
    historyPurchases: async () => [{ id: "legacy" }],
    historyPurchaseDetail: async (_db, household, purchaseId) => {
      details.push({ household, purchaseId });
      return purchaseId === "purchase-one" ? { purchase: { id: purchaseId }, lines: [] } : null;
    },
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
    const detail = await app.inject({ method: "GET", url: "/history/purchases/purchase-one", headers });
    assert.equal(detail.statusCode, 200);
    assert.deepEqual(detail.json(), { purchase: { id: "purchase-one" }, lines: [] });
    const missing = await app.inject({ method: "GET", url: "/history/purchases/missing", headers: { "x-test-household": "purchase-b" } });
    assert.equal(missing.statusCode, 404);
    assert.deepEqual(details, [
      { household: "purchase-a", purchaseId: "purchase-one" },
      { household: "purchase-b", purchaseId: "missing" },
    ]);
    for (const id of ["%20", "bad%20id"]) {
      const bad = await app.inject({ method: "GET", url: `/history/purchases/${id}`, headers });
      assert.equal(bad.statusCode, 400);
    }
    // Fastify rejects very long path parameters before the route validator runs.
    assert.equal((await app.inject({ method: "GET", url: `/history/purchases/${"x".repeat(129)}`, headers })).statusCode, 414);
    assert.equal(details.length, 2);
    for (const query of ["?before=", `?before=${"x".repeat(129)}`, "?before=a&before=b"]) {
      const bad = await app.inject({ method: "GET", url: `/history/purchases/page${query}`, headers });
      assert.equal(bad.statusCode, 400);
    }
    assert.equal(calls.length, 2);
  } finally {
    await app.close();
  }
});
