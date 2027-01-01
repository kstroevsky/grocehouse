import { decodeHouseholdBackup, exportHouseholdBackup } from "../../household/householdBackup.js";
import { importHouseholdBackup } from "../../household/householdBackupImport.js";
import assert from "node:assert/strict";
import test from "node:test";
import type { Database } from "../../db/client.js";
import { historyLotMovements, historyMovements } from "../../household/historyQueries.js";
import { createTestServer } from "../../testing/testServer.js";

const householdId = "household:recipe-cooking";
const memberId = "member:recipe-cooking";
const postgresDatabaseUrl = process.env.GROCERIES_RECIPE_COOKING_TEST_DATABASE_URL;

async function waitForBlockedQueries(
  db: Database,
  queryFragment: string,
  expectedCount = 1,
): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const result = await db.query<{ count: number | string } & Record<string, unknown>>(
      `SELECT count(*)::int AS count
         FROM pg_stat_activity
        WHERE datname=current_database()
          AND pid <> pg_backend_pid()
          AND state='active'
          AND wait_event_type='Lock'
          AND query LIKE $1`,
      [`%${queryFragment}%`],
    );
    if (Number(result.rows[0]?.count) >= expectedCount) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Expected ${expectedCount} blocked PostgreSQL query matching ${queryFragment}`);
}

function headers(requestHouseholdId = householdId, requestMemberId = memberId) {
  return {
    "x-groceries-household-id": requestHouseholdId,
    "x-groceries-member-id": requestMemberId,
  };
}

async function seed(db: Database) {
  await db.query(
    "INSERT INTO households(id, display_name) VALUES($1,'Recipe cooking')",
    [householdId],
  );
  await db.query(
    "INSERT INTO members(id, display_name) VALUES($1,'Recipe cooking member')",
    [memberId],
  );
  await db.query(
    "INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2)",
    [householdId, memberId],
  );
  await db.query(
    `INSERT INTO products(id, kind, display_name, owner_household_id)
     VALUES
       ('product:cook-flour','generic','Flour',NULL),
       ('product:cook-milk','generic','Milk',NULL),
       ('product:cook-oat','generic','Oat milk',NULL)`,
  );
}

async function addLot(
  db: Database,
  args: {
    id: string;
    productId: string;
    remaining: number;
    unit: "piece" | "g" | "ml";
    householdId?: string;
  },
) {
  await db.query(
    `INSERT INTO stock_lots(
       id, household_id, product_id, purchase_line_id, acquired_quantity, remaining_quantity, normalized_unit
     ) VALUES($1,$2,$3,NULL,$4,$4,$5)`,
    [args.id, args.householdId ?? householdId, args.productId, args.remaining, args.unit],
  );
}

async function saveRecipe(
  app: Awaited<ReturnType<typeof createTestServer>>["app"],
  recipeId = "recipe:cook-main",
) {
  const response = await app.inject({
    method: "PUT",
    url: `/recipes/${encodeURIComponent(recipeId)}/versions/1`,
    headers: headers(),
    payload: {
      name: "Pancakes",
      servings: 2,
      ingredients: [
        {
          id: "flour",
          kind: "product",
          productId: "product:cook-flour",
          quantity: { value: 500, unit: "g" },
        },
        {
          id: "milk",
          kind: "product",
          productId: "product:cook-milk",
          quantity: { value: 300, unit: "ml" },
          substitutions: [{
            id: "oat",
            productId: "product:cook-oat",
            quantity: { value: 300, unit: "ml" },
            status: "estimated",
            provenance: { kind: "recipe_author", note: "Taste substitute" },
          }],
        },
      ],
    },
  });
  assert.equal(response.statusCode, 200, response.body);
}

async function consumeLot(
  app: Awaited<ReturnType<typeof createTestServer>>["app"],
  args: {
    lotId: string;
    operationId: string;
    expectedRemaining: number;
    quantity: number;
    unit: "piece" | "g" | "ml";
    eventAt?: string;
    householdId?: string;
    memberId?: string;
  },
): Promise<string> {
  const response = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(args.lotId)}/action`,
    headers: headers(args.householdId, args.memberId),
    payload: {
      operationId: args.operationId,
      kind: "consume",
      expectedRemaining: args.expectedRemaining,
      quantity: args.quantity,
      unit: args.unit,
      ...(args.eventAt ? { eventAt: args.eventAt } : {}),
    },
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json().result.movementId as string;
}

test("cooking atomically deducts exact lots, creates prepared stock, preserves conversion provenance, and replays safely", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  await saveRecipe(app);
  await addLot(db, { id: "lot:cook-flour", productId: "product:cook-flour", remaining: 1000, unit: "g" });
  await addLot(db, { id: "lot:cook-milk", productId: "product:cook-milk", remaining: 1000, unit: "ml" });

  const preferences = await app.inject({
    method: "PUT",
    url: `/products/${encodeURIComponent("product:cook-flour")}/unit-preferences`,
    headers: headers(),
    payload: { preferredUseUnit: "kg", preferredShoppingUnit: "kg" },
  });
  assert.equal(preferences.statusCode, 200, preferences.body);

  const payload = {
    operationId: "recipe-cook-operation-0001",
    servings: 1,
    inputs: [
      {
        ingredientPath: ["flour"],
        lotId: "lot:cook-flour",
        expectedRemaining: 1000,
        quantity: 250,
        unit: "g",
      },
      {
        ingredientPath: ["milk"],
        lotId: "lot:cook-milk",
        expectedRemaining: 1000,
        quantity: 150,
        unit: "ml",
      },
    ],
    output: {
      displayName: "Prepared pancakes",
      quantity: 1,
      unit: "piece",
      location: "fridge",
    },
  };

  const cooked = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent("recipe:cook-main")}/versions/1/cook`,
    headers: headers(),
    payload,
  });
  assert.equal(cooked.statusCode, 200, cooked.body);
  const first = cooked.json().result;
  assert.equal(first.status, "exact");
  assert.equal(first.inputMovements.length, 2);
  assert.equal(first.inputMovements[0].conversion.path[0].edgeId, "metric:g:kg");

  const lots = await db.query<{
    id: string;
    product_id: string;
    purchase_line_id: string | null;
    remaining_quantity: number | string;
    normalized_unit: string;
    location: string | null;
  } & Record<string, unknown>>(
    `SELECT id, product_id, purchase_line_id, remaining_quantity, normalized_unit, location
       FROM stock_lots
      WHERE household_id=$1
      ORDER BY id`,
    [householdId],
  );
  const flour = lots.rows.find((row) => row.id === "lot:cook-flour");
  const milk = lots.rows.find((row) => row.id === "lot:cook-milk");
  const output = lots.rows.find((row) => row.id === first.outputLotId);
  assert.equal(Number(flour?.remaining_quantity), 750);
  assert.equal(Number(milk?.remaining_quantity), 850);
  assert.equal(output?.purchase_line_id, null);
  assert.equal(Number(output?.remaining_quantity), 1);
  assert.equal(output?.normalized_unit, "piece");
  assert.equal(output?.location, "fridge");

  const storedInput = await db.query<{
    converted_quantity: number | string;
    converted_unit: string;
    conversion_status: string;
    conversion_path: unknown;
  } & Record<string, unknown>>(
    `SELECT converted_quantity, converted_unit, conversion_status, conversion_path
       FROM recipe_preparation_inputs
      WHERE preparation_id=$1 AND position=0`,
    [first.preparationId],
  );
  assert.equal(Number(storedInput.rows[0]?.converted_quantity), 0.25);
  assert.equal(storedInput.rows[0]?.converted_unit, "kg");
  assert.equal(storedInput.rows[0]?.conversion_status, "exact");
  const storedPath = typeof storedInput.rows[0]?.conversion_path === "string"
    ? JSON.parse(storedInput.rows[0].conversion_path as string)
    : storedInput.rows[0]?.conversion_path;
  assert.equal((storedPath as Array<{ edgeId: string }>)[0]?.edgeId, "metric:g:kg");

  const movements = await db.query<{ kind: string } & Record<string, unknown>>(
    "SELECT kind FROM stock_movements WHERE operation_id=$1 ORDER BY id",
    [first.preparationId.replace(/:preparation$/, "")],
  );
  assert.deepEqual(movements.rows.map((row) => row.kind).sort(), ["prepared_input", "prepared_input", "prepared_output"]);

  const replayed = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent("recipe:cook-main")}/versions/1/cook`,
    headers: headers(),
    payload,
  });
  assert.equal(replayed.statusCode, 200, replayed.body);
  assert.deepEqual(replayed.json().result, first);

  const afterReplay = await db.query<{ id: string; remaining_quantity: number | string } & Record<string, unknown>>(
    "SELECT id, remaining_quantity FROM stock_lots WHERE id IN ($1,$2) ORDER BY id",
    ["lot:cook-flour", "lot:cook-milk"],
  );
  assert.deepEqual(afterReplay.rows.map((row) => Number(row.remaining_quantity)), [750, 850]);
  const preparationCount = await db.query<{ count: number | string } & Record<string, unknown>>(
    "SELECT count(*)::int AS count FROM recipe_preparations WHERE household_id=$1",
    [householdId],
  );
  assert.equal(Number(preparationCount.rows[0]?.count), 1);
});

test("cooking can link prior ingredient use without deducting it again and replay safely", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  await saveRecipe(app);
  await addLot(db, { id: "lot:cook-linked-flour", productId: "product:cook-flour", remaining: 1000, unit: "g" });
  await addLot(db, { id: "lot:cook-linked-milk", productId: "product:cook-milk", remaining: 1000, unit: "ml" });

  const linkedMovementId = await consumeLot(app, {
    lotId: "lot:cook-linked-flour",
    operationId: "recipe-linked-consume-0001",
    expectedRemaining: 1000,
    quantity: 250,
    unit: "g",
    eventAt: "2026-11-23T12:00:00.000Z",
  });
  for (const history of [
    await historyMovements(db, householdId),
    (await historyLotMovements(db, householdId, "lot:cook-linked-flour")).movements,
  ]) {
    const beforeLink = history.find((movement) => movement.id === linkedMovementId);
    assert.ok(beforeLink);
    assert.equal(Object.hasOwn(beforeLink, "linkedPreparationId"), false);
  }
  const payload = {
    operationId: "recipe-cook-linked-0001",
    servings: 1,
    inputs: [
      { ingredientPath: ["flour"], linkedMovementId },
      {
        ingredientPath: ["milk"],
        lotId: "lot:cook-linked-milk",
        expectedRemaining: 1000,
        quantity: 150,
        unit: "ml",
      },
    ],
    output: { quantity: 1, unit: "piece" },
    eventAt: "2026-11-23T13:00:00.000Z",
  };

  const cooked = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent("recipe:cook-main")}/versions/1/cook`,
    headers: headers(),
    payload,
  });
  assert.equal(cooked.statusCode, 200, cooked.body);
  const first = cooked.json().result;
  assert.equal(first.inputMovements[0].movementId, linkedMovementId);
  assert.equal(first.inputMovements[0].remaining, 750);
  assert.equal(first.inputMovements[1].remaining, 850);
  assert.equal(first.evidence.nutrition.inputs.length, 2);
  assert.deepEqual(
    first.evidence.nutrition.inputs.map((input: { lotId: string; quantity: number }) => [input.lotId, input.quantity]),
    [["lot:cook-linked-flour", 250], ["lot:cook-linked-milk", 150]],
  );

  const lots = await db.query<{ id: string; remaining_quantity: number | string } & Record<string, unknown>>(
    "SELECT id, remaining_quantity FROM stock_lots WHERE id IN ($1,$2) ORDER BY id",
    ["lot:cook-linked-flour", "lot:cook-linked-milk"],
  );
  assert.deepEqual(lots.rows.map((row) => [row.id, Number(row.remaining_quantity)]), [
    ["lot:cook-linked-flour", 750],
    ["lot:cook-linked-milk", 850],
  ]);

  const storedInputs = await db.query<{
    position: number | string;
    movement_id: string;
  } & Record<string, unknown>>(
    "SELECT position, movement_id FROM recipe_preparation_inputs WHERE preparation_id=$1 ORDER BY position",
    [first.preparationId],
  );
  assert.deepEqual(storedInputs.rows.map((row) => [Number(row.position), row.movement_id]), [
    [0, linkedMovementId],
    [1, `${first.preparationId.replace(/:preparation$/, "")}:prepared-input:1`],
  ]);

  for (const history of [
    await historyMovements(db, householdId),
    (await historyLotMovements(db, householdId, "lot:cook-linked-flour")).movements,
  ]) {
    assert.equal(history.find((movement) => movement.id === linkedMovementId)?.linkedPreparationId, first.preparationId);
    assert.equal(history.find((movement) => movement.id === linkedMovementId)?.kind, "consume");
  }

  const cookMovements = await db.query<{ kind: string } & Record<string, unknown>>(
    "SELECT kind FROM stock_movements WHERE operation_id=$1 ORDER BY kind",
    [first.preparationId.replace(/:preparation$/, "")],
  );
  assert.deepEqual(cookMovements.rows.map((row) => row.kind), ["prepared_input", "prepared_output"]);

  const replayed = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent("recipe:cook-main")}/versions/1/cook`,
    headers: headers(),
    payload,
  });
  assert.equal(replayed.statusCode, 200, replayed.body);
  assert.deepEqual(replayed.json().result, first);

  const linkedRows = await db.query<{ count: number | string } & Record<string, unknown>>(
    "SELECT count(*)::int AS count FROM recipe_preparation_inputs WHERE movement_id=$1",
    [linkedMovementId],
  );
  assert.equal(Number(linkedRows.rows[0]?.count), 1);

  await addLot(db, { id: "lot:cook-linked-milk-second", productId: "product:cook-milk", remaining: 150, unit: "ml" });
  const duplicateLink = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent("recipe:cook-main")}/versions/1/cook`,
    headers: headers(),
    payload: {
      operationId: "recipe-cook-linked-0002",
      servings: 1,
      inputs: [
        { ingredientPath: ["flour"], linkedMovementId },
        {
          ingredientPath: ["milk"],
          lotId: "lot:cook-linked-milk-second",
          expectedRemaining: 150,
          quantity: 150,
          unit: "ml",
        },
      ],
      output: { quantity: 1, unit: "piece" },
      eventAt: "2026-11-23T13:30:00.000Z",
    },
  });
  assert.equal(duplicateLink.statusCode, 409, duplicateLink.body);
  assert.match(duplicateLink.body, /already linked to preparation/i);

  const secondMilk = await db.query<{ remaining_quantity: number | string } & Record<string, unknown>>(
    "SELECT remaining_quantity FROM stock_lots WHERE id=$1",
    ["lot:cook-linked-milk-second"],
  );
  assert.equal(Number(secondMilk.rows[0]?.remaining_quantity), 150);

  const undo = await app.inject({
    method: "POST",
    url: `/movements/${encodeURIComponent(linkedMovementId)}/undo`,
    headers: headers(),
    payload: { operationId: "recipe-linked-undo-0001", eventAt: "2026-11-23T14:00:00.000Z" },
  });
  assert.equal(undo.statusCode, 409, undo.body);
  assert.match(undo.body, /linked to preparation/i);

  const afterReplay = await db.query<{ id: string; remaining_quantity: number | string } & Record<string, unknown>>(
    "SELECT id, remaining_quantity FROM stock_lots WHERE id IN ($1,$2) ORDER BY id",
    ["lot:cook-linked-flour", "lot:cook-linked-milk"],
  );
  assert.deepEqual(afterReplay.rows.map((row) => [row.id, Number(row.remaining_quantity)]), [
    ["lot:cook-linked-flour", 750],
    ["lot:cook-linked-milk", 850],
  ]);
});

test("cooking rejects ineligible linked ingredient use without partial cooking writes", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  await saveRecipe(app);

  const attemptLinkedCook = (
    operationId: string,
    linkedMovementId: string,
    milkLotId: string,
    eventAt = "2026-11-23T13:00:00.000Z",
  ) => app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent("recipe:cook-main")}/versions/1/cook`,
    headers: headers(),
    payload: {
      operationId,
      servings: 1,
      inputs: [
        { ingredientPath: ["flour"], linkedMovementId },
        {
          ingredientPath: ["milk"],
          lotId: milkLotId,
          expectedRemaining: 150,
          quantity: 150,
          unit: "ml",
        },
      ],
      output: { quantity: 1, unit: "piece" },
      eventAt,
    },
  });

  await addLot(db, { id: "lot:cook-reversed-flour", productId: "product:cook-flour", remaining: 500, unit: "g" });
  await addLot(db, { id: "lot:cook-reversed-milk", productId: "product:cook-milk", remaining: 150, unit: "ml" });
  const reversedMovementId = await consumeLot(app, {
    lotId: "lot:cook-reversed-flour",
    operationId: "recipe-linked-reversed-consume-0001",
    expectedRemaining: 500,
    quantity: 250,
    unit: "g",
    eventAt: "2026-11-23T12:00:00.000Z",
  });
  const reversal = await app.inject({
    method: "POST",
    url: `/movements/${encodeURIComponent(reversedMovementId)}/undo`,
    headers: headers(),
    payload: { operationId: "recipe-linked-reversal-0001", eventAt: "2026-11-23T12:30:00.000Z" },
  });
  assert.equal(reversal.statusCode, 200, reversal.body);
  const reversed = await attemptLinkedCook(
    "recipe-cook-linked-reversed-0001",
    reversedMovementId,
    "lot:cook-reversed-milk",
  );
  assert.equal(reversed.statusCode, 409, reversed.body);
  assert.match(reversed.body, /already reversed/i);

  await addLot(db, { id: "lot:cook-meal-flour", productId: "product:cook-flour", remaining: 500, unit: "g" });
  await addLot(db, { id: "lot:cook-meal-milk", productId: "product:cook-milk", remaining: 150, unit: "ml" });
  const mealMovementId = await consumeLot(app, {
    lotId: "lot:cook-meal-flour",
    operationId: "recipe-linked-meal-consume-0001",
    expectedRemaining: 500,
    quantity: 250,
    unit: "g",
    eventAt: "2026-11-23T12:00:00.000Z",
  });
  await db.query(
    "UPDATE stock_movements SET metadata=$2::jsonb WHERE id=$1",
    [mealMovementId, JSON.stringify({ reason: "prepared_dish_meal" })],
  );
  for (const history of [
    await historyMovements(db, householdId),
    (await historyLotMovements(db, householdId, "lot:cook-meal-flour")).movements,
  ]) {
    assert.equal(history.find((movement) => movement.id === mealMovementId)?.reason, "prepared_dish_meal");
  }
  const preparedDishMeal = await attemptLinkedCook(
    "recipe-cook-linked-meal-0001",
    mealMovementId,
    "lot:cook-meal-milk",
  );
  assert.equal(preparedDishMeal.statusCode, 409, preparedDishMeal.body);
  assert.match(preparedDishMeal.body, /prepared-dish eating/i);

  const foreignHouseholdId = "household:recipe-cooking-foreign";
  await db.query("INSERT INTO households(id, display_name) VALUES($1,'Foreign recipe cooking')", [foreignHouseholdId]);
  await db.query(
    "INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2)",
    [foreignHouseholdId, memberId],
  );
  await addLot(db, {
    id: "lot:cook-foreign-flour",
    productId: "product:cook-flour",
    remaining: 500,
    unit: "g",
    householdId: foreignHouseholdId,
  });
  await addLot(db, { id: "lot:cook-foreign-milk", productId: "product:cook-milk", remaining: 150, unit: "ml" });
  const foreignMovementId = await consumeLot(app, {
    lotId: "lot:cook-foreign-flour",
    operationId: "recipe-linked-foreign-consume-0001",
    expectedRemaining: 500,
    quantity: 250,
    unit: "g",
    eventAt: "2026-11-23T12:00:00.000Z",
    householdId: foreignHouseholdId,
  });
  const foreign = await attemptLinkedCook(
    "recipe-cook-linked-foreign-0001",
    foreignMovementId,
    "lot:cook-foreign-milk",
  );
  assert.equal(foreign.statusCode, 404, foreign.body);
  assert.match(foreign.body, /movement .* was not found/i);

  await addLot(db, { id: "lot:cook-wrong-product", productId: "product:cook-milk", remaining: 300, unit: "ml" });
  await addLot(db, { id: "lot:cook-wrong-product-milk", productId: "product:cook-milk", remaining: 150, unit: "ml" });
  const wrongProductMovementId = await consumeLot(app, {
    lotId: "lot:cook-wrong-product",
    operationId: "recipe-linked-wrong-product-consume-0001",
    expectedRemaining: 300,
    quantity: 150,
    unit: "ml",
    eventAt: "2026-11-23T12:00:00.000Z",
  });
  const wrongProduct = await attemptLinkedCook(
    "recipe-cook-linked-wrong-product-0001",
    wrongProductMovementId,
    "lot:cook-wrong-product-milk",
  );
  assert.equal(wrongProduct.statusCode, 409, wrongProduct.body);
  assert.match(wrongProduct.body, /expected product:cook-flour/i);

  await addLot(db, { id: "lot:cook-wrong-unit", productId: "product:cook-flour", remaining: 2, unit: "piece" });
  await addLot(db, { id: "lot:cook-wrong-unit-milk", productId: "product:cook-milk", remaining: 150, unit: "ml" });
  const wrongUnitMovementId = await consumeLot(app, {
    lotId: "lot:cook-wrong-unit",
    operationId: "recipe-linked-wrong-unit-consume-0001",
    expectedRemaining: 2,
    quantity: 1,
    unit: "piece",
    eventAt: "2026-11-23T12:00:00.000Z",
  });
  const wrongUnit = await attemptLinkedCook(
    "recipe-cook-linked-wrong-unit-0001",
    wrongUnitMovementId,
    "lot:cook-wrong-unit-milk",
  );
  assert.equal(wrongUnit.statusCode, 409, wrongUnit.body);
  assert.match(wrongUnit.body, /cannot be converted from piece to g/i);

  await addLot(db, { id: "lot:cook-short-linked", productId: "product:cook-flour", remaining: 500, unit: "g" });
  await addLot(db, { id: "lot:cook-short-linked-milk", productId: "product:cook-milk", remaining: 150, unit: "ml" });
  const shortMovementId = await consumeLot(app, {
    lotId: "lot:cook-short-linked",
    operationId: "recipe-linked-short-consume-0001",
    expectedRemaining: 500,
    quantity: 200,
    unit: "g",
    eventAt: "2026-11-23T12:00:00.000Z",
  });
  const shortAllocation = await attemptLinkedCook(
    "recipe-cook-linked-short-0001",
    shortMovementId,
    "lot:cook-short-linked-milk",
  );
  assert.equal(shortAllocation.statusCode, 409, shortAllocation.body);
  assert.match(shortAllocation.body, /input allocation.*expected/i);

  await addLot(db, { id: "lot:cook-future-flour", productId: "product:cook-flour", remaining: 500, unit: "g" });
  await addLot(db, { id: "lot:cook-future-milk", productId: "product:cook-milk", remaining: 150, unit: "ml" });
  const futureMovementId = await consumeLot(app, {
    lotId: "lot:cook-future-flour",
    operationId: "recipe-linked-future-consume-0001",
    expectedRemaining: 500,
    quantity: 250,
    unit: "g",
    eventAt: "2026-11-23T14:00:00.000Z",
  });
  const future = await attemptLinkedCook(
    "recipe-cook-linked-future-0001",
    futureMovementId,
    "lot:cook-future-milk",
  );
  assert.equal(future.statusCode, 409, future.body);
  assert.match(future.body, /occurs after the preparation time/i);

  const effects = await db.query<{
    preparations: number | string;
    cook_operations: number | string;
  } & Record<string, unknown>>(
    `SELECT
       (SELECT count(*)::int FROM recipe_preparations WHERE household_id=$1) AS preparations,
       (SELECT count(*)::int FROM operation_intents WHERE household_id=$1 AND kind='recipe_cook') AS cook_operations`,
    [householdId],
  );
  assert.equal(Number(effects.rows[0]?.preparations), 0);
  assert.equal(Number(effects.rows[0]?.cook_operations), 0);

  const freshMilk = await db.query<{ id: string; remaining_quantity: number | string } & Record<string, unknown>>(
    `SELECT id, remaining_quantity
       FROM stock_lots
      WHERE household_id=$1 AND id LIKE 'lot:cook-%-milk'
      ORDER BY id`,
    [householdId],
  );
  assert.ok(freshMilk.rows.length >= 7);
  assert.ok(freshMilk.rows.every((row) => Number(row.remaining_quantity) === 150));
});

test("cooking rejects stale lot preconditions without leaving partial writes", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  await saveRecipe(app);
  await addLot(db, { id: "lot:cook-stale-flour", productId: "product:cook-flour", remaining: 500, unit: "g" });
  await addLot(db, { id: "lot:cook-stale-milk", productId: "product:cook-milk", remaining: 300, unit: "ml" });

  const response = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent("recipe:cook-main")}/versions/1/cook`,
    headers: headers(),
    payload: {
      operationId: "recipe-cook-stale-0001",
      servings: 2,
      inputs: [
        {
          ingredientPath: ["flour"],
          lotId: "lot:cook-stale-flour",
          expectedRemaining: 499,
          quantity: 500,
          unit: "g",
        },
        {
          ingredientPath: ["milk"],
          lotId: "lot:cook-stale-milk",
          expectedRemaining: 300,
          quantity: 300,
          unit: "ml",
        },
      ],
      output: { quantity: 2, unit: "piece" },
    },
  });
  assert.equal(response.statusCode, 409, response.body);
  assert.match(response.body, /changed from expected/i);

  const wrongUnit = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent("recipe:cook-main")}/versions/1/cook`,
    headers: headers(),
    payload: {
      operationId: "recipe-cook-wrong-unit-fresh-0001",
      servings: 2,
      inputs: [
        {
          ingredientPath: ["flour"],
          lotId: "lot:cook-stale-flour",
          expectedRemaining: 500,
          quantity: 500,
          unit: "ml",
        },
        {
          ingredientPath: ["milk"],
          lotId: "lot:cook-stale-milk",
          expectedRemaining: 300,
          quantity: 300,
          unit: "ml",
        },
      ],
      output: { quantity: 2, unit: "piece" },
    },
  });
  assert.equal(wrongUnit.statusCode, 400, wrongUnit.body);
  assert.match(wrongUnit.body, /uses g, not ml/i);

  const remaining = await db.query<{ id: string; remaining_quantity: number | string } & Record<string, unknown>>(
    "SELECT id, remaining_quantity FROM stock_lots WHERE household_id=$1 ORDER BY id",
    [householdId],
  );
  assert.deepEqual(remaining.rows.map((row) => Number(row.remaining_quantity)), [500, 300]);
  const writes = await db.query<{ operations: number | string; preparations: number | string; movements: number | string } & Record<string, unknown>>(
    `SELECT
       (SELECT count(*)::int FROM operation_intents WHERE household_id=$1 AND client_operation_id='recipe-cook-stale-0001') AS operations,
       (SELECT count(*)::int FROM recipe_preparations WHERE household_id=$1) AS preparations,
       (SELECT count(*)::int FROM stock_movements WHERE household_id=$1) AS movements`,
    [householdId],
  );
  assert.equal(Number(writes.rows[0]?.operations), 0);
  assert.equal(Number(writes.rows[0]?.preparations), 0);
  assert.equal(Number(writes.rows[0]?.movements), 0);
});

test("cooking requires the selected lot allocation to satisfy every derived demand", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  await saveRecipe(app);
  await addLot(db, { id: "lot:cook-short-flour", productId: "product:cook-flour", remaining: 500, unit: "g" });
  await addLot(db, { id: "lot:cook-short-milk", productId: "product:cook-milk", remaining: 300, unit: "ml" });

  const response = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent("recipe:cook-main")}/versions/1/cook`,
    headers: headers(),
    payload: {
      operationId: "recipe-cook-short-0001",
      servings: 2,
      inputs: [
        {
          ingredientPath: ["flour"],
          lotId: "lot:cook-short-flour",
          expectedRemaining: 500,
          quantity: 400,
          unit: "g",
        },
        {
          ingredientPath: ["milk"],
          lotId: "lot:cook-short-milk",
          expectedRemaining: 300,
          quantity: 300,
          unit: "ml",
        },
      ],
      output: { quantity: 2, unit: "piece" },
    },
  });
  assert.equal(response.statusCode, 409, response.body);
  assert.match(response.body, /input allocation.*expected/i);
});

test("batch substitution is recorded on the preparation without mutating the reusable recipe", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  await saveRecipe(app);
  await addLot(db, { id: "lot:cook-override-flour", productId: "product:cook-flour", remaining: 250, unit: "g" });
  await addLot(db, { id: "lot:cook-override-oat", productId: "product:cook-oat", remaining: 150, unit: "ml" });

  const overrides = [{
    ingredientPath: ["milk"],
    selection: { kind: "substitution", substitutionId: "oat" },
  }];
  const response = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent("recipe:cook-main")}/versions/1/cook`,
    headers: headers(),
    payload: {
      operationId: "recipe-cook-override-0001",
      servings: 1,
      overrides,
      inputs: [
        {
          ingredientPath: ["flour"],
          lotId: "lot:cook-override-flour",
          expectedRemaining: 250,
          quantity: 250,
          unit: "g",
        },
        {
          ingredientPath: ["milk"],
          lotId: "lot:cook-override-oat",
          expectedRemaining: 150,
          quantity: 150,
          unit: "ml",
        },
      ],
      output: { quantity: 1, unit: "piece" },
    },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().result.status, "estimated");

  const preparation = await db.query<{ overrides_json: unknown } & Record<string, unknown>>(
    "SELECT overrides_json FROM recipe_preparations WHERE id=$1",
    [response.json().result.preparationId],
  );
  const storedOverrides = typeof preparation.rows[0]?.overrides_json === "string"
    ? JSON.parse(preparation.rows[0].overrides_json as string)
    : preparation.rows[0]?.overrides_json;
  assert.deepEqual(storedOverrides, overrides);

  const recipe = await app.inject({
    method: "GET",
    url: `/recipes/${encodeURIComponent("recipe:cook-main")}/versions/1`,
    headers: headers(),
  });
  assert.equal(recipe.statusCode, 200, recipe.body);
  const milk = recipe.json().recipe.ingredients.find((ingredient: { id: string }) => ingredient.id === "milk");
  assert.equal(milk.productId, "product:cook-milk");
  assert.equal(milk.substitutions[0].productId, "product:cook-oat");
});

test("PostgreSQL cooking serializes ahead of a competing write to a selected lot", { skip: !postgresDatabaseUrl }, async (context) => {
  const primary = await createTestServer({ databaseUrl: postgresDatabaseUrl!, resetDatabase: true });
  context.after(() => primary.app.close());
  const secondary = await createTestServer({ databaseUrl: postgresDatabaseUrl!, applyMigrations: false });
  context.after(() => secondary.app.close());

  await seed(primary.db);
  await saveRecipe(primary.app);
  await addLot(primary.db, { id: "lot:cook-race-flour", productId: "product:cook-flour", remaining: 1000, unit: "g" });
  await addLot(primary.db, { id: "lot:cook-race-milk", productId: "product:cook-milk", remaining: 1000, unit: "ml" });

  let releaseLotLock!: () => void;
  let markLotLockHeld!: () => void;
  const lotLockRelease = new Promise<void>((resolve) => {
    releaseLotLock = resolve;
  });
  const lotLockHeld = new Promise<void>((resolve) => {
    markLotLockHeld = resolve;
  });
  const blockingTransaction = primary.db.transaction(async (tx) => {
    await tx.query("SELECT id FROM stock_lots WHERE id=$1 FOR UPDATE", ["lot:cook-race-flour"]);
    markLotLockHeld();
    await lotLockRelease;
  });
  await lotLockHeld;

  const cookOperationId = "recipe-cook-race-0001";
  const actionOperationId = "recipe-cook-race-action-0001";
  const cookRequest = primary.app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent("recipe:cook-main")}/versions/1/cook`,
    headers: headers(),
    payload: {
      operationId: cookOperationId,
      servings: 1,
      inputs: [
        {
          ingredientPath: ["flour"],
          lotId: "lot:cook-race-flour",
          expectedRemaining: 1000,
          quantity: 250,
          unit: "g",
        },
        {
          ingredientPath: ["milk"],
          lotId: "lot:cook-race-milk",
          expectedRemaining: 1000,
          quantity: 150,
          unit: "ml",
        },
      ],
      output: { quantity: 1, unit: "piece" },
      eventAt: "2026-11-23T13:00:00.000Z",
    },
  });
  await waitForBlockedQueries(primary.db, "FROM stock_lots l");

  const actionRequest = secondary.app.inject({
    method: "POST",
    url: "/lots/lot%3Acook-race-flour/action",
    headers: headers(),
    payload: {
      operationId: actionOperationId,
      kind: "consume",
      expectedRemaining: 1000,
      quantity: 100,
      unit: "g",
      eventAt: "2026-11-23T13:00:01.000Z",
    },
  });

  try {
    await waitForBlockedQueries(primary.db, "FROM stock_lots", 2);
  } finally {
    releaseLotLock();
    await blockingTransaction;
  }

  const [cookResponse, actionResponse] = await Promise.all([cookRequest, actionRequest]);
  assert.equal(cookResponse.statusCode, 200, cookResponse.body);
  assert.equal(actionResponse.statusCode, 409, actionResponse.body);
  assert.match(actionResponse.body, /Lot changed from expected 1000 to 750 g/);
  const cooked = cookResponse.json().result;

  const lots = await primary.db.query<{
    id: string;
    remaining_quantity: number | string;
  } & Record<string, unknown>>(
    `SELECT id, remaining_quantity
       FROM stock_lots
      WHERE household_id=$1 AND id IN ($2,$3,$4)
      ORDER BY id`,
    [householdId, "lot:cook-race-flour", "lot:cook-race-milk", cooked.outputLotId],
  );
  assert.deepEqual(lots.rows.map((row) => [row.id, Number(row.remaining_quantity)]), [
    ["lot:cook-race-flour", 750],
    ["lot:cook-race-milk", 850],
    [cooked.outputLotId, 1],
  ]);

  const movements = await primary.db.query<{
    kind: string;
    lot_id: string;
    quantity: number | string;
  } & Record<string, unknown>>(
    `SELECT kind, lot_id, quantity
       FROM stock_movements
      WHERE household_id=$1
      ORDER BY occurred_at, id`,
    [householdId],
  );
  assert.deepEqual(movements.rows.map((row) => [row.kind, row.lot_id, Number(row.quantity)]), [
    ["prepared_input", "lot:cook-race-flour", 250],
    ["prepared_input", "lot:cook-race-milk", 150],
    ["prepared_output", cooked.outputLotId, 1],
  ]);

  const effects = await primary.db.query<{
    operations: number | string;
    preparations: number | string;
    evidence_rows: number | string;
  } & Record<string, unknown>>(
    `SELECT
       (SELECT count(*)::int FROM operation_intents WHERE household_id=$1 AND client_operation_id IN ($2,$3)) AS operations,
       (SELECT count(*)::int FROM recipe_preparations WHERE household_id=$1) AS preparations,
       (SELECT count(*)::int FROM recipe_preparation_evidence WHERE preparation_id=$4) AS evidence_rows`,
    [householdId, cookOperationId, actionOperationId, cooked.preparationId],
  );
  assert.equal(Number(effects.rows[0]?.operations), 1);
  assert.equal(Number(effects.rows[0]?.preparations), 1);
  assert.equal(Number(effects.rows[0]?.evidence_rows), 1);
  const operation = await primary.db.query<{
    client_operation_id: string;
    kind: string;
    state: string;
  } & Record<string, unknown>>(
    `SELECT client_operation_id, kind, state
       FROM operation_intents
      WHERE household_id=$1 AND client_operation_id IN ($2,$3)`,
    [householdId, cookOperationId, actionOperationId],
  );
  assert.deepEqual(operation.rows, [{
    client_operation_id: cookOperationId,
    kind: "recipe_cook",
    state: "committed",
  }]);
});

test("fresh cooking binds reviewed evidence, rejects date checks and replays before revalidation", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  await saveRecipe(app);
  await addLot(db, { id: "flour", productId: "product:cook-flour", remaining: 500, unit: "g" });
  await addLot(db, { id: "milk", productId: "product:cook-milk", remaining: 300, unit: "ml" });
  const post = (url: string, payload: Record<string, unknown>) =>
    app.inject({ method: "POST", url, headers: headers(), payload });
  const base = "/recipes/recipe%3Acook-main/versions/1";
  async function review() {
    const response = await post(base + "/preview", { servings: 1 });
    assert.equal(response.statusCode, 200, response.body);
    const candidate = response.json().preview.availability.demands[0].candidateLots[0];
    assert.equal(candidate.lotId, "flour");
    assert.equal(typeof candidate.evidence, "string");
    return candidate;
  }
  const cook = (expectedEvidence?: string) => post(base + "/cook", {
    operationId: "cook-evidence-001",
    servings: 1,
    inputs: [
      { ingredientPath: ["flour"], lotId: "flour", expectedRemaining: 500, expectedEvidence, quantity: 250, unit: "g" },
      { ingredientPath: ["milk"], lotId: "milk", expectedRemaining: 300, quantity: 150, unit: "ml" },
    ],
    output: { quantity: 1, unit: "piece" },
  });
  const before = await review();
  assert.equal((await review()).evidence, before.evidence);
  for (const day of [1, 2]) {
    const assessed = await post("/lots/flour/freshness-assessment", {
      operationId: "assess-flour-" + day, assessment: "use_soon", eventAt: `2025-01-0${day}T12:00:00Z`,
    });
    assert.equal(assessed.statusCode, 200, assessed.body);
    const after = await review();
    assert.equal(after.useSoon, true);
    assert.notEqual(after.evidence, before.evidence);
    const stale = await cook(before.evidence);
    assert.equal(stale.statusCode, 409, stale.body);
    assert.match(stale.body, /evidence/i);
    before.evidence = after.evidence;
  }
  const success = await cook(before.evidence);
  assert.equal(success.statusCode, 200, success.body);
  const dated = await post("/lots/flour/printed-expiry", {
    operationId: "printed-flour-001", source: "package_print", date: "2020-01-01",
  });
  assert.equal(dated.statusCode, 200, dated.body);
  assert.deepEqual((await cook(before.evidence)).json().result, success.json().result);
  assert.equal((await cook("different")).statusCode, 409);
  const flagged = await post(base + "/cook", {
    operationId: "cook-evidence-002",
    servings: 1,
    inputs: [
      { ingredientPath: ["flour"], lotId: "flour", expectedRemaining: 250, quantity: 250, unit: "g" },
      { ingredientPath: ["milk"], lotId: "milk", expectedRemaining: 150, quantity: 150, unit: "ml" },
    ],
    output: { quantity: 1, unit: "piece" },
  });
  assert.equal(flagged.statusCode, 409, flagged.body);
  assert.match(flagged.body, /date/i);
  assert.equal((await db.query("SELECT id FROM recipe_preparations")).rows.length, 1);
});

test("PostgreSQL rechecks evidence committed by another member while cook waits for the lot", {
  skip: !postgresDatabaseUrl,
}, async context => {
  const { db, app } = await createTestServer({ databaseUrl: postgresDatabaseUrl!, resetDatabase: true });
  context.after(() => app.close());
  await seed(db);
  await db.query("INSERT INTO members(id,display_name) VALUES('second','Second')");
  await db.query("INSERT INTO household_memberships(household_id,member_id) VALUES($1,'second')", [householdId]);
  await saveRecipe(app);
  await addLot(db, { id: "flour", productId: "product:cook-flour", remaining: 500, unit: "g" });
  await addLot(db, { id: "milk", productId: "product:cook-milk", remaining: 300, unit: "ml" });
  const base = "/recipes/recipe%3Acook-main/versions/1";
  const secondary = await createTestServer({ databaseUrl: postgresDatabaseUrl!, applyMigrations: false });
  context.after(() => secondary.app.close());
  async function review() {
    const preview = await app.inject({ method: "POST", url: base + "/preview", headers: headers(), payload: { servings: 1 } });
    const evidence = preview.json().preview.availability.demands[0].candidateLots[0].evidence;
    assert.equal(typeof evidence, "string");
    return evidence;
  }
  const cook = (operationId: string, expectedEvidence: string) => app.inject({
    method: "POST", url: base + "/cook", headers: headers(), payload: {
      operationId, servings: 1, output: { quantity: 1, unit: "piece" },
      inputs: [
        { ingredientPath: ["flour"], lotId: "flour", expectedRemaining: 500, expectedEvidence, quantity: 250, unit: "g" },
        { ingredientPath: ["milk"], lotId: "milk", expectedRemaining: 300, quantity: 150, unit: "ml" },
      ],
    },
  });
  const assess = (operationId: string) => secondary.app.inject({ method: "POST", url: "/lots/flour/freshness-assessment",
    headers: headers(householdId, "second"), payload: { operationId, assessment: "use_soon" } });
  let check!: ReturnType<typeof assess>;
  let cooking!: ReturnType<typeof cook>;
  const old = await review();
  await db.transaction(async tx => {
    await tx.query("SELECT id FROM stock_lots WHERE id='flour' FOR UPDATE");
    check = assess("second-check");
    await waitForBlockedQueries(db, "FROM stock_lots");
    cooking = cook("wait-for-evidence", old);
    await waitForBlockedQueries(db, "FROM stock_lots", 2);
  });
  assert.equal((await check).statusCode, 200);
  const result = await cooking;
  assert.equal(result.statusCode, 409, result.body);
  assert.match(result.body, /evidence/i);
  assert.equal((await db.query("SELECT id FROM recipe_preparations")).rows.length, 0);

  const revised = await review();
  assert.notEqual(revised, old);
  await db.transaction(async tx => {
    await tx.query("SELECT id FROM stock_lots WHERE id='flour' FOR UPDATE");
    cooking = cook("reviewed-cook", revised);
    await waitForBlockedQueries(db, "FROM stock_lots");
    check = assess("post-cook-check");
    await waitForBlockedQueries(db, "FROM stock_lots", 2);
  });
  const committed = await cooking;
  assert.equal(committed.statusCode, 200, committed.body);
  assert.equal((await check).statusCode, 200);
  assert.notEqual(await review(), revised);
  const retry = await cook("reviewed-cook", revised);
  assert.equal(retry.statusCode, 200, retry.body);
  assert.deepEqual(retry.json().result, committed.json().result);
  assert.equal((await db.query("SELECT id FROM recipe_preparations")).rows.length, 1);
});

test("output failure after ingredient deductions rolls back stock, movements and the operation key", async context => {
  const { db, app } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  await saveRecipe(app);
  await addLot(db, { id: "flour", productId: "product:cook-flour", remaining: 500, unit: "g" });
  await addLot(db, { id: "milk", productId: "product:cook-milk", remaining: 300, unit: "ml" });
  await db.exec("ALTER TABLE stock_lots ADD CONSTRAINT reject_output CHECK (id IN ('flour','milk'))");
  const cook = () => app.inject({ method: "POST", url: "/recipes/recipe%3Acook-main/versions/1/cook",
    headers: headers(), payload: {
      operationId: "fail-output-once", servings: 1, output: { quantity: 1, unit: "piece" },
      inputs: [
        { ingredientPath: ["flour"], lotId: "flour", expectedRemaining: 500, quantity: 250, unit: "g" },
        { ingredientPath: ["milk"], lotId: "milk", expectedRemaining: 300, quantity: 150, unit: "ml" },
      ],
    } });
  assert.equal((await cook()).statusCode, 500);
  assert.deepEqual((await db.query("SELECT remaining_quantity FROM stock_lots ORDER BY id")).rows
    .map(row => Number(row.remaining_quantity)), [500, 300]);
  assert.equal((await db.query("SELECT id FROM stock_movements")).rows.length, 0);
  assert.equal((await db.query("SELECT 1 FROM operation_intents WHERE client_operation_id='fail-output-once'")).rows.length, 0);
  await db.exec("ALTER TABLE stock_lots DROP CONSTRAINT reject_output");
  assert.equal((await cook()).statusCode, 200);
});

test("reviewed dates survive backup, rank only eligible lots and block expired use-by draws even after reassessment", async context => {
  const { db, app } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  await saveRecipe(app);
  for (const id of ["a", "z"]) await addLot(db, { id, productId: "product:cook-flour", remaining: 500, unit: "g" });
  await addLot(db, { id: "milk", productId: "product:cook-milk", remaining: 300, unit: "ml" });
  const post = (url: string, payload: Record<string, unknown>) => app.inject({ method: "POST", url, headers: headers(), payload });
  const base = "/recipes/recipe%3Acook-main/versions/1";
  const candidates = async () => (await post(base + "/preview", { servings: 1 })).json().preview.availability.demands[0].candidateLots;
  const first = await post("/lots/z/printed-label", {
    operationId: "date-label-initial", review: { date: "2099-01-01", labelType: "use_by", expected: null },
  });
  assert.equal(first.statusCode, 200, first.body);
  const initial = await candidates();
  assert.equal(initial[0].lotId, "z");
  const correction = await post("/lots/z/printed-label", {
    operationId: "date-label-correct", review: { date: "2001-01-02", labelType: "use_by",
      expected: { date: "2099-01-01", revision: 0 } },
  });
  assert.equal(correction.statusCode, 200, correction.body);
  const assessed = await post("/lots/z/freshness-assessment", { operationId: "still-expired", assessment: "use_soon" });
  assert.equal(assessed.statusCode, 200, assessed.body);
  const eligible = await candidates();
  assert.deepEqual(eligible.map((lot: { lotId: string }) => lot.lotId), ["a"]);
  for (const evidence of [initial[0].evidence, undefined]) {
    const cook = await post(base + "/cook", {
      operationId: evidence ? "new-client" : "old-client", servings: 1, output: { quantity: 1, unit: "piece" },
      inputs: [
        { ingredientPath: ["flour"], lotId: "z", expectedRemaining: 500, expectedEvidence: evidence, quantity: 250, unit: "g" },
        { ingredientPath: ["milk"], lotId: "milk", expectedRemaining: 300, quantity: 150, unit: "ml" },
      ],
    });
    assert.equal(cook.statusCode, 409, cook.body);
  }
  assert.equal((await db.query("SELECT id FROM stock_movements")).rows.length, 0);
  const backup = decodeHouseholdBackup(JSON.parse(JSON.stringify(await exportHouseholdBackup(db, householdId))), householdId);
  assert.equal(backup.tables.stock_lot_evidence.length, 2);
  const target = await createTestServer();
  context.after(() => target.app.close());
  await importHouseholdBackup(target.db, backup);
  const pantry = await target.app.inject({ method: "GET", url: "/pantry", headers: headers() });
  assert.equal(pantry.statusCode, 200, pantry.body);
  const restored = pantry.json().pantry.find((item: { lotId: string }) => item.lotId === "z");
  assert.equal(restored.printedExpiry.date, "2001-01-02");
  assert.equal(restored.printedExpiry.labelType, "use_by");
  assert.equal(restored.printedExpiry.revision, 1);
});
