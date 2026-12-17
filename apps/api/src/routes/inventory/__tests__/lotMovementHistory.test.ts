import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import type { Database, DatabaseSession } from "../../../db/client.js";
import { createTestDatabase } from "../../../db/testDatabase.js";
import type { AccessContext } from "../../../household/accessContext.js";
import { historyLotMovements } from "../../../household/historyQueries.js";
import { registerHistoryRoutes } from "../inventoryRoutes.js";

test("lot movement pages use household/lot scoped immutable cursors and preserve movement fields", async () => {
  const calls: Array<{ sql: string; args: unknown[] }> = [];
  const rows = Array.from({ length: 51 }, (_, index) => ({
    id: `movement-${index}`, kind: "consume", operation_id: `client-${index}`,
    lot_id: "lot-one", product_id: "product-one", display_name: "Milk",
    quantity: "1.25", normalized_unit: "piece" as const,
    occurred_at: new Date("2026-12-01T10:00:00Z"), reverses_movement_id: null,
  }));
  let resultRows = rows;
  const db = {
    query: async (sql: string, args: unknown[]) => {
      calls.push({ sql, args });
      return { rows: resultRows };
    },
  } as unknown as DatabaseSession;

  const first = await historyLotMovements(db, "house-one", "lot-one");
  assert.equal(first.movements.length, 50);
  assert.equal(first.nextBeforeMovementId, "movement-49");
  assert.deepEqual(first.movements[0], {
    id: "movement-0", kind: "consume", operationId: "client-0",
    lotId: "lot-one", productId: "product-one", displayName: "Milk",
    quantity: 1.25, unit: "piece", occurredAt: "2026-12-01T10:00:00.000Z",
    reversesMovementId: undefined,
  });
  const firstCall = calls[0];
  assert.ok(firstCall);
  assert.deepEqual(firstCall.args, ["house-one", "lot-one", null]);
  assert.match(firstCall.sql, /m\.household_id=\$1 AND m\.lot_id=\$2/);
  assert.match(firstCall.sql, /cursor\.household_id=\$1 AND cursor\.lot_id=\$2 AND cursor\.id=\$3/);
  assert.match(firstCall.sql, /ORDER BY m\.occurred_at DESC, m\.id DESC/);
  assert.match(firstCall.sql, /LIMIT 51/);

  resultRows = [rows[50]!];
  const last = await historyLotMovements(db, "house-one", "lot-one", first.nextBeforeMovementId);
  assert.equal(last.movements.length, 1);
  assert.equal(last.nextBeforeMovementId, undefined);
  assert.deepEqual(calls[1]?.args, ["house-one", "lot-one", "movement-49"]);
});

test("lot movement route scopes reads and rejects malformed cursors", async () => {
  const calls: Array<{ household: string; lot: string; before?: string }> = [];
  const app = Fastify();
  registerHistoryRoutes(app, {
    db: {} as Database,
    accessFor: (request) => ({ householdId: String(request.headers["x-test-household"]) }) as AccessContext,
    historyPurchases: async () => [],
    historyMovements: async () => [],
    historyPricesPage: async () => ({ prices: [] }),
    householdStatistics: async () => ({}),
    historyLotMovements: async (_db, household, lot, before) => {
      calls.push({ household, lot, before });
      return { movements: [], nextBeforeMovementId: undefined };
    },
    apiError: (statusCode, message) => Object.assign(new Error(message), { statusCode }),
  });
  try {
    const first = await app.inject({ method: "GET", url: "/lots/lot-one/movements", headers: { "x-test-household": "house-one" } });
    assert.equal(first.statusCode, 200);
    const next = await app.inject({ method: "GET", url: "/lots/lot-two/movements?before=cursor-123", headers: { "x-test-household": "house-two" } });
    assert.equal(next.statusCode, 200);
    assert.deepEqual(calls, [
      { household: "house-one", lot: "lot-one", before: undefined },
      { household: "house-two", lot: "lot-two", before: "cursor-123" },
    ]);
    const emptyCursor = await app.inject({ method: "GET", url: "/lots/lot-one/movements?before=", headers: { "x-test-household": "house-one" } });
    assert.equal(emptyCursor.statusCode, 400);
    const longCursor = await app.inject({ method: "GET", url: `/lots/lot-one/movements?before=${"x".repeat(129)}`, headers: { "x-test-household": "house-one" } });
    assert.equal(longCursor.statusCode, 400);
    assert.equal(calls.length, 2);
  } finally {
    await app.close();
  }
});

test("migrated database pages same-time lot movements without crossing household or lot boundaries", async () => {
  const db = await createTestDatabase();
  try {
    await db.exec(`
      INSERT INTO households(id, display_name) VALUES ('house-pager-a', 'Pager A'), ('house-pager-b', 'Pager B');
      INSERT INTO products(id, kind, display_name, owner_household_id)
        VALUES ('product-pager-a', 'generic', 'Milk', 'house-pager-a'),
               ('product-pager-b', 'generic', 'Milk', 'house-pager-b');
      INSERT INTO stock_lots(id, product_id, acquired_quantity, remaining_quantity, normalized_unit, household_id)
        VALUES ('lot-pager-a', 'product-pager-a', 60, 8, 'piece', 'house-pager-a'),
               ('lot-pager-b', 'product-pager-b', 2, 1, 'piece', 'house-pager-b');
      INSERT INTO operation_intents(id, kind, payload_hash, state, original_event_at, household_id, client_operation_id)
        SELECT 'pager-op-' || n, 'consume', 'hash', 'committed', '2026-12-01T10:00:00Z',
               'house-pager-a', 'pager-client-' || n FROM generate_series(1, 52) n;
      INSERT INTO stock_movements(id, operation_id, kind, lot_id, quantity, normalized_unit, occurred_at, household_id)
        SELECT 'pager-m-' || lpad(n::text, 3, '0'), 'pager-op-' || n, 'consume', 'lot-pager-a', 1,
               'piece', '2026-12-01T10:00:00Z', 'house-pager-a' FROM generate_series(1, 52) n;
      INSERT INTO operation_intents(id, kind, payload_hash, state, original_event_at, household_id)
        VALUES ('pager-op-other', 'consume', 'hash', 'committed', '2026-12-01T10:00:00Z', 'house-pager-b');
      INSERT INTO stock_movements(id, operation_id, kind, lot_id, quantity, normalized_unit, occurred_at, household_id)
        VALUES ('pager-m-other', 'pager-op-other', 'consume', 'lot-pager-b', 1, 'piece', '2026-12-01T10:00:00Z', 'house-pager-b');
    `);

    const first = await historyLotMovements(db, "house-pager-a", "lot-pager-a");
    assert.equal(first.movements.length, 50);
    assert.equal(first.movements[0]?.id, "pager-m-052");
    assert.equal(first.nextBeforeMovementId, "pager-m-003");

    const second = await historyLotMovements(db, "house-pager-a", "lot-pager-a", first.nextBeforeMovementId);
    assert.deepEqual(second.movements.map((item) => item.id), ["pager-m-002", "pager-m-001"]);
    assert.equal(second.nextBeforeMovementId, undefined);

    const wrongHouse = await historyLotMovements(db, "house-pager-b", "lot-pager-a");
    assert.deepEqual(wrongHouse.movements, []);
    const otherHouseCursor = await historyLotMovements(db, "house-pager-a", "lot-pager-a", "pager-m-other");
    assert.deepEqual(otherHouseCursor.movements, []);
  } finally {
    await db.close();
  }
});
