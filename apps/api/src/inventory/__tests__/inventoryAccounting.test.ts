import assert from "node:assert/strict";
import test from "node:test";
import { createTestServer } from "../../testing/testServer.js";

const postgresDatabaseUrl = process.env.GROCERIES_INVENTORY_TEST_DATABASE_URL;

async function createHarness() {
  return createTestServer({
    databaseUrl: postgresDatabaseUrl ?? "pglite:",
    resetDatabase: postgresDatabaseUrl !== undefined,
  });
}

async function createConfirmedLots(
  app: Awaited<ReturnType<typeof createHarness>>["app"],
  intakeId: string,
) {
  const created = await app.inject({
    method: "POST",
    url: "/receipt-drafts/from-fixture",
    payload: { intakeId, fixtureId: "edeka", originalName: `${intakeId}.jpg` },
  });
  assert.equal(created.statusCode, 200, created.body);
  const draft = created.json<{ draft: { id: string; reviewRevision: number; productMatchRevision: number } }>().draft;

  const confirmed = await app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`,
    payload: {
      operationId: `confirm-${intakeId}`,
      reviewRevision: draft.reviewRevision,
      productMatchRevision: draft.productMatchRevision,
    },
  });
  assert.equal(confirmed.statusCode, 200, confirmed.body);

  const pantry = await app.inject({ method: "GET", url: "/pantry" });
  assert.equal(pantry.statusCode, 200, pantry.body);
  const lots = pantry.json<{ pantry: Array<{ lotId: string; remaining: number; unit: "piece" | "g" | "ml" }> }>().pantry;
  const availableLots = lots.filter((candidate) => candidate.remaining > 0);
  assert.ok(availableLots.length > 0, "The receipt fixture should create at least one stock lot");
  return availableLots;
}

async function assertLotLedgerReconciles(
  db: Awaited<ReturnType<typeof createHarness>>["db"],
  lotId: string,
) {
  const result = await db.query<{
    remaining_quantity: number | string;
    ledger_quantity: number | string;
  } & Record<string, unknown>>(
    `SELECT lot.remaining_quantity,
            lot.acquired_quantity
              - coalesce(sum(CASE WHEN movement.kind IN ('consume','discard') THEN movement.quantity ELSE 0 END), 0)
              + coalesce(sum(CASE WHEN movement.kind='correction' THEN (movement.metadata->>'delta')::numeric ELSE 0 END), 0)
              + coalesce(sum(CASE WHEN movement.kind='reversal' THEN coalesce((movement.metadata->>'delta')::numeric, movement.quantity) ELSE 0 END), 0) AS ledger_quantity
       FROM stock_lots lot
       LEFT JOIN stock_movements movement ON movement.lot_id=lot.id
      WHERE lot.id=$1
      GROUP BY lot.id`,
    [lotId],
  );
  assert.equal(result.rows.length, 1);
  const row = result.rows[0];
  assert.ok(row);
  assert.ok(
    Math.abs(Number(row.remaining_quantity) - Number(row.ledger_quantity)) < 1e-9,
    `Lot balance ${row.remaining_quantity} does not match ledger ${row.ledger_quantity}`,
  );
}

test("pantry includes positive stock lots without a purchase origin", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const [lot] = await createConfirmedLots(app, "inventory-non-purchase-1");
  assert.ok(lot);
  await db.query("UPDATE stock_lots SET purchase_line_id=NULL WHERE id=$1", [lot.lotId]);

  const response = await app.inject({ method: "GET", url: "/pantry" });
  assert.equal(response.statusCode, 200, response.body);
  const item = response.json<{
    pantry: Array<{
      lotId: string;
      remaining: number;
      purchaseLineId?: string;
      storeName?: string;
      purchasedAt?: string;
      paidMinor?: number;
    }>;
  }>().pantry.find((candidate) => candidate.lotId === lot.lotId);

  assert.ok(item);
  assert.equal(item.remaining, lot.remaining);
  assert.equal("purchaseLineId" in item, false);
  assert.equal("storeName" in item, false);
  assert.equal("purchasedAt" in item, false);
  assert.equal("paidMinor" in item, false);
});

test("inventory writes reject malformed requests without durable effects", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const [lot] = await createConfirmedLots(app, "inventory-malformed-write-1");
  assert.ok(lot);
  const before = await db.query<{
    remaining_quantity: number | string;
    intents: number | string;
    movements: number | string;
  } & Record<string, unknown>>(
    `SELECT lot.remaining_quantity,
            (SELECT count(*) FROM operation_intents) AS intents,
            (SELECT count(*) FROM stock_movements) AS movements
       FROM stock_lots lot
      WHERE lot.id=$1`,
    [lot.lotId],
  );

  const malformedAction = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/action`,
    payload: {},
  });
  assert.equal(malformedAction.statusCode, 400, malformedAction.body);

  const malformedCorrection = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/correct`,
    payload: {},
  });
  assert.equal(malformedCorrection.statusCode, 400, malformedCorrection.body);

  const malformedUndo = await app.inject({
    method: "POST",
    url: "/movements/missing-movement/undo",
    payload: {},
  });
  assert.equal(malformedUndo.statusCode, 400, malformedUndo.body);

  const after = await db.query<{
    remaining_quantity: number | string;
    intents: number | string;
    movements: number | string;
  } & Record<string, unknown>>(
    `SELECT lot.remaining_quantity,
            (SELECT count(*) FROM operation_intents) AS intents,
            (SELECT count(*) FROM stock_movements) AS movements
       FROM stock_lots lot
      WHERE lot.id=$1`,
    [lot.lotId],
  );
  assert.deepEqual(after.rows[0], before.rows[0]);
});

test("stock actions and reversals preserve a replayable quantity ledger", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const [lot] = await createConfirmedLots(app, "inventory-audit-1");
  assert.ok(lot);
  const quantity = lot.remaining / 4;
  const consumePayload = {
    operationId: "inventory-consume-0001",
    kind: "consume" as const,
    expectedRemaining: lot.remaining,
    quantity,
    unit: lot.unit,
  };
  const consumed = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/action`,
    payload: consumePayload,
  });
  assert.equal(consumed.statusCode, 200, consumed.body);
  const consumedResult = consumed.json<{ result: { movementId: string; remaining: number } }>().result;

  const replayedConsume = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/action`,
    payload: consumePayload,
  });
  assert.equal(replayedConsume.statusCode, 200, replayedConsume.body);
  assert.deepEqual(replayedConsume.json().result, consumedResult);

  const changedReplay = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/action`,
    payload: { ...consumePayload, quantity: quantity / 2 },
  });
  assert.equal(changedReplay.statusCode, 409, changedReplay.body);

  const staleDiscard = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/action`,
    payload: {
      operationId: "inventory-stale-discard-0001",
      kind: "discard",
      expectedRemaining: lot.remaining,
      quantity,
      unit: lot.unit,
    },
  });
  assert.equal(staleDiscard.statusCode, 409, staleDiscard.body);
  assert.match(staleDiscard.body, /changed from expected/i);

  const discardPayload = {
    operationId: "inventory-discard-0001",
    kind: "discard" as const,
    expectedRemaining: consumedResult.remaining,
    quantity,
    unit: lot.unit,
  };
  const discarded = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/action`,
    payload: discardPayload,
  });
  assert.equal(discarded.statusCode, 200, discarded.body);
  assert.equal(
    discarded.json<{ result: { remaining: number } }>().result.remaining,
    lot.remaining - (quantity * 2),
  );
  await assertLotLedgerReconciles(db, lot.lotId);

  const undoPayload = { operationId: "inventory-undo-0001" };
  const duplicateUndos = await Promise.all([
    app.inject({
      method: "POST",
      url: `/movements/${encodeURIComponent(consumedResult.movementId)}/undo`,
      payload: undoPayload,
    }),
    app.inject({
      method: "POST",
      url: `/movements/${encodeURIComponent(consumedResult.movementId)}/undo`,
      payload: undoPayload,
    }),
  ]);
  assert.deepEqual(duplicateUndos.map((response) => response.statusCode), [200, 200]);
  const undoResult = duplicateUndos[0].json<{ result: { movementId: string; reversesMovementId: string } }>().result;
  assert.deepEqual(duplicateUndos[1].json().result, undoResult);

  const afterLaterMovementUndo = await db.query<{
    remaining_quantity: number | string;
    reversal_count: number | string;
  } & Record<string, unknown>>(
    `SELECT lot.remaining_quantity,
            count(movement.id)::int AS reversal_count
       FROM stock_lots lot
       LEFT JOIN stock_movements movement
         ON movement.lot_id=lot.id
        AND movement.reverses_movement_id=$2
      WHERE lot.id=$1
      GROUP BY lot.id`,
    [lot.lotId, consumedResult.movementId],
  );
  assert.equal(Number(afterLaterMovementUndo.rows[0]?.remaining_quantity), lot.remaining - quantity);
  assert.equal(Number(afterLaterMovementUndo.rows[0]?.reversal_count), 1);

  const secondUndo = await app.inject({
    method: "POST",
    url: `/movements/${encodeURIComponent(consumedResult.movementId)}/undo`,
    payload: { operationId: "inventory-undo-0002" },
  });
  assert.equal(secondUndo.statusCode, 409, secondUndo.body);

  const discardMovement = await db.query<{ id: string } & Record<string, unknown>>(
    "SELECT id FROM stock_movements WHERE operation_id=(SELECT id FROM operation_intents WHERE client_operation_id=$1)",
    [discardPayload.operationId],
  );
  assert.equal(discardMovement.rows.length, 1);
  const discardMovementId = discardMovement.rows[0]?.id;
  assert.ok(discardMovementId);
  const competingDiscardUndos = await Promise.all([
    app.inject({
      method: "POST",
      url: `/movements/${encodeURIComponent(discardMovementId)}/undo`,
      payload: { operationId: "inventory-undo-discard-0001" },
    }),
    app.inject({
      method: "POST",
      url: `/movements/${encodeURIComponent(discardMovementId)}/undo`,
      payload: { operationId: "inventory-undo-discard-0002" },
    }),
  ]);
  assert.deepEqual(competingDiscardUndos.map((response) => response.statusCode).sort(), [200, 409]);
  const finalLot = await db.query<{
    remaining_quantity: number | string;
    consume_count: number | string;
    discard_count: number | string;
    reversal_count: number | string;
  } & Record<string, unknown>>(
    `SELECT lot.remaining_quantity,
            count(movement.id) FILTER (WHERE movement.kind='consume')::int AS consume_count,
            count(movement.id) FILTER (WHERE movement.kind='discard')::int AS discard_count,
            count(movement.id) FILTER (WHERE movement.kind='reversal')::int AS reversal_count
       FROM stock_lots lot
       LEFT JOIN stock_movements movement ON movement.lot_id=lot.id
      WHERE lot.id=$1
      GROUP BY lot.id`,
    [lot.lotId],
  );
  assert.equal(Number(finalLot.rows[0]?.remaining_quantity), lot.remaining);
  assert.equal(Number(finalLot.rows[0]?.consume_count), 1);
  assert.equal(Number(finalLot.rows[0]?.discard_count), 1);
  assert.equal(Number(finalLot.rows[0]?.reversal_count), 2);
  await assertLotLedgerReconciles(db, lot.lotId);
});

test("concurrent retries are idempotent and concurrent consumption cannot overdraw a lot", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const lots = await createConfirmedLots(app, "inventory-audit-2");
  assert.ok(lots.length >= 2, "The receipt fixture should create multiple stock lots");
  const [lot, otherLot] = lots;
  assert.ok(lot && otherLot);

  const reusedOperationId = "inventory-reused-operation-0001";
  const conflictingRequests = await Promise.all([
    app.inject({
      method: "POST",
      url: `/lots/${encodeURIComponent(lot.lotId)}/action`,
      payload: {
        operationId: reusedOperationId,
        kind: "consume",
        quantity: lot.remaining / 10,
        unit: lot.unit,
      },
    }),
    app.inject({
      method: "POST",
      url: `/lots/${encodeURIComponent(otherLot.lotId)}/action`,
      payload: {
        operationId: reusedOperationId,
        kind: "consume",
        quantity: otherLot.remaining / 10,
        unit: otherLot.unit,
      },
    }),
  ]);
  assert.deepEqual(conflictingRequests.map((response) => response.statusCode).sort(), [200, 409]);

  const duplicatePayload = {
    operationId: "inventory-concurrent-retry-0001",
    kind: "consume" as const,
    quantity: lot.remaining / 10,
    unit: lot.unit,
  };
  const duplicateRequests = await Promise.all([
    app.inject({ method: "POST", url: `/lots/${encodeURIComponent(lot.lotId)}/action`, payload: duplicatePayload }),
    app.inject({ method: "POST", url: `/lots/${encodeURIComponent(lot.lotId)}/action`, payload: duplicatePayload }),
  ]);
  assert.deepEqual(duplicateRequests.map((response) => response.statusCode), [200, 200]);
  const duplicateResults = duplicateRequests.map((response) => response.json<{ result: { movementId: string } }>().result);
  assert.ok(duplicateResults[0]);
  assert.ok(duplicateResults[1]);
  assert.equal(duplicateResults[0].movementId, duplicateResults[1].movementId);

  const remaining = await db.query<{ remaining_quantity: number | string } & Record<string, unknown>>(
    "SELECT remaining_quantity FROM stock_lots WHERE id=$1",
    [lot.lotId],
  );
  const remainingRow = remaining.rows[0];
  assert.ok(remainingRow);
  const available = Number(remainingRow.remaining_quantity);
  const competingPayload = (operationId: string) => ({
    operationId,
    kind: "consume" as const,
    expectedRemaining: available,
    quantity: available * 0.25,
    unit: lot.unit,
  });
  const competingRequests = await Promise.all([
    app.inject({ method: "POST", url: `/lots/${encodeURIComponent(lot.lotId)}/action`, payload: competingPayload("inventory-race-0001") }),
    app.inject({ method: "POST", url: `/lots/${encodeURIComponent(lot.lotId)}/action`, payload: competingPayload("inventory-race-0002") }),
  ]);
  assert.deepEqual(competingRequests.map((response) => response.statusCode).sort(), [200, 409]);
  await assertLotLedgerReconciles(db, lot.lotId);

  const finalLot = await db.query<{ remaining_quantity: number | string } & Record<string, unknown>>(
    "SELECT remaining_quantity FROM stock_lots WHERE id=$1",
    [lot.lotId],
  );
  const finalLotRow = finalLot.rows[0];
  assert.ok(finalLotRow);
  assert.ok(Number(finalLotRow.remaining_quantity) >= 0);
});

test("reviewed stock corrections are stale-safe, replayable, ledger-backed, and undoable", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const [lot] = await createConfirmedLots(app, "inventory-correction-1");
  assert.ok(lot);
  const increasedRemaining = lot.remaining + 2;
  const increasePayload = {
    operationId: "inventory-correction-increase-0001",
    expectedRemaining: lot.remaining,
    correctedRemaining: increasedRemaining,
    unit: lot.unit,
  };
  const increased = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/correct`,
    payload: increasePayload,
  });
  assert.equal(increased.statusCode, 200, increased.body);
  const increaseResult = increased.json<{ result: { movementId: string; remaining: number } }>().result;
  assert.equal(increaseResult.remaining, increasedRemaining);

  const replayed = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/correct`,
    payload: increasePayload,
  });
  assert.equal(replayed.statusCode, 200, replayed.body);
  assert.deepEqual(replayed.json().result, increaseResult);

  const changedReplay = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/correct`,
    payload: { ...increasePayload, correctedRemaining: increasedRemaining + 1 },
  });
  assert.equal(changedReplay.statusCode, 409, changedReplay.body);

  const stale = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/correct`,
    payload: {
      operationId: "inventory-correction-stale-0001",
      expectedRemaining: lot.remaining,
      correctedRemaining: 1,
      unit: lot.unit,
    },
  });
  assert.equal(stale.statusCode, 409, stale.body);

  const decreasedRemaining = increasedRemaining / 2;
  const decreased = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/correct`,
    payload: {
      operationId: "inventory-correction-decrease-0001",
      expectedRemaining: increasedRemaining,
      correctedRemaining: decreasedRemaining,
      unit: lot.unit,
    },
  });
  assert.equal(decreased.statusCode, 200, decreased.body);
  const decreaseResult = decreased.json<{ result: { movementId: string; remaining: number } }>().result;
  assert.equal(decreaseResult.remaining, decreasedRemaining);
  await assertLotLedgerReconciles(db, lot.lotId);

  const undoDecrease = await app.inject({
    method: "POST",
    url: `/movements/${encodeURIComponent(decreaseResult.movementId)}/undo`,
    payload: { operationId: "inventory-correction-undo-decrease-0001" },
  });
  assert.equal(undoDecrease.statusCode, 200, undoDecrease.body);
  const restoredAfterDecrease = undoDecrease.json<{ pantry: Array<{ lotId: string; remaining: number }> }>().pantry
    .find((item) => item.lotId === lot.lotId);
  assert.equal(restoredAfterDecrease?.remaining, increasedRemaining);

  const undoIncrease = await app.inject({
    method: "POST",
    url: `/movements/${encodeURIComponent(increaseResult.movementId)}/undo`,
    payload: { operationId: "inventory-correction-undo-increase-0001" },
  });
  assert.equal(undoIncrease.statusCode, 200, undoIncrease.body);
  const restoredAfterIncrease = undoIncrease.json<{ pantry: Array<{ lotId: string; remaining: number }> }>().pantry
    .find((item) => item.lotId === lot.lotId);
  assert.equal(restoredAfterIncrease?.remaining, lot.remaining);
  await assertLotLedgerReconciles(db, lot.lotId);
});
