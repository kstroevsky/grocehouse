import assert from "node:assert/strict";
import test from "node:test";
import type { Database } from "../../db/client.js";
import { createTestServer } from "../../testing/testServer.js";

const householdOne = "household:conversion-one";
const householdTwo = "household:conversion-two";
const memberOne = "member:conversion-one";
const memberTwo = "member:conversion-two";

function headers(householdId: string, memberId: string) {
  return {
    "x-groceries-household-id": householdId,
    "x-groceries-member-id": memberId,
  };
}

async function seed(db: Database) {
  await db.query(
    `INSERT INTO households(id, display_name)
     VALUES($1,'Conversion household one'),($2,'Conversion household two')`,
    [householdOne, householdTwo],
  );
  await db.query(
    `INSERT INTO members(id, display_name)
     VALUES($1,'Conversion member one'),($2,'Conversion member two')`,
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
       ('product:conversion-global','generic','Shared flour',NULL),
       ('product:conversion-private','generic','Private flour',$1)`,
    [householdOne],
  );
}

test("conversion evidence and preferred units stay household scoped for shared products", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);

  const oneHeaders = headers(householdOne, memberOne);
  const twoHeaders = headers(householdTwo, memberTwo);
  const productUrl = "/products/product%3Aconversion-global";

  const initial = await app.inject({ method: "GET", url: `${productUrl}/conversions`, headers: oneHeaders });
  assert.equal(initial.statusCode, 200, initial.body);
  assert.deepEqual(initial.json().settings, {
    edges: [],
    preferences: { preferredUseUnit: null, preferredShoppingUnit: null },
  });

  const savedEdge = await app.inject({
    method: "PUT",
    url: `${productUrl}/conversions`,
    headers: oneHeaders,
    payload: {
      id: "density:g-ml",
      fromUnit: "g",
      toUnit: "ml",
      factor: 0.8,
      status: "estimated",
      provenance: { kind: "user_measurement", reference: "kitchen-scale", note: "Measured once" },
    },
  });
  assert.equal(savedEdge.statusCode, 200, savedEdge.body);
  assert.deepEqual(savedEdge.json().settings.edges, [{
    id: "density:g-ml",
    fromUnit: "g",
    toUnit: "ml",
    factor: 0.8,
    status: "estimated",
    provenance: { kind: "user_measurement", reference: "kitchen-scale", note: "Measured once" },
  }]);

  const preferences = await app.inject({
    method: "PUT",
    url: `${productUrl}/unit-preferences`,
    headers: oneHeaders,
    payload: { preferredUseUnit: "g", preferredShoppingUnit: "kg" },
  });
  assert.equal(preferences.statusCode, 200, preferences.body);
  assert.deepEqual(preferences.json().settings.preferences, {
    preferredUseUnit: "g",
    preferredShoppingUnit: "kg",
  });

  const otherHousehold = await app.inject({ method: "GET", url: `${productUrl}/conversions`, headers: twoHeaders });
  assert.equal(otherHousehold.statusCode, 200, otherHousehold.body);
  assert.deepEqual(otherHousehold.json().settings, {
    edges: [],
    preferences: { preferredUseUnit: null, preferredShoppingUnit: null },
  });

  const secondHouseholdSameEdgeId = await app.inject({
    method: "PUT",
    url: `${productUrl}/conversions`,
    headers: twoHeaders,
    payload: {
      id: "density:g-ml",
      fromUnit: "g",
      toUnit: "ml",
      factor: 1,
      status: "exact",
      provenance: { kind: "manufacturer" },
    },
  });
  assert.equal(secondHouseholdSameEdgeId.statusCode, 200, secondHouseholdSameEdgeId.body);
  assert.equal(secondHouseholdSameEdgeId.json().settings.edges[0]?.factor, 1);

  const firstHouseholdAgain = await app.inject({ method: "GET", url: `${productUrl}/conversions`, headers: oneHeaders });
  assert.equal(firstHouseholdAgain.json().settings.edges[0]?.factor, 0.8);
});

test("conversion settings support replacement, deletion, clearing, and private-product access checks", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());
  await seed(db);

  const oneHeaders = headers(householdOne, memberOne);
  const twoHeaders = headers(householdTwo, memberTwo);
  const globalUrl = "/products/product%3Aconversion-global";

  const incomplete = await app.inject({
    method: "PUT",
    url: `${globalUrl}/conversions`,
    headers: oneHeaders,
    payload: {
      id: "piece:g",
      fromUnit: "piece",
      toUnit: "g",
      status: "incomplete",
      provenance: { kind: "missing_package_weight" },
    },
  });
  assert.equal(incomplete.statusCode, 200, incomplete.body);
  assert.equal(incomplete.json().settings.edges[0]?.factor, undefined);

  const replaced = await app.inject({
    method: "PUT",
    url: `${globalUrl}/conversions`,
    headers: oneHeaders,
    payload: {
      id: "piece:g",
      fromUnit: "piece",
      toUnit: "g",
      factor: 125,
      status: "estimated",
      provenance: { kind: "user_measurement" },
    },
  });
  assert.equal(replaced.statusCode, 200, replaced.body);
  assert.equal(replaced.json().settings.edges[0]?.factor, 125);

  const invalid = await app.inject({
    method: "PUT",
    url: `${globalUrl}/conversions`,
    headers: oneHeaders,
    payload: {
      id: "invalid",
      fromUnit: "g",
      toUnit: "ml",
      factor: 1,
      status: "incomplete",
      provenance: { kind: "user" },
    },
  });
  assert.equal(invalid.statusCode, 400, invalid.body);

  const cleared = await app.inject({
    method: "PUT",
    url: `${globalUrl}/unit-preferences`,
    headers: oneHeaders,
    payload: { preferredUseUnit: null, preferredShoppingUnit: null },
  });
  assert.equal(cleared.statusCode, 200, cleared.body);
  assert.deepEqual(cleared.json().settings.preferences, {
    preferredUseUnit: null,
    preferredShoppingUnit: null,
  });

  const deleted = await app.inject({
    method: "DELETE",
    url: `${globalUrl}/conversions/${encodeURIComponent("piece:g")}`,
    headers: oneHeaders,
  });
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.deepEqual(deleted.json().settings.edges, []);

  const privateDenied = await app.inject({
    method: "GET",
    url: "/products/product%3Aconversion-private/conversions",
    headers: twoHeaders,
  });
  assert.equal(privateDenied.statusCode, 404, privateDenied.body);
});
