import assert from "node:assert/strict";
import test from "node:test";
import type { Database } from "./db/client.js";
import { createTestServer } from "./testServer.js";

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
    payload: { operationId: "shopping-recipe-0002", servings: 2 },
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
});
