import assert from "node:assert/strict";
import test from "node:test";
import type { Database } from "../../db/client.js";
import { createTestServer } from "../../testing/testServer.js";
import { buildPreparationEvidenceSnapshot } from "../preparationEvidence.js";

const householdId = "household:preparation-evidence";
const memberId = "member:preparation-evidence";
const productId = "product:evidence-flour";
const recipeId = "recipe:evidence-bread";

function headers() {
  return {
    "x-groceries-household-id": householdId,
    "x-groceries-member-id": memberId,
  };
}

async function seed(db: Database) {
  await db.query("INSERT INTO households(id, display_name) VALUES($1,'Preparation evidence')", [householdId]);
  await db.query("INSERT INTO members(id, display_name) VALUES($1,'Evidence member')", [memberId]);
  await db.query("INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2)", [householdId, memberId]);
  await db.query(
    "INSERT INTO products(id, kind, display_name, owner_household_id) VALUES($1,'generic','Flour',NULL)",
    [productId],
  );
}

async function saveRecipe(app: Awaited<ReturnType<typeof createTestServer>>["app"]) {
  const response = await app.inject({
    method: "PUT",
    url: `/recipes/${encodeURIComponent(recipeId)}/versions/1`,
    headers: headers(),
    payload: {
      name: "Bread",
      servings: 4,
      ingredients: [{
        id: "flour",
        kind: "product",
        productId,
        quantity: { value: 1000, unit: "g" },
      }],
    },
  });
  assert.equal(response.statusCode, 200, response.body);
}

async function addPurchaseBackedLot(db: Database, lotId: string) {
  const sourceId = `${lotId}:source`;
  const draftId = `${lotId}:draft`;
  const candidateId = `${lotId}:candidate`;
  const operationId = `${lotId}:purchase-operation`;
  const purchaseId = `${lotId}:purchase`;
  const lineId = `${lotId}:line`;
  const purchasedAt = "2026-11-20T10:00:00.000Z";
  const basis = { kind: "mass", paid: { minor: 400, currency: "EUR" }, quantity: { value: 1, unit: "kg" } };

  await db.query(
    `INSERT INTO receipt_sources(id, household_id, kind, original_name, sha256, created_at)
     VALUES($1,$2,'test','evidence.txt',$3,$4)`,
    [sourceId, householdId, `sha:${lotId}`, purchasedAt],
  );
  await db.query(
    `INSERT INTO receipt_drafts(
       id, household_id, source_id, store_name, purchased_at, currency, printed_total_minor,
       parser_provider, parser_version, status
     ) VALUES($1,$2,$3,'Test store',$4,'EUR',400,'test','1','reviewed')`,
    [draftId, householdId, sourceId, purchasedAt],
  );
  await db.query(
    `INSERT INTO receipt_line_candidates(
       id, draft_id, sequence, raw_text, role, paid_minor, currency,
       acquisition_quantity, acquisition_unit, product_id, price_basis_json
     ) VALUES($1,$2,0,'FLOUR','stock',400,'EUR',1,'kg',$3,$4::jsonb)`,
    [candidateId, draftId, productId, JSON.stringify(basis)],
  );
  await db.query(
    `INSERT INTO operation_intents(
       id, household_id, client_operation_id, kind, payload_hash, state, original_event_at
     ) VALUES($1,$2,$3,'confirm_receipt','test','committed',$4)`,
    [operationId, householdId, `${lotId}:purchase`, purchasedAt],
  );
  await db.query(
    `INSERT INTO purchases(
       id, household_id, operation_id, receipt_draft_id, store_name, purchased_at, currency, printed_total_minor
     ) VALUES($1,$2,$3,$4,'Test store',$5,'EUR',400)`,
    [purchaseId, householdId, operationId, draftId, purchasedAt],
  );
  await db.query(
    `INSERT INTO purchase_lines(
       id, purchase_id, source_candidate_id, sequence, raw_text, role, paid_minor, currency,
       product_id, acquisition_quantity, acquisition_unit, price_basis_json
     ) VALUES($1,$2,$3,0,'FLOUR','stock',400,'EUR',$4,1,'kg',$5::jsonb)`,
    [lineId, purchaseId, candidateId, productId, JSON.stringify(basis)],
  );
  await db.query(
    `INSERT INTO stock_lots(
       id, household_id, product_id, purchase_line_id, acquired_quantity, remaining_quantity, normalized_unit
     ) VALUES($1,$2,$3,$4,1000,1000,'g')`,
    [lotId, householdId, productId, lineId],
  );
}

async function addNutrition(db: Database) {
  await db.query(
    `INSERT INTO enrichment_fields(
       id, product_id, field_name, value_json, provider, provider_record_id, fetched_at, confidence, user_override
     ) VALUES($1,$2,'nutriments',$3::jsonb,'openfoodfacts','test-flour',$4,0.95,false)`,
    [
      "enrichment:evidence-flour:nutriments",
      productId,
      JSON.stringify({
        nutrition_data_per: "100g",
        energy_kcal_100g: 364,
        proteins_100g: 10,
        fat_100g: 1,
        carbohydrates_100g: 76,
      }),
      "2026-11-20T11:00:00.000Z",
    ],
  );
}

test("preparation nutrition stays incomplete on provider conflict until a user override resolves it", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  await addPurchaseBackedLot(db, "lot:evidence-conflict");
  await addNutrition(db);
  await db.query(
    `INSERT INTO enrichment_fields(
       id, product_id, field_name, value_json, provider, provider_record_id, fetched_at, confidence, user_override
     ) VALUES($1,$2,'nutriments',$3::jsonb,'conflicting-provider','conflicting-flour',$4,0.9,false)`,
    [
      "enrichment:evidence-flour:nutriments-conflict",
      productId,
      JSON.stringify({
        nutrition_data_per: "100g",
        energy_kcal_100g: 400,
        proteins_100g: 12,
        fat_100g: 2,
        carbohydrates_100g: 80,
      }),
      "2026-11-21T11:00:00.000Z",
    ],
  );

  const conflicted = await buildPreparationEvidenceSnapshot(
    db,
    householdId,
    [{ lotId: "lot:evidence-conflict", quantity: 250, unit: "g" }],
    { quantity: 400, unit: "g" },
  );
  assert.equal(conflicted.nutrition.status, "incomplete");
  assert.ok(Object.values(conflicted.nutrition.totals).every((nutrient) => nutrient.value === null));
  assert.equal(conflicted.nutrition.inputs[0]?.source, null);

  await db.query(
    `UPDATE enrichment_fields
        SET user_override=true
      WHERE id='enrichment:evidence-flour:nutriments'`,
  );
  const overridden = await buildPreparationEvidenceSnapshot(
    db,
    householdId,
    [{ lotId: "lot:evidence-conflict", quantity: 250, unit: "g" }],
    { quantity: 400, unit: "g" },
  );
  assert.equal(overridden.nutrition.status, "exact");
  assert.equal(overridden.nutrition.totals.energyKcal.value, 910);
  assert.deepEqual(overridden.nutrition.inputs[0]?.source, {
    enrichmentFieldId: "enrichment:evidence-flour:nutriments",
    provider: "openfoodfacts",
    providerRecordId: "test-flour",
    fetchedAt: "2026-11-20T11:00:00.000Z",
    confidence: 0.95,
    userOverride: true,
    basis: { quantity: 100, unit: "g" },
  });
});

test("cooking snapshots proportional purchase cost and nutrition, then meals scale the immutable batch evidence", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  await saveRecipe(app);
  await addPurchaseBackedLot(db, "lot:evidence-purchased");
  await addNutrition(db);

  const cookedResponse = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent(recipeId)}/versions/1/cook`,
    headers: headers(),
    payload: {
      operationId: "preparation-evidence-cook-0001",
      servings: 1,
      inputs: [{
        ingredientPath: ["flour"],
        lotId: "lot:evidence-purchased",
        expectedRemaining: 1000,
        quantity: 250,
        unit: "g",
      }],
      output: { displayName: "Quarter bread", quantity: 400, unit: "g" },
      eventAt: "2026-11-21T12:00:00.000Z",
    },
  });
  assert.equal(cookedResponse.statusCode, 200, cookedResponse.body);
  const cooked = cookedResponse.json<{ result: {
    preparationId: string;
    evidence: {
      cost: { status: string; knownMinor: number; totalMinor: number | null; inputs: Array<Record<string, unknown>> };
      nutrition: { status: string; totals: Record<string, { value: number | null }>; per100g: Record<string, { value: number | null }> };
    };
  } }>().result;

  assert.equal(cooked.evidence.cost.status, "exact");
  assert.equal(cooked.evidence.cost.knownMinor, 100);
  assert.equal(cooked.evidence.cost.totalMinor, 100);
  assert.deepEqual(cooked.evidence.cost.inputs[0]?.denominator, { value: 1000, unit: "g" });
  assert.equal(cooked.evidence.nutrition.status, "exact");
  assert.equal(cooked.evidence.nutrition.totals.energyKcal?.value, 910);
  assert.equal(cooked.evidence.nutrition.totals.proteinG?.value, 25);
  assert.equal(cooked.evidence.nutrition.totals.fatG?.value, 2.5);
  assert.equal(cooked.evidence.nutrition.totals.carbohydrateG?.value, 190);
  assert.equal(cooked.evidence.nutrition.per100g.energyKcal?.value, 227.5);

  const persisted = await db.query<{ cost_total_minor: number | string; nutrition_status: string } & Record<string, unknown>>(
    "SELECT cost_total_minor, nutrition_status FROM recipe_preparation_evidence WHERE preparation_id=$1",
    [cooked.preparationId],
  );
  assert.equal(Number(persisted.rows[0]?.cost_total_minor), 100);
  assert.equal(persisted.rows[0]?.nutrition_status, "exact");

  // A later catalog revision cannot change nutrition in an already cooked batch.
  await db.query("UPDATE enrichment_fields SET value_json=$1::jsonb WHERE product_id=$2 AND field_name='nutriments'",
    [JSON.stringify({ nutrition_data_per: "100g", energy_kcal_100g: 999, proteins_100g: 0 }), productId]);
  const mealResponse = await app.inject({
    method: "POST",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}/eat`,
    headers: headers(),
    payload: {
      operationId: "preparation-evidence-eat-0001",
      expectedRemaining: 400,
      quantity: 100,
      unit: "g",
      eventAt: "2026-11-21T13:00:00.000Z",
    },
  });
  assert.equal(mealResponse.statusCode, 200, mealResponse.body);

  const detailResponse = await app.inject({
    method: "GET",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}`,
    headers: headers(),
  });
  assert.equal(detailResponse.statusCode, 200, detailResponse.body);
  const detail = detailResponse.json<{ preparation: {
    eatenEvidence: { cost: { totalMinor: number }; nutrition: { totals: Record<string, { value: number }> } };
    meals: Array<{ evidence: { cost: { totalMinor: number }; nutrition: { totals: Record<string, { value: number }> } } }>;
  } }>().preparation;
  assert.equal(detail.eatenEvidence.cost.totalMinor, 25);
  assert.equal(detail.eatenEvidence.nutrition.totals.energyKcal?.value, 227.5);
  assert.equal(detail.meals[0]?.evidence.cost.totalMinor, 25);
  assert.equal(detail.meals[0]?.evidence.nutrition.totals.proteinG?.value, 6.25);

  const statisticsResponse = await app.inject({ method: "GET", url: "/history/statistics", headers: headers() });
  assert.equal(statisticsResponse.statusCode, 200, statisticsResponse.body);
  const mealCost = statisticsResponse.json<{
    statistics: {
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
    };
  }>().statistics.mealCost;
  assert.deepEqual(mealCost.household, {
    currency: "EUR",
    mealCount: 1,
    completeMealCount: 1,
    status: "exact",
    knownMinor: 25,
    totalMinor: 25,
  });
  assert.deepEqual(mealCost.members, [{ memberId, ...mealCost.household }]);
});

test("meal cost statistics retain known cost when preparation cost is incomplete", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  await saveRecipe(app);
  await addPurchaseBackedLot(db, "lot:evidence-mixed-purchased");
  await db.query(
    `INSERT INTO stock_lots(
       id, household_id, product_id, purchase_line_id, acquired_quantity, remaining_quantity, normalized_unit
     ) VALUES('lot:evidence-mixed-manual',$1,$2,NULL,1000,1000,'g')`,
    [householdId, productId],
  );

  const cookedResponse = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent(recipeId)}/versions/1/cook`,
    headers: headers(),
    payload: {
      operationId: "preparation-evidence-cook-partial-cost-0001",
      servings: 2,
      inputs: [
        {
          ingredientPath: ["flour"],
          lotId: "lot:evidence-mixed-purchased",
          expectedRemaining: 1000,
          quantity: 250,
          unit: "g",
        },
        {
          ingredientPath: ["flour"],
          lotId: "lot:evidence-mixed-manual",
          expectedRemaining: 1000,
          quantity: 250,
          unit: "g",
        },
      ],
      output: { displayName: "Mixed-cost bread", quantity: 500, unit: "g" },
      eventAt: "2026-11-21T12:00:00.000Z",
    },
  });
  assert.equal(cookedResponse.statusCode, 200, cookedResponse.body);
  const cooked = cookedResponse.json<{ result: {
    preparationId: string;
    evidence: { cost: { status: string; currency: string; knownMinor: number; totalMinor: number | null; inputs: unknown[] } };
  } }>().result;
  assert.equal(cooked.evidence.cost.status, "incomplete");
  assert.equal(cooked.evidence.cost.currency, "EUR");
  assert.equal(cooked.evidence.cost.knownMinor, 100);
  assert.equal(cooked.evidence.cost.totalMinor, null);
  assert.equal(cooked.evidence.cost.inputs.length, 2);

  const mealResponse = await app.inject({
    method: "POST",
    url: `/preparations/${encodeURIComponent(cooked.preparationId)}/eat`,
    headers: headers(),
    payload: {
      operationId: "preparation-evidence-eat-partial-cost-0001",
      expectedRemaining: 500,
      quantity: 250,
      unit: "g",
      eventAt: "2026-11-21T13:00:00.000Z",
    },
  });
  assert.equal(mealResponse.statusCode, 200, mealResponse.body);

  const statisticsResponse = await app.inject({ method: "GET", url: "/history/statistics", headers: headers() });
  assert.equal(statisticsResponse.statusCode, 200, statisticsResponse.body);
  const mealCost = statisticsResponse.json<{
    statistics: {
      mealCost: {
        household: {
          mealCount: number;
          completeMealCount: number;
          status: string;
          knownMinor: number;
          totalMinor: number | null;
        };
      };
    };
  }>().statistics.mealCost.household;
  assert.deepEqual(mealCost, {
    currency: "EUR",
    mealCount: 1,
    completeMealCount: 0,
    status: "incomplete",
    knownMinor: 50,
    totalMinor: null,
  });
});

test("manual lots keep cost and every nutrient explicitly incomplete instead of guessing zero", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  await saveRecipe(app);
  await db.query(
    `INSERT INTO stock_lots(
       id, household_id, product_id, purchase_line_id, acquired_quantity, remaining_quantity, normalized_unit
     ) VALUES('lot:evidence-manual',$1,$2,NULL,1000,1000,'g')`,
    [householdId, productId],
  );

  const response = await app.inject({
    method: "POST",
    url: `/recipes/${encodeURIComponent(recipeId)}/versions/1/cook`,
    headers: headers(),
    payload: {
      operationId: "preparation-evidence-cook-unknown-0001",
      servings: 1,
      inputs: [{
        ingredientPath: ["flour"],
        lotId: "lot:evidence-manual",
        expectedRemaining: 1000,
        quantity: 250,
        unit: "g",
      }],
      output: { quantity: 250, unit: "g" },
    },
  });
  assert.equal(response.statusCode, 200, response.body);
  const evidence = response.json<{ result: { evidence: {
    cost: { status: string; knownMinor: number; totalMinor: number | null; inputs: Array<Record<string, unknown>> };
    nutrition: { status: string; totals: Record<string, { value: number | null; knownValue: number; status: string }> };
  } } }>().result.evidence;

  assert.equal(evidence.cost.status, "incomplete");
  assert.equal(evidence.cost.knownMinor, 0);
  assert.equal(evidence.cost.totalMinor, null);
  assert.equal(evidence.cost.inputs[0]?.reason, "missing_purchase_denominator");
  assert.equal(evidence.nutrition.status, "incomplete");
  for (const nutrient of Object.values(evidence.nutrition.totals)) {
    assert.equal(nutrient.value, null);
    assert.equal(nutrient.knownValue, 0);
    assert.equal(nutrient.status, "incomplete");
  }
});
