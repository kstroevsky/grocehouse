import assert from "node:assert/strict";
import test from "node:test";
import type { Database } from "../../db/client.js";
import { createTestServer } from "../../testing/testServer.js";

const householdId = "household:r14-cooking-shopping";
const memberId = "member:r14-cooking-shopping";
const flourProductId = "product:r14-flour";
const milkProductId = "product:r14-milk";
const oatProductId = "product:r14-oat";
const recipeId = "recipe:r14-pancakes";

function headers() {
  return {
    "x-groceries-household-id": householdId,
    "x-groceries-member-id": memberId,
  };
}

async function seed(db: Database) {
  await db.query("INSERT INTO households(id, display_name) VALUES($1,'R14 cooking shopping')", [householdId]);
  await db.query("INSERT INTO members(id, display_name) VALUES($1,'R14 member')", [memberId]);
  await db.query("INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2)", [householdId, memberId]);
  await db.query(
    `INSERT INTO products(id, kind, display_name, owner_household_id)
     VALUES
       ($1,'generic','Flour',NULL),
       ($2,'generic','Milk',NULL),
       ($3,'generic','Oat milk',NULL)`,
    [flourProductId, milkProductId, oatProductId],
  );
}

async function addPurchaseBackedFlour(db: Database) {
  const purchasedAt = "2026-11-20T10:00:00.000Z";
  const basis = {
    kind: "mass",
    paid: { minor: 400, currency: "EUR" },
    quantity: { value: 1, unit: "kg" },
  };
  await db.query(
    `INSERT INTO receipt_sources(id, household_id, kind, original_name, sha256, created_at)
     VALUES('source:r14-flour',$1,'test','r14-flour.txt','sha:r14-flour',$2)`,
    [householdId, purchasedAt],
  );
  await db.query(
    `INSERT INTO receipt_drafts(
       id, household_id, source_id, store_name, purchased_at, currency, printed_total_minor,
       parser_provider, parser_version, status
     ) VALUES('draft:r14-flour',$1,'source:r14-flour','Test store',$2,'EUR',400,'test','1','reviewed')`,
    [householdId, purchasedAt],
  );
  await db.query(
    `INSERT INTO receipt_line_candidates(
       id, draft_id, sequence, raw_text, role, paid_minor, currency,
       acquisition_quantity, acquisition_unit, product_id, price_basis_json
     ) VALUES('candidate:r14-flour','draft:r14-flour',0,'FLOUR','stock',400,'EUR',1,'kg',$1,$2::jsonb)`,
    [flourProductId, JSON.stringify(basis)],
  );
  await db.query(
    `INSERT INTO operation_intents(
       id, household_id, client_operation_id, kind, payload_hash, state, original_event_at
     ) VALUES('operation:r14-purchase',$1,'r14-purchase-flour','confirm_receipt','test','committed',$2)`,
    [householdId, purchasedAt],
  );
  await db.query(
    `INSERT INTO purchases(
       id, household_id, operation_id, receipt_draft_id, store_name, purchased_at, currency, printed_total_minor
     ) VALUES('purchase:r14-flour',$1,'operation:r14-purchase','draft:r14-flour','Test store',$2,'EUR',400)`,
    [householdId, purchasedAt],
  );
  await db.query(
    `INSERT INTO purchase_lines(
       id, purchase_id, source_candidate_id, sequence, raw_text, role, paid_minor, currency,
       product_id, acquisition_quantity, acquisition_unit, price_basis_json
     ) VALUES('line:r14-flour','purchase:r14-flour','candidate:r14-flour',0,'FLOUR','stock',400,'EUR',$1,1,'kg',$2::jsonb)`,
    [flourProductId, JSON.stringify(basis)],
  );
  await db.query(
    `INSERT INTO stock_lots(
       id, household_id, product_id, purchase_line_id, acquired_quantity, remaining_quantity, normalized_unit
     ) VALUES('lot:r14-flour',$1,$2,'line:r14-flour',1000,1000,'g')`,
    [householdId, flourProductId],
  );
  await db.query(
    `INSERT INTO enrichment_fields(
       id, product_id, field_name, value_json, provider, provider_record_id, fetched_at, confidence, user_override
     ) VALUES('enrichment:r14-flour',$1,'nutriments',$2::jsonb,'openfoodfacts','r14-flour','2026-11-20T11:00:00.000Z',0.95,false)`,
    [
      flourProductId,
      JSON.stringify({
        nutrition_data_per: "100g",
        energy_kcal_100g: 364,
        proteins_100g: 10,
        fat_100g: 1,
        carbohydrates_100g: 76,
      }),
    ],
  );
}

async function addManualOatLot(db: Database) {
  await db.query(
    `INSERT INTO stock_lots(
       id, household_id, product_id, purchase_line_id, acquired_quantity, remaining_quantity, normalized_unit
     ) VALUES('lot:r14-oat',$1,$2,NULL,1000,1000,'ml')`,
    [householdId, oatProductId],
  );
}

async function saveRecipeVersion(
  app: Awaited<ReturnType<typeof createTestServer>>["app"],
  version: number,
  flourQuantity: number,
) {
  const response = await app.inject({
    method: "PUT",
    url: `/recipes/${encodeURIComponent(recipeId)}/versions/${version}`,
    headers: headers(),
    payload: {
      name: version === 1 ? "R14 pancakes" : "R14 pancakes revised",
      servings: 4,
      ingredients: [
        {
          id: "flour",
          kind: "product",
          productId: flourProductId,
          quantity: { value: flourQuantity, unit: "g" },
        },
        {
          id: "milk",
          kind: "product",
          productId: milkProductId,
          quantity: { value: 600, unit: "ml" },
          substitutions: [{
            id: "oat",
            productId: oatProductId,
            quantity: { value: 600, unit: "ml" },
            status: "estimated",
            provenance: { kind: "recipe_author", note: "R14 substitution" },
          }],
        },
      ],
    },
  });
  assert.equal(response.statusCode, 200, response.body);
}

test("R14 recipe preparation and shopping flow preserves evidence, provenance, identities, and replay safety", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  await addPurchaseBackedFlour(db);
  await addManualOatLot(db);
  await saveRecipeVersion(app, 1, 1000);

  const preferences = await app.inject({
    method: "PUT",
    url: `/products/${encodeURIComponent(flourProductId)}/unit-preferences`,
    headers: headers(),
    payload: { preferredUseUnit: "kg", preferredShoppingUnit: "kg" },
  });
  assert.equal(preferences.statusCode, 200, preferences.body);

  const overrides = [{
    ingredientPath: ["milk"],
    selection: { kind: "substitution", substitutionId: "oat" },
  }];
  const cookPayload = {
    operationId: "r14-cook-operation-0001",
    servings: 1,
    overrides,
    inputs: [
      {
        ingredientPath: ["flour"],
        lotId: "lot:r14-flour",
        expectedRemaining: 1000,
        quantity: 250,
        unit: "g",
      },
      {
        ingredientPath: ["milk"],
        lotId: "lot:r14-oat",
        expectedRemaining: 1000,
        quantity: 150,
        unit: "ml",
      },
    ],
    output: { displayName: "R14 prepared pancakes", quantity: 400, unit: "g", location: "fridge" },
    eventAt: "2026-11-21T12:00:00.000Z",
  };
  const cookedResponse = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent(recipeId)}/versions/1/cook`,
    headers: headers(),
    payload: cookPayload,
  });
  assert.equal(cookedResponse.statusCode, 200, cookedResponse.body);
  const cooked = cookedResponse.json().result;
  assert.equal(cooked.status, "estimated");
  assert.equal(cooked.inputMovements.length, 2);
  const flourInput = cooked.inputMovements.find((input: { lotId: string }) => input.lotId === "lot:r14-flour");
  assert.equal(flourInput.conversion.path[0].edgeId, "metric:g:kg");
  assert.deepEqual(flourInput.conversion.output, { value: 0.25, unit: "kg" });
  assert.equal(cooked.evidence.cost.status, "incomplete");
  assert.equal(cooked.evidence.cost.knownMinor, 100);
  assert.equal(cooked.evidence.cost.totalMinor, null);
  assert.equal(cooked.evidence.cost.inputs.find((input: { lotId: string }) => input.lotId === "lot:r14-oat").reason, "missing_purchase_denominator");
  assert.equal(cooked.evidence.nutrition.status, "incomplete");
  assert.equal(cooked.evidence.nutrition.totals.energyKcal.value, null);
  assert.equal(cooked.evidence.nutrition.totals.energyKcal.knownValue, 910);
  assert.equal(cooked.evidence.nutrition.totals.proteinG.knownValue, 25);
  assert.equal(cooked.evidence.nutrition.totals.fatG.knownValue, 2.5);
  assert.equal(cooked.evidence.nutrition.totals.carbohydrateG.knownValue, 190);
  assert.equal(cooked.evidence.nutrition.per100g.energyKcal.knownValue, 227.5);

  const remainingAfterCook = await db.query<{ id: string; remaining_quantity: number | string } & Record<string, unknown>>(
    "SELECT id, remaining_quantity FROM stock_lots WHERE id IN ('lot:r14-flour','lot:r14-oat') ORDER BY id",
  );
  assert.deepEqual(
    remainingAfterCook.rows.map((row) => [row.id, Number(row.remaining_quantity)]),
    [["lot:r14-flour", 750], ["lot:r14-oat", 850]],
  );

  await saveRecipeVersion(app, 2, 1200);
  const preparationResponse = await app.inject({
    method: "GET",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}`,
    headers: headers(),
  });
  assert.equal(preparationResponse.statusCode, 200, preparationResponse.body);
  const preparation = preparationResponse.json().preparation;
  assert.equal(preparation.recipeVersion, 1);
  assert.equal(preparation.recipeName, "R14 pancakes");
  assert.deepEqual(preparation.overrides, overrides);
  assert.equal(preparation.evidence.cost.knownMinor, 100);
  assert.equal(preparation.evidence.nutrition.totals.energyKcal.knownValue, 910);

  const eatPayload = {
    operationId: "r14-eat-operation-0001",
    expectedRemaining: 400,
    quantity: 100,
    unit: "g",
    eventAt: "2026-11-21T13:00:00.000Z",
  };
  const eatenResponse = await app.inject({
    method: "POST",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}/eat`,
    headers: headers(),
    payload: eatPayload,
  });
  assert.equal(eatenResponse.statusCode, 200, eatenResponse.body);
  const eaten = eatenResponse.json().result;
  assert.equal(eaten.remaining, 300);

  const afterEatResponse = await app.inject({
    method: "GET",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}`,
    headers: headers(),
  });
  assert.equal(afterEatResponse.statusCode, 200, afterEatResponse.body);
  const afterEat = afterEatResponse.json().preparation;
  assert.equal(afterEat.remaining, 300);
  assert.equal(afterEat.eaten, 100);
  assert.equal(afterEat.eatenEvidence.cost.knownMinor, 25);
  assert.equal(afterEat.eatenEvidence.cost.totalMinor, null);
  assert.equal(afterEat.eatenEvidence.nutrition.totals.energyKcal.knownValue, 227.5);

  const depletionPayload = {
    operationId: "r14-depletion-intent-0001",
    note: "Replace prepared food eaten",
    eventAt: "2026-11-21T13:05:00.000Z",
  };
  const depletionResponse = await app.inject({
    method: "POST",
    url: `/movements/${encodeURIComponent(eaten.movementId)}/shopping-intent`,
    headers: headers(),
    payload: depletionPayload,
  });
  assert.equal(depletionResponse.statusCode, 200, depletionResponse.body);
  const depletionIntent = depletionResponse.json().result.intents[0];
  assert.equal(depletionIntent.sourceMovementId, eaten.movementId);
  assert.equal(depletionIntent.productId, cooked.outputProductId);
  assert.deepEqual(depletionIntent.quantity, { value: 100, unit: "g" });
  assert.equal(depletionIntent.origin.kind, "depletion_event");
  assert.deepEqual(depletionIntent.origin.sourceMovement.quantity, { value: 100, unit: "g" });

  const explicitPayload = {
    operationId: "r14-explicit-intent-0001",
    productId: flourProductId,
    quantity: { value: 1, unit: "kg" },
    note: "Manual flour purchase",
    eventAt: "2026-11-21T13:10:00.000Z",
  };
  const explicitResponse = await app.inject({
    method: "POST",
    url: "/shopping/intents",
    headers: headers(),
    payload: explicitPayload,
  });
  assert.equal(explicitResponse.statusCode, 200, explicitResponse.body);
  const explicitIntent = explicitResponse.json().result.intents[0];
  assert.equal(explicitIntent.origin.kind, "explicit_user");

  const rulePayload = {
    operationId: "r14-minimum-rule-0001",
    minimum: { value: 1000, unit: "g" },
    target: { value: 1000, unit: "g" },
    eventAt: "2026-11-21T13:15:00.000Z",
  };
  const ruleResponse = await app.inject({
    method: "PUT",
    url: `/products/${encodeURIComponent(flourProductId)}/minimum-stock`,
    headers: headers(),
    payload: rulePayload,
  });
  assert.equal(ruleResponse.statusCode, 200, ruleResponse.body);

  const refreshPayload = {
    operationId: "r14-minimum-refresh-0001",
    eventAt: "2026-11-21T13:20:00.000Z",
  };
  const refreshResponse = await app.inject({
    method: "POST",
    url: "/shopping/minimum-stock/refresh",
    headers: headers(),
    payload: refreshPayload,
  });
  assert.equal(refreshResponse.statusCode, 200, refreshResponse.body);
  const minimumIntent = refreshResponse.json().result.intents[0];
  assert.equal(minimumIntent.productId, flourProductId);
  assert.deepEqual(minimumIntent.quantity, { value: 0.25, unit: "kg" });
  assert.equal(minimumIntent.origin.kind, "minimum_stock");
  assert.deepEqual(minimumIntent.origin.coverage.compatible, { value: 750, unit: "g" });
  assert.equal(minimumIntent.origin.shopping.conversion.path[0].edgeId, "metric:g:kg");
  assert.equal(minimumIntent.origin.refresh.operationId, refreshPayload.operationId);
  assert.equal(new Set([depletionIntent.id, explicitIntent.id, minimumIntent.id]).size, 3);

  const resolvePayload = {
    operationId: "r14-explicit-resolve-0001",
    resolution: "completed",
    eventAt: "2026-11-21T13:25:00.000Z",
  };
  const resolveResponse = await app.inject({
    method: "POST",
    url: `/shopping/intents/${encodeURIComponent(explicitIntent.id)}/resolve`,
    headers: headers(),
    payload: resolvePayload,
  });
  assert.equal(resolveResponse.statusCode, 200, resolveResponse.body);
  assert.equal(resolveResponse.json().result.intent.state, "resolved");

  const recomputeResponse = await app.inject({
    method: "POST",
    url: "/shopping/minimum-stock/refresh",
    headers: headers(),
    payload: { operationId: "r14-minimum-refresh-0002", eventAt: "2026-11-21T13:30:00.000Z" },
  });
  assert.equal(recomputeResponse.statusCode, 200, recomputeResponse.body);
  assert.equal(recomputeResponse.json().result.intents[0].id, minimumIntent.id);
  assert.equal(recomputeResponse.json().result.intents[0].origin.refresh.operationId, "r14-minimum-refresh-0002");

  const cookReplay = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent(recipeId)}/versions/1/cook`,
    headers: headers(),
    payload: cookPayload,
  });
  assert.equal(cookReplay.statusCode, 200, cookReplay.body);
  assert.deepEqual(cookReplay.json().result, cooked);
  const eatReplay = await app.inject({
    method: "POST",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}/eat`,
    headers: headers(),
    payload: eatPayload,
  });
  assert.equal(eatReplay.statusCode, 200, eatReplay.body);
  assert.deepEqual(eatReplay.json().result, eaten);
  const depletionReplay = await app.inject({
    method: "POST",
    url: `/movements/${encodeURIComponent(eaten.movementId)}/shopping-intent`,
    headers: headers(),
    payload: depletionPayload,
  });
  assert.equal(depletionReplay.statusCode, 200, depletionReplay.body);
  assert.deepEqual(depletionReplay.json().result, depletionResponse.json().result);
  const explicitReplay = await app.inject({ method: "POST", url: "/shopping/intents", headers: headers(), payload: explicitPayload });
  assert.equal(explicitReplay.statusCode, 200, explicitReplay.body);
  assert.deepEqual(explicitReplay.json().result, explicitResponse.json().result);
  const ruleReplay = await app.inject({
    method: "PUT",
    url: `/products/${encodeURIComponent(flourProductId)}/minimum-stock`,
    headers: headers(),
    payload: rulePayload,
  });
  assert.equal(ruleReplay.statusCode, 200, ruleReplay.body);
  assert.deepEqual(ruleReplay.json().result, ruleResponse.json().result);
  const refreshReplay = await app.inject({ method: "POST", url: "/shopping/minimum-stock/refresh", headers: headers(), payload: refreshPayload });
  assert.equal(refreshReplay.statusCode, 200, refreshReplay.body);
  assert.deepEqual(refreshReplay.json().result, refreshResponse.json().result);
  const resolveReplay = await app.inject({
    method: "POST",
    url: `/shopping/intents/${encodeURIComponent(explicitIntent.id)}/resolve`,
    headers: headers(),
    payload: resolvePayload,
  });
  assert.equal(resolveReplay.statusCode, 200, resolveReplay.body);
  assert.deepEqual(resolveReplay.json().result, resolveResponse.json().result);

  const movementRows = await db.query<{
    kind: string;
    lot_id: string;
    quantity: number | string;
    normalized_unit: string;
  } & Record<string, unknown>>(
    `SELECT kind, lot_id, quantity, normalized_unit
       FROM stock_movements
      WHERE household_id=$1
      ORDER BY occurred_at, id`,
    [householdId],
  );
  assert.deepEqual(
    movementRows.rows.map((row) => [row.kind, row.lot_id, Number(row.quantity), row.normalized_unit]),
    [
      ["prepared_input", "lot:r14-flour", 250, "g"],
      ["prepared_input", "lot:r14-oat", 150, "ml"],
      ["prepared_output", cooked.outputLotId, 400, "g"],
      ["consume", cooked.outputLotId, 100, "g"],
    ],
  );
  const counts = await db.query<{
    preparations: number | string;
    meals: number | string;
    shopping_intents: number | string;
  } & Record<string, unknown>>(
    `SELECT
       (SELECT count(*)::int FROM recipe_preparations WHERE household_id=$1) AS preparations,
       (SELECT count(*)::int FROM recipe_meals WHERE household_id=$1) AS meals,
       (SELECT count(*)::int FROM shopping_intents WHERE household_id=$1) AS shopping_intents`,
    [householdId],
  );
  assert.equal(Number(counts.rows[0]?.preparations), 1);
  assert.equal(Number(counts.rows[0]?.meals), 1);
  assert.equal(Number(counts.rows[0]?.shopping_intents), 3);
});
