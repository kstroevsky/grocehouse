import assert from "node:assert/strict";
import test from "node:test";
import type { Database } from "../../db/client.js";
import { createTestServer } from "../../testing/testServer.js";

const householdOne = "household:recipes-one";
const householdTwo = "household:recipes-two";
const memberOne = "member:recipes-one";
const memberTwo = "member:recipes-two";

function headers(householdId: string, memberId: string) {
  return {
    "x-groceries-household-id": householdId,
    "x-groceries-member-id": memberId,
  };
}

async function seed(db: Database) {
  await db.query(
    `INSERT INTO households(id, display_name)
     VALUES($1,'Recipes household one'),($2,'Recipes household two')`,
    [householdOne, householdTwo],
  );
  await db.query(
    `INSERT INTO members(id, display_name)
     VALUES($1,'Recipes member one'),($2,'Recipes member two')`,
    [memberOne, memberTwo],
  );
  await db.query(
    `INSERT INTO household_memberships(household_id, member_id)
     VALUES($1,$3),($2,$4)`,
    [householdOne, householdTwo, memberOne, memberTwo],
  );
  await db.query(
    `INSERT INTO products(id, kind, display_name, owner_household_id)
     VALUES
       ('product:recipe-flour','generic','Flour',NULL),
       ('product:recipe-milk','generic','Milk',NULL),
       ('product:recipe-oat-milk','generic','Oat milk',NULL),
       ('product:recipe-private','generic','Private ingredient',$1)`,
    [householdOne],
  );
}

function pancakePayload(name = "Pancakes") {
  return {
    name,
    servings: 2,
    ingredients: [
      {
        id: "flour",
        kind: "product",
        productId: "product:recipe-flour",
        quantity: { value: 200, unit: "g" },
      },
      {
        id: "milk",
        kind: "product",
        productId: "product:recipe-milk",
        quantity: { value: 300, unit: "ml" },
        substitutions: [{
          id: "oat-milk",
          productId: "product:recipe-oat-milk",
          quantity: { value: 300, unit: "ml" },
          status: "estimated",
          provenance: { kind: "recipe_author", note: "1:1 works in this recipe" },
        }],
      },
    ],
  };
}

test("recipe versions persist ingredients, substitutions, nesting, and latest summaries", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  const access = headers(householdOne, memberOne);
  const pancakeUrl = `/recipes/${encodeURIComponent("recipe:pancakes")}/versions/1`;

  const created = await app.inject({ method: "PUT", url: pancakeUrl, headers: access, payload: pancakePayload() });
  assert.equal(created.statusCode, 200, created.body);
  assert.equal(created.json().created, true);
  assert.deepEqual(created.json().recipe, { id: "recipe:pancakes", version: 1, ...pancakePayload() });

  const nestedPayload = {
    name: "Pancake breakfast",
    servings: 2,
    ingredients: [{
      id: "pancakes",
      kind: "recipe",
      recipeId: "recipe:pancakes",
      recipeVersion: 1,
      servings: 2,
    }],
  };
  const nestedUrl = `/recipes/${encodeURIComponent("recipe:breakfast")}/versions/1`;
  const nested = await app.inject({ method: "PUT", url: nestedUrl, headers: access, payload: nestedPayload });
  assert.equal(nested.statusCode, 200, nested.body);

  const versionTwo = await app.inject({
    method: "PUT",
    url: `/recipes/${encodeURIComponent("recipe:pancakes")}/versions/2`,
    headers: access,
    payload: pancakePayload("Better pancakes"),
  });
  assert.equal(versionTwo.statusCode, 200, versionTwo.body);

  const latest = await app.inject({ method: "GET", url: `/recipes/${encodeURIComponent("recipe:pancakes")}`, headers: access });
  assert.equal(latest.statusCode, 200, latest.body);
  assert.equal(latest.json().recipe.version, 2);
  assert.equal(latest.json().recipe.name, "Better pancakes");

  const firstVersion = await app.inject({ method: "GET", url: pancakeUrl, headers: access });
  assert.equal(firstVersion.statusCode, 200, firstVersion.body);
  assert.equal(firstVersion.json().recipe.name, "Pancakes");
  assert.equal(firstVersion.json().recipe.ingredients[1]?.substitutions[0]?.provenance.note, "1:1 works in this recipe");

  const list = await app.inject({ method: "GET", url: "/recipes", headers: access });
  assert.equal(list.statusCode, 200, list.body);
  assert.deepEqual(list.json().recipes, [
    { id: "recipe:pancakes", version: 2, name: "Better pancakes", servings: 2 },
    { id: "recipe:breakfast", version: 1, name: "Pancake breakfast", servings: 2 },
  ]);

  const history = await app.inject({
    method: "GET", url: `/recipes/${encodeURIComponent("recipe:pancakes")}/versions`, headers: access,
  });
  assert.equal(history.statusCode, 200, history.body);
  assert.deepEqual(history.json().versions, [
    { id: "recipe:pancakes", version: 2, name: "Better pancakes", servings: 2 },
    { id: "recipe:pancakes", version: 1, name: "Pancakes", servings: 2 },
  ]);
});

test("recipe version writes are retry-safe and immutable", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  const access = headers(householdOne, memberOne);
  const url = `/recipes/${encodeURIComponent("recipe:pancakes")}/versions/1`;

  const first = await app.inject({ method: "PUT", url, headers: access, payload: pancakePayload() });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json().created, true);

  const replay = await app.inject({ method: "PUT", url, headers: access, payload: pancakePayload() });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal(replay.json().created, false);

  const changed = await app.inject({ method: "PUT", url, headers: access, payload: pancakePayload("Changed in place") });
  assert.equal(changed.statusCode, 409, changed.body);

  const stored = await app.inject({ method: "GET", url, headers: access });
  assert.equal(stored.statusCode, 200, stored.body);
  assert.equal(stored.json().recipe.name, "Pancakes");
});

test("recipe access and references remain household scoped", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  const one = headers(householdOne, memberOne);
  const two = headers(householdTwo, memberTwo);
  const url = `/recipes/${encodeURIComponent("recipe:private")}/versions/1`;

  const privateRecipe = {
    name: "Private recipe",
    servings: 1,
    ingredients: [{
      id: "private",
      kind: "product",
      productId: "product:recipe-private",
      quantity: { value: 1, unit: "piece" },
    }],
  };
  const created = await app.inject({ method: "PUT", url, headers: one, payload: privateRecipe });
  assert.equal(created.statusCode, 200, created.body);

  const hidden = await app.inject({ method: "GET", url, headers: two });
  assert.equal(hidden.statusCode, 404, hidden.body);

  const hiddenHistory = await app.inject({
    method: "GET", url: `/recipes/${encodeURIComponent("recipe:private")}/versions`, headers: two,
  });
  assert.equal(hiddenHistory.statusCode, 404, hiddenHistory.body);
  const ownHistory = await app.inject({
    method: "GET", url: `/recipes/${encodeURIComponent("recipe:private")}/versions`, headers: one,
  });
  assert.equal(ownHistory.statusCode, 200, ownHistory.body);
  assert.deepEqual(ownHistory.json().versions.map((recipe: { version: number }) => recipe.version), [1]);
  const missingHistory = await app.inject({
    method: "GET", url: "/recipes/unknown/versions", headers: one,
  });
  assert.equal(missingHistory.statusCode, 404, missingHistory.body);
  const blankHistory = await app.inject({
    method: "GET", url: "/recipes/%20/versions", headers: one,
  });
  assert.equal(blankHistory.statusCode, 400, blankHistory.body);
  const invalidHistory = await app.inject({
    method: "GET", url: `/recipes/${"x".repeat(201)}/versions`, headers: one,
  });
  assert.equal(invalidHistory.statusCode, 414, invalidHistory.body);

  const foreignProduct = await app.inject({
    method: "PUT",
    url: `/recipes/${encodeURIComponent("recipe:foreign-product")}/versions/1`,
    headers: two,
    payload: privateRecipe,
  });
  assert.equal(foreignProduct.statusCode, 404, foreignProduct.body);

  const missingSubrecipe = await app.inject({
    method: "PUT",
    url: `/recipes/${encodeURIComponent("recipe:missing-nested")}/versions/1`,
    headers: one,
    payload: {
      name: "Missing nested",
      servings: 1,
      ingredients: [{
        id: "nested",
        kind: "recipe",
        recipeId: "recipe:does-not-exist",
        recipeVersion: 1,
        servings: 1,
      }],
    },
  });
  assert.equal(missingSubrecipe.statusCode, 400, missingSubrecipe.body);
});

test("duplicate recipe row identifiers are rejected at the request boundary", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  const access = headers(householdOne, memberOne);

  const duplicateIngredients = await app.inject({
    method: "PUT",
    url: `/recipes/${encodeURIComponent("recipe:duplicates")}/versions/1`,
    headers: access,
    payload: {
      name: "Duplicates",
      servings: 1,
      ingredients: [
        { id: "same", kind: "product", productId: "product:recipe-flour", quantity: { value: 1, unit: "g" } },
        { id: "same", kind: "product", productId: "product:recipe-milk", quantity: { value: 1, unit: "ml" } },
      ],
    },
  });
  assert.equal(duplicateIngredients.statusCode, 400, duplicateIngredients.body);

  const duplicateSubstitutions = await app.inject({
    method: "PUT",
    url: `/recipes/${encodeURIComponent("recipe:duplicate-subs")}/versions/1`,
    headers: access,
    payload: {
      name: "Duplicate substitutions",
      servings: 1,
      ingredients: [{
        id: "milk",
        kind: "product",
        productId: "product:recipe-milk",
        quantity: { value: 100, unit: "ml" },
        substitutions: [
          {
            id: "same",
            productId: "product:recipe-oat-milk",
            quantity: { value: 100, unit: "ml" },
            status: "estimated",
            provenance: { kind: "user" },
          },
          {
            id: "same",
            productId: "product:recipe-oat-milk",
            quantity: { value: 110, unit: "ml" },
            status: "estimated",
            provenance: { kind: "user" },
          },
        ],
      }],
    },
  });
  assert.equal(duplicateSubstitutions.statusCode, 400, duplicateSubstitutions.body);
});
