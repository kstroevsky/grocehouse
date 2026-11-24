import assert from "node:assert/strict";
import test from "node:test";
import type { Database } from "../../db/client.js";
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

function headers() {
  return {
    "x-groceries-household-id": householdId,
    "x-groceries-member-id": memberId,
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
  args: { id: string; productId: string; remaining: number; unit: "piece" | "g" | "ml" },
) {
  await db.query(
    `INSERT INTO stock_lots(
       id, household_id, product_id, purchase_line_id, acquired_quantity, remaining_quantity, normalized_unit
     ) VALUES($1,$2,$3,NULL,$4,$4,$5)`,
    [args.id, householdId, args.productId, args.remaining, args.unit],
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
