import assert from "node:assert/strict";
import test from "node:test";
import type { Database } from "../../db/client.js";
import { createTestServer } from "../../testing/testServer.js";

const householdOne = "household:shopping-one";
const householdTwo = "household:shopping-two";
const memberOne = "member:shopping-one";
const memberTwo = "member:shopping-two";

function headers(householdId = householdOne, memberId = memberOne) {
  return {
    "x-groceries-household-id": householdId,
    "x-groceries-member-id": memberId,
  };
}

async function seed(db: Database) {
  await db.query(
    "INSERT INTO households(id, display_name) VALUES($1,'Shopping one'),($2,'Shopping two')",
    [householdOne, householdTwo],
  );
  await db.query(
    "INSERT INTO members(id, display_name) VALUES($1,'Shopping one'),($2,'Shopping two')",
    [memberOne, memberTwo],
  );
  await db.query(
    "INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2),($3,$4)",
    [householdOne, memberOne, householdTwo, memberTwo],
  );
  await db.query(
    `INSERT INTO products(id, kind, display_name, owner_household_id)
     VALUES('product:shopping-milk','generic','Milk',NULL),
           ('product:shopping-eggs','generic','Eggs',NULL),
           ('product:shopping-private','generic','Private',$1)`,
    [householdOne],
  );
}

test("explicit shopping intent keeps malformed request handling at 400 without side effects", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);

  const response = await app.inject({ method: "POST", url: "/shopping/intents", headers: headers(), payload: {} });
  assert.equal(response.statusCode, 400, response.body);

  const intents = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM shopping_intents");
  const operations = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM operation_intents");
  assert.equal(intents.rows[0]?.count, 0);
  assert.equal(operations.rows[0]?.count, 0);
});

test("manually added shopping item edits are durable, replay-safe and concurrency-checked", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);

  const create = await app.inject({
    method: "POST", url: "/shopping/intents", headers: headers(),
    payload: {
      operationId: "shopping-edit-creation-0001", productId: "product:shopping-milk",
      quantity: { value: 2, unit: "piece" }, note: "Original",
      eventAt: "2026-11-21T11:00:00.000Z",
    },
  });
  assert.equal(create.statusCode, 200, create.body);
  const original = create.json<{ result: { intents: Array<{ id: string; updatedAt: string }> } }>().result.intents[0]!;
  const path = `/shopping/intents/${encodeURIComponent(original.id)}`;
  const payload = {
    operationId: "shopping-edit-update-0001",
    expectedUpdatedAt: original.updatedAt,
    quantity: { value: 1.5, unit: "kg" },
    note: "Fresh",
    eventAt: "2026-11-21T12:00:00.000Z",
  };

  const update = await app.inject({ method: "PATCH", url: path, headers: headers(), payload });
  assert.equal(update.statusCode, 200, update.body);
  const edited = update.json<{ result: { intent: { updatedAt: string; quantity: unknown; origin: { note: string }; state: string } } }>().result.intent;
  assert.deepEqual(edited.quantity, { value: 1.5, unit: "kg" });
  assert.equal(edited.origin.note, "Fresh");
  assert.equal(edited.state, "active");
  assert.notEqual(edited.updatedAt, original.updatedAt);

  const replay = await app.inject({ method: "PATCH", url: path, headers: headers(), payload });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json().result, update.json().result);

  const changedReplay = await app.inject({
    method: "PATCH", url: path, headers: headers(), payload: { ...payload, note: "Different" },
  });
  assert.equal(changedReplay.statusCode, 409, changedReplay.body);

  const stale = await app.inject({
    method: "PATCH", url: path, headers: headers(),
    payload: { ...payload, operationId: "shopping-edit-stale-0001" },
  });
  assert.equal(stale.statusCode, 409, stale.body);

  const foreign = await app.inject({
    method: "PATCH", url: path, headers: headers(householdTwo, memberTwo),
    payload: { ...payload, operationId: "shopping-edit-foreign-0001" },
  });
  assert.equal(foreign.statusCode, 404, foreign.body);

  const invalid = await app.inject({
    method: "PATCH", url: path, headers: headers(),
    payload: { ...payload, operationId: "shopping-edit-invalid-0001", quantity: { value: -1, unit: "kg" } },
  });
  assert.equal(invalid.statusCode, 400, invalid.body);

  const clear = await app.inject({
    method: "PATCH", url: path, headers: headers(),
    payload: {
      operationId: "shopping-edit-clear-0001", expectedUpdatedAt: edited.updatedAt,
      quantity: null, note: null, eventAt: "2026-11-21T13:00:00.000Z",
    },
  });
  assert.equal(clear.statusCode, 200, clear.body);
  const cleared = clear.json<{ result: { intent: { quantity: unknown; quantityStatus: string; origin: { note?: string } } } }>().result.intent;
  assert.equal(cleared.quantity, null);
  assert.equal(cleared.quantityStatus, "incomplete");
  assert.equal(cleared.origin.note, undefined);

  const list = await app.inject({ method: "GET", url: "/shopping/intents", headers: headers() });
  assert.deepEqual(list.json<{ intents: Array<{ id: string }> }>().intents.map(item => item.id), [original.id]);
  for (const table of ["purchases", "stock_movements", "price_observations", "stock_lots"]) {
    const records = await db.query<{ count: number } & Record<string, unknown>>(`SELECT count(*)::int AS count FROM ${table}`);
    assert.equal(records.rows[0]?.count, 0, table);
  }
});

test("explicit shopping intent is household-scoped, replay-safe, and resolves without creating purchase evidence", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);

  const payload = {
    operationId: "shopping-explicit-0001",
    productId: "product:shopping-milk",
    quantity: { value: 2, unit: "l" },
    note: "Buy enough for breakfast",
    eventAt: "2026-11-21T12:00:00.000Z",
  };
  const created = await app.inject({ method: "POST", url: "/shopping/intents", headers: headers(), payload });
  assert.equal(created.statusCode, 200, created.body);
  const intent = created.json<{ result: { intents: Array<{ id: string; origin: { kind: string; note: string }; state: string }> } }>()
    .result.intents[0]!;
  assert.equal(intent.origin.kind, "explicit_user");
  assert.equal(intent.origin.note, payload.note);
  assert.equal(intent.state, "active");

  const replay = await app.inject({ method: "POST", url: "/shopping/intents", headers: headers(), payload });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json().result, created.json().result);

  const changedReplay = await app.inject({
    method: "POST",
    url: "/shopping/intents",
    headers: headers(),
    payload: { ...payload, quantity: { value: 3, unit: "l" } },
  });
  assert.equal(changedReplay.statusCode, 409, changedReplay.body);

  const ownList = await app.inject({ method: "GET", url: "/shopping/intents", headers: headers() });
  assert.equal(ownList.statusCode, 200, ownList.body);
  assert.deepEqual(ownList.json<{ intents: Array<{ id: string }> }>().intents.map((item) => item.id), [intent.id]);

  const foreignList = await app.inject({
    method: "GET",
    url: "/shopping/intents",
    headers: headers(householdTwo, memberTwo),
  });
  assert.equal(foreignList.statusCode, 200, foreignList.body);
  assert.deepEqual(foreignList.json().intents, []);

  const foreignResolve = await app.inject({
    method: "POST",
    url: `/shopping/intents/${encodeURIComponent(intent.id)}/resolve`,
    headers: headers(householdTwo, memberTwo),
    payload: { operationId: "shopping-foreign-resolve-0001", resolution: "dismissed" },
  });
  assert.equal(foreignResolve.statusCode, 404, foreignResolve.body);

  const privateProduct = await app.inject({
    method: "POST",
    url: "/shopping/intents",
    headers: headers(householdTwo, memberTwo),
    payload: { operationId: "shopping-private-0001", productId: "product:shopping-private" },
  });
  assert.equal(privateProduct.statusCode, 404, privateProduct.body);

  const resolution = {
    operationId: "shopping-resolve-0001",
    resolution: "completed",
    eventAt: "2026-11-21T13:00:00.000Z",
  };
  const resolved = await app.inject({
    method: "POST",
    url: `/shopping/intents/${encodeURIComponent(intent.id)}/resolve`,
    headers: headers(),
    payload: resolution,
  });
  assert.equal(resolved.statusCode, 200, resolved.body);
  assert.equal(resolved.json().result.intent.state, "resolved");
  assert.equal(resolved.json().result.intent.resolution, "completed");

  const resolutionReplay = await app.inject({
    method: "POST",
    url: `/shopping/intents/${encodeURIComponent(intent.id)}/resolve`,
    headers: headers(),
    payload: resolution,
  });
  assert.equal(resolutionReplay.statusCode, 200, resolutionReplay.body);
  assert.deepEqual(resolutionReplay.json().result, resolved.json().result);

  const changedResolutionReplay = await app.inject({
    method: "POST",
    url: `/shopping/intents/${encodeURIComponent(intent.id)}/resolve`,
    headers: headers(),
    payload: { ...resolution, resolution: "dismissed" },
  });
  assert.equal(changedResolutionReplay.statusCode, 409, changedResolutionReplay.body);

  const activeAfterResolve = await app.inject({ method: "GET", url: "/shopping/intents", headers: headers() });
  assert.deepEqual(activeAfterResolve.json().intents, []);
  const history = await app.inject({ method: "GET", url: "/shopping/intents?includeResolved=true", headers: headers() });
  assert.equal(history.json().intents[0]?.id, intent.id);

  const purchases = await db.query<{ count: number } & Record<string, unknown>>(
    "SELECT count(*)::int AS count FROM purchases WHERE household_id=$1",
    [householdOne],
  );
  assert.equal(purchases.rows[0]?.count, 0);
});

test("concurrent household manual additions keep one active intent and preserve retry identities", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  await db.query(
    "INSERT INTO household_memberships(household_id,member_id) VALUES($1,$2)",
    [householdOne, memberTwo],
  );

  const payloads = [
    { operationId: "shopping-concurrent-manual-a", productId: "product:shopping-milk", quantity: { value: 1, unit: "l" }, note: "First request" },
    { operationId: "shopping-concurrent-manual-b", productId: "product:shopping-milk", quantity: { value: 2, unit: "l" }, note: "Second request" },
  ];
  const responses = await Promise.all(payloads.map((payload, index) => app.inject({
    method: "POST",
    url: "/shopping/intents",
    headers: headers(householdOne, index === 0 ? memberOne : memberTwo),
    payload,
  })));
  assert.deepEqual(responses.map((response) => response.statusCode).sort(), [200, 409]);

  const acceptedIndex = responses.findIndex((response) => response.statusCode === 200);
  const rejectedIndex = 1 - acceptedIndex;
  const accepted = responses[acceptedIndex]!;
  assert.match(responses[rejectedIndex]!.body, /already on the Shopping list/);
  const intent = accepted.json<{ result: { intents: Array<{ id: string; origin: { note: string }; quantity: { value: number } }> } }>()
    .result.intents[0]!;
  assert.equal(intent.origin.note, payloads[acceptedIndex]!.note);
  assert.equal(intent.quantity.value, payloads[acceptedIndex]!.quantity.value);

  const replay = await app.inject({
    method: "POST", url: "/shopping/intents",
    headers: headers(householdOne, acceptedIndex === 0 ? memberOne : memberTwo),
    payload: payloads[acceptedIndex],
  });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json(), accepted.json());

  const active = await app.inject({ method: "GET", url: "/shopping/intents", headers: headers() });
  assert.deepEqual(active.json<{ intents: Array<{ id: string }> }>().intents.map((item) => item.id), [intent.id]);
  const operations = await db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM operation_intents WHERE household_id=$1",
    [householdOne],
  );
  assert.equal(operations.rows[0]?.count, 1);

  const otherHousehold = await app.inject({
    method: "POST", url: "/shopping/intents", headers: headers(householdTwo, memberTwo),
    payload: { operationId: "shopping-concurrent-manual-c", productId: "product:shopping-milk" },
  });
  assert.equal(otherHousehold.statusCode, 200, otherHousehold.body);

  const resolved = await app.inject({
    method: "POST", url: `/shopping/intents/${encodeURIComponent(intent.id)}/resolve`,
    headers: headers(),
    payload: { operationId: "shopping-concurrent-resolve", resolution: "completed" },
  });
  assert.equal(resolved.statusCode, 200, resolved.body);
  const reattempt = await app.inject({
    method: "POST", url: "/shopping/intents",
    headers: headers(householdOne, rejectedIndex === 0 ? memberOne : memberTwo),
    payload: payloads[rejectedIndex],
  });
  assert.equal(reattempt.statusCode, 200, reattempt.body);
});

test("recipe shopping materialization preserves shortage provenance and does not prune deliberate user intent", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  await db.query(
    `INSERT INTO stock_lots(id, household_id, product_id, purchase_line_id, acquired_quantity, remaining_quantity, normalized_unit)
     VALUES('lot:shopping-milk',$1,'product:shopping-milk',NULL,200,200,'ml')`,
    [householdOne],
  );
  await db.query(
    `INSERT INTO product_unit_preferences(household_id, product_id, preferred_use_unit, preferred_shopping_unit)
     VALUES($1,'product:shopping-milk',NULL,'l')`,
    [householdOne],
  );

  const recipeId = "recipe:shopping-breakfast";
  const recipe = await app.inject({
    method: "PUT",
    url: `/recipes/${encodeURIComponent(recipeId)}/versions/1`,
    headers: headers(),
    payload: {
      name: "Breakfast milk",
      servings: 2,
      ingredients: [{
        id: "milk",
        kind: "product",
        productId: "product:shopping-milk",
        quantity: { value: 300, unit: "ml" },
      }],
    },
  });
  assert.equal(recipe.statusCode, 200, recipe.body);

  const explicit = await app.inject({
    method: "POST",
    url: "/shopping/intents",
    headers: headers(),
    payload: { operationId: "shopping-explicit-keep-0001", productId: "product:shopping-milk", note: "Always keep spare milk" },
  });
  assert.equal(explicit.statusCode, 200, explicit.body);
  const explicitId = explicit.json().result.intents[0].id as string;

  const materializePayload = {
    operationId: "shopping-recipe-0001",
    servings: 2,
    eventAt: "2026-11-21T14:00:00.000Z",
  };
  const materialized = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent(recipeId)}/versions/1/shopping-intents`,
    headers: headers(),
    payload: materializePayload,
  });
  assert.equal(materialized.statusCode, 200, materialized.body);
  const recipeIntent = materialized.json<{ result: { intents: Array<{
    quantity: { value: number; unit: string };
    quantityStatus: string;
    origin: {
      kind: string;
      contributions: Array<{
        recipe: { id: string; version: number };
        servings: number;
        scale: number;
        ingredientPath: string[];
        shoppingConversion: { path: Array<{ edgeId: string }> };
      }>;
    };
  }> } }>().result.intents[0]!;
  assert.deepEqual(recipeIntent.quantity, { value: 0.1, unit: "l" });
  assert.equal(recipeIntent.quantityStatus, "exact");
  assert.equal(recipeIntent.origin.kind, "recipe");
  assert.deepEqual(recipeIntent.origin.contributions[0]?.recipe, { id: recipeId, version: 1 });
  assert.equal(recipeIntent.origin.contributions[0]?.servings, 2);
  assert.equal(recipeIntent.origin.contributions[0]?.scale, 1);
  assert.deepEqual(recipeIntent.origin.contributions[0]?.ingredientPath, ["milk"]);
  assert.equal(recipeIntent.origin.contributions[0]?.shoppingConversion.path[0]?.edgeId, "metric:ml:l");

  const nestedRecipeId = "recipe:shopping-sauce";
  const nestedRecipe = await app.inject({
    method: "PUT",
    url: `/recipes/${encodeURIComponent(nestedRecipeId)}/versions/1`,
    headers: headers(),
    payload: {
      name: "Milk sauce",
      servings: 1,
      ingredients: [{
        id: "milk",
        kind: "product",
        productId: "product:shopping-milk",
        quantity: { value: 300, unit: "ml" },
      }],
    },
  });
  assert.equal(nestedRecipe.statusCode, 200, nestedRecipe.body);
  const secondRecipeId = "recipe:shopping-dinner";
  const secondRecipe = await app.inject({
    method: "PUT",
    url: `/recipes/${encodeURIComponent(secondRecipeId)}/versions/1`,
    headers: headers(),
    payload: {
      name: "Dinner with sauce",
      servings: 2,
      ingredients: [{
        id: "sauce",
        kind: "recipe",
        recipeId: nestedRecipeId,
        recipeVersion: 1,
        servings: 1,
      }],
    },
  });
  assert.equal(secondRecipe.statusCode, 200, secondRecipe.body);

  const secondMaterialization = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent(secondRecipeId)}/versions/1/shopping-intents`,
    headers: headers(),
    payload: {
      operationId: "shopping-recipe-0002",
      servings: 2,
      eventAt: "2026-11-21T14:05:00.000Z",
    },
  });
  assert.equal(secondMaterialization.statusCode, 200, secondMaterialization.body);
  const mergedRecipeIntent = secondMaterialization.json<{ result: { intents: Array<{
    id: string;
    quantity: { value: number; unit: string };
    quantityStatus: string;
    origin: { contributions: Array<{
      recipe: { id: string; version: number };
      ingredientPath: string[];
    }> };
  }> } }>().result.intents[0]!;
  assert.equal(mergedRecipeIntent.id, materialized.json().result.intents[0].id);
  assert.deepEqual(mergedRecipeIntent.quantity, { value: 0.2, unit: "l" });
  assert.equal(mergedRecipeIntent.quantityStatus, "exact");
  assert.deepEqual(
    mergedRecipeIntent.origin.contributions.map((contribution) => contribution.recipe),
    [{ id: recipeId, version: 1 }, { id: secondRecipeId, version: 1 }],
  );
  assert.deepEqual(
    mergedRecipeIntent.origin.contributions.map((contribution) => contribution.ingredientPath),
    [["milk"], ["sauce", "milk"]],
  );

  const secondReplay = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent(secondRecipeId)}/versions/1/shopping-intents`,
    headers: headers(),
    payload: {
      operationId: "shopping-recipe-0002",
      servings: 2,
      eventAt: "2026-11-21T14:05:00.000Z",
    },
  });
  assert.equal(secondReplay.statusCode, 200, secondReplay.body);
  assert.deepEqual(secondReplay.json().result, secondMaterialization.json().result);

  const replay = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent(recipeId)}/versions/1/shopping-intents`,
    headers: headers(),
    payload: materializePayload,
  });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json().result, materialized.json().result);

  const changedReplay = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent(recipeId)}/versions/1/shopping-intents`,
    headers: headers(),
    payload: { ...materializePayload, servings: 1 },
  });
  assert.equal(changedReplay.statusCode, 409, changedReplay.body);

  await db.query(
    `UPDATE stock_lots
        SET acquired_quantity=300, remaining_quantity=300
      WHERE id='lot:shopping-milk' AND household_id=$1`,
    [householdOne],
  );
  const nowCovered = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent(recipeId)}/versions/1/shopping-intents`,
    headers: headers(),
    payload: { operationId: "shopping-recipe-0003", servings: 2 },
  });
  assert.equal(nowCovered.statusCode, 200, nowCovered.body);
  assert.deepEqual(nowCovered.json().result.intents, []);

  const active = await app.inject({ method: "GET", url: "/shopping/intents", headers: headers() });
  const activeIds = active.json<{ intents: Array<{ id: string }> }>().intents.map((item) => item.id);
  assert(activeIds.includes(explicitId));
  assert.equal(activeIds.length, 2);
});

test("recipe shopping persists an incomplete quantity with its known target unit and evidence", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  await db.query(
    `INSERT INTO product_unit_preferences(household_id, product_id, preferred_use_unit, preferred_shopping_unit)
     VALUES($1,'product:shopping-eggs',NULL,'g')`,
    [householdOne],
  );

  const recipeId = "recipe:shopping-eggs";
  const recipe = await app.inject({
    method: "PUT",
    url: `/recipes/${encodeURIComponent(recipeId)}/versions/1`,
    headers: headers(),
    payload: {
      name: "Egg breakfast",
      servings: 1,
      ingredients: [{
        id: "egg",
        kind: "product",
        productId: "product:shopping-eggs",
        quantity: { value: 1, unit: "piece" },
      }],
    },
  });
  assert.equal(recipe.statusCode, 200, recipe.body);

  const materialized = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent(recipeId)}/versions/1/shopping-intents`,
    headers: headers(),
    payload: { operationId: "shopping-recipe-incomplete-0001", servings: 1 },
  });
  assert.equal(materialized.statusCode, 200, materialized.body);
  const intent = materialized.json().result.intents[0];
  assert.equal(intent.quantity, null);
  assert.equal(intent.unit, "g");
  assert.equal(intent.quantityStatus, "incomplete");
  assert.equal(intent.origin.targetUnit, "g");
  assert.equal(intent.origin.contributions[0].shoppingConversion.status, "incomplete");
  assert.equal(intent.origin.contributions[0].availability.missing.value, 1);
  assert.equal(intent.origin.contributions[0].availability.missing.unit, "piece");

  const knownRecipeId = "recipe:shopping-eggs-weight";
  const knownRecipe = await app.inject({
    method: "PUT",
    url: `/recipes/${encodeURIComponent(knownRecipeId)}/versions/1`,
    headers: headers(),
    payload: {
      name: "Egg mix by weight",
      servings: 1,
      ingredients: [{
        id: "egg-weight",
        kind: "product",
        productId: "product:shopping-eggs",
        quantity: { value: 100, unit: "g" },
      }],
    },
  });
  assert.equal(knownRecipe.statusCode, 200, knownRecipe.body);
  const knownMaterialized = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent(knownRecipeId)}/versions/1/shopping-intents`,
    headers: headers(),
    payload: { operationId: "shopping-recipe-incomplete-0002", servings: 1 },
  });
  assert.equal(knownMaterialized.statusCode, 200, knownMaterialized.body);
  const knownIntent = knownMaterialized.json().result.intents[0];
  assert.notEqual(knownIntent.id, intent.id);
  assert.deepEqual(knownIntent.quantity, { value: 100, unit: "g" });
  assert.equal(knownIntent.quantityStatus, "exact");

  const active = await app.inject({ method: "GET", url: "/shopping/intents", headers: headers() });
  assert.equal(active.statusCode, 200, active.body);
  const recipeIntents = active.json().intents.filter((item: { origin: { kind: string } }) => item.origin.kind === "recipe");
  assert.equal(recipeIntents.length, 2);
  const storedIncomplete = recipeIntents.find((item: { id: string }) => item.id === intent.id);
  const storedKnown = recipeIntents.find((item: { id: string }) => item.id === knownIntent.id);
  assert.equal(storedIncomplete?.quantity, null);
  assert.deepEqual(storedKnown?.quantity, { value: 100, unit: "g" });
});

test("concurrent compatible recipe shopping materialization converges on one active intent", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  await db.query(
    `INSERT INTO product_unit_preferences(household_id, product_id, preferred_use_unit, preferred_shopping_unit)
     VALUES($1,'product:shopping-milk',NULL,'l')`,
    [householdOne],
  );

  const recipes = [
    { id: "recipe:shopping-concurrent-a", quantity: 300 },
    { id: "recipe:shopping-concurrent-b", quantity: 400 },
  ];
  for (const recipe of recipes) {
    const saved = await app.inject({
      method: "PUT",
      url: `/recipes/${encodeURIComponent(recipe.id)}/versions/1`,
      headers: headers(),
      payload: {
        name: recipe.id,
        servings: 1,
        ingredients: [{
          id: "milk",
          kind: "product",
          productId: "product:shopping-milk",
          quantity: { value: recipe.quantity, unit: "ml" },
        }],
      },
    });
    assert.equal(saved.statusCode, 200, saved.body);
  }

  const requests = recipes.map((recipe, index) => ({
    method: "POST" as const,
    url: `/recipes/${encodeURIComponent(recipe.id)}/versions/1/shopping-intents`,
    headers: headers(),
    payload: {
      operationId: `shopping-recipe-concurrent-000${index + 1}`,
      servings: 1,
      eventAt: `2026-11-21T15:0${index}:00.000Z`,
    },
  }));
  const materialized = await Promise.all(requests.map((request) => app.inject(request)));
  assert.deepEqual(materialized.map((response) => response.statusCode), [200, 200]);
  const resultIds = materialized.map((response) => response.json().result.intents[0].id as string);
  assert.equal(new Set(resultIds).size, 1);

  const active = await app.inject({ method: "GET", url: "/shopping/intents", headers: headers() });
  assert.equal(active.statusCode, 200, active.body);
  const intents = active.json().intents;
  assert.equal(intents.length, 1);
  assert.deepEqual(intents[0].quantity, { value: 0.7, unit: "l" });
  assert.equal(intents[0].quantityStatus, "exact");
  assert.deepEqual(
    intents[0].origin.contributions
      .map((contribution: { recipe: { id: string } }) => contribution.recipe.id)
      .sort(),
    recipes.map((recipe) => recipe.id).sort(),
  );

  const replay = await app.inject(requests[0]!);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json().result, materialized[0]!.json().result);
  const afterReplay = await app.inject({ method: "GET", url: "/shopping/intents", headers: headers() });
  assert.deepEqual(afterReplay.json().intents[0].quantity, { value: 0.7, unit: "l" });
});

test("depletion movements can be explicitly materialized once with durable provenance", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  await db.query(
    `INSERT INTO stock_lots
      (id, household_id, product_id, acquired_quantity, remaining_quantity, normalized_unit, created_at)
     VALUES('lot:shopping-eggs',$1,'product:shopping-eggs',6,6,'piece','2026-11-21T09:00:00.000Z')`,
    [householdOne],
  );

  const consumed = await app.inject({
    method: "POST",
    url: "/lots/lot%3Ashopping-eggs/action",
    headers: headers(),
    payload: {
      operationId: "shopping-deplete-consume-0001",
      kind: "consume",
      expectedRemaining: 6,
      quantity: 2,
      unit: "piece",
      eventAt: "2026-11-21T10:00:00.000Z",
    },
  });
  assert.equal(consumed.statusCode, 200, consumed.body);
  const movementId = consumed.json().result.movementId as string;

  const foreign = await app.inject({
    method: "POST",
    url: `/movements/${encodeURIComponent(movementId)}/shopping-intent`,
    headers: headers(householdTwo, memberTwo),
    payload: { operationId: "shopping-deplete-foreign-0001" },
  });
  assert.equal(foreign.statusCode, 404, foreign.body);

  const materializePayload = {
    operationId: "shopping-deplete-create-0001",
    note: "Replace the eggs we used",
    eventAt: "2026-11-21T10:05:00.000Z",
  };
  const created = await app.inject({
    method: "POST",
    url: `/movements/${encodeURIComponent(movementId)}/shopping-intent`,
    headers: headers(),
    payload: materializePayload,
  });
  assert.equal(created.statusCode, 200, created.body);
  const intent = created.json().result.intents[0];
  assert.equal(intent.productId, "product:shopping-eggs");
  assert.equal(intent.sourceMovementId, movementId);
  assert.deepEqual(intent.quantity, { value: 2, unit: "piece" });
  assert.equal(intent.quantityStatus, "exact");
  assert.equal(intent.origin.kind, "depletion_event");
  assert.equal(intent.origin.householdId, householdOne);
  assert.deepEqual(intent.origin.sourceMovement, {
    id: movementId,
    lotId: "lot:shopping-eggs",
    productId: "product:shopping-eggs",
    kind: "consume",
    quantity: { value: 2, unit: "piece" },
    occurredAt: "2026-11-21T10:00:00.000Z",
  });
  assert.equal(intent.origin.materialization.memberId, memberOne);
  assert.equal(intent.origin.materialization.note, materializePayload.note);

  const replay = await app.inject({
    method: "POST",
    url: `/movements/${encodeURIComponent(movementId)}/shopping-intent`,
    headers: headers(),
    payload: materializePayload,
  });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json().result, created.json().result);

  const changedReplay = await app.inject({
    method: "POST",
    url: `/movements/${encodeURIComponent(movementId)}/shopping-intent`,
    headers: headers(),
    payload: { ...materializePayload, note: "Different note" },
  });
  assert.equal(changedReplay.statusCode, 409, changedReplay.body);

  const duplicateSource = await app.inject({
    method: "POST",
    url: `/movements/${encodeURIComponent(movementId)}/shopping-intent`,
    headers: headers(),
    payload: { operationId: "shopping-deplete-create-0002" },
  });
  assert.equal(duplicateSource.statusCode, 409, duplicateSource.body);

  const resolved = await app.inject({
    method: "POST",
    url: `/shopping/intents/${encodeURIComponent(intent.id)}/resolve`,
    headers: headers(),
    payload: {
      operationId: "shopping-deplete-resolve-0001",
      resolution: "completed",
      eventAt: "2026-11-21T10:10:00.000Z",
    },
  });
  assert.equal(resolved.statusCode, 200, resolved.body);
  assert.equal(resolved.json().result.intent.resolution, "completed");
  const purchases = await db.query<{ count: number | string } & Record<string, unknown>>(
    "SELECT count(*)::int AS count FROM purchases WHERE household_id=$1",
    [householdOne],
  );
  assert.equal(Number(purchases.rows[0]?.count ?? 0), 0);

  const discarded = await app.inject({
    method: "POST",
    url: "/lots/lot%3Ashopping-eggs/action",
    headers: headers(),
    payload: {
      operationId: "shopping-deplete-discard-0001",
      kind: "discard",
      expectedRemaining: 4,
      quantity: 1,
      unit: "piece",
      eventAt: "2026-11-21T10:20:00.000Z",
    },
  });
  assert.equal(discarded.statusCode, 200, discarded.body);
  const discardedMovementId = discarded.json().result.movementId as string;
  const undone = await app.inject({
    method: "POST",
    url: `/movements/${encodeURIComponent(discardedMovementId)}/undo`,
    headers: headers(),
    payload: { operationId: "shopping-deplete-undo-0001", eventAt: "2026-11-21T10:25:00.000Z" },
  });
  assert.equal(undone.statusCode, 200, undone.body);
  const reversalMovementId = undone.json().result.movementId as string;

  const reversedSource = await app.inject({
    method: "POST",
    url: `/movements/${encodeURIComponent(discardedMovementId)}/shopping-intent`,
    headers: headers(),
    payload: { operationId: "shopping-deplete-reversed-0001" },
  });
  assert.equal(reversedSource.statusCode, 409, reversedSource.body);

  const reversalSource = await app.inject({
    method: "POST",
    url: `/movements/${encodeURIComponent(reversalMovementId)}/shopping-intent`,
    headers: headers(),
    payload: { operationId: "shopping-deplete-reversal-0001" },
  });
  assert.equal(reversalSource.statusCode, 400, reversalSource.body);

  const correctedDown = await app.inject({
    method: "POST",
    url: "/lots/lot%3Ashopping-eggs/correct",
    headers: headers(),
    payload: {
      operationId: "shopping-deplete-correct-down-0001",
      expectedRemaining: 4,
      correctedRemaining: 2,
      unit: "piece",
      eventAt: "2026-11-21T10:30:00.000Z",
    },
  });
  assert.equal(correctedDown.statusCode, 200, correctedDown.body);
  const correctedDownMovementId = correctedDown.json().result.movementId as string;
  const correctionIntent = await app.inject({
    method: "POST",
    url: `/movements/${encodeURIComponent(correctedDownMovementId)}/shopping-intent`,
    headers: headers(),
    payload: {
      operationId: "shopping-deplete-correction-0001",
      quantity: { value: 6, unit: "piece" },
      eventAt: "2026-11-21T10:35:00.000Z",
    },
  });
  assert.equal(correctionIntent.statusCode, 200, correctionIntent.body);
  assert.deepEqual(correctionIntent.json().result.intents[0].quantity, { value: 6, unit: "piece" });
  assert.equal(correctionIntent.json().result.intents[0].origin.sourceMovement.correctionDelta, -2);

  const correctedUp = await app.inject({
    method: "POST",
    url: "/lots/lot%3Ashopping-eggs/correct",
    headers: headers(),
    payload: {
      operationId: "shopping-deplete-correct-up-0001",
      expectedRemaining: 2,
      correctedRemaining: 3,
      unit: "piece",
      eventAt: "2026-11-21T10:40:00.000Z",
    },
  });
  assert.equal(correctedUp.statusCode, 200, correctedUp.body);
  const correctedUpMovementId = correctedUp.json().result.movementId as string;
  const positiveCorrection = await app.inject({
    method: "POST",
    url: `/movements/${encodeURIComponent(correctedUpMovementId)}/shopping-intent`,
    headers: headers(),
    payload: { operationId: "shopping-deplete-positive-0001" },
  });
  assert.equal(positiveCorrection.statusCode, 400, positiveCorrection.body);
});
