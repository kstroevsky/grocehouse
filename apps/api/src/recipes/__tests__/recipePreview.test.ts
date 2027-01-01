import assert from "node:assert/strict";
import test from "node:test";
import type { Database } from "../../db/client.js";
import { createTestServer } from "../../testing/testServer.js";

const householdOne = "household:recipe-preview-one";
const householdTwo = "household:recipe-preview-two";
const memberOne = "member:recipe-preview-one";
const memberTwo = "member:recipe-preview-two";

function headers(householdId = householdOne, memberId = memberOne) {
  return {
    "x-groceries-household-id": householdId,
    "x-groceries-member-id": memberId,
  };
}

async function seed(db: Database) {
  await db.query(
    `INSERT INTO households(id, display_name)
     VALUES($1,'Recipe preview one'),($2,'Recipe preview two')`,
    [householdOne, householdTwo],
  );
  await db.query(
    `INSERT INTO members(id, display_name)
     VALUES($1,'Recipe preview member one'),($2,'Recipe preview member two')`,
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
       ('product:preview-flour','generic','Flour',NULL),
       ('product:preview-milk','generic','Milk',NULL),
       ('product:preview-oat','generic','Oat milk',NULL),
       ('product:preview-private-two','generic','Private two',$1)`,
    [householdTwo],
  );
}

async function addLot(
  db: Database,
  args: { id: string; productId: string; remaining: number; unit: "piece" | "g" | "ml" },
) {
  await db.query(
    `INSERT INTO stock_lots(
       id, product_id, purchase_line_id, acquired_quantity, remaining_quantity, normalized_unit, household_id
     ) VALUES($1,$2,NULL,$3,$3,$4,$5)`,
    [args.id, args.productId, args.remaining, args.unit, householdOne],
  );
}

async function saveRecipe(
  app: Awaited<ReturnType<typeof createTestServer>>["app"],
  recipeId: string,
  payload: Record<string, unknown>,
) {
  const response = await app.inject({
    method: "PUT",
    url: `/recipes/${encodeURIComponent(recipeId)}/versions/1`,
    headers: headers(),
    payload,
  });
  assert.equal(response.statusCode, 200, response.body);
}

test("recipe preview compares recursive demand against edible stock without double-counting lots", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);

  await saveRecipe(app, "recipe:preview-sauce", {
    name: "Sauce",
    servings: 1,
    ingredients: [{
      id: "milk",
      kind: "product",
      productId: "product:preview-milk",
      quantity: { value: 200, unit: "ml" },
    }],
  });
  await saveRecipe(app, "recipe:preview-main", {
    name: "Main recipe",
    servings: 2,
    ingredients: [
      {
        id: "flour",
        kind: "product",
        productId: "product:preview-flour",
        quantity: { value: 500, unit: "g" },
      },
      {
        id: "milk",
        kind: "product",
        productId: "product:preview-milk",
        quantity: { value: 300, unit: "ml" },
      },
      {
        id: "sauce",
        kind: "recipe",
        recipeId: "recipe:preview-sauce",
        recipeVersion: 1,
        servings: 1,
      },
    ],
  });

  const preferences = await app.inject({
    method: "PUT",
    url: `/products/${encodeURIComponent("product:preview-flour")}/unit-preferences`,
    headers: headers(),
    payload: { preferredUseUnit: "kg", preferredShoppingUnit: "kg" },
  });
  assert.equal(preferences.statusCode, 200, preferences.body);
  const milkPreferences = await app.inject({
    method: "PUT",
    url: `/products/${encodeURIComponent("product:preview-milk")}/unit-preferences`,
    headers: headers(),
    payload: { preferredUseUnit: null, preferredShoppingUnit: "l" },
  });
  assert.equal(milkPreferences.statusCode, 200, milkPreferences.body);

  await addLot(db, { id: "lot:preview-flour", productId: "product:preview-flour", remaining: 750, unit: "g" });
  await addLot(db, { id: "lot:preview-milk", productId: "product:preview-milk", remaining: 400, unit: "ml" });
  await addLot(db, { id: "lot:preview-milk-spoiled", productId: "product:preview-milk", remaining: 100, unit: "ml" });
  const spoiled = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent("lot:preview-milk-spoiled")}/freshness-assessment`,
    headers: headers(),
    payload: { operationId: "preview-spoiled-0001", assessment: "spoiled" },
  });
  assert.equal(spoiled.statusCode, 200, spoiled.body);

  const statements: string[] = [];
  const query = db.query.bind(db);
  context.mock.method(db, "query", async (sql: string, params?: unknown[]) => {
    statements.push(sql);
    return query(sql, params);
  });
  const response = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent("recipe:preview-main")}/versions/1/preview`,
    headers: headers(),
    payload: { servings: 2 },
  });
  assert.equal(response.statusCode, 200, response.body);
  const preview = response.json().preview;

  // Flour and both paths to milk must share settings and access checks.
  for (const table of ["product_conversion_edges", "product_unit_preferences", "products"]) {
    assert.equal(statements.filter(sql => sql.includes("FROM " + table + " ") ||
      sql.includes("FROM " + table + "\n")).length, 1, table);
  }
  assert.equal(preview.status, undefined);
  assert.equal(preview.demand.status, "exact");
  assert.equal(preview.availability.status, "exact");
  assert.deepEqual(preview.demand.demands[0].conversion.output, { value: 0.5, unit: "kg" });
  assert.equal(preview.demand.demands[0].conversion.path[0].edgeId, "metric:g:kg");
  assert.deepEqual(preview.availability.demands[0].available, { value: 0.75, unit: "kg" });
  assert.deepEqual(preview.availability.demands[0].missing, { value: 0, unit: "kg" });

  assert.deepEqual(preview.availability.demands[1].ingredientPath, ["milk"]);
  assert.deepEqual(preview.availability.demands[1].missing, { value: 0, unit: "ml" });
  assert.deepEqual(preview.availability.demands[2].ingredientPath, ["sauce", "milk"]);
  assert.deepEqual(preview.availability.demands[2].available, { value: 100, unit: "ml" });
  assert.deepEqual(preview.availability.demands[2].missing, { value: 100, unit: "ml" });
  assert.deepEqual(
    preview.availability.demands.flatMap((item: { candidateLots: Array<{ lotId: string }> }) => item.candidateLots.map((lot) => lot.lotId)),
    ["lot:preview-flour", "lot:preview-milk", "lot:preview-milk"],
  );
  assert.equal(preview.shopping.status, "exact");
  assert.equal(preview.shopping.requirements.length, 1);
  assert.equal(preview.shopping.requirements[0].productId, "product:preview-milk");
  assert.deepEqual(preview.shopping.requirements[0].quantity, { value: 0.1, unit: "l" });
  assert.deepEqual(preview.shopping.requirements[0].contributions[0].ingredientPath, ["sauce", "milk"]);
  assert.equal(preview.shopping.requirements[0].contributions[0].shoppingConversion.path[0].edgeId, "metric:ml:l");
});

test("recipe preview prefers exact product conversion evidence and preserves its provenance", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);

  const productUrl = `/products/${encodeURIComponent("product:preview-flour")}`;
  const edges = [
    {
      id: "piece-ml-estimate",
      fromUnit: "piece",
      toUnit: "ml",
      factor: 200,
      status: "estimated",
      provenance: { kind: "user_measurement", note: "Approximate scoop volume" },
    },
    {
      id: "piece-g-package",
      fromUnit: "piece",
      toUnit: "g",
      factor: 180,
      status: "exact",
      provenance: { kind: "package_label", reference: "package-2026-11" },
    },
    {
      id: "g-ml-manufacturer",
      fromUnit: "g",
      toUnit: "ml",
      factor: 1.1,
      status: "exact",
      provenance: { kind: "manufacturer", reference: "density-sheet" },
    },
  ];
  for (const edge of edges) {
    const saved = await app.inject({
      method: "PUT",
      url: `${productUrl}/conversions`,
      headers: headers(),
      payload: edge,
    });
    assert.equal(saved.statusCode, 200, saved.body);
  }

  const preferences = await app.inject({
    method: "PUT",
    url: `${productUrl}/unit-preferences`,
    headers: headers(),
    payload: { preferredUseUnit: "ml", preferredShoppingUnit: "ml" },
  });
  assert.equal(preferences.statusCode, 200, preferences.body);

  await saveRecipe(app, "recipe:preview-product-conversion", {
    name: "Product conversion",
    servings: 1,
    ingredients: [{
      id: "flour",
      kind: "product",
      productId: "product:preview-flour",
      quantity: { value: 1, unit: "piece" },
    }],
  });
  await addLot(db, {
    id: "lot:preview-flour-converted",
    productId: "product:preview-flour",
    remaining: 198,
    unit: "ml",
  });

  const response = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent("recipe:preview-product-conversion")}/versions/1/preview`,
    headers: headers(),
    payload: { servings: 1 },
  });
  assert.equal(response.statusCode, 200, response.body);
  const preview = response.json().preview;
  const conversion = preview.demand.demands[0].conversion;

  assert.equal(preview.demand.status, "exact");
  assert.equal(conversion.status, "exact");
  assert.equal(conversion.output.unit, "ml");
  assert.ok(Math.abs(conversion.output.value - 198) < 1e-9);
  assert.deepEqual(conversion.path.map((step: { edgeId: string; status: string; provenance: unknown }) => ({
    edgeId: step.edgeId,
    status: step.status,
    provenance: step.provenance,
  })), [
    {
      edgeId: "piece-g-package",
      status: "exact",
      provenance: { kind: "package_label", reference: "package-2026-11" },
    },
    {
      edgeId: "g-ml-manufacturer",
      status: "exact",
      provenance: { kind: "manufacturer", reference: "density-sheet" },
    },
  ]);
  assert.equal(preview.availability.status, "exact");
  assert.deepEqual(preview.availability.demands[0].available, { value: 198, unit: "ml" });
  assert.deepEqual(preview.availability.demands[0].missing, { value: 0, unit: "ml" });
  assert.equal(preview.shopping.status, "exact");
  assert.deepEqual(preview.shopping.requirements, []);
});

test("recipe preview applies explicit substitutions and preserves their uncertainty", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);

  await saveRecipe(app, "recipe:preview-substitution", {
    name: "Substitution",
    servings: 1,
    ingredients: [{
      id: "milk",
      kind: "product",
      productId: "product:preview-milk",
      quantity: { value: 300, unit: "ml" },
      substitutions: [{
        id: "oat",
        productId: "product:preview-oat",
        quantity: { value: 300, unit: "ml" },
        status: "estimated",
        provenance: { kind: "recipe_author", note: "Taste-based replacement" },
      }],
    }],
  });
  await addLot(db, { id: "lot:preview-oat", productId: "product:preview-oat", remaining: 500, unit: "ml" });

  const response = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent("recipe:preview-substitution")}/versions/1/preview`,
    headers: headers(),
    payload: {
      servings: 1,
      overrides: [{ ingredientPath: ["milk"], selection: { kind: "substitution", substitutionId: "oat" } }],
    },
  });
  assert.equal(response.statusCode, 200, response.body);
  const preview = response.json().preview;
  assert.equal(preview.demand.demands[0].productId, "product:preview-oat");
  assert.equal(preview.demand.demands[0].selection, "substitution");
  assert.equal(preview.demand.demands[0].selectionProvenance.note, "Taste-based replacement");
  assert.equal(preview.availability.status, "estimated");
  assert.deepEqual(preview.availability.demands[0].missing, { value: 0, unit: "ml" });
});

test("recipe preview rejects a selected private product from another household", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);

  await saveRecipe(app, "recipe:preview-custom", {
    name: "Custom product",
    servings: 1,
    ingredients: [{
      id: "flour",
      kind: "product",
      productId: "product:preview-flour",
      quantity: { value: 100, unit: "g" },
    }],
  });

  const response = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent("recipe:preview-custom")}/versions/1/preview`,
    headers: headers(),
    payload: {
      servings: 1,
      overrides: [{
        ingredientPath: ["flour"],
        selection: {
          kind: "custom_product",
          productId: "product:preview-private-two",
          status: "exact",
          provenance: { kind: "user" },
        },
        quantity: { value: 100, unit: "g" },
      }],
    },
  });
  assert.equal(response.statusCode, 404, response.body);
});

test("mixed-unit review can reallocate a reserved lot without increasing availability or Shopping coverage", async context => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  const productId = "product:preview-milk";
  await addLot(db, { id: "milk", productId, remaining: 100, unit: "ml" });
  await saveRecipe(app, "mixed", {
    name: "Mixed units", servings: 1,
    ingredients: [
      { id: "first", kind: "product", productId, quantity: { value: 100, unit: "ml" } },
      { id: "second", kind: "product", productId, quantity: { value: 0.1, unit: "l" } },
    ],
  });
  const result = await app.inject({
    method: "POST", url: "/recipes/mixed/versions/1/preview", headers: headers(), payload: { servings: 1 },
  });
  assert.equal(result.statusCode, 200, result.body);
  const preview = result.json().preview;
  const [first, second] = preview.availability.demands;
  assert.equal(first.reviewLots, undefined);
  assert.deepEqual(second.candidateLots, []);
  assert.equal(second.available.value, 0);
  assert.deepEqual(second.reviewLots[0].conversion.output, { value: 0.1, unit: "l" });
  assert.equal(second.reviewLots[0].evidence, first.candidateLots[0].evidence);
  const [requirement] = preview.shopping.requirements;
  assert.deepEqual(requirement.quantity, { value: 0.1, unit: "l" });
  assert.equal(requirement.contributions[0].availability.reviewLots, undefined);
});
