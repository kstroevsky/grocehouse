import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { createTestDatabase } from "../../../db/testDatabase.js";
import type { AccessContext } from "../../../household/accessContext.js";
import { historyLotMovements, historyMovements, householdStatistics } from "../../../household/historyQueries.js";
import { registerStockMovementRoutes } from "../stockMovementRoutes.js";

test("stock movement evidence persists, pages in both histories, and preserves idempotent old/new requests", async () => {
  const db = await createTestDatabase();
  const app = Fastify();
  registerStockMovementRoutes(app, {
    db,
    accessFor: (request) => ({ householdId: String(request.headers["x-household"]) }) as AccessContext,
    apiError: (statusCode, message) => Object.assign(new Error(message), { statusCode }),
    jsonValue: (value) => value === null ? undefined : typeof value === "string" ? JSON.parse(value) : value,
    loadPantry: async () => [],
  });
  try {
    await db.exec(`
      INSERT INTO households(id, display_name) VALUES ('movement-evidence-a', 'Household A'), ('movement-evidence-b', 'Household B');
      INSERT INTO products(id, kind, display_name, owner_household_id)
        VALUES ('evidence-product-a', 'generic', 'Flour', 'movement-evidence-a'),
               ('evidence-product-b', 'generic', 'Flour', 'movement-evidence-b');
      INSERT INTO stock_lots(id, product_id, household_id, acquired_quantity, remaining_quantity, normalized_unit)
        VALUES ('evidence-lot-a', 'evidence-product-a', 'movement-evidence-a', 10, 10, 'g'),
               ('evidence-lot-b', 'evidence-product-b', 'movement-evidence-b', 10, 10, 'g');
    `);
    const send = (payload: Record<string, unknown>, household = "movement-evidence-a") => app.inject({
      method: "POST", url: "/lots/evidence-lot-a/action", headers: { "x-household": household }, payload,
    });
    const legacy = { operationId: "evidence-legacy-op", kind: "consume", expectedRemaining: 10, quantity: 1, unit: "g" };
    assert.equal((await send(legacy)).statusCode, 200);
    const evidence = { operationId: "evidence-new-op", kind: "consume", expectedRemaining: 9, quantity: 2, unit: "g", reason: "cooking", approximate: true };
    const first = await send(evidence);
    assert.equal(first.statusCode, 200);
    const retried = await send({ ...evidence, eventAt: "2026-12-01T10:00:00.000Z" });
    assert.equal(retried.statusCode, 200);
    assert.deepEqual(retried.json().result, first.json().result);

    for (const changed of [{ ...evidence, reason: "direct_use" }, { ...evidence, approximate: false }]) {
      assert.equal((await send(changed)).statusCode, 409);
    }
    for (const invalid of [{ ...evidence, operationId: "invalid-reason", reason: "mystery" },
      { ...evidence, operationId: "invalid-kind", kind: "discard", reason: "cooking" },
      { ...evidence, operationId: "invalid-flag", approximate: "true" }]) {
      assert.equal((await send(invalid)).statusCode, 400);
    }
    assert.equal((await send({ ...evidence, operationId: "different-household" }, "movement-evidence-b")).statusCode, 404);

    const rows = await db.query<{ metadata: unknown; remaining_quantity: number | string }>(
      `SELECT m.metadata, l.remaining_quantity FROM stock_movements m JOIN stock_lots l ON l.id=m.lot_id
         WHERE m.household_id=$1 ORDER BY m.occurred_at ASC`, ["movement-evidence-a"],
    );
    assert.equal(rows.rows.length, 2);
    assert.equal(Number(rows.rows[0]?.remaining_quantity), 7);
    const metadata = rows.rows.map((row) => typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata);
    assert.ok(metadata.some((entry) => JSON.stringify(entry) === "{}"));
    assert.ok(metadata.some((entry) => entry.reason === "cooking" && entry.approximate === true));

    for (const movements of [await historyMovements(db, "movement-evidence-a"),
      (await historyLotMovements(db, "movement-evidence-a", "evidence-lot-a")).movements]) {
      assert.equal(movements.length, 2);
      assert.ok(movements.some((movement) => movement.reason === "cooking" && movement.approximate === true));
      assert.ok(movements.some((movement) => movement.reason === undefined && movement.approximate === undefined));
    }
    assert.deepEqual(await historyMovements(db, "movement-evidence-b"), []);

    const movementId = String(first.json().result.movementId);
    const undoRequest = (household: string) => app.inject({
      method: "POST", url: `/movements/${encodeURIComponent(movementId)}/undo`,
      headers: { "x-household": household }, payload: { operationId: "evidence-undo-op" },
    });
    assert.equal((await undoRequest("movement-evidence-b")).statusCode, 404);
    assert.equal((await undoRequest("movement-evidence-a")).statusCode, 200);
    assert.equal((await undoRequest("movement-evidence-a")).statusCode, 200);
    const afterUndo = await historyMovements(db, "movement-evidence-a");
    assert.equal(afterUndo.length, 3);
    assert.equal(afterUndo.find((movement) => movement.id === movementId)?.reason, "cooking");
    const reversal = afterUndo.find((movement) => movement.reversesMovementId === movementId);
    assert.equal(reversal?.kind, "reversal");
    assert.equal(reversal?.reason, undefined);
    assert.equal(reversal?.approximate, undefined);

    const spoiled = await send({
      operationId: "evidence-spoiled", kind: "discard", expectedRemaining: 9,
      quantity: 2, unit: "g", reason: "spoilage",
    });
    assert.equal(spoiled.statusCode, 200, spoiled.body);
    assert.equal((await send({
      operationId: "evidence-legacy-discard", kind: "discard", expectedRemaining: 7,
      quantity: 1, unit: "g",
    })).statusCode, 200);
    assert.equal((await send({
      operationId: "evidence-generic-waste", kind: "discard", expectedRemaining: 6,
      quantity: 1, unit: "g", reason: "waste",
    })).statusCode, 200);
    const wasteStatistics = await householdStatistics(db, "movement-evidence-a");
    assert.deepEqual(wasteStatistics.waste, [{ unit: "g", quantity: 4, movementCount: 3 }]);
    assert.deepEqual(wasteStatistics.wasteByReason, [
      { reason: "spoilage", unit: "g", quantity: 2, movementCount: 1 },
      { reason: "unspecified", unit: "g", quantity: 1, movementCount: 1 },
      { reason: "waste", unit: "g", quantity: 1, movementCount: 1 },
    ]);
    assert.deepEqual((await householdStatistics(db, "movement-evidence-b")).wasteByReason, []);

    const spoiledId = String(spoiled.json().result.movementId);
    assert.equal((await app.inject({
      method: "POST", url: `/movements/${encodeURIComponent(spoiledId)}/undo`,
      headers: { "x-household": "movement-evidence-a" },
      payload: { operationId: "evidence-undo-spoiled" },
    })).statusCode, 200);
    const afterWasteUndo = await householdStatistics(db, "movement-evidence-a");
    assert.deepEqual(afterWasteUndo.waste, [{ unit: "g", quantity: 2, movementCount: 2 }]);
    assert.deepEqual(afterWasteUndo.wasteByReason, [
      { reason: "unspecified", unit: "g", quantity: 1, movementCount: 1 },
      { reason: "waste", unit: "g", quantity: 1, movementCount: 1 },
    ]);
  } finally {
    await app.close();
    await db.close();
  }
});
