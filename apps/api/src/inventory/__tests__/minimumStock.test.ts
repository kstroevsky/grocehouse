import assert from "node:assert/strict";
import test from "node:test";
import type { Database } from "../../db/client.js";
import { createTestServer } from "../../testing/testServer.js";

const householdOne = "household:minimum-one";
const householdTwo = "household:minimum-two";
const memberOne = "member:minimum-one";
const memberTwo = "member:minimum-two";

function headers(householdId = householdOne, memberId = memberOne) {
  return {
    "x-groceries-household-id": householdId,
    "x-groceries-member-id": memberId,
  };
}

async function seed(db: Database) {
  await db.query(
    "INSERT INTO households(id, display_name) VALUES($1,'Minimum one'),($2,'Minimum two')",
    [householdOne, householdTwo],
  );
  await db.query(
    "INSERT INTO members(id, display_name) VALUES($1,'Minimum one'),($2,'Minimum two')",
    [memberOne, memberTwo],
  );
  await db.query(
    "INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2),($3,$4)",
    [householdOne, memberOne, householdTwo, memberTwo],
  );
  await db.query(
    `INSERT INTO products(id, kind, display_name, owner_household_id)
     VALUES('product:minimum-milk','generic','Milk',NULL),
           ('product:minimum-eggs','generic','Eggs',NULL),
           ('product:minimum-private','generic','Private',$1)`,
    [householdOne],
  );
}

test("minimum-stock rules refresh exact shortages and reconcile only derived intent", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  await db.query(
    `INSERT INTO stock_lots
      (id, household_id, product_id, acquired_quantity, remaining_quantity, normalized_unit, created_at)
     VALUES('lot:minimum-milk',$1,'product:minimum-milk',200,200,'ml','2026-11-21T10:00:00.000Z')`,
    [householdOne],
  );
  await db.query(
    `INSERT INTO product_unit_preferences(household_id, product_id, preferred_use_unit, preferred_shopping_unit)
     VALUES($1,'product:minimum-milk',NULL,'l')`,
    [householdOne],
  );

  const explicit = await app.inject({
    method: "POST",
    url: "/shopping/intents",
    headers: headers(),
    payload: { operationId: "minimum-explicit-0001", productId: "product:minimum-milk", note: "Keep this" },
  });
  assert.equal(explicit.statusCode, 200, explicit.body);
  const explicitId = explicit.json().result.intents[0].id as string;

  const rulePayload = {
    operationId: "minimum-rule-0001",
    minimum: { value: 500, unit: "ml" },
    target: { value: 1000, unit: "ml" },
    eventAt: "2026-11-21T11:00:00.000Z",
  };
  const saved = await app.inject({
    method: "PUT",
    url: "/products/product%3Aminimum-milk/minimum-stock",
    headers: headers(),
    payload: rulePayload,
  });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual(saved.json().result.rule.minimum, { value: 500, unit: "ml" });
  assert.deepEqual(saved.json().result.rule.target, { value: 1000, unit: "ml" });

  const savedReplay = await app.inject({
    method: "PUT",
    url: "/products/product%3Aminimum-milk/minimum-stock",
    headers: headers(),
    payload: rulePayload,
  });
  assert.equal(savedReplay.statusCode, 200, savedReplay.body);
  assert.deepEqual(savedReplay.json().result, saved.json().result);

  const changedSaveReplay = await app.inject({
    method: "PUT",
    url: "/products/product%3Aminimum-milk/minimum-stock",
    headers: headers(),
    payload: { ...rulePayload, target: { value: 1200, unit: "ml" } },
  });
  assert.equal(changedSaveReplay.statusCode, 409, changedSaveReplay.body);

  const mismatchedRule = await app.inject({
    method: "PUT",
    url: "/products/product%3Aminimum-milk/minimum-stock",
    headers: headers(),
    payload: {
      operationId: "minimum-rule-invalid-0001",
      minimum: { value: 500, unit: "ml" },
      target: { value: 1, unit: "l" },
    },
  });
  assert.equal(mismatchedRule.statusCode, 400, mismatchedRule.body);

  const foreignRules = await app.inject({
    method: "GET",
    url: "/shopping/minimum-stock-rules",
    headers: headers(householdTwo, memberTwo),
  });
  assert.equal(foreignRules.statusCode, 200, foreignRules.body);
  assert.deepEqual(foreignRules.json().rules, []);

  const foreignPrivate = await app.inject({
    method: "PUT",
    url: "/products/product%3Aminimum-private/minimum-stock",
    headers: headers(householdTwo, memberTwo),
    payload: { operationId: "minimum-private-0001", minimum: { value: 1, unit: "piece" } },
  });
  assert.equal(foreignPrivate.statusCode, 404, foreignPrivate.body);

  const refreshPayload = { operationId: "minimum-refresh-0001", eventAt: "2026-11-21T12:00:00.000Z" };
  const refreshed = await app.inject({
    method: "POST",
    url: "/shopping/minimum-stock/refresh",
    headers: headers(),
    payload: refreshPayload,
  });
  assert.equal(refreshed.statusCode, 200, refreshed.body);
  const minimumIntent = refreshed.json().result.intents[0];
  assert.deepEqual(minimumIntent.quantity, { value: 0.8, unit: "l" });
  assert.equal(minimumIntent.quantityStatus, "exact");
  assert.equal(minimumIntent.origin.kind, "minimum_stock");
  assert.deepEqual(minimumIntent.origin.coverage.compatible, { value: 200, unit: "ml" });
  assert.equal(minimumIntent.origin.shopping.conversion.path[0].edgeId, "metric:ml:l");

  const refreshReplay = await app.inject({
    method: "POST",
    url: "/shopping/minimum-stock/refresh",
    headers: headers(),
    payload: refreshPayload,
  });
  assert.equal(refreshReplay.statusCode, 200, refreshReplay.body);
  assert.deepEqual(refreshReplay.json().result, refreshed.json().result);

  const changedRefreshReplay = await app.inject({
    method: "POST",
    url: "/shopping/minimum-stock/refresh",
    headers: headers(),
    payload: { ...refreshPayload, eventAt: "2026-11-21T12:01:00.000Z" },
  });
  assert.equal(changedRefreshReplay.statusCode, 409, changedRefreshReplay.body);

  await db.query(
    `UPDATE stock_lots SET acquired_quantity=600, remaining_quantity=600
      WHERE id='lot:minimum-milk' AND household_id=$1`,
    [householdOne],
  );
  const covered = await app.inject({
    method: "POST",
    url: "/shopping/minimum-stock/refresh",
    headers: headers(),
    payload: { operationId: "minimum-refresh-0002", eventAt: "2026-11-21T13:00:00.000Z" },
  });
  assert.equal(covered.statusCode, 200, covered.body);
  assert.deepEqual(covered.json().result.intents, []);
  assert.deepEqual(covered.json().result.resolvedIntentIds, [minimumIntent.id]);

  const active = await app.inject({ method: "GET", url: "/shopping/intents", headers: headers() });
  assert.equal(active.statusCode, 200, active.body);
  assert.deepEqual(active.json().intents.map((intent: { id: string }) => intent.id), [explicitId]);

  const history = await app.inject({ method: "GET", url: "/shopping/intents?includeResolved=true", headers: headers() });
  const resolvedMinimum = history.json().intents.find((intent: { id: string }) => intent.id === minimumIntent.id);
  assert.equal(resolvedMinimum.resolution, "no_longer_needed");

  await db.query(
    `UPDATE stock_lots SET acquired_quantity=200, remaining_quantity=200
      WHERE id='lot:minimum-milk' AND household_id=$1`,
    [householdOne],
  );
  const recreated = await app.inject({
    method: "POST",
    url: "/shopping/minimum-stock/refresh",
    headers: headers(),
    payload: { operationId: "minimum-refresh-0003", eventAt: "2026-11-21T13:30:00.000Z" },
  });
  assert.equal(recreated.statusCode, 200, recreated.body);
  const recreatedIntentId = recreated.json().result.intents[0].id as string;

  const deleted = await app.inject({
    method: "DELETE",
    url: "/products/product%3Aminimum-milk/minimum-stock",
    headers: headers(),
    payload: { operationId: "minimum-delete-0001", eventAt: "2026-11-21T14:00:00.000Z" },
  });
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.equal(deleted.json().result.deleted, true);
  assert.deepEqual(deleted.json().result.resolvedIntentIds, [recreatedIntentId]);
  const rulesAfterDelete = await app.inject({ method: "GET", url: "/shopping/minimum-stock-rules", headers: headers() });
  assert.deepEqual(rulesAfterDelete.json().rules, []);
  const activeAfterDelete = await app.inject({ method: "GET", url: "/shopping/intents", headers: headers() });
  assert.deepEqual(activeAfterDelete.json().intents.map((intent: { id: string }) => intent.id), [explicitId]);

  const deleteReplay = await app.inject({
    method: "DELETE",
    url: "/products/product%3Aminimum-milk/minimum-stock",
    headers: headers(),
    payload: { operationId: "minimum-delete-0001", eventAt: "2026-11-21T14:00:00.000Z" },
  });
  assert.equal(deleteReplay.statusCode, 200, deleteReplay.body);
  assert.deepEqual(deleteReplay.json().result, deleted.json().result);
});

test("minimum-stock refresh excludes spoiled lots and preserves incompatible coverage as incomplete", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);
  await db.query(
    `INSERT INTO stock_lots
      (id, household_id, product_id, acquired_quantity, remaining_quantity, normalized_unit, created_at)
     VALUES('lot:minimum-spoiled-milk',$1,'product:minimum-milk',1000,1000,'ml','2026-11-21T10:00:00.000Z'),
           ('lot:minimum-eggs-mass',$1,'product:minimum-eggs',100,100,'g','2026-11-21T10:01:00.000Z')`,
    [householdOne],
  );
  await db.query(
    `INSERT INTO product_unit_preferences(household_id, product_id, preferred_use_unit, preferred_shopping_unit)
     VALUES($1,'product:minimum-milk',NULL,'l')`,
    [householdOne],
  );

  const spoiled = await app.inject({
    method: "POST",
    url: "/lots/lot%3Aminimum-spoiled-milk/freshness-assessment",
    headers: headers(),
    payload: { operationId: "minimum-spoiled-0001", assessment: "spoiled", eventAt: "2026-11-21T11:00:00.000Z" },
  });
  assert.equal(spoiled.statusCode, 200, spoiled.body);

  for (const [productId, minimum, target] of [
    ["product:minimum-milk", { value: 500, unit: "ml" }, { value: 500, unit: "ml" }],
    ["product:minimum-eggs", { value: 2, unit: "piece" }, { value: 6, unit: "piece" }],
  ] as const) {
    const response = await app.inject({
      method: "PUT",
      url: `/products/${encodeURIComponent(productId)}/minimum-stock`,
      headers: headers(),
      payload: { operationId: `rule-${productId}-0001`, minimum, target },
    });
    assert.equal(response.statusCode, 200, response.body);
  }

  const refreshed = await app.inject({
    method: "POST",
    url: "/shopping/minimum-stock/refresh",
    headers: headers(),
    payload: { operationId: "minimum-refresh-edge-0001", eventAt: "2026-11-21T12:00:00.000Z" },
  });
  assert.equal(refreshed.statusCode, 200, refreshed.body);
  const intents = refreshed.json().result.intents as Array<any>;
  const milk = intents.find((intent) => intent.productId === "product:minimum-milk");
  const eggs = intents.find((intent) => intent.productId === "product:minimum-eggs");

  assert.deepEqual(milk.quantity, { value: 0.5, unit: "l" });
  assert.equal(milk.quantityStatus, "exact");
  assert.deepEqual(milk.origin.coverage.lots, []);

  assert.equal(eggs.quantity, null);
  assert.equal(eggs.unit, "piece");
  assert.equal(eggs.quantityStatus, "incomplete");
  assert.equal(eggs.origin.coverage.lots[0].conversion.status, "incomplete");
  assert.deepEqual(eggs.origin.coverage.lots[0].remaining, { value: 100, unit: "g", dimension: "mass" });
});
