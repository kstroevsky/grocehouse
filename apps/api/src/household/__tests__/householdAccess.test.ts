import assert from "node:assert/strict";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import type { Database } from "../../db/client.js";
import { matchingMetricsSummary } from "../../matchingMetricsRead.js";
import { createTestServer } from "../../testing/testServer.js";
import {
  householdSessionTokenHash,
  issueHouseholdSession,
} from "../sessionAccess.js";

interface Access {
  householdId: string;
  memberId: string;
}

interface DraftLine {
  id: string;
  rawText: string;
  role: string;
  paidAmount: { minor: number };
  productId?: string;
  productResolution?: string;
}

interface Draft {
  id: string;
  status: string;
  reviewRevision: number;
  productMatchRevision: number;
  duplicateReview?: {
    state: "clear" | "needs_review" | "same_purchase" | "distinct_purchase";
    matchedDraftId?: string;
  };
  lines: DraftLine[];
}

interface PantryItem {
  lotId: string;
  productId: string;
  remaining: number;
  unit: "piece" | "g" | "ml";
}

const postgresDatabaseUrl = process.env.GROCERIES_HOUSEHOLD_POSTGRES_URL;

const householdOne = "household:test-one";
const householdTwo = "household:test-two";
const memberA = "member:test-a";
const memberB = "member:test-b";
const memberC = "member:test-c";

const accessA: Access = { householdId: householdOne, memberId: memberA };
const accessB: Access = { householdId: householdOne, memberId: memberB };
const accessC: Access = { householdId: householdTwo, memberId: memberC };

function headers(access: Access) {
  return {
    "x-groceries-household-id": access.householdId,
    "x-groceries-member-id": access.memberId,
  };
}

function sessionHeaders(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function seedHouseholds(db: Database) {
  await db.query(
    `INSERT INTO households(id, display_name)
     VALUES($1,'Test household one'),($2,'Test household two')`,
    [householdOne, householdTwo],
  );
  await db.query(
    `INSERT INTO members(id, display_name)
     VALUES($1,'Test member A'),($2,'Test member B'),($3,'Test member C')`,
    [memberA, memberB, memberC],
  );
  await db.query(
    `INSERT INTO household_memberships(household_id, member_id)
     VALUES($1,$3),($1,$4),($2,$5)`,
    [householdOne, householdTwo, memberA, memberB, memberC],
  );
}

async function createHarness() {
  const harness = await createTestServer({
    databaseUrl: postgresDatabaseUrl ?? "pglite:",
    resetDatabase: postgresDatabaseUrl !== undefined,
    routeDependencies: {
      lookupExactOpenFoodFactsProduct: async (_db, barcode) => ({
        barcode,
        product: null,
        cacheHit: false,
      }),
    },
  });
  await seedHouseholds(harness.db);
  return harness;
}

test("household member listing is scoped to the authenticated household", async (context) => {
  const { app } = await createHarness();
  context.after(() => app.close());

  const first = await app.inject({ method: "GET", url: "/household/members", headers: headers(accessB) });
  const second = await app.inject({ method: "GET", url: "/household/members", headers: headers(accessC) });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(second.statusCode, 200, second.body);
  assert.deepEqual(first.json(), {
    members: [
      { memberId: memberA, displayName: "Test member A" },
      { memberId: memberB, displayName: "Test member B" },
    ],
  });
  assert.deepEqual(second.json(), {
    members: [{ memberId: memberC, displayName: "Test member C" }],
  });
});

async function createDraft(
  app: FastifyInstance,
  access: Access | undefined,
  intakeId: string,
  fixtureId: "edeka" | "kaufland" = "edeka",
): Promise<Draft> {
  const response = await app.inject({
    method: "POST",
    url: "/receipt-drafts/from-fixture",
    headers: access ? headers(access) : undefined,
    payload: {
      intakeId,
      fixtureId,
      originalName: `${intakeId}.jpg`,
    },
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<{ draft: Draft }>().draft;
}

async function readDraft(app: FastifyInstance, access: Access, draftId: string): Promise<Draft> {
  const response = await app.inject({
    method: "GET",
    url: `/receipt-drafts/${encodeURIComponent(draftId)}`,
    headers: headers(access),
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<{ draft: Draft }>().draft;
}

function confirmationPayload(draft: Draft, operationId: string) {
  return {
    operationId,
    reviewRevision: draft.reviewRevision,
    productMatchRevision: draft.productMatchRevision,
  };
}

async function confirmDraft(
  app: FastifyInstance,
  access: Access | undefined,
  draft: Draft,
  operationId: string,
) {
  return app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`,
    headers: access ? headers(access) : undefined,
    payload: confirmationPayload(draft, operationId),
  });
}

function stockLine(draft: Draft, rawText?: string): DraftLine {
  const line = rawText
    ? draft.lines.find((candidate) => candidate.rawText === rawText)
    : draft.lines.find((candidate) => candidate.role === "stock");
  assert.ok(line, rawText ? `Stock line ${rawText} was not found` : "A stock line was not found");
  return line;
}

async function resolveDuplicateAsDistinct(app: FastifyInstance, access: Access, draft: Draft): Promise<Draft> {
  if (draft.duplicateReview?.state !== "needs_review") return draft;
  const response = await app.inject({
    method: "PATCH",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/duplicate-review`,
    headers: headers(access),
    payload: { action: "distinct_purchase" },
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<{ draft: Draft }>().draft;
}

async function setLineProduct(
  app: FastifyInstance,
  access: Access,
  draft: Draft,
  line: DraftLine,
  payload: { action: "create" } | { action: "match"; productId: string; source?: "manual" },
): Promise<Draft> {
  const response = await app.inject({
    method: "PATCH",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/lines/${encodeURIComponent(line.id)}/product`,
    headers: headers(access),
    payload,
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<{ draft: Draft }>().draft;
}

async function insertGlobalProduct(db: Database, id = "gtin:0400000000001") {
  await db.query(
    `INSERT INTO products(id, kind, display_name, barcode, owner_household_id)
     VALUES($1,'packaged','Shared catalog product','0400000000001',NULL)`,
    [id],
  );
  return id;
}

test("access headers require a valid equal-member household membership", async (context) => {
  const { app } = await createHarness();
  context.after(() => app.close());

  const missingPair = await app.inject({
    method: "GET",
    url: "/pantry",
    headers: { "x-groceries-household-id": householdOne },
  });
  assert.equal(missingPair.statusCode, 400);

  const invalidMembership = await app.inject({
    method: "GET",
    url: "/pantry",
    headers: {
      "x-groceries-household-id": householdTwo,
      "x-groceries-member-id": memberA,
    },
  });
  assert.equal(invalidMembership.statusCode, 404);

  for (const access of [accessA, accessB]) {
    const response = await app.inject({ method: "GET", url: "/pantry", headers: headers(access) });
    assert.equal(response.statusCode, 200, response.body);
  }
});

test("non-loopback trusted mode rejects headerless legacy access while explicit members still work", async (context) => {
  const harness = await createTestServer({
    databaseUrl: postgresDatabaseUrl ?? "pglite:",
    resetDatabase: postgresDatabaseUrl !== undefined,
    routeDependencies: { allowLegacyAccess: false },
  });
  context.after(() => harness.app.close());
  await seedHouseholds(harness.db);

  const headerless = await harness.app.inject({ method: "GET", url: "/pantry" });
  assert.equal(headerless.statusCode, 400);
  assert.match(headerless.body, /access headers are required/i);

  const explicit = await harness.app.inject({
    method: "GET",
    url: "/pantry",
    headers: headers(accessA),
  });
  assert.equal(explicit.statusCode, 200, explicit.body);
});

test("authenticated session mode derives access from bearer session state", async (context) => {
  const harness = await createTestServer({
    databaseUrl: postgresDatabaseUrl ?? "pglite:",
    resetDatabase: postgresDatabaseUrl !== undefined,
    routeDependencies: { allowLegacyAccess: false, requireAuthenticatedSession: true },
  });
  context.after(() => harness.app.close());
  await seedHouseholds(harness.db);

  const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
  const tokenA = (await issueHouseholdSession(harness.db, accessA, expiresAt)).token;
  const tokenB = (await issueHouseholdSession(harness.db, accessB, expiresAt)).token;
  const tokenC = (await issueHouseholdSession(harness.db, accessC, expiresAt)).token;
  const revokedToken = "test-session-token-revoked-000000000003";
  const expiredToken = "test-session-token-expired-000000000004";
  await harness.db.query(
    `INSERT INTO household_sessions(token_hash, household_id, member_id, expires_at, revoked_at)
     VALUES($1,$2,$3,NULL,now()),
           ($4,$2,$3,now() - interval '1 minute',NULL)`,
    [
      householdSessionTokenHash(revokedToken),
      householdOne,
      memberA,
      householdSessionTokenHash(expiredToken),
    ],
  );

  const storedSession = await harness.db.query<{ token_hash: string } & Record<string, unknown>>(
    "SELECT token_hash FROM household_sessions WHERE household_id=$1 AND member_id=$2 AND revoked_at IS NULL",
    [householdOne, memberA],
  );
  assert.equal(storedSession.rows[0]?.token_hash, householdSessionTokenHash(tokenA));
  assert.notEqual(storedSession.rows[0]?.token_hash, tokenA);
  await assert.rejects(
    issueHouseholdSession(
      harness.db,
      { householdId: householdOne, memberId: "member:missing" },
      expiresAt,
    ),
    /membership was not found/i,
  );

  const missing = await harness.app.inject({ method: "GET", url: "/household/members" });
  assert.equal(missing.statusCode, 401);

  const invalid = await harness.app.inject({
    method: "GET",
    url: "/household/members",
    headers: { authorization: "Bearer invalid-session-token" },
  });
  assert.equal(invalid.statusCode, 401);

  for (const token of [revokedToken, expiredToken]) {
    const response = await harness.app.inject({
      method: "GET",
      url: "/household/members",
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(response.statusCode, 401);
  }

  for (const token of [tokenA, tokenB]) {
    const response = await harness.app.inject({
      method: "GET",
      url: "/household/members",
      headers: {
        authorization: `Bearer ${token}`,
        "x-groceries-household-id": householdTwo,
        "x-groceries-member-id": memberC,
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(
      response.json().members.map((member: { memberId: string }) => member.memberId).sort(),
      [memberA, memberB],
    );
  }

  const sessionIdentity = await harness.app.inject({
    method: "GET",
    url: "/session",
    headers: { authorization: `Bearer ${tokenA}` },
  });
  assert.equal(sessionIdentity.statusCode, 200, sessionIdentity.body);
  assert.deepEqual(sessionIdentity.json(), {
    expiresAt: expiresAt.toISOString(),
    householdId: householdOne,
    memberId: memberA,
  });

  const logout = await harness.app.inject({
    method: "DELETE",
    url: "/session",
    headers: { authorization: `Bearer ${tokenA}` },
  });
  assert.equal(logout.statusCode, 200, logout.body);
  assert.deepEqual(logout.json(), { revoked: true });
  const loggedOut = await harness.app.inject({
    method: "GET",
    url: "/household/members",
    headers: { authorization: `Bearer ${tokenA}` },
  });
  assert.equal(loggedOut.statusCode, 401);

  const foreignHousehold = await harness.app.inject({
    method: "GET",
    url: "/household/members",
    headers: {
      authorization: `Bearer ${tokenC}`,
      "x-groceries-household-id": householdOne,
      "x-groceries-member-id": memberA,
    },
  });
  assert.equal(foreignHousehold.statusCode, 200, foreignHousehold.body);
  assert.deepEqual(foreignHousehold.json().members, [{ memberId: memberC, displayName: "Test member C" }]);

  await harness.db.query(
    "DELETE FROM household_memberships WHERE household_id=$1 AND member_id=$2",
    [householdTwo, memberC],
  );
  const removedMembership = await harness.app.inject({
    method: "GET",
    url: "/household/members",
    headers: { authorization: `Bearer ${tokenC}` },
  });
  assert.equal(removedMembership.statusCode, 401);
});

test("independent sessions for one member share household writes while foreign sessions stay isolated", async (context) => {
  const harness = await createTestServer({
    databaseUrl: postgresDatabaseUrl ?? "pglite:",
    resetDatabase: postgresDatabaseUrl !== undefined,
    routeDependencies: { allowLegacyAccess: false, requireAuthenticatedSession: true },
  });
  context.after(() => harness.app.close());
  await seedHouseholds(harness.db);

  const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
  const firstSession = (await issueHouseholdSession(harness.db, accessA, expiresAt)).token;
  const secondSession = (await issueHouseholdSession(harness.db, accessA, expiresAt)).token;
  const foreignSession = (await issueHouseholdSession(harness.db, accessC, expiresAt)).token;

  assert.notEqual(firstSession, secondSession);

  const created = await harness.app.inject({
    method: "POST",
    url: "/receipt-drafts/from-fixture",
    headers: sessionHeaders(firstSession),
    payload: {
      intakeId: "same-member-sessions-0001",
      fixtureId: "edeka",
      originalName: "same-member-sessions.jpg",
    },
  });
  assert.equal(created.statusCode, 200, created.body);
  const draft = created.json<{ draft: Draft }>().draft;

  const sharedRead = await harness.app.inject({
    method: "GET",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}`,
    headers: sessionHeaders(secondSession),
  });
  assert.equal(sharedRead.statusCode, 200, sharedRead.body);

  const confirmed = await harness.app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`,
    headers: sessionHeaders(secondSession),
    payload: confirmationPayload(draft, "same-member-sessions-confirm-0001"),
  });
  assert.equal(confirmed.statusCode, 200, confirmed.body);

  const firstPantry = await harness.app.inject({
    method: "GET",
    url: "/pantry",
    headers: sessionHeaders(firstSession),
  });
  const secondPantry = await harness.app.inject({
    method: "GET",
    url: "/pantry",
    headers: sessionHeaders(secondSession),
  });
  assert.equal(firstPantry.statusCode, 200, firstPantry.body);
  assert.equal(secondPantry.statusCode, 200, secondPantry.body);
  assert.deepEqual(firstPantry.json(), secondPantry.json());
  assert.ok(firstPantry.json<{ pantry: PantryItem[] }>().pantry.length > 0);

  const foreignRead = await harness.app.inject({
    method: "GET",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}`,
    headers: sessionHeaders(foreignSession),
  });
  assert.equal(foreignRead.statusCode, 404, foreignRead.body);

  const revoked = await harness.app.inject({
    method: "DELETE",
    url: "/session",
    headers: sessionHeaders(firstSession),
  });
  assert.equal(revoked.statusCode, 200, revoked.body);

  const revokedRead = await harness.app.inject({
    method: "GET",
    url: "/pantry",
    headers: sessionHeaders(firstSession),
  });
  assert.equal(revokedRead.statusCode, 401, revokedRead.body);

  const survivingRead = await harness.app.inject({
    method: "GET",
    url: "/pantry",
    headers: sessionHeaders(secondSession),
  });
  assert.equal(survivingRead.statusCode, 200, survivingRead.body);
  assert.deepEqual(survivingRead.json(), secondPantry.json());
});

test("same intake IDs and duplicate detection are isolated by household", async (context) => {
  const { app } = await createHarness();
  context.after(() => app.close());

  const first = await createDraft(app, accessA, "same-intake-0001");
  const otherHousehold = await createDraft(app, accessC, "same-intake-0001");

  assert.notEqual(first.id, otherHousehold.id);
  assert.equal(first.duplicateReview?.state, "clear");
  assert.equal(otherHousehold.duplicateReview?.state, "clear");
  assert.equal(first.lines.length, otherHousehold.lines.length);
  assert.notDeepEqual(
    first.lines.map((line) => line.id),
    otherHousehold.lines.map((line) => line.id),
  );

  const duplicate = await createDraft(app, accessA, "same-intake-0002");
  assert.equal(duplicate.duplicateReview?.state, "needs_review");
  assert.equal(duplicate.duplicateReview?.matchedDraftId, first.id);
});

test("equal members share edits and confirmations while foreign households see 404", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  let draft = await createDraft(app, accessA, "equal-member-0001");
  const line = stockLine(draft);
  const edited = await app.inject({
    method: "PATCH",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/lines/${encodeURIComponent(line.id)}`,
    headers: headers(accessB),
    payload: { paidMinor: line.paidAmount.minor },
  });
  assert.equal(edited.statusCode, 200, edited.body);
  draft = edited.json<{ draft: Draft }>().draft;

  const readByFirstMember = await readDraft(app, accessA, draft.id);
  assert.equal(readByFirstMember.reviewRevision, draft.reviewRevision);

  const foreignRead = await app.inject({
    method: "GET",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}`,
    headers: headers(accessC),
  });
  assert.equal(foreignRead.statusCode, 404);

  const foreignEdit = await app.inject({
    method: "PATCH",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/lines/${encodeURIComponent(line.id)}`,
    headers: headers(accessC),
    payload: { paidMinor: line.paidAmount.minor },
  });
  assert.equal(foreignEdit.statusCode, 404);

  const operationId = "shared-confirm-operation";
  const confirmed = await confirmDraft(app, accessA, draft, operationId);
  assert.equal(confirmed.statusCode, 200, confirmed.body);
  const confirmation = confirmed.json<{ confirmation: unknown }>().confirmation;

  const replayByEqualMember = await confirmDraft(app, accessB, draft, operationId);
  assert.equal(replayByEqualMember.statusCode, 200, replayByEqualMember.body);
  assert.deepEqual(replayByEqualMember.json<{ confirmation: unknown }>().confirmation, confirmation);

  const foreignConfirm = await confirmDraft(app, accessC, draft, operationId);
  assert.equal(foreignConfirm.statusCode, 404);

  const otherDraft = await createDraft(app, accessC, "equal-member-0002");
  const otherConfirmed = await confirmDraft(app, accessC, otherDraft, operationId);
  assert.equal(otherConfirmed.statusCode, 200, otherConfirmed.body);

  const operations = await db.query<{
    id: string;
    household_id: string;
    client_operation_id: string;
  } & Record<string, unknown>>(
    `SELECT id, household_id, client_operation_id
       FROM operation_intents
      WHERE client_operation_id=$1
      ORDER BY household_id`,
    [operationId],
  );
  assert.equal(operations.rows.length, 2);
  assert.deepEqual(operations.rows.map((row) => row.household_id), [householdOne, householdTwo]);
  assert.notEqual(operations.rows[0]?.id, operations.rows[1]?.id);
});

test("equal household members can approve separate receipt subsets while foreign households see 404", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const draft = await createDraft(app, accessA, "partial-member-0001");
  const stock = draft.lines.filter((line) => line.role === "stock");
  assert.ok(stock[0] && stock[1] && stock[2]);
  const url = `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`;
  const revisions = {
    reviewRevision: draft.reviewRevision,
    productMatchRevision: draft.productMatchRevision,
  };

  const first = await app.inject({
    method: "POST",
    url,
    headers: headers(accessA),
    payload: { operationId: "partial-member-op-a", ...revisions, lineIds: [stock[0].id] },
  });
  assert.equal(first.statusCode, 200, first.body);

  const second = await app.inject({
    method: "POST",
    url,
    headers: headers(accessB),
    payload: { operationId: "partial-member-op-b", ...revisions, lineIds: [stock[1].id] },
  });
  assert.equal(second.statusCode, 200, second.body);
  assert.equal(
    second.json<{ confirmation: { purchaseId: string } }>().confirmation.purchaseId,
    first.json<{ confirmation: { purchaseId: string } }>().confirmation.purchaseId,
  );

  const foreign = await app.inject({
    method: "POST",
    url,
    headers: headers(accessC),
    payload: { operationId: "partial-member-op-c", ...revisions, lineIds: [stock[2].id] },
  });
  assert.equal(foreign.statusCode, 404, foreign.body);

  const purchases = await db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM purchases WHERE household_id=$1",
    [householdOne],
  );
  assert.equal(purchases.rows[0]?.count, 1);
});

test("private products stay inside their household while global catalog products remain reusable", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  let firstDraft = await createDraft(app, accessA, "private-product-0001", "kaufland");
  const privateLine = stockLine(firstDraft, "KGold.getr.Tomaten #1");
  firstDraft = await setLineProduct(app, accessA, firstDraft, privateLine, { action: "create" });
  const privateProductId = stockLine(firstDraft, "KGold.getr.Tomaten #1").productId;
  assert.ok(privateProductId);
  assert.ok(privateProductId.startsWith("product:"));
  assert.equal((await confirmDraft(app, accessA, firstDraft, "private-product-confirm")).statusCode, 200);

  const ownDetail = await app.inject({
    method: "GET",
    url: `/products/${encodeURIComponent(privateProductId)}`,
    headers: headers(accessB),
  });
  assert.equal(ownDetail.statusCode, 200, ownDetail.body);

  const foreignDetail = await app.inject({
    method: "GET",
    url: `/products/${encodeURIComponent(privateProductId)}`,
    headers: headers(accessC),
  });
  assert.equal(foreignDetail.statusCode, 404);

  const globalProductId = await insertGlobalProduct(db);
  for (const access of [accessA, accessC]) {
    const detail = await app.inject({
      method: "GET",
      url: `/products/${encodeURIComponent(globalProductId)}`,
      headers: headers(access),
    });
    assert.equal(detail.statusCode, 200, detail.body);
  }

  const h2Draft = await createDraft(app, accessC, "private-product-0002");
  const h2Line = stockLine(h2Draft);
  const foreignMatch = await app.inject({
    method: "PATCH",
    url: `/receipt-drafts/${encodeURIComponent(h2Draft.id)}/lines/${encodeURIComponent(h2Line.id)}/product`,
    headers: headers(accessC),
    payload: { action: "match", productId: privateProductId, source: "manual" },
  });
  assert.equal(foreignMatch.statusCode, 404);

  const productsH1 = await app.inject({ method: "GET", url: "/products", headers: headers(accessA) });
  const productsH2 = await app.inject({ method: "GET", url: "/products", headers: headers(accessC) });
  assert.equal(productsH1.statusCode, 200, productsH1.body);
  assert.equal(productsH2.statusCode, 200, productsH2.body);
  const h1Ids = productsH1.json<{ products: Array<{ id: string }> }>().products.map((product) => product.id);
  const h2Ids = productsH2.json<{ products: Array<{ id: string }> }>().products.map((product) => product.id);
  assert.ok(h1Ids.includes(privateProductId));
  assert.ok(h1Ids.includes(globalProductId));
  assert.ok(!h2Ids.includes(privateProductId));
  assert.ok(h2Ids.includes(globalProductId));
});

test("pantry, stock actions, undo, and histories are household-scoped with equal-member control", async (context) => {
  const { app } = await createHarness();
  context.after(() => app.close());

  const firstDraft = await createDraft(app, accessA, "stock-scope-0001");
  const secondDraft = await createDraft(app, accessC, "stock-scope-0002");
  assert.equal((await confirmDraft(app, accessA, firstDraft, "stock-scope-confirm-1")).statusCode, 200);
  assert.equal((await confirmDraft(app, accessC, secondDraft, "stock-scope-confirm-2")).statusCode, 200);

  const pantryH1Response = await app.inject({ method: "GET", url: "/pantry", headers: headers(accessB) });
  const pantryH2Response = await app.inject({ method: "GET", url: "/pantry", headers: headers(accessC) });
  assert.equal(pantryH1Response.statusCode, 200, pantryH1Response.body);
  assert.equal(pantryH2Response.statusCode, 200, pantryH2Response.body);
  const pantryH1 = pantryH1Response.json<{ pantry: PantryItem[] }>().pantry;
  const pantryH2 = pantryH2Response.json<{ pantry: PantryItem[] }>().pantry;
  assert.ok(pantryH1.length > 0);
  assert.ok(pantryH2.length > 0);
  assert.ok(pantryH1.every((item) => !pantryH2.some((other) => other.lotId === item.lotId)));

  const lot = pantryH1.find((item) => item.remaining > 0)!;
  const foreignAction = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/action`,
    headers: headers(accessC),
    payload: { operationId: "foreign-lot-action", kind: "consume", quantity: Math.min(1, lot.remaining), unit: lot.unit },
  });
  assert.equal(foreignAction.statusCode, 404);

  const action = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/action`,
    headers: headers(accessA),
    payload: { operationId: "shared-lot-action", kind: "consume", quantity: Math.min(1, lot.remaining), unit: lot.unit },
  });
  assert.equal(action.statusCode, 200, action.body);
  const movementId = action.json<{ result: { movementId: string } }>().result.movementId;

  const foreignUndo = await app.inject({
    method: "POST",
    url: `/movements/${encodeURIComponent(movementId)}/undo`,
    headers: headers(accessC),
    payload: { operationId: "foreign-movement-undo" },
  });
  assert.equal(foreignUndo.statusCode, 404);

  const equalMemberUndo = await app.inject({
    method: "POST",
    url: `/movements/${encodeURIComponent(movementId)}/undo`,
    headers: headers(accessB),
    payload: { operationId: "equal-member-undo" },
  });
  assert.equal(equalMemberUndo.statusCode, 200, equalMemberUndo.body);

  const purchasesH1 = await app.inject({ method: "GET", url: "/history/purchases", headers: headers(accessB) });
  const purchasesH2 = await app.inject({ method: "GET", url: "/history/purchases", headers: headers(accessC) });
  const h1Purchases = purchasesH1.json<{
    purchases: Array<{
      id: string;
      receiptDraftId: string;
      storeName: string;
      purchasedAt: string;
      printedTotalMinor: number;
      lineCount: number;
    }>;
  }>().purchases;
  const h2Purchases = purchasesH2.json<{ purchases: Array<{ receiptDraftId: string }> }>().purchases;
  assert.deepEqual(
    h1Purchases.map((purchase) => purchase.receiptDraftId),
    [firstDraft.id],
  );
  assert.deepEqual(
    h2Purchases.map((purchase) => purchase.receiptDraftId),
    [secondDraft.id],
  );
  assert.ok(h1Purchases[0]);
  assert.ok(h1Purchases[0].id);
  assert.ok(h1Purchases[0].storeName);
  assert.equal(new Date(h1Purchases[0].purchasedAt).toISOString(), h1Purchases[0].purchasedAt);
  assert.ok(Number.isInteger(h1Purchases[0].printedTotalMinor));
  assert.ok(h1Purchases[0].lineCount > 0);

  const movementsH1 = await app.inject({ method: "GET", url: "/history/movements", headers: headers(accessA) });
  const movementsH2 = await app.inject({ method: "GET", url: "/history/movements", headers: headers(accessC) });
  const h1Movements = movementsH1.json<{
    movements: Array<{
      id: string;
      operationId: string;
      lotId: string;
      productId: string;
      displayName: string;
      quantity: number;
      unit: "piece" | "g" | "ml";
      occurredAt: string;
      reversesMovementId?: string;
    }>;
  }>().movements;
  const h2Movements = movementsH2.json<{ movements: Array<{ id: string }> }>().movements;
  const h1MovementIds = h1Movements.map((movement) => movement.id);
  const h2MovementIds = h2Movements.map((movement) => movement.id);
  assert.ok(h1MovementIds.includes(movementId));
  assert.ok(!h2MovementIds.includes(movementId));
  const originalMovement = h1Movements.find((movement) => movement.id === movementId);
  assert.ok(originalMovement);
  assert.equal(originalMovement.operationId, "shared-lot-action");
  assert.equal(originalMovement.lotId, lot.lotId);
  assert.equal(originalMovement.productId, lot.productId);
  assert.ok(originalMovement.displayName);
  assert.equal(originalMovement.quantity, Math.min(1, lot.remaining));
  assert.equal(originalMovement.unit, lot.unit);
  assert.equal(new Date(originalMovement.occurredAt).toISOString(), originalMovement.occurredAt);
  assert.equal(originalMovement.reversesMovementId, undefined);

  const pricesH1 = await app.inject({ method: "GET", url: "/history/prices", headers: headers(accessA) });
  const pricesH2 = await app.inject({ method: "GET", url: "/history/prices", headers: headers(accessC) });
  const h1Prices = pricesH1.json<{
    prices: Array<{
      id: string;
      purchaseLineId: string;
      productId: string;
      displayName: string;
      rawText: string;
      storeName: string;
      observedAt: string;
      paidMinor: number;
      currency: "EUR";
      basis: unknown;
    }>;
  }>().prices;
  assert.ok(h1Prices.length > 0);
  assert.ok(pricesH2.json<{ prices: unknown[] }>().prices.length > 0);
  assert.notDeepEqual(pricesH1.json(), pricesH2.json());
  const firstPrice = h1Prices[0];
  assert.ok(firstPrice);
  assert.ok(firstPrice.id);
  assert.ok(firstPrice.purchaseLineId);
  assert.ok(firstPrice.productId);
  assert.ok(firstPrice.displayName);
  assert.ok(firstPrice.rawText);
  assert.ok(firstPrice.storeName);
  assert.equal(new Date(firstPrice.observedAt).toISOString(), firstPrice.observedAt);
  assert.ok(Number.isInteger(firstPrice.paidMinor));
  assert.equal(firstPrice.currency, "EUR");
  assert.equal(typeof firstPrice.basis, "object");

  const discardQuantity = Math.min(1, lot.remaining);
  const discard = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/action`,
    headers: headers(accessB),
    payload: {
      operationId: "statistics-discard",
      kind: "discard",
      quantity: discardQuantity,
      unit: lot.unit,
      reason: "spoilage",
    },
  });
  assert.equal(discard.statusCode, 200, discard.body);

  const statisticsH1 = await app.inject({ method: "GET", url: "/history/statistics", headers: headers(accessB) });
  const statisticsH2 = await app.inject({ method: "GET", url: "/history/statistics", headers: headers(accessC) });
  assert.equal(statisticsH1.statusCode, 200, statisticsH1.body);
  assert.equal(statisticsH2.statusCode, 200, statisticsH2.body);
  const h1Statistics = statisticsH1.json<{
    statistics: {
      spending: {
        currency: "EUR";
        purchaseCount: number;
        confirmedLineCount: number;
        receiptTotalMinor: number;
        confirmedLineTotalMinor: number;
        receiptLineDifferenceMinor: number;
      };
      foodUse: Array<{ unit: "piece" | "g" | "ml"; quantity: number; movementCount: number }>;
      waste: Array<{ unit: "piece" | "g" | "ml"; quantity: number; movementCount: number }>;
      wasteByReason: Array<{ reason: string; unit: "piece" | "g" | "ml"; quantity: number; movementCount: number }>;
    };
  }>().statistics;
  const h2Statistics = statisticsH2.json<{ statistics: { spending: { purchaseCount: number } } }>().statistics;
  const expectedReceiptTotal = h1Purchases.reduce((total, purchase) => total + purchase.printedTotalMinor, 0);
  const expectedConfirmedLineTotal = firstDraft.lines.reduce((total, line) => total + line.paidAmount.minor, 0);
  assert.equal(h1Statistics.spending.currency, "EUR");
  assert.equal(h1Statistics.spending.purchaseCount, h1Purchases.length);
  assert.equal(h1Statistics.spending.confirmedLineCount, firstDraft.lines.length);
  assert.equal(h1Statistics.spending.receiptTotalMinor, expectedReceiptTotal);
  assert.equal(h1Statistics.spending.confirmedLineTotalMinor, expectedConfirmedLineTotal);
  assert.equal(
    h1Statistics.spending.receiptLineDifferenceMinor,
    expectedReceiptTotal - expectedConfirmedLineTotal,
  );
  assert.deepEqual(h1Statistics.foodUse, []);
  assert.deepEqual(h1Statistics.waste, [{ unit: lot.unit, quantity: discardQuantity, movementCount: 1 }]);
  assert.deepEqual(h1Statistics.wasteByReason, [
    { reason: "spoilage", unit: lot.unit, quantity: discardQuantity, movementCount: 1 },
  ]);
  assert.equal(h2Statistics.spending.purchaseCount, h2Purchases.length);
});

test("monthly receipt spending uses UTC purchase dates, zero buckets and household isolation", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const readMonthly = async (access: Access) => {
    const response = await app.inject({ method: "GET", url: "/history/statistics", headers: headers(access) });
    assert.equal(response.statusCode, 200, response.body);
    return response.json<{
      statistics: {
        spending: {
          purchaseCount: number;
          receiptTotalMinor: number;
          monthly: Array<{
            month: string;
            purchaseCount: number;
            confirmedLineCount: number;
            receiptTotalMinor: number;
            confirmedLineTotalMinor: number;
            receiptLineDifferenceMinor: number;
          }>;
          stores: Array<{
            storeName: string | null;
            isOther: boolean;
            purchaseCount: number;
            confirmedLineCount: number;
            receiptTotalMinor: number;
            confirmedLineTotalMinor: number;
            receiptLineDifferenceMinor: number;
          }>;
          products: Array<{
            productId: string | null;
            displayName: string | null;
            isOther: boolean;
            purchaseCount: number;
            lineCount: number;
            paidTotalMinor: number;
          }>;
        };
      };
    }>().statistics.spending;
  };

  const today = new Date();
  const monthStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
  const previousMonthEnd = new Date(monthStart.getTime() - 1);
  // The local calendar date is already the following month, while the UTC instant is still previous.
  const previousMonthWithOffset = new Date(previousMonthEnd.getTime() + 3_600_000)
    .toISOString().replace("Z", "+01:00");
  const oldestMonthStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 5, 1));
  const expectedMonths = Array.from({ length: 6 }, (_, index) =>
    new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 5 + index, 1))
      .toISOString().slice(0, 7));

  const empty = await readMonthly(accessA);
  assert.deepEqual(empty.monthly.map((month) => month.month), expectedMonths);
  assert.ok(empty.monthly.every((month) => month.purchaseCount === 0
    && month.receiptTotalMinor === 0 && month.confirmedLineTotalMinor === 0));
  assert.deepEqual(empty.stores, []);
  assert.deepEqual(empty.products, []);

  const currentDraft = await createDraft(app, accessA, "monthly-spending-current", "edeka");
  const previousDraft = await createDraft(app, accessA, "monthly-spending-previous", "kaufland");
  const foreignDraft = await createDraft(app, accessC, "monthly-spending-foreign", "edeka");
  for (const [access, draft, operationId] of [
    [accessA, currentDraft, "monthly-spending-confirm-current"],
    [accessA, previousDraft, "monthly-spending-confirm-previous"],
    [accessC, foreignDraft, "monthly-spending-confirm-foreign"],
  ] as const) {
    const confirmation = await confirmDraft(app, access, draft, operationId);
    assert.equal(confirmation.statusCode, 200, confirmation.body);
  }

  const purchased = await db.query<{
    receipt_draft_id: string;
    printed_total_minor: number;
    confirmed_line_count: number;
    confirmed_line_total_minor: number;
  }>(
    `SELECT p.receipt_draft_id, p.printed_total_minor,
            count(pl.id)::int AS confirmed_line_count,
            coalesce(sum(pl.paid_minor), 0)::bigint AS confirmed_line_total_minor
       FROM purchases p LEFT JOIN purchase_lines pl ON pl.purchase_id=p.id
      WHERE p.receipt_draft_id IN ($1, $2, $3)
      GROUP BY p.id`,
    [currentDraft.id, previousDraft.id, foreignDraft.id],
  );
  const byDraft = (draft: Draft) => {
    const row = purchased.rows.find((item) => item.receipt_draft_id === draft.id);
    assert.ok(row);
    return row;
  };
  const current = byDraft(currentDraft);
  const previous = byDraft(previousDraft);
  const foreign = byDraft(foreignDraft);

  for (const [date, draft] of [
    [monthStart.toISOString(), currentDraft],
    [previousMonthWithOffset, previousDraft],
    [monthStart.toISOString(), foreignDraft],
  ] as const) {
    await db.query("UPDATE purchases SET purchased_at=$1 WHERE receipt_draft_id=$2", [date, draft.id]);
  }

  const own = await readMonthly(accessB);
  const other = await readMonthly(accessC);
  assert.deepEqual(own.monthly.map((month) => month.month), expectedMonths);
  assert.equal(own.monthly[5]?.purchaseCount, 1);
  assert.equal(own.monthly[4]?.purchaseCount, 1);
  assert.equal(own.monthly[5]?.receiptTotalMinor, Number(current.printed_total_minor));
  assert.equal(own.monthly[4]?.receiptTotalMinor, Number(previous.printed_total_minor));
  assert.equal(own.monthly[5]?.confirmedLineCount, Number(current.confirmed_line_count));
  assert.equal(own.monthly[5]?.confirmedLineTotalMinor, Number(current.confirmed_line_total_minor));
  assert.equal(own.monthly[4]?.confirmedLineTotalMinor, Number(previous.confirmed_line_total_minor));
  assert.equal(
    own.monthly[4]?.receiptLineDifferenceMinor,
    Number(previous.printed_total_minor) - Number(previous.confirmed_line_total_minor),
  );
  assert.ok(own.monthly.slice(0, 4).every((month) => month.purchaseCount === 0));
  assert.equal(other.monthly[5]?.purchaseCount, 1);
  assert.equal(other.monthly[5]?.receiptTotalMinor, Number(foreign.printed_total_minor));
  assert.equal(other.monthly[4]?.purchaseCount, 0);

  await db.query("UPDATE purchases SET purchased_at=$1 WHERE receipt_draft_id=$2", [
    new Date(oldestMonthStart.getTime() - 1).toISOString(), previousDraft.id,
  ]);
  const outsideWindow = await readMonthly(accessA);
  assert.equal(outsideWindow.purchaseCount, 2);
  assert.equal(outsideWindow.monthly[4]?.purchaseCount, 0);
  assert.equal(outsideWindow.monthly[5]?.purchaseCount, 1);

  await db.query("UPDATE purchases SET printed_total_minor=NULL WHERE receipt_draft_id=$1", [previousDraft.id]);
  const incomplete = await readMonthly(accessA);
  assert.equal(incomplete.purchaseCount, 1);
  assert.equal(incomplete.receiptTotalMinor, Number(current.printed_total_minor));
  assert.equal(incomplete.monthly[5]?.purchaseCount, 1);

  // Distinct recorded store labels are ranked by printed spending, with the
  // remainder retained and all buckets reconciling to the same six-month total.
  await db.query(
    "UPDATE purchases SET store_name='', printed_total_minor=2500 WHERE receipt_draft_id=$1",
    [currentDraft.id],
  );
  const storeDraftIds: string[] = [];
  for (const [index, minor] of [1000, 900, 800, 700, 600, 500].entries()) {
    const intake = `store-spending-${index}`;
    let draft = await createDraft(app, accessA, intake, index % 2 === 0 ? "edeka" : "kaufland");
    draft = await resolveDuplicateAsDistinct(app, accessA, draft);
    const confirmed = await confirmDraft(app, accessA, draft, `${intake}-confirm`);
    assert.equal(confirmed.statusCode, 200, confirmed.body);
    storeDraftIds.push(draft.id);
    await db.query(
      "UPDATE purchases SET store_name=$1, purchased_at=$2, printed_total_minor=$3 WHERE receipt_draft_id=$4",
      [`QA store ${index}`, monthStart.toISOString(), minor, draft.id],
    );
  }

  const grouped = await readMonthly(accessB);
  assert.equal(grouped.stores.length, 6);
  assert.deepEqual(grouped.stores.map((store) => [store.storeName, store.isOther]), [
    [null, false], ["QA store 0", false], ["QA store 1", false],
    ["QA store 2", false], ["QA store 3", false], [null, true],
  ]);
  assert.equal(grouped.stores[0]?.receiptTotalMinor, 2500);
  assert.equal(grouped.stores[5]?.receiptTotalMinor, 1100);
  assert.equal(grouped.stores[5]?.purchaseCount, 2);
  assert.equal(grouped.stores.reduce((total, store) => total + store.purchaseCount, 0), 7);
  assert.equal(
    grouped.stores.reduce((total, store) => total + store.receiptTotalMinor, 0),
    grouped.monthly.reduce((total, month) => total + month.receiptTotalMinor, 0),
  );
  assert.equal(
    grouped.stores.reduce((total, store) => total + store.confirmedLineTotalMinor, 0),
    grouped.monthly.reduce((total, month) => total + month.confirmedLineTotalMinor, 0),
  );
  assert.equal((await readMonthly(accessC)).stores.length, 1);

  // Deliberately allocate confirmed-line values across six distinct saved
  // product identities and one unassigned purchase. The top five, remainder,
  // and unmapped lines must preserve the exact monthly confirmed-line sum.
  for (const draftId of [...storeDraftIds, currentDraft.id]) {
    await db.query(
      "UPDATE purchase_lines SET product_id=NULL, paid_minor=0 WHERE purchase_id=(SELECT id FROM purchases WHERE receipt_draft_id=$1)",
      [draftId],
    );
  }
  for (const [index, minor] of [700, 600, 500, 400, 300, 200].entries()) {
    const productId = `store-stats-product-${index}`;
    await db.query(
      "INSERT INTO products(id, kind, display_name) VALUES($1, 'generic', $2)",
      [productId, `Statistics product ${index}`],
    );
    await db.query(
      `UPDATE purchase_lines SET product_id=$1, paid_minor=$2
        WHERE id=(SELECT pl.id FROM purchase_lines pl JOIN purchases p ON p.id=pl.purchase_id
                   WHERE p.receipt_draft_id=$3 ORDER BY pl.sequence LIMIT 1)`,
      [productId, minor, storeDraftIds[index]],
    );
  }
  await db.query(
    `UPDATE purchase_lines SET paid_minor=500
      WHERE id=(SELECT pl.id FROM purchase_lines pl JOIN purchases p ON p.id=pl.purchase_id
                 WHERE p.receipt_draft_id=$1 ORDER BY pl.sequence LIMIT 1)`,
    [currentDraft.id],
  );
  const productGrouped = await readMonthly(accessB);
  assert.deepEqual(productGrouped.products.map((entry) => [entry.displayName, entry.isOther, entry.paidTotalMinor]), [
    ["Statistics product 0", false, 700], ["Statistics product 1", false, 600],
    ["Statistics product 2", false, 500], ["Statistics product 3", false, 400],
    ["Statistics product 4", false, 300], [null, false, 500], [null, true, 200],
  ]);
  assert.equal(productGrouped.products.find((entry) => entry.isOther)?.purchaseCount, 1);
  assert.equal(productGrouped.products.filter((entry) => entry.productId !== null).length, 5);
  assert.equal(
    productGrouped.products.reduce((total, entry) => total + entry.paidTotalMinor, 0),
    productGrouped.monthly.reduce((total, entry) => total + entry.confirmedLineTotalMinor, 0),
  );
  assert.equal((await readMonthly(accessC)).products.some((entry) => entry.displayName?.startsWith("Statistics product")), false);
});

test("conflicting receipt history blocks automatic alias matching only in the affected household", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());
  const label = "KGold.getr.Tomaten #1";

  let h1Private = await createDraft(app, accessA, "alias-private-0001", "kaufland");
  h1Private = await setLineProduct(app, accessA, h1Private, stockLine(h1Private, label), { action: "create" });
  const privateProductId = stockLine(h1Private, label).productId!;
  assert.equal((await confirmDraft(app, accessA, h1Private, "alias-private-confirm")).statusCode, 200);

  let h2Seed = await createDraft(app, accessC, "alias-private-0002", "kaufland");
  const h2InitialLine = stockLine(h2Seed, label);
  assert.notEqual(h2InitialLine.productId, privateProductId);
  assert.notEqual(h2InitialLine.productResolution, "retailer_alias");
  assert.notEqual(h2InitialLine.productResolution, "receipt_history");

  const globalProductId = await insertGlobalProduct(db, "gtin:0400000000002");

  let h1GlobalSeed = await createDraft(app, accessA, "alias-global-0001", "kaufland");
  h1GlobalSeed = await setLineProduct(
    app,
    accessA,
    h1GlobalSeed,
    stockLine(h1GlobalSeed, label),
    { action: "match", productId: globalProductId, source: "manual" },
  );
  h1GlobalSeed = await resolveDuplicateAsDistinct(app, accessA, h1GlobalSeed);
  assert.equal((await confirmDraft(app, accessA, h1GlobalSeed, "alias-global-confirm-1")).statusCode, 200);

  h2Seed = await setLineProduct(
    app,
    accessC,
    h2Seed,
    stockLine(h2Seed, label),
    { action: "match", productId: globalProductId, source: "manual" },
  );
  assert.equal((await confirmDraft(app, accessC, h2Seed, "alias-global-confirm-2")).statusCode, 200);

  // The new alias and the original purchase refer to different products in household one.
  const ambiguous = await createDraft(app, accessB, "alias-conflict-0001", "kaufland");
  const held = stockLine(ambiguous, label);
  assert.match(held.productId ?? "", /^fixture:/);
  assert.notEqual(held.productResolution, "retailer_alias");
  assert.notEqual(held.productResolution, "receipt_history");

  const unambiguous = await createDraft(app, accessC, "alias-conflict-0002", "kaufland");
  assert.equal(stockLine(unambiguous, label).productId, globalProductId);
  assert.equal(stockLine(unambiguous, label).productResolution, "retailer_alias");
});

test("rejecting an unambiguous retailer alias affects only the rejecting household", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());
  const label = "KGold.getr.Tomaten #1";
  const globalProductId = await insertGlobalProduct(db, "gtin:0400000000002");
  for (const access of [accessA, accessC]) {
    const draft = await createDraft(app, access, "alias-seed-0001", "kaufland");
    const matched = await setLineProduct(app, access, draft, stockLine(draft, label),
      { action: "match", productId: globalProductId, source: "manual" });
    assert.equal((await confirmDraft(app, access, matched, "alias-seed-confirm")).statusCode, 200);
  }

  const h1Repeat = await createDraft(app, accessA, "alias-reject-0001", "kaufland");
  const h1RepeatLine = stockLine(h1Repeat, label);
  assert.equal(h1RepeatLine.productId, globalProductId);
  assert.equal(h1RepeatLine.productResolution, "retailer_alias");
  const rejected = await app.inject({
    method: "PATCH",
    url: `/receipt-drafts/${encodeURIComponent(h1Repeat.id)}/lines/${encodeURIComponent(h1RepeatLine.id)}/product`,
    headers: headers(accessA),
    payload: { action: "reject" },
  });
  assert.equal(rejected.statusCode, 200, rejected.body);

  const h2Repeat = await createDraft(app, accessC, "alias-reject-0002", "kaufland");
  const h2RepeatLine = stockLine(h2Repeat, label);
  assert.equal(h2RepeatLine.productId, globalProductId);
  assert.equal(h2RepeatLine.productResolution, "retailer_alias");

  const rejectionCounts = await db.query<{
    household_id: string;
    count: number;
  } & Record<string, unknown>>(
    `SELECT household_id, count(*)::int AS count
       FROM product_alias_rejections
      WHERE product_id=$1
      GROUP BY household_id
      ORDER BY household_id`,
    [globalProductId],
  );
  assert.deepEqual(rejectionCounts.rows, [{ household_id: householdOne, count: 1 }]);
});

test("receipt-history fallback stays household-scoped when no alias is available", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());
  const label = "KGold.getr.Tomaten #1";
  const globalProductId = await insertGlobalProduct(db, "gtin:0400000000003");

  let seed = await createDraft(app, accessA, "history-fallback-0001", "kaufland");
  seed = await setLineProduct(
    app,
    accessA,
    seed,
    stockLine(seed, label),
    { action: "match", productId: globalProductId, source: "manual" },
  );
  assert.equal((await confirmDraft(app, accessA, seed, "history-fallback-confirm")).statusCode, 200);

  await db.query(
    `DELETE FROM product_aliases WHERE household_id=$1 AND product_id=$2`,
    [householdOne, globalProductId],
  );

  const sameHousehold = await createDraft(app, accessB, "history-fallback-0002", "kaufland");
  const sameHouseholdLine = stockLine(sameHousehold, label);
  assert.equal(sameHouseholdLine.productId, globalProductId);
  assert.equal(sameHouseholdLine.productResolution, "receipt_history");

  const otherHousehold = await createDraft(app, accessC, "history-fallback-0003", "kaufland");
  const otherHouseholdLine = stockLine(otherHousehold, label);
  assert.notEqual(otherHouseholdLine.productId, globalProductId);
  assert.notEqual(otherHouseholdLine.productResolution, "receipt_history");
  assert.notEqual(otherHouseholdLine.productResolution, "retailer_alias");
});

test("matching metrics read model matches public reads and stays household scoped", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const firstDraft = await createDraft(app, accessA, "metrics-household-0001");
  const secondDraft = await createDraft(app, accessA, "metrics-household-0002");
  const thirdDraft = await createDraft(app, accessA, "metrics-household-0003", "kaufland");
  const otherHouseholdDraft = await createDraft(app, accessC, "metrics-household-0003");

  await db.query(
    `UPDATE matching_session_metrics
        SET eligible_stock_line_count=0,
            repeat_alias_eligible_count=0,
            repeat_alias_hit_count=0,
            automatic_preselection_count=0,
            wrong_preselection_count=0,
            correction_count=0,
            barcode_scan_count=0,
            external_search_count=0,
            manual_query_chars=0,
            review_completed_at=NULL,
            review_duration_ms=NULL
      WHERE household_id=$1`,
    [householdOne],
  );
  await db.query(
    `UPDATE matching_session_metrics
        SET eligible_stock_line_count=5,
            repeat_alias_eligible_count=4,
            repeat_alias_hit_count=3,
            automatic_preselection_count=2,
            wrong_preselection_count=1,
            correction_count=6,
            barcode_scan_count=7,
            external_search_count=8,
            manual_query_chars=9,
            review_completed_at='2026-11-01T10:00:02Z',
            review_duration_ms=2000,
            created_at='2026-11-01T10:00:00Z'
      WHERE receipt_draft_id=$1 AND household_id=$2`,
    [firstDraft.id, householdOne],
  );
  await db.query(
    `UPDATE matching_session_metrics
        SET eligible_stock_line_count=2,
            repeat_alias_eligible_count=2,
            repeat_alias_hit_count=2,
            automatic_preselection_count=2,
            wrong_preselection_count=0,
            correction_count=1,
            barcode_scan_count=1,
            external_search_count=0,
            manual_query_chars=0,
            review_completed_at='2026-11-02T10:00:01Z',
            review_duration_ms=1000,
            created_at='2026-11-02T10:00:00Z'
      WHERE receipt_draft_id=$1 AND household_id=$2`,
    [secondDraft.id, householdOne],
  );
  await db.query(
    `INSERT INTO receipt_intakes
      (id, household_id, client_intake_id, source_id, draft_id, created_by_member_id, state, created_at, updated_at, completed_at)
     SELECT timing.intake_id, $4, timing.client_intake_id, draft.source_id, draft.id, $5, 'completed',
            timing.created_at, timing.completed_at, timing.completed_at
       FROM (VALUES
         ('metrics-intake-first','metrics-intake-first',$1::text,'2026-11-01T09:59:56Z'::timestamptz,'2026-11-01T10:00:00Z'::timestamptz),
         ('metrics-intake-repeat','metrics-intake-repeat',$2::text,'2026-11-02T09:59:58.5Z'::timestamptz,'2026-11-02T10:00:00Z'::timestamptz),
         ('metrics-intake-third','metrics-intake-third',$3::text,'2026-11-03T09:59:58Z'::timestamptz,'2026-11-03T10:00:00Z'::timestamptz)
       ) AS timing(intake_id, client_intake_id, draft_id, created_at, completed_at)
       JOIN receipt_drafts draft
         ON draft.id=timing.draft_id AND draft.household_id=$4`,
    [firstDraft.id, secondDraft.id, thirdDraft.id, householdOne, memberA],
  );
  await db.query(
    `INSERT INTO receipt_intakes
      (id, household_id, client_intake_id, source_id, draft_id, created_by_member_id, state, created_at, updated_at, completed_at)
     SELECT 'metrics-intake-other',$1,'metrics-intake-other',source_id,id,$3,'completed',
            '2026-11-01T09:59:55Z'::timestamptz,'2026-11-01T10:00:00Z'::timestamptz,'2026-11-01T10:00:00Z'::timestamptz
       FROM receipt_drafts
      WHERE household_id=$1 AND id=$2`,
    [householdTwo, otherHouseholdDraft.id, memberC],
  );
  await db.query(
    `INSERT INTO operation_intents
      (id, kind, payload_hash, state, result_json, original_event_at, household_id, client_operation_id)
     VALUES
      ('metrics-edit-first-amount-1','receipt_line_amount','hash:first:amount:1','committed',$1::jsonb,now(),$4,'metrics-edit-first-amount-1'),
      ('metrics-edit-first-amount-2','receipt_line_amount','hash:first:amount:2','committed',$1::jsonb,now(),$4,'metrics-edit-first-amount-2'),
      ('metrics-edit-first-total-1','receipt_printed_total','hash:first:total:1','committed',$1::jsonb,now(),$4,'metrics-edit-first-total-1'),
      ('metrics-edit-repeat-amount-1','receipt_line_amount','hash:repeat:amount:1','committed',$2::jsonb,now(),$4,'metrics-edit-repeat-amount-1'),
      ('metrics-edit-other-total-1','receipt_printed_total','hash:other:total:1','committed',$3::jsonb,now(),$5,'metrics-edit-other-total-1'),
      ('metrics-confirm-first-1','confirm_purchase','hash:first:confirm:1','committed',$6::jsonb,now(),$4,'metrics-confirm-first-1'),
      ('metrics-confirm-first-2','confirm_purchase','hash:first:confirm:2','committed',$6::jsonb,now(),$4,'metrics-confirm-first-2'),
      ('metrics-confirm-repeat-1','confirm_purchase','hash:repeat:confirm:1','committed',$7::jsonb,now(),$4,'metrics-confirm-repeat-1'),
      ('metrics-confirm-other-1','confirm_purchase','hash:other:confirm:1','committed',$8::jsonb,now(),$5,'metrics-confirm-other-1')`,
    [
      JSON.stringify({ draft: { id: firstDraft.id } }),
      JSON.stringify({ draft: { id: secondDraft.id } }),
      JSON.stringify({ draft: { id: otherHouseholdDraft.id } }),
      householdOne,
      householdTwo,
      JSON.stringify({ receiptDraftId: firstDraft.id }),
      JSON.stringify({ receiptDraftId: secondDraft.id }),
      JSON.stringify({ receiptDraftId: otherHouseholdDraft.id }),
    ],
  );
  await db.query(
    `UPDATE operation_intents
        SET result_json=result_json || '{"fullyConfirmed":false}'::jsonb
      WHERE id='metrics-confirm-first-1' AND household_id=$1`,
    [householdOne],
  );
  // metrics-confirm-first-2 deliberately omits fullyConfirmed to cover legacy full-confirmation results.
  await db.query(
    `INSERT INTO operation_intents
      (id, kind, payload_hash, state, result_json, original_event_at, household_id, client_operation_id)
     VALUES
      ('metrics-action-first-product','receipt_product_resolution','hash:first:product','committed',$1::jsonb,now(),$3,'metrics-action-first-product'),
      ('metrics-action-first-duplicate','receipt_duplicate_review','hash:first:duplicate','committed',$1::jsonb,now(),$3,'metrics-action-first-duplicate'),
      ('metrics-action-repeat-external','receipt_external_product_choose','hash:repeat:external','committed',$2::jsonb,now(),$3,'metrics-action-repeat-external'),
      ('metrics-action-repeat-recovery','receipt_recovery_assignment','hash:repeat:recovery','committed',$2::jsonb,now(),$3,'metrics-action-repeat-recovery')`,
    [
      JSON.stringify({ draft: { id: firstDraft.id } }),
      JSON.stringify({ draft: { id: secondDraft.id } }),
      householdOne,
    ],
  );
  await db.query(
    `INSERT INTO receipt_recovery_photos
      (id, household_id, receipt_draft_id, client_photo_id, media_storage_key, original_name,
       content_type, size_bytes, sha256, created_by_member_id)
     VALUES
      ('metrics-photo-first-1',$1,$2,'photo-first-1','media:first:1','first.jpg','image/jpeg',1,'sha:first:1',$5),
      ('metrics-photo-repeat-1',$1,$3,'photo-repeat-1','media:repeat:1','repeat.jpg','image/jpeg',1,'sha:repeat:1',$5),
      ('metrics-photo-other-1',$4,$6,'photo-other-1','media:other:1','other.jpg','image/jpeg',1,'sha:other:1',$7)`,
    [householdOne, firstDraft.id, secondDraft.id, householdTwo, memberA, otherHouseholdDraft.id, accessC.memberId],
  );
  await db.query(
    `INSERT INTO operation_intents
      (id, kind, payload_hash, state, result_json, original_event_at, household_id, client_operation_id)
     VALUES
      ('metrics-retry-first-queued','receipt_retry_action','hash:first:retry:queued','committed',$1::jsonb,now(),$4,'metrics-retry-first-queued'),
      ('metrics-retry-first-detection','receipt_retry_action','hash:first:retry:detection','committed',$2::jsonb,now(),$4,'metrics-retry-first-detection'),
      ('metrics-retry-other-queued','receipt_retry_action','hash:other:retry:queued','committed',$3::jsonb,now(),$5,'metrics-retry-other-queued')`,
    [
      JSON.stringify({ action: "queued_changes" }),
      JSON.stringify({ action: "recovery_photo_detection", receiptDraftId: firstDraft.id, photoId: "photo-first-1" }),
      JSON.stringify({ action: "queued_changes" }),
      householdOne,
      householdTwo,
    ],
  );

  const first = await app.inject({ method: "GET", url: "/matching-metrics", headers: headers(accessB) });
  const second = await app.inject({ method: "GET", url: "/matching-metrics", headers: headers(accessC) });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(second.statusCode, 200, second.body);
  const firstDirect = await matchingMetricsSummary(db, householdOne);
  const secondDirect = await matchingMetricsSummary(db, householdTwo);
  assert.deepEqual(first.json(), firstDirect);
  assert.deepEqual(second.json(), secondDirect);
  assert.deepEqual(firstDirect, {
    sessions: 3,
    eligibleStockLines: 7,
    repeatAliasEligible: 6,
    repeatAliasHits: 5,
    repeatAliasHitRate: 5 / 6,
    automaticPreselections: 4,
    wrongPreselections: 1,
    falsePreselectionRate: 0.25,
    corrections: 7,
    lineAmountEdits: 3,
    printedTotalEdits: 1,
    confirmationActions: 3,
    partialConfirmationActions: 1,
    finalConfirmationActions: 2,
    recoveryPhotos: 2,
    retryActions: 2,
    queuedReceiptRetryActions: 1,
    recoveryPhotoDetectionRetryActions: 1,
    barcodeScans: 8,
    externalSearches: 8,
    trackedInterventions: 30,
    medianTrackedInterventionsPerReceipt: 6,
    reviewControlPresses: 0,
    medianReviewControlPressesPerReceipt: 0,
    reviewTextEntryCharacters: 0,
    manualQueryCharacters: 9,
    completedReviews: 2,
    averageReviewDurationMs: 1500,
    averageIntakeToReviewReadyMs: 2500,
    averageIntakeToConfirmationMs: 4250,
    retailerCohorts: {
      first: {
        sessions: 2,
        eligibleStockLines: 5,
        repeatAliasEligible: 4,
        repeatAliasHits: 3,
        repeatAliasHitRate: 0.75,
        automaticPreselections: 2,
        wrongPreselections: 1,
        falsePreselectionRate: 0.5,
        corrections: 6,
        lineAmountEdits: 2,
        printedTotalEdits: 1,
        confirmationActions: 2,
        partialConfirmationActions: 1,
        finalConfirmationActions: 1,
        recoveryPhotos: 1,
        barcodeScans: 7,
        externalSearches: 8,
        trackedInterventions: 24,
        medianTrackedInterventionsPerReceipt: 12,
        reviewControlPresses: 0,
        medianReviewControlPressesPerReceipt: 0,
        reviewTextEntryCharacters: 0,
        manualQueryCharacters: 9,
        completedReviews: 1,
        averageReviewDurationMs: 2000,
        averageIntakeToReviewReadyMs: 3000,
        averageIntakeToConfirmationMs: 6000,
      },
      repeat: {
        sessions: 1,
        eligibleStockLines: 2,
        repeatAliasEligible: 2,
        repeatAliasHits: 2,
        repeatAliasHitRate: 1,
        automaticPreselections: 2,
        wrongPreselections: 0,
        falsePreselectionRate: 0,
        corrections: 1,
        lineAmountEdits: 1,
        printedTotalEdits: 0,
        confirmationActions: 1,
        partialConfirmationActions: 0,
        finalConfirmationActions: 1,
        recoveryPhotos: 1,
        barcodeScans: 1,
        externalSearches: 0,
        trackedInterventions: 6,
        medianTrackedInterventionsPerReceipt: 6,
        reviewControlPresses: 0,
        medianReviewControlPressesPerReceipt: 0,
        reviewTextEntryCharacters: 0,
        manualQueryCharacters: 0,
        completedReviews: 1,
        averageReviewDurationMs: 1000,
        averageIntakeToReviewReadyMs: 1500,
        averageIntakeToConfirmationMs: 2500,
      },
    },
  });
  assert.equal(secondDirect.sessions, 1);
  assert.equal(secondDirect.lineAmountEdits, 0);
  assert.equal(secondDirect.printedTotalEdits, 1);
  assert.equal(secondDirect.confirmationActions, 1);
  assert.equal(secondDirect.partialConfirmationActions, 0);
  assert.equal(secondDirect.finalConfirmationActions, 1);
  assert.equal(secondDirect.recoveryPhotos, 1);
  assert.equal(secondDirect.trackedInterventions, 3);
  assert.equal(secondDirect.medianTrackedInterventionsPerReceipt, 3);
  assert.equal(secondDirect.reviewControlPresses, 0);
  assert.equal(secondDirect.medianReviewControlPressesPerReceipt, 0);
  assert.equal(secondDirect.reviewTextEntryCharacters, 0);
  assert.equal(secondDirect.retryActions, 1);
  assert.equal(secondDirect.queuedReceiptRetryActions, 1);
  assert.equal(secondDirect.recoveryPhotoDetectionRetryActions, 0);
  assert.equal(secondDirect.averageIntakeToReviewReadyMs, 5000);
  assert.equal(secondDirect.retailerCohorts.first.sessions, 1);
  assert.equal(secondDirect.retailerCohorts.first.lineAmountEdits, 0);
  assert.equal(secondDirect.retailerCohorts.first.printedTotalEdits, 1);
  assert.equal(secondDirect.retailerCohorts.repeat.sessions, 0);
  const emptyDirect = await matchingMetricsSummary(db, "household:metrics-empty");
  assert.equal(emptyDirect.sessions, 0);
  assert.equal(emptyDirect.lineAmountEdits, 0);
  assert.equal(emptyDirect.printedTotalEdits, 0);
  assert.equal(emptyDirect.confirmationActions, 0);
  assert.equal(emptyDirect.partialConfirmationActions, 0);
  assert.equal(emptyDirect.finalConfirmationActions, 0);
  assert.equal(emptyDirect.recoveryPhotos, 0);
  assert.equal(emptyDirect.trackedInterventions, 0);
  assert.equal(emptyDirect.medianTrackedInterventionsPerReceipt, null);
  assert.equal(emptyDirect.reviewControlPresses, 0);
  assert.equal(emptyDirect.medianReviewControlPressesPerReceipt, null);
  assert.equal(emptyDirect.reviewTextEntryCharacters, 0);
  assert.equal(emptyDirect.retryActions, 0);
  assert.equal(emptyDirect.queuedReceiptRetryActions, 0);
  assert.equal(emptyDirect.recoveryPhotoDetectionRetryActions, 0);
  assert.equal(emptyDirect.repeatAliasHitRate, null);
  assert.equal(emptyDirect.falsePreselectionRate, null);
  assert.equal(emptyDirect.averageIntakeToReviewReadyMs, null);
  assert.equal(emptyDirect.averageIntakeToConfirmationMs, null);
  assert.equal(emptyDirect.retailerCohorts.first.sessions, 0);
  assert.equal(emptyDirect.retailerCohorts.repeat.sessions, 0);

  const snapshot = await app.inject({ method: "GET", url: "/household/snapshot", headers: headers(accessB) });
  assert.equal(snapshot.statusCode, 200, snapshot.body);
  assert.deepEqual(
    snapshot.json<{ sync: { snapshot: { matchingMetrics: unknown } } }>().sync.snapshot.matchingMetrics,
    firstDirect,
  );
});

test("headerless legacy requests explicitly persist household:legacy ownership", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const draft = await createDraft(app, undefined, "legacy-household-0001");
  const confirmed = await confirmDraft(app, undefined, draft, "legacy-household-confirm");
  assert.equal(confirmed.statusCode, 200, confirmed.body);

  for (const table of [
    "receipt_sources",
    "receipt_drafts",
    "receipt_import_identities",
    "matching_session_metrics",
    "operation_intents",
    "purchases",
    "price_observations",
    "stock_lots",
    "stock_movements",
  ]) {
    const owners = await db.query<{ household_id: string } & Record<string, unknown>>(
      `SELECT DISTINCT household_id FROM ${table}`,
    );
    assert.deepEqual(owners.rows.map((row) => row.household_id), ["household:legacy"], table);
  }

  const privateProducts = await db.query<{
    owner_household_id: string | null;
  } & Record<string, unknown>>(
    `SELECT DISTINCT owner_household_id
       FROM products
      WHERE id LIKE 'fixture:%' OR id LIKE 'ocr:%' OR id LIKE 'product:%' OR id LIKE 'generic:%'`,
  );
  assert.ok(privateProducts.rows.length > 0);
  assert.deepEqual(privateProducts.rows.map((row) => row.owner_household_id), ["household:legacy"]);
});
