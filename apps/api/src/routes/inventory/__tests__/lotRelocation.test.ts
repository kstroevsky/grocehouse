import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { createTestDatabase } from "../../../db/testDatabase.js";
import { loadPantry } from "../../../household/pantryRead.js";
import { historyLotMovements, historyMovements } from "../../../household/historyQueries.js";
import type { AccessContext } from "../../../household/accessContext.js";
import { registerStockMovementRoutes } from "../stockMovementRoutes.js";

test("whole-lot relocation preserves quantity, provenance, history, isolation, and idempotent retries", async () => {
  const db = await createTestDatabase();
  const app = Fastify();
  registerStockMovementRoutes(app, {
    db,
    accessFor: (request) => ({ householdId: String(request.headers["x-household"]) }) as AccessContext,
    apiError: (statusCode, message) => Object.assign(new Error(message), { statusCode }),
    jsonValue: (value) => value === null ? undefined : typeof value === "string" ? JSON.parse(value) : value,
    loadPantry,
  });
  try {
    await db.exec(`
      INSERT INTO households(id, display_name) VALUES ('relocation-a', 'Household A'), ('relocation-b', 'Household B');
      INSERT INTO products(id, kind, display_name, owner_household_id)
        VALUES ('relocation-product-a', 'generic', 'Flour', 'relocation-a'),
               ('relocation-product-b', 'generic', 'Flour', 'relocation-b');
      INSERT INTO stock_lots(id, product_id, household_id, acquired_quantity, remaining_quantity, normalized_unit, location)
        VALUES ('relocation-lot-a', 'relocation-product-a', 'relocation-a', 10, 7, 'g', NULL),
               ('relocation-lot-b', 'relocation-product-b', 'relocation-b', 9, 9, 'g', 'freezer'),
               ('relocation-empty', 'relocation-product-a', 'relocation-a', 2, 0, 'g', NULL);
    `);
    const send = (lotId: string, payload: Record<string, unknown>, household = "relocation-a") => app.inject({
      method: "POST", url: `/lots/${lotId}/relocate`, headers: { "x-household": household }, payload,
    });
    const original = {
      operationId: "relocate-original-01", expectedRemaining: 7,
      expectedLocation: null, location: "fridge",
    };
    assert.equal((await send("relocation-lot-a", original, "relocation-b")).statusCode, 404);
    const first = await send("relocation-lot-a", original);
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().result.previousLocation, null);
    assert.equal(first.json().result.location, "fridge");
    assert.equal(first.json().result.remaining, 7);
    assert.equal(first.json().pantry.find((item: { lotId: string }) => item.lotId === "relocation-lot-a")?.location, "fridge");

    const retry = await send("relocation-lot-a", { ...original, eventAt: "2026-12-01T10:00:00.000Z" });
    assert.equal(retry.statusCode, 200);
    assert.deepEqual(retry.json().result, first.json().result);
    assert.equal((await send("relocation-lot-a", { ...original, location: "freezer" })).statusCode, 409);
    assert.equal((await send("relocation-lot-a", { ...original, operationId: "relocate-stale-01" })).statusCode, 409);
    assert.equal((await send("relocation-lot-a", { ...original, operationId: "relocate-stale-02", expectedRemaining: 8, expectedLocation: "fridge" })).statusCode, 409);
    assert.equal((await send("relocation-lot-a", { ...original, operationId: "relocate-noop-01", expectedLocation: "fridge" })).statusCode, 400);
    assert.equal((await send("relocation-empty", { ...original, operationId: "relocate-empty-01", expectedRemaining: 0 })).statusCode, 400);
    for (const [id, location] of [
      ["relocate-blank-01", " "], ["relocate-ctrl-01", "line\nbreak"],
      ["relocate-type-01", 123],
    ] as const) {
      assert.equal((await send("relocation-lot-a", { ...original, operationId: id, expectedLocation: "fridge", location })).statusCode, 400);
    }

    const second = await send("relocation-lot-a", {
      operationId: "relocate-second-01", expectedRemaining: 7, expectedLocation: "fridge", location: "freezer",
    });
    assert.equal(second.statusCode, 200, second.body);
    const clear = await send("relocation-lot-a", {
      operationId: "relocate-clear-01", expectedRemaining: 7, expectedLocation: "freezer", location: null,
    });
    assert.equal(clear.statusCode, 200, clear.body);

    const row = await db.query<{ acquired_quantity: number | string; remaining_quantity: number | string; location: string | null }>(
      "SELECT acquired_quantity, remaining_quantity, location FROM stock_lots WHERE id='relocation-lot-a'", [],
    );
    assert.equal(Number(row.rows[0]?.acquired_quantity), 10);
    assert.equal(Number(row.rows[0]?.remaining_quantity), 7);
    assert.equal(row.rows[0]?.location, null);
    for (const movements of [await historyMovements(db, "relocation-a"),
      (await historyLotMovements(db, "relocation-a", "relocation-lot-a")).movements]) {
      assert.equal(movements.length, 3);
      assert.ok(movements.some((movement) => movement.kind === "transfer" && movement.fromLocation === null && movement.toLocation === "fridge"));
      assert.ok(movements.some((movement) => movement.fromLocation === "fridge" && movement.toLocation === "freezer"));
      assert.ok(movements.some((movement) => movement.fromLocation === "freezer" && movement.toLocation === null));
    }
    assert.deepEqual(await historyMovements(db, "relocation-b"), []);
    const undo = await app.inject({
      method: "POST", url: `/movements/${first.json().result.movementId}/undo`,
      headers: { "x-household": "relocation-a" }, payload: { operationId: "relocate-undo-01" },
    });
    assert.equal(undo.statusCode, 409, "Relocation must be reversed by a guarded relocation");
  } finally {
    await app.close();
    await db.close();
  }
});
