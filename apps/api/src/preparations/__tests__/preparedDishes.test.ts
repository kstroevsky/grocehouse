import { endMembership, setHouseholdOwner } from "../../household/memberAdmin.js";
import assert from "node:assert/strict";
import test from "node:test";
import type { Database } from "../../db/client.js";
import { productNutritionSchema } from "@groceries/contracts";
import { buildPreparationEvidenceSnapshot } from "../preparationEvidence.js";
import { createTestServer } from "../../testing/testServer.js";

const householdId = "household:prepared-dishes";
const actorMemberId = "member:prepared-dishes-actor";
const assignedMemberId = "member:prepared-dishes-assigned";

function headers(memberId = actorMemberId) {
  return {
    "x-groceries-household-id": householdId,
    "x-groceries-member-id": memberId,
  };
}

async function seed(db: Database) {
  await db.query("INSERT INTO households(id, display_name) VALUES($1,'Prepared dishes')", [householdId]);
  await db.query(
    "INSERT INTO members(id, display_name) VALUES($1,'Actor'),($2,'Assigned')",
    [actorMemberId, assignedMemberId],
  );
  await db.query(
    "INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2),($1,$3)",
    [householdId, actorMemberId, assignedMemberId],
  );
  await db.query(
    "INSERT INTO products(id, kind, display_name, owner_household_id) VALUES('product:prepared-flour','generic','Flour',NULL)",
  );
  await db.query(
    `INSERT INTO stock_lots(
       id, household_id, product_id, purchase_line_id, acquired_quantity, remaining_quantity, normalized_unit
     ) VALUES('lot:prepared-flour',$1,'product:prepared-flour',NULL,100,100,'g')`,
    [householdId],
  );
}

async function addNutrition(db: Database) {
  await db.query(
    `INSERT INTO enrichment_fields(
       id, product_id, field_name, value_json, provider, provider_record_id, fetched_at, confidence, user_override
     ) VALUES('enrichment:prepared-flour:nutriments','product:prepared-flour','nutriments',$1::jsonb,
              'openfoodfacts','prepared-flour','2026-11-20T11:00:00.000Z',0.95,false)`,
    [JSON.stringify({
      nutrition_data_per: "100g",
      energy_kcal_100g: 364,
      proteins_100g: 10,
      fat_100g: 1,
      carbohydrates_100g: 76,
    })],
  );
}

async function cookPreparedDish(app: Awaited<ReturnType<typeof createTestServer>>["app"]) {
  const recipe = await app.inject({
    method: "PUT",
    url: `/recipes/${encodeURIComponent("recipe:prepared-pancakes")}/versions/1`,
    headers: headers(),
    payload: {
      name: "Prepared pancakes",
      servings: 2,
      ingredients: [
        {
          id: "flour",
          kind: "product",
          productId: "product:prepared-flour",
          quantity: { value: 100, unit: "g" },
        },
      ],
    },
  });
  assert.equal(recipe.statusCode, 200, recipe.body);

  const cooked = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent("recipe:prepared-pancakes")}/versions/1/cook`,
    headers: headers(),
    payload: {
      operationId: "prepared-dish-cook-0001",
      servings: 2,
      inputs: [
        {
          ingredientPath: ["flour"],
          lotId: "lot:prepared-flour",
          expectedRemaining: 100,
          quantity: 100,
          unit: "g",
        },
      ],
      output: {
        displayName: "Two pancakes",
        quantity: 2,
        unit: "piece",
        location: "fridge",
      },
      eventAt: "2026-11-21T12:00:00.000Z",
    },
  });
  assert.equal(cooked.statusCode, 200, cooked.body);
  return cooked.json<{ result: { preparationId: string; outputLotId: string } }>().result;
}

test("preparation history pages are bounded, ordered, validated and household-scoped", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  const first = await cookPreparedDish(app);
  const completedIds = [first.preparationId];

  const closeDish = async (preparationId: string, index: number) => {
    const response = await app.inject({
      method: "POST",
      url: `/preparations/${encodeURIComponent(preparationId)}/close`,
      headers: headers(),
      payload: {
        operationId: `page-close-${index}`,
        expectedRemaining: 2,
        eventAt: `2026-11-2${index + 1}T15:00:00.000Z`,
      },
    });
    assert.equal(response.statusCode, 200, response.body);
  };
  await closeDish(first.preparationId, 0);

  for (let index = 1; index <= 3; index += 1) {
    const lotId = `lot:prepared-flour-page-${index}`;
    await db.query(
      `INSERT INTO stock_lots(id, household_id, product_id, purchase_line_id, acquired_quantity,
         remaining_quantity, normalized_unit)
       VALUES($1,$2,'product:prepared-flour',NULL,100,100,'g')`,
      [lotId, householdId],
    );
    const response = await app.inject({
      method: "POST",
      url: `/recipes/${encodeURIComponent("recipe:prepared-pancakes")}/versions/1/cook`,
      headers: headers(),
      payload: {
        operationId: `page-cook-${index}`,
        servings: 2,
        inputs: [{
          ingredientPath: ["flour"], lotId, expectedRemaining: 100, quantity: 100, unit: "g",
        }],
        output: { displayName: `Page dish ${index}`, quantity: 2, unit: "piece", location: "fridge" },
        eventAt: `2026-11-2${index + 1}T12:00:00.000Z`,
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    const preparationId = response.json<{ result: { preparationId: string } }>().result.preparationId;
    if (index < 3) {
      await closeDish(preparationId, index);
      completedIds.push(preparationId);
    }
  }

  // The cursor must preserve microseconds and break exact timestamp ties by ID.
  for (const [index, preparationId] of completedIds.entries()) {
    await db.query("UPDATE recipe_preparations SET prepared_at=$2::timestamptz WHERE id=$1", [
      preparationId,
      index < 2 ? "2026-11-21T12:00:00.123456Z" : "2026-11-21T12:00:00.123455Z",
    ]);
  }

  const legacy = await app.inject({ method: "GET", url: "/preparations", headers: headers() });
  assert.equal(legacy.statusCode, 200, legacy.body);
  assert.equal(legacy.json<{ preparations: unknown[] }>().preparations.length, 4);

  const active = await app.inject({ method: "GET", url: "/preparations?state=active", headers: headers() });
  assert.equal(active.statusCode, 200, active.body);
  assert.equal(active.json<{ preparations: unknown[] }>().preparations.length, 1);

  const firstPage = await app.inject({ method: "GET", url: "/preparations?state=completed&limit=2", headers: headers() });
  assert.equal(firstPage.statusCode, 200, firstPage.body);
  const pageOne = firstPage.json<{ preparations: Array<{ preparationId: string; active: boolean }>; nextCursor: string | null }>();
  assert.equal(pageOne.preparations.length, 2);
  assert.ok(pageOne.preparations.every((dish) => !dish.active));
  assert.ok(pageOne.nextCursor);
  assert.deepEqual(pageOne.preparations.map((dish) => dish.preparationId),
    completedIds.slice(0, 2).sort((a, b) => b.localeCompare(a)));
  assert.equal(JSON.parse(pageOne.nextCursor)[0], "2026-11-21T12:00:00.123456Z");

  const secondPage = await app.inject({
    method: "GET",
    url: `/preparations?state=completed&limit=2&cursor=${encodeURIComponent(pageOne.nextCursor)}`,
    headers: headers(),
  });
  assert.equal(secondPage.statusCode, 200, secondPage.body);
  const pageTwo = secondPage.json<{ preparations: Array<{ preparationId: string }>; nextCursor: string | null }>();
  assert.equal(pageTwo.preparations.length, 1);
  assert.equal(pageTwo.preparations[0]!.preparationId, completedIds[2]);
  assert.equal(pageTwo.nextCursor, null);
  assert.equal(new Set([...pageOne.preparations, ...pageTwo.preparations].map((dish) => dish.preparationId)).size, 3);

  const searchPageOne = await app.inject({
    method: "GET", url: "/preparations?state=completed&limit=1&q=PANCAKES", headers: headers(),
  });
  assert.equal(searchPageOne.statusCode, 200, searchPageOne.body);
  const matchesOne = searchPageOne.json<{ preparations: Array<{ preparationId: string }>; nextCursor: string | null }>();
  assert.equal(matchesOne.preparations.length, 1);
  assert.ok(matchesOne.nextCursor);
  const matchingIds = [...matchesOne.preparations.map((dish) => dish.preparationId)];
  let searchCursor: string | null = matchesOne.nextCursor;
  while (searchCursor) {
    const response: Awaited<ReturnType<typeof app.inject>> = await app.inject({
      method: "GET",
      url: `/preparations?state=completed&limit=1&q=PANCAKES&cursor=${encodeURIComponent(searchCursor)}`,
      headers: headers(),
    });
    assert.equal(response.statusCode, 200, response.body);
    const page = response.json<{ preparations: Array<{ preparationId: string }>; nextCursor: string | null }>();
    matchingIds.push(...page.preparations.map((dish) => dish.preparationId));
    searchCursor = page.nextCursor;
  }
  assert.deepEqual(matchingIds, [...completedIds.slice(0, 2).sort((a, b) => b.localeCompare(a)), completedIds[2]]);

  const outputMatch = await app.inject({
    method: "GET", url: "/preparations?state=completed&limit=2&q=TWO", headers: headers(),
  });
  assert.equal(outputMatch.statusCode, 200, outputMatch.body);
  assert.deepEqual(outputMatch.json<{ preparations: Array<{ preparationId: string }> }>().preparations
    .map((dish) => dish.preparationId), completedIds.slice(0, 2).sort((a, b) => b.localeCompare(a)));
  const emptyMatch = await app.inject({
    method: "GET", url: "/preparations?state=completed&limit=2&q=missing", headers: headers(),
  });
  assert.deepEqual(emptyMatch.json(), { preparations: [], nextCursor: null });
  for (const literal of ["%", "_"]) {
    const result = await app.inject({
      method: "GET", url: `/preparations?state=completed&limit=2&q=${encodeURIComponent(literal)}`, headers: headers(),
    });
    assert.equal(result.statusCode, 200, result.body);
    assert.deepEqual(result.json(), { preparations: [], nextCursor: null });
  }
  await db.query(
    `UPDATE products SET display_name='Two % pancakes_'
       WHERE id=(SELECT output_product_id FROM recipe_preparations WHERE id=$1)`,
    [first.preparationId],
  );
  for (const literal of ["%", "_"]) {
    const result = await app.inject({
      method: "GET", url: `/preparations?state=completed&limit=2&q=${encodeURIComponent(literal)}`, headers: headers(),
    });
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.json<{ preparations: unknown[] }>().preparations.length, 2);
  }

  const exhausted = await app.inject({
    method: "GET",
    url: `/preparations?state=completed&limit=2&cursor=${encodeURIComponent(JSON.stringify(["2026-11-21T00:00:00.000000Z", "none"]))}`,
    headers: headers(),
  });
  assert.equal(exhausted.statusCode, 200, exhausted.body);
  assert.deepEqual(exhausted.json(), { preparations: [], nextCursor: null });

  await db.query("INSERT INTO households(id, display_name) VALUES('household:prepared-other','Other')");
  await db.query("INSERT INTO members(id, display_name) VALUES('member:prepared-other','Other')");
  await db.query("INSERT INTO household_memberships(household_id,member_id) VALUES('household:prepared-other','member:prepared-other')");
  const foreign = await app.inject({
    method: "GET", url: "/preparations?state=completed&limit=2",
    headers: { "x-groceries-household-id": "household:prepared-other", "x-groceries-member-id": "member:prepared-other" },
  });
  assert.equal(foreign.statusCode, 200, foreign.body);
  assert.deepEqual(foreign.json(), { preparations: [], nextCursor: null });
  const foreignSearch = await app.inject({
    method: "GET", url: "/preparations?state=completed&limit=2&q=pancakes",
    headers: { "x-groceries-household-id": "household:prepared-other", "x-groceries-member-id": "member:prepared-other" },
  });
  assert.deepEqual(foreignSearch.json(), { preparations: [], nextCursor: null });

  for (const suffix of ["?limit=2", "?state=completed", "?state=completed&limit=0", "?state=completed&limit=51",
    "?state=active&q=soup", "?state=completed&limit=2&q=", "?state=completed&limit=2&q=%20%20",
    `?state=completed&limit=2&q=${"a".repeat(101)}`,
    "?state=completed&limit=2&cursor=garbage", "?state=completed&cursor=missing-limit",
    ...[
      ["2026-02-31T12:00:00.000000Z", "id"],
      ["2026-11-21T12:00:00.123Z", "id"],
      ["2026-11-21T12:00:00.123456Z", "x".repeat(501)],
    ].map((tuple) => `?state=completed&limit=2&cursor=${encodeURIComponent(JSON.stringify(tuple))}`),
    `?state=completed&limit=2&cursor=${"a".repeat(1501)}`]) {
    const response = await app.inject({ method: "GET", url: `/preparations${suffix}`, headers: headers() });
    assert.equal(response.statusCode, 400, `${suffix}: ${response.body}`);
  }
});

test("prepared dishes record assigned meals and closure on the stock ledger with safe replay and undo", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  await addNutrition(db);
  const cooked = await cookPreparedDish(app);

  const queuedClose = {
    operationId: "prepared-offline-close-0001", expectedRemaining: 2, eventAt: "2026-11-21T12:55:00.000Z",
  };
  const mealPayload = {
    operationId: "prepared-dish-meal-0001",
    expectedRemaining: 2,
    quantity: 1,
    unit: "piece" as const,
    memberId: assignedMemberId,
    eventAt: "2026-11-21T13:00:00.000Z",
  };
  const eaten = await app.inject({
    method: "POST",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}/eat`,
    headers: headers(),
    payload: mealPayload,
  });
  assert.equal(eaten.statusCode, 200, eaten.body);
  const meal = eaten.json<{
    result: { mealId: string; movementId: string; remaining: number; memberId: string; recordedByMemberId: string };
  }>().result;
  assert.equal(meal.remaining, 1);
  assert.equal(meal.memberId, assignedMemberId);
  assert.equal(meal.recordedByMemberId, actorMemberId);

  const replayedMeal = await app.inject({
    method: "POST",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}/eat`,
    headers: headers(),
    payload: mealPayload,
  });
  assert.equal(replayedMeal.statusCode, 200, replayedMeal.body);
  assert.deepEqual(replayedMeal.json().result, eaten.json().result);

  const afterMeal = await app.inject({ method: "GET", url: "/preparations", headers: headers() });
  assert.equal(afterMeal.statusCode, 200, afterMeal.body);
  const listed = afterMeal.json<{ preparations: Array<{
    preparationId: string;
    remaining: number;
    eaten: number;
    active: boolean;
    explicitlyClosed: boolean;
  }> }>().preparations[0];
  assert.equal(listed?.preparationId, cooked.preparationId);
  assert.equal(listed?.remaining, 1);
  assert.equal(listed?.eaten, 1);
  assert.equal(listed?.active, true);
  assert.equal(listed?.explicitlyClosed, false);

  const statisticsAfterMeal = await app.inject({ method: "GET", url: "/history/statistics", headers: headers() });
  assert.equal(statisticsAfterMeal.statusCode, 200, statisticsAfterMeal.body);
  const recordedStatistics = statisticsAfterMeal.json<{
    statistics: {
      meals: {
        household: Array<{ unit: "piece" | "g" | "ml"; quantity: number; mealCount: number }>;
        members: Array<{
          memberId: string;
          quantities: Array<{ unit: "piece" | "g" | "ml"; quantity: number; mealCount: number }>;
        }>;
      };
      mealCost: {
        household: {
          currency: string;
          mealCount: number;
          completeMealCount: number;
          status: string;
          knownMinor: number;
          totalMinor: number | null;
        };
        members: Array<{
          memberId: string;
          currency: string;
          mealCount: number;
          completeMealCount: number;
          status: string;
          knownMinor: number;
          totalMinor: number | null;
        }>;
      };
      nutrition: {
        household: {
          mealCount: number;
          completeMealCount: number;
          estimatedMealCount: number;
          status: string;
          nutrients: Array<{ key: string; unit: string; value: number | null; knownValue: number; status: string }>;
        };
        members: Array<{
          memberId: string;
          mealCount: number;
          completeMealCount: number;
          estimatedMealCount: number;
          status: string;
          nutrients: Array<{ key: string; unit: string; value: number | null; knownValue: number; status: string }>;
        }>;
      };
      availableNutrition: {
        lotCount: number;
        completeLotCount: number;
        estimatedLotCount: number;
        status: string;
        nutrients: Array<{ key: string; unit: string; value: number | null; knownValue: number; status: string }>;
      };
    };
  }>().statistics;
  const recordedMeals = recordedStatistics.meals;
  assert.deepEqual(recordedMeals.household, [{ unit: "piece", quantity: 1, mealCount: 1 }]);
  assert.deepEqual(recordedMeals.members, [{
    memberId: assignedMemberId,
    quantities: [{ unit: "piece", quantity: 1, mealCount: 1 }],
  }]);
  assert.deepEqual(recordedStatistics.mealCost.household, {
    currency: "EUR",
    mealCount: 1,
    completeMealCount: 0,
    status: "incomplete",
    knownMinor: 0,
    totalMinor: null,
  });
  assert.deepEqual(recordedStatistics.mealCost.members, [{
    memberId: assignedMemberId,
    ...recordedStatistics.mealCost.household,
  }]);
  assert.deepEqual(recordedStatistics.nutrition.household, {
    mealCount: 1,
    completeMealCount: 1,
    estimatedMealCount: 0,
    status: "exact",
    nutrients: [
      { key: "carbohydrateG", unit: "g", knownValue: 38, value: 38, status: "exact" },
      { key: "energyKcal", unit: "kcal", knownValue: 182, value: 182, status: "exact" },
      { key: "fatG", unit: "g", knownValue: 0.5, value: 0.5, status: "exact" },
      { key: "proteinG", unit: "g", knownValue: 5, value: 5, status: "exact" },
    ],
  });
  assert.deepEqual(recordedStatistics.nutrition.members, [{
    memberId: assignedMemberId,
    ...recordedStatistics.nutrition.household,
  }]);
  assert.deepEqual(recordedStatistics.availableNutrition, {
    lotCount: 1,
    completeLotCount: 1,
    estimatedLotCount: 0,
    status: "exact",
    nutrients: [
      { key: "energyKcal", unit: "kcal", knownValue: 182, value: 182, status: "exact" },
      { key: "proteinG", unit: "g", knownValue: 5, value: 5, status: "exact" },
      { key: "fatG", unit: "g", knownValue: 0.5, value: 0.5, status: "exact" },
      { key: "carbohydrateG", unit: "g", knownValue: 38, value: 38, status: "exact" },
    ],
  });

  // Another device reconnects with a closure reviewed before the meal.
  const rejected = await app.inject({
    method: "POST",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}/close`,
    headers: headers(assignedMemberId),
    payload: queuedClose,
  });
  assert.equal(rejected.statusCode, 409, rejected.body);
  assert.equal((await db.query("SELECT id FROM recipe_preparation_closures WHERE preparation_id=$1",
    [cooked.preparationId])).rows.length, 0);
  const closePayload = {
    operationId: "prepared-dish-close-0001",
    expectedRemaining: 1,
    eventAt: "2026-11-21T14:00:00.000Z",
  };
  const closed = await app.inject({
    method: "POST",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}/close`,
    headers: headers(),
    payload: closePayload,
  });
  assert.equal(closed.statusCode, 200, closed.body);
  const closure = closed.json<{ result: { movementId: string; discardedQuantity: number; remaining: number } }>().result;
  assert.equal(closure.discardedQuantity, 1);
  assert.equal(closure.remaining, 0);

  const replayedClose = await app.inject({
    method: "POST",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}/close`,
    headers: headers(),
    payload: closePayload,
  });
  assert.equal(replayedClose.statusCode, 200, replayedClose.body);
  assert.deepEqual(replayedClose.json().result, closed.json().result);

  const detailResponse = await app.inject({
    method: "GET",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}`,
    headers: headers(),
  });
  assert.equal(detailResponse.statusCode, 200, detailResponse.body);
  const detail = detailResponse.json<{ preparation: {
    remaining: number;
    eaten: number;
    active: boolean;
    explicitlyClosed: boolean;
    inputs: unknown[];
    meals: Array<{ mealId: string; reversed: boolean }>;
    closures: Array<{ movementId: string; reversed: boolean }>;
  } }>().preparation;
  assert.equal(detail.remaining, 0);
  assert.equal(detail.eaten, 1);
  assert.equal(detail.active, false);
  assert.equal(detail.explicitlyClosed, true);
  assert.equal(detail.inputs.length, 1);
  assert.equal(detail.meals[0]?.mealId, meal.mealId);
  assert.equal(detail.meals[0]?.reversed, false);
  assert.equal(detail.closures[0]?.reversed, false);

  const movementKinds = await db.query<{ kind: string } & Record<string, unknown>>(
    `SELECT movement.kind
       FROM stock_movements movement
      WHERE movement.id IN ($1,$2)
      ORDER BY movement.occurred_at`,
    [meal.movementId, closure.movementId],
  );
  assert.deepEqual(movementKinds.rows.map((row) => row.kind), ["consume", "discard"]);
  assert.equal((await db.query("SELECT id FROM recipe_meals WHERE preparation_id=$1", [cooked.preparationId])).rows.length, 1);
  assert.equal((await db.query("SELECT id FROM recipe_preparation_closures WHERE preparation_id=$1", [cooked.preparationId])).rows.length, 1);

  const outOfOrderMealUndo = await app.inject({
    method: "POST",
    url: `/movements/${encodeURIComponent(meal.movementId)}/undo`,
    headers: headers(),
    payload: { operationId: "prepared-meal-undo-too-early", eventAt: "2026-11-21T14:02:00.000Z" },
  });
  assert.equal(outOfOrderMealUndo.statusCode, 409, outOfOrderMealUndo.body);
  assert.match(outOfOrderMealUndo.body, /closure before undoing/i);

  const undoClose = await app.inject({
    method: "POST",
    url: `/movements/${encodeURIComponent(closure.movementId)}/undo`,
    headers: headers(),
    payload: { operationId: "prepared-close-undo-0001", eventAt: "2026-11-21T14:05:00.000Z" },
  });
  assert.equal(undoClose.statusCode, 200, undoClose.body);

  const afterCloseUndo = await app.inject({
    method: "GET",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}`,
    headers: headers(),
  });
  const reopened = afterCloseUndo.json<{ preparation: {
    remaining: number;
    active: boolean;
    explicitlyClosed: boolean;
    closures: Array<{ reversed: boolean; reversalMovementId?: string }>;
  } }>().preparation;
  assert.equal(reopened.remaining, 1);
  assert.equal(reopened.active, true);
  assert.equal(reopened.explicitlyClosed, false);
  assert.equal(reopened.closures[0]?.reversed, true);
  assert.ok(reopened.closures[0]?.reversalMovementId);

  const undoMeal = await app.inject({
    method: "POST",
    url: `/movements/${encodeURIComponent(meal.movementId)}/undo`,
    headers: headers(),
    payload: { operationId: "prepared-meal-undo-0001", eventAt: "2026-11-21T14:10:00.000Z" },
  });
  assert.equal(undoMeal.statusCode, 200, undoMeal.body);

  const afterMealUndo = await app.inject({
    method: "GET",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}`,
    headers: headers(),
  });
  const restored = afterMealUndo.json<{ preparation: {
    remaining: number;
    eaten: number;
    meals: Array<{ reversed: boolean; reversalMovementId?: string }>;
  } }>().preparation;
  assert.equal(restored.remaining, 2);
  assert.equal(restored.eaten, 0);
  assert.equal(restored.meals[0]?.reversed, true);
  assert.ok(restored.meals[0]?.reversalMovementId);

  const statisticsAfterMealUndo = await app.inject({ method: "GET", url: "/history/statistics", headers: headers() });
  assert.equal(statisticsAfterMealUndo.statusCode, 200, statisticsAfterMealUndo.body);
  assert.deepEqual(statisticsAfterMealUndo.json<{ statistics: { meals: unknown } }>().statistics.meals, {
    household: [],
    members: [],
  });
  assert.deepEqual(statisticsAfterMealUndo.json<{ statistics: { mealCost: unknown } }>().statistics.mealCost, {
    household: {
      currency: "EUR",
      mealCount: 0,
      completeMealCount: 0,
      status: "exact",
      knownMinor: 0,
      totalMinor: 0,
    },
    members: [],
  });
  assert.deepEqual(statisticsAfterMealUndo.json<{ statistics: { nutrition: unknown } }>().statistics.nutrition, {
    household: {
      mealCount: 0,
      completeMealCount: 0,
      estimatedMealCount: 0,
      status: "exact",
      nutrients: [],
    },
    members: [],
  });
});

test("prepared dish freezing moves the active remainder to the freezer without changing accounting", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  const cooked = await cookPreparedDish(app);

  const initial = await app.inject({
    method: "GET",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}`,
    headers: headers(),
  });
  assert.equal(initial.statusCode, 200, initial.body);
  const initialDetail = initial.json<{
    preparation: { location?: string; remaining: number; active: boolean };
  }>().preparation;
  assert.equal(initialDetail.location, "fridge");
  assert.equal(initialDetail.remaining, 2);
  assert.equal(initialDetail.active, true);

  const accountingBefore = await db.query<{
    movement_count: number;
    meal_count: number;
    closure_count: number;
  } & Record<string, unknown>>(
    `SELECT
       (SELECT COUNT(*)::int FROM stock_movements WHERE household_id=$1) AS movement_count,
       (SELECT COUNT(*)::int FROM recipe_meals WHERE household_id=$1) AS meal_count,
       (SELECT COUNT(*)::int FROM recipe_preparation_closures WHERE household_id=$1) AS closure_count`,
    [householdId],
  );

  const staleFreeze = await app.inject({
    method: "POST",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}/freeze`,
    headers: headers(),
    payload: {
      operationId: "prepared-dish-freeze-stale",
      expectedRemaining: 1,
      eventAt: "2026-11-21T12:30:00.000Z",
    },
  });
  assert.equal(staleFreeze.statusCode, 409, staleFreeze.body);
  const stillFridge = await db.query<{ location: string | null } & Record<string, unknown>>(
    "SELECT location FROM stock_lots WHERE id=$1 AND household_id=$2",
    [cooked.outputLotId, householdId],
  );
  assert.equal(stillFridge.rows[0]?.location, "fridge");

  const foreignHouseholdId = "household:prepared-dishes-foreign";
  const foreignMemberId = "member:prepared-dishes-foreign";
  await db.query("INSERT INTO households(id, display_name) VALUES($1,'Foreign household')", [foreignHouseholdId]);
  await db.query("INSERT INTO members(id, display_name) VALUES($1,'Foreign member')", [foreignMemberId]);
  await db.query(
    "INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2)",
    [foreignHouseholdId, foreignMemberId],
  );
  const foreignFreeze = await app.inject({
    method: "POST",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}/freeze`,
    headers: {
      "x-groceries-household-id": foreignHouseholdId,
      "x-groceries-member-id": foreignMemberId,
    },
    payload: {
      operationId: "prepared-dish-freeze-foreign",
      expectedRemaining: 2,
    },
  });
  assert.equal(foreignFreeze.statusCode, 404, foreignFreeze.body);

  const freezePayload = {
    operationId: "prepared-dish-freeze-0001",
    expectedRemaining: 2,
    eventAt: "2026-11-21T12:35:00.000Z",
  };
  const frozen = await app.inject({
    method: "POST",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}/freeze`,
    headers: headers(),
    payload: freezePayload,
  });
  assert.equal(frozen.statusCode, 200, frozen.body);
  assert.deepEqual(frozen.json().result, {
    preparationId: cooked.preparationId,
    lotId: cooked.outputLotId,
    remaining: 2,
    unit: "piece",
    location: "freezer",
    frozenAt: "2026-11-21T12:35:00.000Z",
    frozenByMemberId: actorMemberId,
  });

  const replayed = await app.inject({
    method: "POST",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}/freeze`,
    headers: headers(),
    payload: freezePayload,
  });
  assert.equal(replayed.statusCode, 200, replayed.body);
  assert.deepEqual(replayed.json().result, frozen.json().result);

  const secondFreeze = await app.inject({
    method: "POST",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}/freeze`,
    headers: headers(),
    payload: {
      ...freezePayload,
      operationId: "prepared-dish-freeze-0002",
    },
  });
  assert.equal(secondFreeze.statusCode, 409, secondFreeze.body);
  assert.match(secondFreeze.body, /already frozen/i);

  const frozenDetailResponse = await app.inject({
    method: "GET",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}`,
    headers: headers(),
  });
  assert.equal(frozenDetailResponse.statusCode, 200, frozenDetailResponse.body);
  const frozenDetail = frozenDetailResponse.json<{ preparation: {
    location?: string;
    remaining: number;
    eaten: number;
    active: boolean;
    explicitlyClosed: boolean;
    meals: unknown[];
    closures: unknown[];
  } }>().preparation;
  assert.equal(frozenDetail.location, "freezer");
  assert.equal(frozenDetail.remaining, 2);
  assert.equal(frozenDetail.eaten, 0);
  assert.equal(frozenDetail.active, true);
  assert.equal(frozenDetail.explicitlyClosed, false);
  assert.deepEqual(frozenDetail.meals, []);
  assert.deepEqual(frozenDetail.closures, []);

  const accountingAfter = await db.query<{
    movement_count: number;
    meal_count: number;
    closure_count: number;
  } & Record<string, unknown>>(
    `SELECT
       (SELECT COUNT(*)::int FROM stock_movements WHERE household_id=$1) AS movement_count,
       (SELECT COUNT(*)::int FROM recipe_meals WHERE household_id=$1) AS meal_count,
       (SELECT COUNT(*)::int FROM recipe_preparation_closures WHERE household_id=$1) AS closure_count`,
    [householdId],
  );
  assert.deepEqual(accountingAfter.rows[0], accountingBefore.rows[0]);
  const freezeOperations = await db.query<{ count: number } & Record<string, unknown>>(
    "SELECT COUNT(*)::int AS count FROM operation_intents WHERE household_id=$1 AND kind='prepared_dish_freeze'",
    [householdId],
  );
  assert.equal(freezeOperations.rows[0]?.count, 1);

  const eaten = await app.inject({
    method: "POST",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}/eat`,
    headers: headers(),
    payload: {
      operationId: "prepared-dish-eat-after-freeze",
      expectedRemaining: 2,
      quantity: 0.5,
      unit: "piece",
      eventAt: "2026-11-21T13:00:00.000Z",
    },
  });
  assert.equal(eaten.statusCode, 200, eaten.body);
  assert.equal(eaten.json<{ result: { remaining: number } }>().result.remaining, 1.5);
  const afterEating = await app.inject({
    method: "GET",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}`,
    headers: headers(),
  });
  const afterEatingDetail = afterEating.json<{ preparation: { location?: string; remaining: number; active: boolean } }>().preparation;
  assert.equal(afterEatingDetail.location, "freezer");
  assert.equal(afterEatingDetail.remaining, 1.5);
  assert.equal(afterEatingDetail.active, true);
});

test("available pantry nutrition keeps exact, estimated, and missing ordinary-lot evidence visible", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  await addNutrition(db);
  await db.query(
    `INSERT INTO products(id, kind, display_name, owner_household_id) VALUES
       ('product:prepared-estimated','generic','Estimated item',NULL),
       ('product:prepared-missing','generic','Missing conversion item',NULL)`,
  );
  await db.query(
    `INSERT INTO stock_lots(
       id, household_id, product_id, purchase_line_id, acquired_quantity, remaining_quantity, normalized_unit
     ) VALUES
       ('lot:prepared-estimated',$1,'product:prepared-estimated',NULL,2,2,'piece'),
       ('lot:prepared-missing',$1,'product:prepared-missing',NULL,1,1,'piece')`,
    [householdId],
  );
  const nutriments = JSON.stringify({
    energy_kcal_100g: 100,
    proteins_100g: 2,
    fat_100g: 3,
    carbohydrates_100g: 4,
  });
  await db.query(
    `INSERT INTO enrichment_fields(
       id, product_id, field_name, value_json, provider, provider_record_id, fetched_at, confidence, user_override, household_id
     ) VALUES
       ('enrichment:prepared-estimated:nutriments','product:prepared-estimated','nutriments',$1::jsonb,'manual',$2,'2026-11-27T12:00:00.000Z',1,true,$2),
       ('enrichment:prepared-missing:nutriments','product:prepared-missing','nutriments',$1::jsonb,'manual',$2,'2026-11-27T12:00:00.000Z',1,true,$2)`,
    [nutriments, householdId],
  );
  await db.query(
    `INSERT INTO product_conversion_edges(
       household_id, product_id, id, from_unit, to_unit, factor, status, provenance_kind
     ) VALUES($1,'product:prepared-estimated','piece-to-g','piece','g',50,'estimated','user_measurement')`,
    [householdId],
  );

  const response = await app.inject({ method: "GET", url: "/history/statistics", headers: headers() });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json<{
    statistics: {
      availableNutrition: {
        lotCount: number;
        completeLotCount: number;
        estimatedLotCount: number;
        status: string;
        nutrients: Array<{ key: string; unit: string; value: number | null; knownValue: number; status: string }>;
      };
    };
  }>().statistics.availableNutrition, {
    lotCount: 3,
    completeLotCount: 2,
    estimatedLotCount: 1,
    status: "incomplete",
    nutrients: [
      { key: "energyKcal", unit: "kcal", knownValue: 464, value: null, status: "incomplete" },
      { key: "proteinG", unit: "g", knownValue: 12, value: null, status: "incomplete" },
      { key: "fatG", unit: "g", knownValue: 4, value: null, status: "incomplete" },
      { key: "carbohydrateG", unit: "g", knownValue: 80, value: null, status: "incomplete" },
    ],
  });
});

test("available pantry nutrition suppresses conflicting provider facts until a user override resolves them", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  await addNutrition(db);
  await db.query(
    `INSERT INTO enrichment_fields(
       id, product_id, field_name, value_json, provider, provider_record_id, fetched_at, confidence, user_override
     ) VALUES('enrichment:prepared-flour:nutriments-conflict','product:prepared-flour','nutriments',$1::jsonb,
              'conflicting-provider','prepared-flour-conflict','2026-11-21T11:00:00.000Z',0.9,false)`,
    [JSON.stringify({
      nutrition_data_per: "100g",
      energy_kcal_100g: 400,
      proteins_100g: 12,
      fat_100g: 2,
      carbohydrates_100g: 80,
    })],
  );

  const conflicted = await app.inject({ method: "GET", url: "/history/statistics", headers: headers() });
  assert.equal(conflicted.statusCode, 200, conflicted.body);
  const conflictedNutrition = conflicted.json<{
    statistics: {
      availableNutrition: {
        lotCount: number;
        completeLotCount: number;
        estimatedLotCount: number;
        status: string;
        nutrients: Array<{ key: string; unit: string; value: number | null; knownValue: number; status: string }>;
      };
    };
  }>().statistics.availableNutrition;
  assert.equal(conflictedNutrition.lotCount, 1);
  assert.equal(conflictedNutrition.completeLotCount, 0);
  assert.equal(conflictedNutrition.estimatedLotCount, 0);
  assert.equal(conflictedNutrition.status, "incomplete");
  assert.ok(conflictedNutrition.nutrients.every((nutrient) => nutrient.value === null && nutrient.knownValue === 0));

  await db.query(
    `UPDATE enrichment_fields
        SET user_override=true
      WHERE id='enrichment:prepared-flour:nutriments'`,
  );
  const overridden = await app.inject({ method: "GET", url: "/history/statistics", headers: headers() });
  assert.equal(overridden.statusCode, 200, overridden.body);
  assert.deepEqual(overridden.json<{
    statistics: {
      availableNutrition: {
        lotCount: number;
        completeLotCount: number;
        estimatedLotCount: number;
        status: string;
        nutrients: Array<{ key: string; unit: string; value: number | null; knownValue: number; status: string }>;
      };
    };
  }>().statistics.availableNutrition, {
    lotCount: 1,
    completeLotCount: 1,
    estimatedLotCount: 0,
    status: "exact",
    nutrients: [
      { key: "energyKcal", unit: "kcal", knownValue: 364, value: 364, status: "exact" },
      { key: "proteinG", unit: "g", knownValue: 10, value: 10, status: "exact" },
      { key: "fatG", unit: "g", knownValue: 1, value: 1, status: "exact" },
      { key: "carbohydrateG", unit: "g", knownValue: 76, value: 76, status: "exact" },
    ],
  });
});

test("meal statistics keep incomplete preparation nutrition visible", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  const cooked = await cookPreparedDish(app);

  const eaten = await app.inject({
    method: "POST",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}/eat`,
    headers: headers(),
    payload: {
      operationId: "prepared-incomplete-nutrition-meal-0001",
      expectedRemaining: 2,
      quantity: 1,
      unit: "piece",
      memberId: assignedMemberId,
    },
  });
  assert.equal(eaten.statusCode, 200, eaten.body);

  const statistics = await app.inject({ method: "GET", url: "/history/statistics", headers: headers() });
  assert.equal(statistics.statusCode, 200, statistics.body);
  const nutrition = statistics.json<{
    statistics: {
      nutrition: {
        household: {
          mealCount: number;
          completeMealCount: number;
          estimatedMealCount: number;
          status: string;
          nutrients: Array<{ value: number | null; knownValue: number; status: string }>;
        };
      };
    };
  }>().statistics.nutrition.household;
  assert.equal(nutrition.mealCount, 1);
  assert.equal(nutrition.completeMealCount, 0);
  assert.equal(nutrition.estimatedMealCount, 0);
  assert.equal(nutrition.status, "incomplete");
  assert.equal(nutrition.nutrients.length, 4);
  assert.ok(nutrition.nutrients.every((nutrient) => nutrient.status === "incomplete"));
  assert.ok(nutrition.nutrients.every((nutrient) => nutrient.value === null));
  assert.ok(nutrition.nutrients.every((nutrient) => nutrient.knownValue === 0));
});

test("prepared dish writes reject stale quantities and non-household meal assignments without partial effects", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  const cooked = await cookPreparedDish(app);

  const staleMeal = await app.inject({
    method: "POST",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}/eat`,
    headers: headers(),
    payload: {
      operationId: "prepared-stale-meal-0001",
      expectedRemaining: 1,
      quantity: 1,
      unit: "piece",
    },
  });
  assert.equal(staleMeal.statusCode, 409, staleMeal.body);

  await db.query("INSERT INTO members(id, display_name) VALUES('member:prepared-outsider','Outsider')");
  const foreignMeal = await app.inject({
    method: "POST",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}/eat`,
    headers: headers(),
    payload: {
      operationId: "prepared-foreign-meal-0001",
      expectedRemaining: 2,
      quantity: 1,
      unit: "piece",
      memberId: "member:prepared-outsider",
    },
  });
  assert.equal(foreignMeal.statusCode, 404, foreignMeal.body);

  const staleClose = await app.inject({
    method: "POST",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}/close`,
    headers: headers(),
    payload: {
      operationId: "prepared-stale-close-0001",
      expectedRemaining: 1,
    },
  });
  assert.equal(staleClose.statusCode, 409, staleClose.body);

  const lot = await db.query<{ remaining_quantity: number | string } & Record<string, unknown>>(
    "SELECT remaining_quantity FROM stock_lots WHERE id=$1",
    [cooked.outputLotId],
  );
  assert.equal(Number(lot.rows[0]?.remaining_quantity), 2);
  assert.equal((await db.query("SELECT id FROM recipe_meals WHERE preparation_id=$1", [cooked.preparationId])).rows.length, 0);
  assert.equal((await db.query("SELECT id FROM recipe_preparation_closures WHERE preparation_id=$1", [cooked.preparationId])).rows.length, 0);
  const failedOperations = await db.query<{ count: number } & Record<string, unknown>>(
    `SELECT count(*)::int AS count
       FROM operation_intents
      WHERE client_operation_id IN ('prepared-stale-meal-0001','prepared-foreign-meal-0001','prepared-stale-close-0001')`,
  );
  assert.equal(failedOperations.rows[0]?.count, 0);
});

test("product decisions, pantry and cooking agree on partial panels, conflicts and volume", async context => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  const product = "product:prepared-flour";
  const lotId = "lot:prepared-flour";
  await db.query(`INSERT INTO enrichment_fields
    (id,product_id,field_name,value_json,provider,provider_record_id,fetched_at,household_id) VALUES
    ('panel-a',$1,'nutriments','{"nutrition_data_per":"100g","proteins_100g":5,"fat_100g":1}','openfoodfacts','a',now(),NULL),
    ('panel-b',$1,'nutriments','{"proteins_100g":5}','stocktake_label','b',now(),$2)`, [product, householdId]);
  async function check(unit: "g" | "ml", quantity: number, protein: number, fat: number | null) {
    const response = await app.inject({ method: "GET", url: "/products/" + encodeURIComponent(product), headers: headers() });
    assert.equal(response.statusCode, 200, response.body);
    const panel = productNutritionSchema.parse(response.json().detail.nutrition);
    assert.equal(panel.basisUnit, unit);
    assert.equal(panel.components.find(n => n.key === "proteinG")?.per100, unit === "ml" ? 3.2 : 5);
    assert.equal(panel.components.find(n => n.key === "fatG")?.per100, fat);
    const stats = await app.inject({ method: "GET", url: "/history/statistics", headers: headers() });
    assert.equal(stats.statusCode, 200, stats.body);
    const pantry = stats.json().statistics.availableNutrition;
    assert.equal(pantry.status, "incomplete");
    const batch = await buildPreparationEvidenceSnapshot(db, householdId, [{ lotId, quantity, unit }], { quantity, unit });
    for (const [key, expected] of [["proteinG", protein], ["fatG", fat]] as const) {
      const current = pantry.nutrients.find((n: { key: string }) => n.key === key);
      assert.equal(current.value, expected);
      assert.equal(current.knownValue, expected ?? 0);
      assert.deepEqual(batch.nutrition.totals[key], {
        value: expected, knownValue: expected ?? 0, unit: "g", status: expected === null ? "incomplete" : "exact",
      });
    }
    assert.deepEqual(batch.nutrition.inputs[0]?.sources, panel.sources);
    return panel;
  }
  await check("g", 100, 5, 1);
  await db.query(`UPDATE enrichment_fields SET value_json='{"proteins_100g":5,"fat_100g":2}' WHERE id='panel-b'`);
  const disputed = await check("g", 100, 5, null);
  assert.equal(disputed.components.find(n => n.key === "fatG")?.decision, "conflict");
  await db.query("DELETE FROM enrichment_fields WHERE id='panel-a'");
  await db.query(`UPDATE enrichment_fields SET value_json='{"basis":{"kind":"per_quantity","value":100,"unit":"ml","printedText":"100 ml"},"proteins_g":3.2}' WHERE id='panel-b'`);
  await db.query("UPDATE stock_lots SET normalized_unit='ml', acquired_quantity=250, remaining_quantity=250 WHERE id=$1", [lotId]);
  await check("ml", 250, 8, null);
});

test("departed diners retain meal attribution and replay but cannot receive new meals", async t => {
  const { app, db } = await createTestServer();
  t.after(() => app.close());
  await seed(db);
  const owner = { householdId, memberId: actorMemberId };
  await setHouseholdOwner(db, owner);
  const cooked = await cookPreparedDish(app);
  const eat = (operationId: string, expectedRemaining: number) => app.inject({
    method: "POST", url: `/preparations/${encodeURIComponent(cooked.preparationId)}/eat`, headers: headers(),
    payload: { operationId, expectedRemaining, quantity: 1, unit: "piece", memberId: assignedMemberId,
      eventAt: "2026-11-21T13:00:00.000Z" },
  });
  const first = await eat("before-departure", 2);
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(await endMembership(db, owner, assignedMemberId), "ended");
  const history = await app.inject({
    method: "GET", url: `/preparations/${encodeURIComponent(cooked.preparationId)}`, headers: headers(),
  });
  assert.deepEqual(history.json().preparation.formerMembers, [{ memberId: assignedMemberId, displayName: "Assigned" }]);
  const replay = await eat("before-departure", 2);
  assert.deepEqual(replay.json().result, first.json().result);
  assert.equal((await eat("after-departure", 1)).statusCode, 404);
  const stats = await app.inject({ method: "GET", url: "/history/statistics", headers: headers() });
  assert.deepEqual(stats.json().statistics.meals.members, [{
    memberId: assignedMemberId, quantities: [{ unit: "piece", quantity: 1, mealCount: 1 }],
  }]);
});
