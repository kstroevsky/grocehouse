import assert from "node:assert/strict";
import test from "node:test";
import type { Database } from "../../db/client.js";
import { createTestServer } from "../../testing/testServer.js";

const householdOne = "household:recurring-one";
const householdTwo = "household:recurring-two";
const memberOne = "member:recurring-one";
const memberTwo = "member:recurring-two";

function headers(householdId = householdOne, memberId = memberOne) {
  return {
    "x-groceries-household-id": householdId,
    "x-groceries-member-id": memberId,
  };
}

async function seed(db: Database) {
  await db.query(
    "INSERT INTO households(id, display_name) VALUES($1,'Recurring one'),($2,'Recurring two')",
    [householdOne, householdTwo],
  );
  await db.query(
    "INSERT INTO members(id, display_name) VALUES($1,'Recurring one'),($2,'Recurring two')",
    [memberOne, memberTwo],
  );
  await db.query(
    "INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2),($3,$4)",
    [householdOne, memberOne, householdTwo, memberTwo],
  );
  await db.query(
    `INSERT INTO products(id, kind, display_name, owner_household_id)
     VALUES('product:recurring-milk','generic','Milk',NULL),
           ('product:recurring-eggs','generic','Eggs',NULL),
           ('product:recurring-bread','generic','Bread',NULL)`,
  );
}

async function addPurchase(
  db: Database,
  householdId: string,
  purchaseId: string,
  purchasedAt: string,
  productIds: readonly string[],
) {
  const sourceId = `source:${purchaseId}`;
  const draftId = `draft:${purchaseId}`;
  const operationId = `operation:${purchaseId}`;
  await db.query(
    `INSERT INTO receipt_sources(id, household_id, kind, original_name, sha256, created_at)
     VALUES($1,$2,'fixture',$3,$4,$5)`,
    [sourceId, householdId, `${purchaseId}.txt`, `sha:${purchaseId}`, purchasedAt],
  );
  await db.query(
    `INSERT INTO receipt_drafts(
       id, household_id, source_id, store_name, purchased_at, currency, printed_total_minor,
       parser_provider, parser_version, status
     ) VALUES($1,$2,$3,'History store',$4,'EUR',1000,'test','1','reviewed')`,
    [draftId, householdId, sourceId, purchasedAt],
  );
  await db.query(
    `INSERT INTO operation_intents(
       id, household_id, client_operation_id, kind, payload_hash, state, original_event_at
     ) VALUES($1,$2,$3,'confirm_receipt','history-test','committed',$4)`,
    [operationId, householdId, `${purchaseId}:confirm`, purchasedAt],
  );
  await db.query(
    `INSERT INTO purchases(
       id, household_id, operation_id, receipt_draft_id, store_name, purchased_at, currency, printed_total_minor
     ) VALUES($1,$2,$3,$4,'History store',$5,'EUR',1000)`,
    [purchaseId, householdId, operationId, draftId, purchasedAt],
  );

  for (const [sequence, productId] of productIds.entries()) {
    const candidateId = `candidate:${purchaseId}:${sequence}`;
    await db.query(
      `INSERT INTO receipt_line_candidates(
         id, draft_id, sequence, raw_text, role, paid_minor, currency,
         acquisition_quantity, acquisition_unit, product_id
       ) VALUES($1,$2,$3,$4,'stock',100,'EUR',1,'piece',$5)`,
      [candidateId, draftId, sequence, productId, productId],
    );
    await db.query(
      `INSERT INTO purchase_lines(
         id, purchase_id, source_candidate_id, sequence, raw_text, role, paid_minor, currency,
         product_id, acquisition_quantity, acquisition_unit
       ) VALUES($1,$2,$3,$4,$5,'stock',100,'EUR',$6,1,'piece')`,
      [`line:${purchaseId}:${sequence}`, purchaseId, candidateId, sequence, productId, productId],
    );
  }
}

test("recurring shopping suggestions expose purchase, interval, and co-purchase evidence without materializing list state", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);

  await addPurchase(db, householdOne, "purchase:recurring-1", "2026-10-01T10:00:00.000Z", [
    "product:recurring-milk",
    "product:recurring-milk",
    "product:recurring-eggs",
  ]);
  await addPurchase(db, householdOne, "purchase:recurring-2", "2026-10-11T10:00:00.000Z", [
    "product:recurring-milk",
    "product:recurring-eggs",
  ]);
  await addPurchase(db, householdOne, "purchase:recurring-3", "2026-10-21T10:00:00.000Z", [
    "product:recurring-milk",
    "product:recurring-bread",
  ]);
  await addPurchase(db, householdTwo, "purchase:foreign-1", "2026-10-05T10:00:00.000Z", ["product:recurring-bread"]);
  await addPurchase(db, householdTwo, "purchase:foreign-2", "2026-10-15T10:00:00.000Z", ["product:recurring-bread"]);

  const explicit = await app.inject({
    method: "POST",
    url: "/shopping/intents",
    headers: headers(),
    payload: { operationId: "recurring-eggs-intent-0001", productId: "product:recurring-eggs" },
  });
  assert.equal(explicit.statusCode, 200, explicit.body);
  const activeEggIntentId = explicit.json<{ result: { intents: Array<{ id: string }> } }>().result.intents[0]!.id;

  const completedMilk = await app.inject({
    method: "POST",
    url: "/shopping/intents",
    headers: headers(),
    payload: { operationId: "recurring-milk-intent-0001", productId: "product:recurring-milk" },
  });
  assert.equal(completedMilk.statusCode, 200, completedMilk.body);
  const completedMilkIntentId = completedMilk.json<{ result: { intents: Array<{ id: string }> } }>().result.intents[0]!.id;
  const completedResolution = await app.inject({
    method: "POST",
    url: `/shopping/intents/${encodeURIComponent(completedMilkIntentId)}/resolve`,
    headers: headers(),
    payload: { operationId: "recurring-milk-resolve-0001", resolution: "completed" },
  });
  assert.equal(completedResolution.statusCode, 200, completedResolution.body);

  const response = await app.inject({
    method: "GET",
    url: "/shopping/recurring-suggestions?asOf=2026-10-31T10%3A00%3A00.000Z",
    headers: headers(),
  });
  assert.equal(response.statusCode, 200, response.body);

  const suggestions = response.json<{ suggestions: Array<any> }>().suggestions;
  assert.deepEqual(suggestions.map((suggestion) => suggestion.productName), ["Eggs", "Milk"]);

  const milk = suggestions.find((suggestion) => suggestion.productId === "product:recurring-milk");
  assert.equal(milk.evidence.method, "confirmed_purchase_history_v1");
  assert.equal(milk.evidence.purchaseLineCount, 4);
  assert.equal(milk.evidence.shoppingSessionCount, 3);
  assert.equal(milk.evidence.totalShoppingSessionCount, 3);
  assert.equal(milk.evidence.support, 1);
  assert.deepEqual(milk.evidence.intervalDays, [10, 10]);
  assert.equal(milk.evidence.typicalIntervalDays, 10);
  assert.equal(milk.evidence.lastPurchasedAt, "2026-10-21T10:00:00.000Z");
  assert.equal(milk.evidence.nextExpectedAt, "2026-10-31T10:00:00.000Z");
  assert.equal(milk.evidence.timingStatus, "due");
  assert.equal(milk.evidence.elapsedToTypicalIntervalRatio, 1);
  assert.deepEqual(milk.activeShoppingIntentIds, []);
  assert.deepEqual(milk.evidence.purchases.map((purchase: any) => purchase.purchaseId), [
    "purchase:recurring-3",
    "purchase:recurring-2",
    "purchase:recurring-1",
  ]);
  assert.deepEqual(
    milk.evidence.coPurchases.map((item: any) => ({
      productId: item.productId,
      pairSessionCount: item.pairSessionCount,
      support: item.support,
      confidence: item.confidence,
      lift: item.lift,
    })),
    [
      { productId: "product:recurring-eggs", pairSessionCount: 2, support: 0.666667, confidence: 0.666667, lift: 1 },
      { productId: "product:recurring-bread", pairSessionCount: 1, support: 0.333333, confidence: 0.333333, lift: 1 },
    ],
  );

  const eggs = suggestions.find((suggestion) => suggestion.productId === "product:recurring-eggs");
  assert.deepEqual(eggs.activeShoppingIntentIds, [activeEggIntentId]);
  assert.equal(eggs.evidence.shoppingSessionCount, 2);
  assert.equal(eggs.evidence.timingStatus, "due");
  assert.equal(eggs.evidence.coPurchases[0].productId, "product:recurring-milk");
  assert.equal(eggs.evidence.coPurchases[0].confidence, 1);

  const shoppingIntentCount = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM shopping_intents");
  assert.equal(shoppingIntentCount.rows[0]?.count, 2);

  const foreign = await app.inject({
    method: "GET",
    url: "/shopping/recurring-suggestions?asOf=2026-10-31T10%3A00%3A00.000Z",
    headers: headers(householdTwo, memberTwo),
  });
  assert.equal(foreign.statusCode, 200, foreign.body);
  assert.deepEqual(foreign.json().suggestions.map((suggestion: any) => suggestion.productName), ["Bread"]);
});

test("recurring shopping suggestions ignore non-stock lines and future purchases at the requested evidence time", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);

  await addPurchase(db, householdOne, "purchase:past-1", "2026-10-01T10:00:00.000Z", ["product:recurring-milk"]);
  await addPurchase(db, householdOne, "purchase:future-1", "2026-11-20T10:00:00.000Z", ["product:recurring-milk"]);

  const sourceId = "source:non-stock";
  const draftId = "draft:non-stock";
  const operationId = "operation:non-stock";
  await db.query(
    `INSERT INTO receipt_sources(id, household_id, kind, original_name, sha256, created_at)
     VALUES($1,$2,'fixture','non-stock.txt','sha:non-stock','2026-10-10T10:00:00.000Z')`,
    [sourceId, householdOne],
  );
  await db.query(
    `INSERT INTO receipt_drafts(
       id, household_id, source_id, store_name, purchased_at, currency, printed_total_minor,
       parser_provider, parser_version, status
     ) VALUES($1,$2,$3,'History store','2026-10-10T10:00:00.000Z','EUR',100,'test','1','reviewed')`,
    [draftId, householdOne, sourceId],
  );
  await db.query(
    `INSERT INTO operation_intents(
       id, household_id, client_operation_id, kind, payload_hash, state, original_event_at
     ) VALUES($1,$2,'non-stock-confirm','confirm_receipt','history-test','committed','2026-10-10T10:00:00.000Z')`,
    [operationId, householdOne],
  );
  await db.query(
    `INSERT INTO purchases(
       id, household_id, operation_id, receipt_draft_id, store_name, purchased_at, currency, printed_total_minor
     ) VALUES('purchase:non-stock',$1,$2,$3,'History store','2026-10-10T10:00:00.000Z','EUR',100)`,
    [householdOne, operationId, draftId],
  );
  await db.query(
    `INSERT INTO receipt_line_candidates(
       id, draft_id, sequence, raw_text, role, paid_minor, currency, product_id
     ) VALUES('candidate:non-stock',$1,0,'MILK DISCOUNT','discount',-100,'EUR','product:recurring-milk')`,
    [draftId],
  );
  await db.query(
    `INSERT INTO purchase_lines(
       id, purchase_id, source_candidate_id, sequence, raw_text, role, paid_minor, currency, product_id
     ) VALUES('line:non-stock','purchase:non-stock','candidate:non-stock',0,'MILK DISCOUNT','discount',-100,'EUR','product:recurring-milk')`,
  );

  const response = await app.inject({
    method: "GET",
    url: "/shopping/recurring-suggestions?asOf=2026-10-31T10%3A00%3A00.000Z",
    headers: headers(),
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json().suggestions, []);

  const invalid = await app.inject({
    method: "GET",
    url: "/shopping/recurring-suggestions?asOf=definitely-not-a-date",
    headers: headers(),
  });
  assert.equal(invalid.statusCode, 400, invalid.body);
});

test("recurring shopping timing characterizes elapsed-day behavior across the DST fall-back boundary", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);

  await addPurchase(
    db,
    householdOne,
    "purchase:dst-before-fallback",
    "2026-10-24T10:00:00+02:00",
    ["product:recurring-milk"],
  );
  await addPurchase(
    db,
    householdOne,
    "purchase:dst-after-fallback",
    "2026-10-25T10:00:00+01:00",
    ["product:recurring-milk"],
  );

  const response = await app.inject({
    method: "GET",
    url: "/shopping/recurring-suggestions?asOf=2026-10-26T10%3A00%3A00%2B01%3A00",
    headers: headers(),
  });
  assert.equal(response.statusCode, 200, response.body);

  const suggestion = response.json<{ suggestions: Array<any> }>().suggestions[0];
  assert.equal(suggestion.productId, "product:recurring-milk");
  assert.deepEqual(suggestion.evidence.purchases.map((purchase: any) => purchase.purchasedAt), [
    "2026-10-25T09:00:00.000Z",
    "2026-10-24T08:00:00.000Z",
  ]);
  assert.deepEqual(suggestion.evidence.intervalDays, [1.042]);
  assert.equal(suggestion.evidence.typicalIntervalDays, 1.042);
  assert.equal(suggestion.evidence.daysSinceLastPurchase, 1);
  assert.equal(suggestion.evidence.elapsedToTypicalIntervalRatio, 0.959693);
  assert.equal(suggestion.evidence.nextExpectedAt, "2026-10-26T10:00:28.800Z");
  assert.equal(suggestion.evidence.timingStatus, "upcoming");
});
