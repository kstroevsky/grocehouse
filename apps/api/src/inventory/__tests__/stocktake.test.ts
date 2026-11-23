import assert from "node:assert/strict";
import test from "node:test";
import { createTestServer } from "../../testing/testServer.js";

const postgresDatabaseUrl = process.env.GROCERIES_STOCKTAKE_TEST_DATABASE_URL;

async function createHarness() {
  return createTestServer({
    databaseUrl: postgresDatabaseUrl ?? "pglite:",
    resetDatabase: postgresDatabaseUrl !== undefined,
  });
}

interface StocktakeItem {
  id: string;
  lotId: string;
  expectedRemaining: number;
  unit: "piece" | "g" | "ml";
  location?: string;
  state: "unseen" | "counted" | "skipped";
  countedRemaining?: number;
}

interface Stocktake {
  id: string;
  locationScope?: string;
  state: "open" | "applied" | "cancelled";
  items: StocktakeItem[];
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
  return pantry.json<{
    pantry: Array<{ lotId: string; remaining: number; unit: "piece" | "g" | "ml" }>;
  }>().pantry;
}

async function createStocktake(
  app: Awaited<ReturnType<typeof createHarness>>["app"],
  sessionId: string,
  locationScope?: string,
) {
  const response = await app.inject({
    method: "POST",
    url: "/stocktakes",
    payload: { sessionId, locationScope },
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<{ stocktake: Stocktake }>().stocktake;
}

test("stocktake creation rejects malformed requests without writing stocktake state", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const response = await app.inject({ method: "POST", url: "/stocktakes", payload: {} });
  assert.equal(response.statusCode, 400, response.body);

  for (const table of ["stocktake_sessions", "stocktake_items"]) {
    const count = await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`);
    assert.equal(count.rows[0]?.count, 0, `${table} should stay empty after malformed create`);
  }
});

test("stocktake creation snapshots positive lots, scopes by location, and retries by stable session id", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const lots = await createConfirmedLots(app, "stocktake-create-1");
  assert.ok(lots.length >= 2);
  await db.query("UPDATE stock_lots SET location='fridge' WHERE id=$1", [lots[0]!.lotId]);
  await db.query("UPDATE stock_lots SET location='pantry' WHERE id=$1", [lots[1]!.lotId]);

  const created = await createStocktake(app, "stocktake-session-create-0001", "fridge");
  assert.equal(created.state, "open");
  assert.equal(created.locationScope, "fridge");
  assert.deepEqual(created.items.map((item) => item.lotId), [lots[0]!.lotId]);
  assert.equal(created.items[0]?.state, "unseen");
  assert.equal(created.items[0]?.expectedRemaining, lots[0]!.remaining);

  const replayed = await createStocktake(app, "stocktake-session-create-0001", "fridge");
  assert.deepEqual(replayed, created);

  const converged = await createStocktake(app, "stocktake-session-create-0002", "fridge");
  assert.deepEqual(converged, created);

  const openCount = await db.query<{ count: number | string } & Record<string, unknown>>(
    `SELECT count(*)::int AS count
       FROM stocktake_sessions
      WHERE state='open'`,
  );
  assert.equal(Number(openCount.rows[0]?.count), 1);

  const conflictingReplay = await app.inject({
    method: "POST",
    url: "/stocktakes",
    payload: { sessionId: "stocktake-session-create-0001", locationScope: "pantry" },
  });
  assert.equal(conflictingReplay.statusCode, 409, conflictingReplay.body);

  const conflictingOpen = await app.inject({
    method: "POST",
    url: "/stocktakes",
    payload: { sessionId: "stocktake-session-create-0003", locationScope: "pantry" },
  });
  assert.equal(conflictingOpen.statusCode, 409, conflictingOpen.body);

  const remaining = await db.query<{ remaining_quantity: number | string } & Record<string, unknown>>(
    "SELECT remaining_quantity FROM stock_lots WHERE id=$1",
    [lots[0]!.lotId],
  );
  assert.equal(Number(remaining.rows[0]?.remaining_quantity), lots[0]!.remaining);
});

test("concurrent PostgreSQL stocktake creation converges on one household session", { skip: !postgresDatabaseUrl }, async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  await createConfirmedLots(app, "stocktake-create-concurrent-1");
  const responses = await Promise.all([
    app.inject({
      method: "POST",
      url: "/stocktakes",
      payload: { sessionId: "stocktake-session-create-concurrent-0001" },
    }),
    app.inject({
      method: "POST",
      url: "/stocktakes",
      payload: { sessionId: "stocktake-session-create-concurrent-0002" },
    }),
  ]);
  assert.deepEqual(responses.map((response) => response.statusCode), [200, 200]);
  const sessionIds = responses.map((response) => response.json<{ stocktake: Stocktake }>().stocktake.id);
  assert.equal(sessionIds[0], sessionIds[1]);

  const openCount = await db.query<{ count: number | string } & Record<string, unknown>>(
    `SELECT count(*)::int AS count
       FROM stocktake_sessions
      WHERE state='open'`,
  );
  assert.equal(Number(openCount.rows[0]?.count), 1);
});

test("stocktake item edits replay by operation id and reject stale same-item writes", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  await createConfirmedLots(app, "stocktake-item-replay-1");
  const stocktake = await createStocktake(app, "stocktake-session-item-replay-0001");
  const item = stocktake.items[0];
  assert.ok(item);
  const countedRemaining = item.expectedRemaining + 1;
  const firstPayload = {
    action: "count" as const,
    countedRemaining,
    expectedState: "unseen" as const,
    operationId: "stocktake-item-replay-0001",
    eventAt: "2026-11-20T12:34:56.000Z",
  };

  const first = await app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/items/${encodeURIComponent(item.id)}`,
    payload: firstPayload,
  });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json<{ stocktake: Stocktake }>().stocktake.items[0]?.state, "counted");

  const replay = await app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/items/${encodeURIComponent(item.id)}`,
    payload: firstPayload,
  });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal(replay.json<{ stocktake: Stocktake }>().stocktake.items[0]?.countedRemaining, countedRemaining);

  const changedReplay = await app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/items/${encodeURIComponent(item.id)}`,
    payload: { ...firstPayload, countedRemaining: countedRemaining + 1 },
  });
  assert.equal(changedReplay.statusCode, 409, changedReplay.body);
  assert.match(changedReplay.body, /different payload/);

  const stale = await app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/items/${encodeURIComponent(item.id)}`,
    payload: {
      action: "skip",
      expectedState: "unseen",
      operationId: "stocktake-item-stale-write-0001",
    },
  });
  assert.equal(stale.statusCode, 409, stale.body);
  assert.match(stale.body, /changed from expected unseen to counted/);

  const guarded = await app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/items/${encodeURIComponent(item.id)}`,
    payload: {
      action: "skip",
      expectedState: "counted",
      expectedCountedRemaining: countedRemaining,
      operationId: "stocktake-item-guarded-write-0001",
    },
  });
  assert.equal(guarded.statusCode, 200, guarded.body);
  assert.equal(guarded.json<{ stocktake: Stocktake }>().stocktake.items[0]?.state, "skipped");

  const intents = await db.query<{ count: number | string } & Record<string, unknown>>(
    `SELECT count(*)::int AS count
       FROM operation_intents
      WHERE client_operation_id IN ('stocktake-item-replay-0001', 'stocktake-item-guarded-write-0001')
        AND kind='stocktake_item_update'`,
  );
  assert.equal(Number(intents.rows[0]?.count), 2);
});

test("count and skip remain read-only until an idempotent Apply writes correction movements", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const lots = await createConfirmedLots(app, "stocktake-apply-1");
  assert.ok(lots.length >= 2);
  const stocktake = await createStocktake(app, "stocktake-session-apply-0001");
  const counted = stocktake.items.find((item) => item.lotId === lots[0]!.lotId);
  const skipped = stocktake.items.find((item) => item.lotId === lots[1]!.lotId);
  assert.ok(counted);
  assert.ok(skipped);
  const correctedRemaining = counted.expectedRemaining + 2;

  const countedResponse = await app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/items/${encodeURIComponent(counted.id)}`,
    payload: {
      action: "count",
      countedRemaining: correctedRemaining,
      expectedState: counted.state,
      operationId: "stocktake-item-count-0001",
    },
  });
  assert.equal(countedResponse.statusCode, 200, countedResponse.body);
  const skippedResponse = await app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/items/${encodeURIComponent(skipped.id)}`,
    payload: {
      action: "skip",
      expectedState: skipped.state,
      operationId: "stocktake-item-skip-0001",
    },
  });
  assert.equal(skippedResponse.statusCode, 200, skippedResponse.body);

  const beforeApply = await db.query<{ remaining_quantity: number | string } & Record<string, unknown>>(
    "SELECT remaining_quantity FROM stock_lots WHERE id=$1",
    [counted.lotId],
  );
  assert.equal(Number(beforeApply.rows[0]?.remaining_quantity), counted.expectedRemaining);

  const applyPayload = { operationId: "stocktake-apply-operation-0001" };
  const applied = await app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/apply`,
    payload: applyPayload,
  });
  assert.equal(applied.statusCode, 200, applied.body);
  const appliedBody = applied.json<{
    result: { corrections: Array<{ movementId: string; lotId: string; remaining: number }> };
    stocktake: Stocktake;
  }>();
  assert.equal(appliedBody.stocktake.state, "applied");
  assert.equal(appliedBody.result.corrections.length, 1);
  assert.equal(appliedBody.result.corrections[0]?.lotId, counted.lotId);
  assert.equal(appliedBody.result.corrections[0]?.remaining, correctedRemaining);
  assert.equal(appliedBody.stocktake.items.find((item) => item.id === skipped.id)?.state, "skipped");

  const replayed = await app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/apply`,
    payload: applyPayload,
  });
  assert.equal(replayed.statusCode, 200, replayed.body);
  assert.deepEqual(replayed.json().result, appliedBody.result);

  const secondApply = await app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/apply`,
    payload: { operationId: "stocktake-apply-operation-0002" },
  });
  assert.equal(secondApply.statusCode, 409, secondApply.body);

  const movement = await db.query<{
    kind: string;
    metadata: Record<string, unknown> | string;
  } & Record<string, unknown>>(
    "SELECT kind, metadata FROM stock_movements WHERE id=$1",
    [appliedBody.result.corrections[0]!.movementId],
  );
  assert.equal(movement.rows[0]?.kind, "correction");
  const metadata = typeof movement.rows[0]?.metadata === "string"
    ? JSON.parse(movement.rows[0].metadata) as Record<string, unknown>
    : movement.rows[0]?.metadata;
  assert.equal(metadata?.stocktakeSessionId, stocktake.id);
  assert.equal(metadata?.stocktakeItemId, counted.id);
});

test("Apply is atomic and leaves an open session when a counted lot changed after the snapshot", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const lots = await createConfirmedLots(app, "stocktake-stale-1");
  const stocktake = await createStocktake(app, "stocktake-session-stale-0001");
  const item = stocktake.items.find((candidate) => candidate.lotId === lots[0]!.lotId);
  assert.ok(item);

  const reviewed = await app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/items/${encodeURIComponent(item.id)}`,
    payload: {
      action: "count",
      countedRemaining: item.expectedRemaining + 1,
      expectedState: item.state,
      operationId: "stocktake-item-stale-0001",
    },
  });
  assert.equal(reviewed.statusCode, 200, reviewed.body);

  const changedRemaining = item.expectedRemaining + 0.5;
  const changed = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(item.lotId)}/correct`,
    payload: {
      operationId: "stocktake-stale-external-change-0001",
      expectedRemaining: item.expectedRemaining,
      correctedRemaining: changedRemaining,
      unit: item.unit,
    },
  });
  assert.equal(changed.statusCode, 200, changed.body);

  const applied = await app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/apply`,
    payload: { operationId: "stocktake-stale-apply-0001" },
  });
  assert.equal(applied.statusCode, 409, applied.body);
  assert.match(applied.body, /snapshot is stale/i);

  const session = await app.inject({
    method: "GET",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}`,
  });
  assert.equal(session.statusCode, 200, session.body);
  assert.equal(session.json<{ stocktake: Stocktake }>().stocktake.state, "open");

  const current = await db.query<{ remaining_quantity: number | string } & Record<string, unknown>>(
    "SELECT remaining_quantity FROM stock_lots WHERE id=$1",
    [item.lotId],
  );
  assert.equal(Number(current.rows[0]?.remaining_quantity), changedRemaining);
  const failedOperation = await db.query<{ count: number | string } & Record<string, unknown>>(
    "SELECT count(*)::int AS count FROM operation_intents WHERE client_operation_id=$1",
    ["stocktake-stale-apply-0001"],
  );
  assert.equal(Number(failedOperation.rows[0]?.count), 0);
});

test("stocktake sessions and items remain household scoped", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  await createConfirmedLots(app, "stocktake-household-1");
  const legacy = await createStocktake(app, "stocktake-session-household-0001");
  assert.ok(legacy.items.length > 0);

  await db.query("INSERT INTO households(id, display_name) VALUES($1,$2)", ["household:stocktake-other", "Other household"]);
  await db.query("INSERT INTO members(id, display_name) VALUES($1,$2)", ["member:stocktake-other", "Other member"]);
  await db.query(
    "INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2)",
    ["household:stocktake-other", "member:stocktake-other"],
  );
  const otherHeaders = {
    "x-groceries-household-id": "household:stocktake-other",
    "x-groceries-member-id": "member:stocktake-other",
  };

  const hidden = await app.inject({
    method: "GET",
    url: `/stocktakes/${encodeURIComponent(legacy.id)}`,
    headers: otherHeaders,
  });
  assert.equal(hidden.statusCode, 404, hidden.body);

  const separate = await app.inject({
    method: "POST",
    url: "/stocktakes",
    headers: otherHeaders,
    payload: { sessionId: legacy.id },
  });
  assert.equal(separate.statusCode, 200, separate.body);
  const separateStocktake = separate.json<{ stocktake: Stocktake }>().stocktake;
  assert.equal(separateStocktake.id, legacy.id);
  assert.deepEqual(separateStocktake.items, []);

  const legacyAgain = await app.inject({ method: "GET", url: `/stocktakes/${encodeURIComponent(legacy.id)}` });
  assert.equal(legacyAgain.statusCode, 200, legacyAgain.body);
  assert.equal(legacyAgain.json<{ stocktake: Stocktake }>().stocktake.items.length, legacy.items.length);
});

test("the latest open stocktake is resumable and cancellation is durable", async (context) => {
  const { app } = await createHarness();
  context.after(() => app.close());

  await createConfirmedLots(app, "stocktake-resume-1");
  const stocktake = await createStocktake(app, "stocktake-session-resume-0001");

  const open = await app.inject({ method: "GET", url: "/stocktakes/open" });
  assert.equal(open.statusCode, 200, open.body);
  assert.equal(open.json<{ stocktake: Stocktake | null }>().stocktake?.id, stocktake.id);

  const cancelled = await app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/cancel`,
  });
  assert.equal(cancelled.statusCode, 200, cancelled.body);
  assert.equal(cancelled.json<{ stocktake: Stocktake }>().stocktake.state, "cancelled");

  const replayed = await app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/cancel`,
  });
  assert.equal(replayed.statusCode, 200, replayed.body);
  assert.equal(replayed.json<{ stocktake: Stocktake }>().stocktake.state, "cancelled");

  const noOpen = await app.inject({ method: "GET", url: "/stocktakes/open" });
  assert.equal(noOpen.statusCode, 200, noOpen.body);
  assert.equal(noOpen.json<{ stocktake: Stocktake | null }>().stocktake, null);

  const applyCancelled = await app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/apply`,
    payload: { operationId: "stocktake-cancelled-apply-0001" },
  });
  assert.equal(applyCancelled.statusCode, 409, applyCancelled.body);
});

test("concurrent PostgreSQL Apply retries converge and competing operations serialize", { skip: !postgresDatabaseUrl }, async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  await createConfirmedLots(app, "stocktake-concurrency-1");
  const first = await createStocktake(app, "stocktake-session-concurrency-0001");
  const firstItem = first.items[0];
  assert.ok(firstItem);
  const reviewedFirst = await app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(first.id)}/items/${encodeURIComponent(firstItem.id)}`,
    payload: {
      action: "count",
      countedRemaining: firstItem.expectedRemaining + 1,
      expectedState: firstItem.state,
      operationId: "stocktake-item-concurrency-0001",
    },
  });
  assert.equal(reviewedFirst.statusCode, 200, reviewedFirst.body);

  const duplicatePayload = { operationId: "stocktake-concurrent-apply-0001" };
  const duplicateApplies = await Promise.all([
    app.inject({ method: "POST", url: `/stocktakes/${encodeURIComponent(first.id)}/apply`, payload: duplicatePayload }),
    app.inject({ method: "POST", url: `/stocktakes/${encodeURIComponent(first.id)}/apply`, payload: duplicatePayload }),
  ]);
  assert.deepEqual(duplicateApplies.map((response) => response.statusCode), [200, 200]);
  assert.deepEqual(duplicateApplies[0]!.json().result, duplicateApplies[1]!.json().result);
  const duplicateMovementCount = await db.query<{ count: number | string } & Record<string, unknown>>(
    `SELECT count(*)::int AS count
       FROM stock_movements
      WHERE metadata->>'stocktakeSessionId'=$1`,
    [first.id],
  );
  assert.equal(Number(duplicateMovementCount.rows[0]?.count), 1);

  const second = await createStocktake(app, "stocktake-session-concurrency-0002");
  const secondItem = second.items[0];
  assert.ok(secondItem);
  const reviewedSecond = await app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(second.id)}/items/${encodeURIComponent(secondItem.id)}`,
    payload: {
      action: "count",
      countedRemaining: secondItem.expectedRemaining + 1,
      expectedState: secondItem.state,
      operationId: "stocktake-item-concurrency-0002",
    },
  });
  assert.equal(reviewedSecond.statusCode, 200, reviewedSecond.body);

  const competing = await Promise.all([
    app.inject({
      method: "POST",
      url: `/stocktakes/${encodeURIComponent(second.id)}/apply`,
      payload: { operationId: "stocktake-competing-apply-0001" },
    }),
    app.inject({
      method: "POST",
      url: `/stocktakes/${encodeURIComponent(second.id)}/apply`,
      payload: { operationId: "stocktake-competing-apply-0002" },
    }),
  ]);
  assert.deepEqual(competing.map((response) => response.statusCode).sort(), [200, 409]);
  const competingMovementCount = await db.query<{ count: number | string } & Record<string, unknown>>(
    `SELECT count(*)::int AS count
       FROM stock_movements
      WHERE metadata->>'stocktakeSessionId'=$1`,
    [second.id],
  );
  assert.equal(Number(competingMovementCount.rows[0]?.count), 1);
});
