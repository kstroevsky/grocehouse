import assert from "node:assert/strict";
import test from "node:test";
import type { StocktakePhotoAnalysisInput } from "../stocktakePhotoAnalysis.js";
import { createTestServer } from "../../testing/testServer.js";

const postgresDatabaseUrl = process.env.GROCERIES_STOCKTAKE_TEST_DATABASE_URL;

async function createHarness() {
  return createTestServer({
    databaseUrl: postgresDatabaseUrl ?? "pglite:",
    resetDatabase: postgresDatabaseUrl !== undefined,
  });
}

async function waitForBlockedQueries(
  db: Awaited<ReturnType<typeof createHarness>>["db"],
  queryFragment: string,
  expectedCount = 1,
): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const result = await db.query<{ count: number | string } & Record<string, unknown>>(
      `SELECT count(*)::int AS count
         FROM pg_stat_activity
        WHERE datname=current_database()
          AND pid <> pg_backend_pid()
          AND state='active'
          AND wait_event_type='Lock'
          AND query LIKE $1`,
      [`%${queryFragment}%`],
    );
    if (Number(result.rows[0]?.count) >= expectedCount) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Expected ${expectedCount} blocked PostgreSQL quer${expectedCount === 1 ? "y" : "ies"} matching ${queryFragment}`);
}

interface StocktakeItem {
  id: string;
  lotId: string;
  productId: string;
  expectedRemaining: number;
  unit: "piece" | "g" | "ml";
  location?: string;
  state: "unseen" | "counted" | "skipped";
  countedRemaining?: number;
}

interface StocktakeObservation {
  id: string;
  viewType: "overview" | "perspective" | "package" | "barcode" | "label";
  contentType: "image/png" | "image/jpeg";
  sizeBytes: number;
  capturedAt?: string;
  createdAt: string;
}

interface Stocktake {
  id: string;
  locationScope?: string;
  state: "open" | "applied" | "cancelled";
  items: StocktakeItem[];
  observations: StocktakeObservation[];
}

function multipartPayload(bytes: Buffer, filename = "fridge.jpg", contentType = "image/jpeg") {
  const boundary = "----groceries-stocktake-photo-test";
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
      ),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  };
}

function jpegBytes(label: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(label)]);
}

async function uploadStocktakeObservation(
  app: Awaited<ReturnType<typeof createHarness>>["app"],
  sessionId: string,
  observationId: string,
  bytes: Buffer,
  viewType = "perspective",
  capturedAt = "2026-11-27T20:10:00.000Z",
) {
  const multipart = multipartPayload(bytes);
  return app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(sessionId)}/observations?observationId=${encodeURIComponent(observationId)}&viewType=${encodeURIComponent(viewType)}&capturedAt=${encodeURIComponent(capturedAt)}`,
    headers: { "content-type": multipart.contentType },
    payload: multipart.body,
  });
}

async function createConfirmedLots(
  app: Awaited<ReturnType<typeof createHarness>>["app"],
  intakeId: string,
) {
  const created = await app.inject({
    method: "POST",
    url: "/receipt-drafts/from-fixture",
    payload: { intakeId, fixtureId: "edeka", originalName: `${intakeId}.jpg` },
  });
  assert.equal(created.statusCode, 200, created.body);
  const draft = created.json<{ draft: { id: string; reviewRevision: number; productMatchRevision: number } }>().draft;
  const confirmed = await app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`,
    payload: {
      operationId: `confirm-${intakeId}`,
      reviewRevision: draft.reviewRevision,
      productMatchRevision: draft.productMatchRevision,
    },
  });
  assert.equal(confirmed.statusCode, 200, confirmed.body);
  const pantry = await app.inject({ method: "GET", url: "/pantry" });
  assert.equal(pantry.statusCode, 200, pantry.body);
  return pantry.json<{
    pantry: Array<{ lotId: string; remaining: number; unit: "piece" | "g" | "ml" }>;
  }>().pantry;
}

async function createStocktake(
  app: Awaited<ReturnType<typeof createHarness>>["app"],
  sessionId: string,
  locationScope?: string,
) {
  const response = await app.inject({
    method: "POST",
    url: "/stocktakes",
    payload: { sessionId, locationScope },
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<{ stocktake: Stocktake }>().stocktake;
}

test("stocktake creation rejects malformed requests without writing stocktake state", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const response = await app.inject({ method: "POST", url: "/stocktakes", payload: {} });
  assert.equal(response.statusCode, 400, response.body);

  for (const table of ["stocktake_sessions", "stocktake_items"]) {
    const count = await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`);
    assert.equal(count.rows[0]?.count, 0, `${table} should stay empty after malformed create`);
  }
});

test("overlapping photo proposals can save one reviewed group and retry after removal", async (context) => {
  const { app } = await createHarness();
  context.after(() => app.close());

  const stocktake = await createStocktake(app, "stocktake-overlap-001", "fridge");
  assert.equal((await uploadStocktakeObservation(app, stocktake.id, "overlap-view-001", jpegBytes("front"))).statusCode, 200);
  assert.equal((await uploadStocktakeObservation(app, stocktake.id, "overlap-view-002", jpegBytes("side"))).statusCode, 200);
  const url = `/stocktakes/${encodeURIComponent(stocktake.id)}/found-items`;
  const first = {
    clientItemId: "overlap-client-001", sourceProposalId: "observed-pear-001",
    overlapGroupId: "overlap-physical-pears-001",
    displayName: "Pear", countedQuantity: 2, unit: "piece", location: "fridge",
    evidenceObservationIds: ["overlap-view-001", "overlap-view-002"],
  };
  const alternative = {
    ...first, clientItemId: "overlap-client-002", sourceProposalId: "estimated-pear-002",
    countedQuantity: 3,
  };
  const saved = await app.inject({ method: "POST", url, payload: first });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json<{ stocktake: { foundItems: Array<{ overlapGroupId: string }> } }>()
    .stocktake.foundItems[0]?.overlapGroupId, first.overlapGroupId);
  assert.equal((await app.inject({ method: "POST", url, payload: first })).statusCode, 200);
  const blocked = await app.inject({ method: "POST", url, payload: alternative });
  assert.equal(blocked.statusCode, 409, blocked.body);
  assert.match(blocked.body, /overlapping photo group/);
  assert.equal((await app.inject({ method: "POST", url, payload: {
    ...first, overlapGroupId: "overlap-changed",
  } })).statusCode, 409);

  const independent = { ...alternative, clientItemId: "overlap-client-003", sourceProposalId: "other-pear-003",
    overlapGroupId: "overlap-other-physical-group" };
  assert.equal((await app.inject({ method: "POST", url, payload: independent })).statusCode, 200);
  assert.equal((await app.inject({ method: "DELETE", url: `${url}/${first.clientItemId}` })).statusCode, 200);
  assert.equal((await app.inject({ method: "POST", url, payload: alternative })).statusCode, 200);

  const loaded = await app.inject({ method: "GET", url: `/stocktakes/${stocktake.id}` });
  assert.equal(loaded.statusCode, 200, loaded.body);
  const found = loaded.json<{ stocktake: { foundItems: Array<{ overlapGroupId: string }> } }>().stocktake.foundItems;
  assert.equal(found.length, 2);
  assert.deepEqual(new Set(found.map((item) => item.overlapGroupId)),
    new Set([first.overlapGroupId, independent.overlapGroupId]));
});

test("analyzed photo groups bind server-side across retries and added views", async (context) => {
  const { app } = await createTestServer({
    databaseUrl: postgresDatabaseUrl ?? "pglite:",
    resetDatabase: postgresDatabaseUrl !== undefined,
    routeDependencies: {
      stocktakePhotoAnalyzer: async (input) => {
        const groupId = input.observations.length > 2 ? "model-renamed-group" : "model-original-group";
        return {
          proposals: [
            {
              proposalId: "bound-pear-observed-001", overlapGroupId: groupId,
              displayName: "Pear", packageState: "unknown" as const,
              quantity: { status: "observed" as const, value: 2, unit: "piece" as const },
              confidence: 0.9, evidenceObservationIds: [input.observations[0]!.id],
            },
            {
              proposalId: "bound-pear-estimated-002", overlapGroupId: groupId,
              displayName: "Pear", packageState: "unknown" as const,
              quantity: { status: "estimated" as const, value: 3, unit: "piece" as const },
              confidence: 0.7, evidenceObservationIds: [input.observations[1]!.id],
            },
            ...(input.observations[2] ? [{
              proposalId: "bound-pear-new-003", overlapGroupId: groupId,
              displayName: "Pear", packageState: "unknown" as const,
              quantity: { status: "estimated" as const, value: 2, unit: "piece" as const },
              confidence: 0.8, evidenceObservationIds: [input.observations[2].id],
            }] : []),
          ],
          followUps: [],
        };
      },
    },
  });
  context.after(() => app.close());

  const stocktake = await createStocktake(app, "stocktake-bound-overlap-001", "fridge");
  const sessionUrl = `/stocktakes/${stocktake.id}`;
  for (const id of ["bound-view-front", "bound-view-side"]) {
    const upload = await uploadStocktakeObservation(app, stocktake.id, id, jpegBytes(id));
    assert.equal(upload.statusCode, 200, upload.body);
  }
  const firstAnalysis = await app.inject({ method: "POST", url: `${sessionUrl}/analyze-photos` });
  assert.equal(firstAnalysis.statusCode, 200, firstAnalysis.body);
  const initialGroup = firstAnalysis.json<{
    analysis: { proposals: Array<{ overlapGroupId: string }> };
  }>().analysis.proposals[0]?.overlapGroupId;
  assert.equal(initialGroup, "model-original-group");

  const url = `${sessionUrl}/found-items`;
  const first = {
    clientItemId: "bound-client-001", sourceProposalId: "bound-pear-observed-001",
    displayName: "Pear", countedQuantity: 2, unit: "piece", location: "fridge",
    evidenceObservationIds: ["bound-view-front", "bound-view-side"],
  };
  const saved = await app.inject({ method: "POST", url, payload: first });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json<{ stocktake: { foundItems: Array<{ overlapGroupId: string }> } }>()
    .stocktake.foundItems[0]?.overlapGroupId, initialGroup);
  assert.equal((await app.inject({ method: "POST", url, payload: first })).statusCode, 200);
  for (const candidate of [
    { ...first, clientItemId: "bound-client-002", sourceProposalId: "bound-pear-estimated-002" },
    { ...first, clientItemId: "bound-client-003", sourceProposalId: "bound-pear-estimated-002", overlapGroupId: "forged-group" },
    { ...first, clientItemId: "bound-client-004", sourceProposalId: "unknown-photo-proposal" },
  ]) {
    const blocked = await app.inject({ method: "POST", url, payload: candidate });
    assert.equal(blocked.statusCode, 409, blocked.body);
  }

  const uploaded = await uploadStocktakeObservation(app, stocktake.id, "bound-view-third", jpegBytes("third"));
  assert.equal(uploaded.statusCode, 200, uploaded.body);
  const repeatedAnalysis = await app.inject({ method: "POST", url: `${sessionUrl}/analyze-photos` });
  assert.equal(repeatedAnalysis.statusCode, 200, repeatedAnalysis.body);
  assert.deepEqual(repeatedAnalysis.json<{
    analysis: { proposals: Array<{ overlapGroupId: string }> };
  }>().analysis.proposals.map((proposal) => proposal.overlapGroupId),
  [initialGroup, initialGroup, initialGroup]);
  const blockedNewView = await app.inject({ method: "POST", url, payload: {
    ...first, clientItemId: "bound-client-005", sourceProposalId: "bound-pear-new-003",
    evidenceObservationIds: ["bound-view-third"],
  } });
  assert.equal(blockedNewView.statusCode, 409, blockedNewView.body);
  const persisted = await app.inject({ method: "GET", url: sessionUrl });
  assert.equal(persisted.json<{ stocktake: { foundItems: unknown[] } }>().stocktake.foundItems.length, 1);
});

test("concurrent photo analyses return the same durable overlap identity", async (context) => {
  let analyses = 0;
  const { app, db } = await createTestServer({
    databaseUrl: postgresDatabaseUrl ?? "pglite:",
    resetDatabase: postgresDatabaseUrl !== undefined,
    routeDependencies: {
      stocktakePhotoAnalyzer: async (input) => ({
        proposals: [{
          proposalId: "concurrent-pear-001",
          overlapGroupId: `concurrent-group-${++analyses}`,
          displayName: "Pear",
          packageState: "unknown" as const,
          quantity: { status: "observed" as const, value: 2, unit: "piece" as const },
          confidence: 0.9,
          evidenceObservationIds: [input.observations[0]!.id],
        }],
        followUps: [],
      }),
    },
  });
  context.after(() => app.close());

  const stocktake = await createStocktake(app, "concurrent-photo-analysis-001", "fridge");
  const upload = await uploadStocktakeObservation(app, stocktake.id, "concurrent-view", jpegBytes("pear"));
  assert.equal(upload.statusCode, 200, upload.body);
  const url = `/stocktakes/${stocktake.id}/analyze-photos`;
  const results = await Promise.all([
    app.inject({ method: "POST", url }),
    app.inject({ method: "POST", url }),
  ]);
  assert.equal(analyses, 2);
  const groups = results.map((response) => {
    assert.equal(response.statusCode, 200, response.body);
    return response.json<{ analysis: { proposals: Array<{ overlapGroupId?: string }> } }>()
      .analysis.proposals[0]?.overlapGroupId;
  });
  assert.ok(groups[0]);
  assert.equal(groups[1], groups[0]);

  const recorded = await db.query<{ overlap_group_id: string | null } & Record<string, unknown>>(
    `SELECT overlap_group_id FROM stocktake_photo_proposals WHERE proposal_id=$1`,
    ["concurrent-pear-001"],
  );
  assert.equal(recorded.rows.length, 1);
  assert.equal(recorded.rows[0]?.overlap_group_id, groups[0]);
});

test("later overlap recognition binds an already reviewed ungrouped photo item", async (context) => {
  const { app } = await createTestServer({
    databaseUrl: postgresDatabaseUrl ?? "pglite:",
    resetDatabase: postgresDatabaseUrl !== undefined,
    routeDependencies: {
      stocktakePhotoAnalyzer: async (input) => ({
        proposals: [
          {
            proposalId: "late-group-original", displayName: "Pears",
            ...(input.observations.length > 1 ? { overlapGroupId: "late-group-pears" } : {}),
            packageState: "unknown" as const,
            quantity: { status: "observed" as const, value: 2, unit: "piece" as const },
            confidence: 0.9, evidenceObservationIds: [input.observations[0]!.id],
          },
          ...(input.observations[1] ? [{
            proposalId: "late-group-new-view", overlapGroupId: "late-group-pears",
            displayName: "Pears", packageState: "unknown" as const,
            quantity: { status: "estimated" as const, value: 3, unit: "piece" as const },
            confidence: 0.7, evidenceObservationIds: [input.observations[1].id],
          }] : []),
        ],
        followUps: [],
      }),
    },
  });
  context.after(() => app.close());
  const stocktake = await createStocktake(app, "stocktake-late-bound-group", "fridge");
  const url = `/stocktakes/${stocktake.id}`;
  assert.equal((await uploadStocktakeObservation(app, stocktake.id, "late-view-one", jpegBytes("one"))).statusCode, 200);
  assert.equal((await app.inject({ method: "POST", url: `${url}/analyze-photos` })).statusCode, 200);
  const first = {
    clientItemId: "late-found-client-001", sourceProposalId: "late-group-original",
    displayName: "Pears", countedQuantity: 2, unit: "piece", location: "fridge",
    evidenceObservationIds: ["late-view-one"],
  };
  assert.equal((await app.inject({ method: "POST", url: `${url}/found-items`, payload: first })).statusCode, 200);
  assert.equal((await uploadStocktakeObservation(app, stocktake.id, "late-view-two", jpegBytes("two"))).statusCode, 200);
  const grouped = await app.inject({ method: "POST", url: `${url}/analyze-photos` });
  assert.equal(grouped.statusCode, 200, grouped.body);
  assert.deepEqual(grouped.json<{
    analysis: { proposals: Array<{ overlapGroupId?: string }> };
  }>().analysis.proposals.map((proposal) => proposal.overlapGroupId), ["late-group-pears", "late-group-pears"]);
  const reviewed = (await app.inject({ method: "GET", url })).json<{
    stocktake: { foundItems: Array<{ overlapGroupId?: string }> };
  }>().stocktake.foundItems;
  assert.equal(reviewed[0]?.overlapGroupId, "late-group-pears");
  const duplicate = await app.inject({ method: "POST", url: `${url}/found-items`, payload: {
    ...first, clientItemId: "late-found-client-002", sourceProposalId: "late-group-new-view",
    evidenceObservationIds: ["late-view-two"],
  } });
  assert.equal(duplicate.statusCode, 409, duplicate.body);
});

test("reviewed found quantity can be revised before Apply without duplicate stock", async (context) => {
  const { app } = await createHarness();
  context.after(() => app.close());

  const stocktake = await createStocktake(app, "revise-found-quantity-001", "fridge");
  const sessionUrl = `/stocktakes/${stocktake.id}`;
  assert.equal((await uploadStocktakeObservation(app, stocktake.id, "quantity-view", jpegBytes("pear"))).statusCode, 200);
  const created = await app.inject({ method: "POST", url: `${sessionUrl}/found-items`, payload: {
    clientItemId: "revise-found-client-001", sourceProposalId: "quantity-proposal-001",
    displayName: "Pears", countedQuantity: 2, unit: "piece", location: "fridge",
    evidenceObservationIds: ["quantity-view"],
  } });
  assert.equal(created.statusCode, 200, created.body);
  const url = `${sessionUrl}/found-items/revise-found-client-001`;
  const revise = { expectedCountedQuantity: 2, countedQuantity: 4 };
  const updated = await app.inject({ method: "PATCH", url, payload: revise });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.equal(updated.json<{ stocktake: { foundItems: Array<{ countedQuantity: number }> } }>()
    .stocktake.foundItems[0]?.countedQuantity, 4);
  assert.equal((await app.inject({ method: "PATCH", url, payload: revise })).statusCode, 200);
  assert.equal((await app.inject({ method: "PATCH", url, payload: {
    expectedCountedQuantity: 2, countedQuantity: 5,
  } })).statusCode, 409);
  assert.equal((await app.inject({ method: "PATCH", url, payload: {
    expectedCountedQuantity: 4, countedQuantity: -1,
  } })).statusCode, 400);

  const competing = await Promise.all([5, 6].map((countedQuantity) => app.inject({
    method: "PATCH", url, payload: { expectedCountedQuantity: 4, countedQuantity },
  })));
  assert.deepEqual(competing.map((response) => response.statusCode).sort(), [200, 409]);
  const pending = (await app.inject({ method: "GET", url: sessionUrl })).json<{
    stocktake: { foundItems: Array<{ countedQuantity: number }> };
  }>().stocktake.foundItems;
  assert.equal(pending.length, 1);
  assert.ok(pending[0]?.countedQuantity === 5 || pending[0]?.countedQuantity === 6);
  assert.deepEqual((await app.inject({ method: "GET", url: "/pantry" })).json<{ pantry: unknown[] }>().pantry, []);

  const applied = await app.inject({
    method: "POST", url: `${sessionUrl}/apply`, payload: { operationId: "stocktake-apply:revise-found-quantity-001" },
  });
  assert.equal(applied.statusCode, 200, applied.body);
  const lots = (await app.inject({ method: "GET", url: "/pantry" })).json<{
    pantry: Array<{ displayName: string; remaining: number }>;
  }>().pantry;
  assert.equal(lots.length, 1);
  assert.equal(lots[0]?.displayName, "Pears");
  assert.equal(lots[0]?.remaining, pending[0]?.countedQuantity);
  assert.equal((await app.inject({ method: "PATCH", url, payload: {
    expectedCountedQuantity: pending[0]?.countedQuantity, countedQuantity: 7,
  } })).statusCode, 409);
});

test("an unlinked found product can be renamed before Apply while retaining evidence", async (context) => {
  const { app } = await createHarness();
  context.after(() => app.close());

  const session = await createStocktake(app, "rename-found-item-001", "fridge");
  const sessionUrl = `/stocktakes/${session.id}`;
  assert.equal((await uploadStocktakeObservation(app, session.id, "rename-view", jpegBytes("pear"))).statusCode, 200);
  const created = await app.inject({ method: "POST", url: `${sessionUrl}/found-items`, payload: {
    clientItemId: "rename-found-client-001", sourceProposalId: "rename-proposal-001",
    displayName: "Unknown pears", countedQuantity: 3, unit: "piece", location: "fridge",
    evidenceObservationIds: ["rename-view"],
  } });
  assert.equal(created.statusCode, 200, created.body);
  const renameUrl = `${sessionUrl}/found-items/rename-found-client-001/name`;
  const rename = { expectedDisplayName: "Unknown pears", displayName: "Conference pears" };
  const updated = await app.inject({ method: "PATCH", url: renameUrl, payload: rename });
  assert.equal(updated.statusCode, 200, updated.body);
  const item = updated.json<{ stocktake: { foundItems: Array<{
    displayName: string; countedQuantity: number; evidenceObservationIds: string[];
  }> } }>().stocktake.foundItems[0];
  assert.equal(item?.displayName, "Conference pears");
  assert.equal(item?.countedQuantity, 3);
  assert.deepEqual(item?.evidenceObservationIds, ["rename-view"]);
  assert.equal((await app.inject({ method: "PATCH", url: renameUrl, payload: rename })).statusCode, 200);
  assert.equal((await app.inject({ method: "PATCH", url: renameUrl, payload: {
    expectedDisplayName: "Unknown pears", displayName: "Wrong pears",
  } })).statusCode, 409);
  assert.equal((await app.inject({ method: "PATCH", url: renameUrl, payload: {
    expectedDisplayName: "Conference pears", displayName: "  ",
  } })).statusCode, 400);
  assert.deepEqual((await app.inject({ method: "GET", url: "/pantry" })).json<{ pantry: unknown[] }>().pantry, []);

  const applied = await app.inject({
    method: "POST", url: `${sessionUrl}/apply`, payload: { operationId: "stocktake-apply:rename-found-item-001" },
  });
  assert.equal(applied.statusCode, 200, applied.body);
  const lots = (await app.inject({ method: "GET", url: "/pantry" })).json<{
    pantry: Array<{ displayName: string; remaining: number }>;
  }>().pantry;
  assert.deepEqual(lots.map((lot) => [lot.displayName, lot.remaining]), [["Conference pears", 3]]);
  assert.equal((await app.inject({ method: "PATCH", url: renameUrl, payload: {
    expectedDisplayName: "Conference pears", displayName: "More pears",
  } })).statusCode, 409);
});

test("reviewed found-item storage location can be revised or cleared before Apply", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const session = await createStocktake(app, "relocate-found-item-001", "Fridge");
  const sessionUrl = `/stocktakes/${session.id}`;
  assert.equal((await uploadStocktakeObservation(app, session.id, "location-view", jpegBytes("pear"))).statusCode, 200);
  assert.equal((await app.inject({ method: "POST", url: `${sessionUrl}/found-items`, payload: {
    clientItemId: "relocate-found-client-001", sourceProposalId: "relocate-proposal-001",
    displayName: "Found pears", countedQuantity: 3, unit: "piece", location: "Fridge",
    evidenceObservationIds: ["location-view"],
  } })).statusCode, 200);
  const url = `${sessionUrl}/found-items/relocate-found-client-001/location`;
  await db.query("INSERT INTO households(id, display_name) VALUES($1,$2)", ["household:relocate-other", "Other household"]);
  await db.query("INSERT INTO members(id, display_name) VALUES($1,$2)", ["member:relocate-other", "Other member"]);
  await db.query(
    "INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2)",
    ["household:relocate-other", "member:relocate-other"],
  );
  assert.equal((await app.inject({ method: "PATCH", url, headers: {
    "x-groceries-household-id": "household:relocate-other",
    "x-groceries-member-id": "member:relocate-other",
  }, payload: { expectedLocation: "Fridge", location: "Freezer" } })).statusCode, 404);

  const relocate = { expectedLocation: "Fridge", location: "Pantry" };
  const updated = await app.inject({ method: "PATCH", url, payload: relocate });
  assert.equal(updated.statusCode, 200, updated.body);
  const found = updated.json<{ stocktake: { foundItems: Array<{
    location?: string; displayName: string; countedQuantity: number; evidenceObservationIds: string[];
  }> } }>().stocktake.foundItems;
  assert.deepEqual(found.map(({ location, displayName, countedQuantity, evidenceObservationIds }) => ({
    location, displayName, countedQuantity, evidenceObservationIds,
  })), [{ location: "Pantry", displayName: "Found pears", countedQuantity: 3,
    evidenceObservationIds: ["location-view"] }]);
  assert.equal((await app.inject({ method: "PATCH", url, payload: relocate })).statusCode, 200);
  assert.equal((await app.inject({ method: "PATCH", url, payload: {
    expectedLocation: "Fridge", location: "Freezer",
  } })).statusCode, 409);
  assert.equal((await app.inject({ method: "PATCH", url, payload: {
    expectedLocation: "Pantry", location: "   ",
  } })).statusCode, 400);
  assert.equal((await app.inject({ method: "PATCH", url, payload: {
    expectedLocation: "Pantry", location: "Shelf", unexpected: true,
  } })).statusCode, 400);
  assert.equal((await app.inject({ method: "PATCH", url: `${sessionUrl}/found-items/other-found-client/location`,
    payload: relocate })).statusCode, 404);

  const cleared = await app.inject({ method: "PATCH", url, payload: {
    expectedLocation: "Pantry", location: null,
  } });
  assert.equal(cleared.statusCode, 200, cleared.body);
  assert.equal(cleared.json<{ stocktake: { foundItems: Array<{ location?: string }> } }>()
    .stocktake.foundItems[0]?.location, undefined);
  assert.equal((await app.inject({ method: "PATCH", url, payload: {
    expectedLocation: "Pantry", location: null,
  } })).statusCode, 200);

  assert.equal((await app.inject({ method: "PATCH", url, payload: {
    expectedLocation: null, location: "Freezer",
  } })).statusCode, 200);
  const reloaded = (await app.inject({ method: "GET", url: sessionUrl })).json<{
    stocktake: { foundItems: Array<{ location?: string; countedQuantity: number }> };
  }>().stocktake.foundItems;
  assert.equal(reloaded[0]?.location, "Freezer");
  assert.equal(reloaded[0]?.countedQuantity, 3);
  assert.deepEqual((await app.inject({ method: "GET", url: "/pantry" })).json<{ pantry: unknown[] }>().pantry, []);

  const applyUrl = `${sessionUrl}/apply`;
  const operationId = "stocktake-apply:relocate-found-item-001";
  const applied = await app.inject({ method: "POST", url: applyUrl, payload: { operationId } });
  assert.equal(applied.statusCode, 200, applied.body);
  const lots = (await app.inject({ method: "GET", url: "/pantry" })).json<{
    pantry: Array<{ location?: string; displayName: string; remaining: number }>;
  }>().pantry;
  assert.deepEqual(lots.map(({ location, displayName, remaining }) => ({ location, displayName, remaining })),
    [{ location: "Freezer", displayName: "Found pears", remaining: 3 }]);
  assert.equal((await app.inject({ method: "POST", url: applyUrl, payload: { operationId } })).statusCode, 200);
  assert.equal((await app.inject({ method: "PATCH", url, payload: {
    expectedLocation: "Freezer", location: "Fridge",
  } })).statusCode, 409);
  const movements = await db.query<{ count: number | string } & Record<string, unknown>>(
    `SELECT count(*)::int AS count FROM stock_movements WHERE metadata->>'source'='stocktake_found'`,
  );
  assert.equal(Number(movements.rows[0]?.count), 1);
});

test("reviewed found items link, change and clear visible catalog products without altering photo evidence or inventory", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  await db.query("INSERT INTO households(id, display_name) VALUES($1,$2)", ["household:link-other", "Other household"]);
  await db.query("INSERT INTO members(id, display_name) VALUES($1,$2)", ["member:link-other", "Other member"]);
  await db.query(
    "INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2)",
    ["household:link-other", "member:link-other"],
  );
  const owner = (await db.query<{ id: string } & Record<string, unknown>>(
    "SELECT id FROM households WHERE id <> $1 LIMIT 1", ["household:link-other"],
  )).rows[0]!.id;
  for (const [id, householdId] of [
    ["product:link-shared", null],
    ["product:link-private", owner],
    ["product:link-other", "household:link-other"],
    ["ocr:link-internal", null],
    ["fixture:link-internal", null],
  ] as const) {
    await db.query(
      "INSERT INTO products(id, kind, display_name, owner_household_id) VALUES($1,'generic',$2,$3)",
      [id, id, householdId],
    );
  }

  const session = await createStocktake(app, "link-found-item-001", "Fridge");
  const sessionUrl = `/stocktakes/${session.id}`;
  for (const view of ["link-front", "link-side"]) {
    assert.equal((await uploadStocktakeObservation(app, session.id, view, jpegBytes(view))).statusCode, 200);
  }
  const foundPayload = {
    clientItemId: "link-found-client-001", sourceProposalId: "link-photo-proposal",
    overlapGroupId: "link-overlap-group", displayName: "Found ingredient", countedQuantity: 375,
    unit: "g", location: "Fridge", evidenceObservationIds: ["link-front", "link-side"],
  };
  assert.equal((await app.inject({ method: "POST", url: `${sessionUrl}/found-items`, payload: foundPayload })).statusCode, 200);
  const url = `${sessionUrl}/found-items/${foundPayload.clientItemId}/product`;
  const linkShared = { expectedProductId: null, productId: "product:link-shared" };
  assert.equal((await app.inject({ method: "PATCH", url, headers: {
    "x-groceries-household-id": "household:link-other",
    "x-groceries-member-id": "member:link-other",
  }, payload: linkShared })).statusCode, 404);
  assert.equal((await app.inject({ method: "PATCH", url, payload: {
    ...linkShared, productId: "product:link-other",
  } })).statusCode, 404);
  for (const productId of ["missing:link-product", "ocr:link-internal", "fixture:link-internal"]) {
    assert.equal((await app.inject({ method: "PATCH", url, payload: {
      ...linkShared, productId,
    } })).statusCode, 404);
  }
  for (const payload of [
    { expectedProductId: null },
    { expectedProductId: null, productId: "" },
    { ...linkShared, extra: true },
  ]) {
    assert.equal((await app.inject({ method: "PATCH", url, payload })).statusCode, 400);
  }
  assert.equal((await app.inject({ method: "PATCH", url: `${sessionUrl}/found-items/no-such-item/product`,
    payload: linkShared })).statusCode, 404);

  const linked = await app.inject({ method: "PATCH", url, payload: linkShared });
  assert.equal(linked.statusCode, 200, linked.body);
  assert.equal((await app.inject({ method: "PATCH", url, payload: linkShared })).statusCode, 200);
  assert.equal((await app.inject({ method: "PATCH", url, payload: {
    expectedProductId: null, productId: "product:link-private",
  } })).statusCode, 409);
  const change = { expectedProductId: "product:link-shared", productId: "product:link-private" };
  assert.equal((await app.inject({ method: "PATCH", url, payload: change })).statusCode, 200);
  assert.equal((await app.inject({ method: "PATCH", url, payload: change })).statusCode, 200);
  const clear = { expectedProductId: "product:link-private", productId: null };
  assert.equal((await app.inject({ method: "PATCH", url, payload: clear })).statusCode, 200);
  assert.equal((await app.inject({ method: "PATCH", url, payload: clear })).statusCode, 200);
  assert.equal((await app.inject({ method: "PATCH", url, payload: linkShared })).statusCode, 200);

  const reloaded = (await app.inject({ method: "GET", url: sessionUrl })).json<{
    stocktake: { foundItems: Array<Record<string, unknown>> };
  }>().stocktake.foundItems;
  assert.deepEqual(reloaded.map(({ id, ...fields }) => fields).map((fields) => ({
    clientItemId: fields.clientItemId, productId: fields.productId, sourceProposalId: fields.sourceProposalId,
    overlapGroupId: fields.overlapGroupId, displayName: fields.displayName, countedQuantity: fields.countedQuantity,
    unit: fields.unit, location: fields.location, evidenceObservationIds: fields.evidenceObservationIds,
  })), [{ ...foundPayload, productId: "product:link-shared" }]);
  assert.deepEqual((await app.inject({ method: "GET", url: "/pantry" })).json<{ pantry: unknown[] }>().pantry, []);

  const applyUrl = `${sessionUrl}/apply`;
  const operationId = "stocktake-apply:link-found-item-001";
  const applied = await app.inject({ method: "POST", url: applyUrl, payload: { operationId } });
  assert.equal(applied.statusCode, 200, applied.body);
  assert.equal((await app.inject({ method: "POST", url: applyUrl, payload: { operationId } })).statusCode, 200);
  const lots = await db.query<{ product_id: string; normalized_unit: string; location: string; remaining_quantity: number | string } & Record<string, unknown>>(
    "SELECT product_id, normalized_unit, location, remaining_quantity FROM stock_lots WHERE household_id=$1",
    [owner],
  );
  assert.deepEqual(lots.rows.map(({ product_id, normalized_unit, location, remaining_quantity }) => ({
    product_id, normalized_unit, location, remaining_quantity: Number(remaining_quantity),
  })), [{ product_id: "product:link-shared", normalized_unit: "g", location: "Fridge", remaining_quantity: 375 }]);
  const movement = await db.query<{ count: number | string } & Record<string, unknown>>(
    "SELECT count(*)::int AS count FROM stock_movements WHERE metadata->>'source'='stocktake_found'",
  );
  assert.equal(Number(movement.rows[0]?.count), 1);
  assert.equal((await app.inject({ method: "PATCH", url, payload: change })).statusCode, 409);
});

test("found-item creation with a catalog product respects visibility and applies the linked identity once", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const householdId = (await db.query<{ id: string } & Record<string, unknown>>(
    "SELECT id FROM households LIMIT 1",
  )).rows[0]!.id;
  await db.query("INSERT INTO households(id, display_name) VALUES($1,$2)", ["household:create-other", "Other household"]);
  for (const [id, owner] of [
    ["product:create-shared", null],
    ["product:create-private", householdId],
    ["product:create-other", "household:create-other"],
    ["ocr:create-internal", null],
    ["fixture:create-internal", null],
  ] as const) {
    await db.query("INSERT INTO products(id, kind, display_name, owner_household_id) VALUES($1,'generic',$2,$3)",
      [id, id, owner]);
  }
  const session = await createStocktake(app, "create-linked-stock-01", "Fridge");
  assert.equal((await uploadStocktakeObservation(app, session.id, "catalog-found-view", jpegBytes("photo"))).statusCode, 200);
  const url = `/stocktakes/${session.id}/found-items`;
  const body = {
    clientItemId: "catalog-found-client", sourceProposalId: "catalog-found-photo",
    displayName: "Photo finding", countedQuantity: 2, unit: "piece", location: "Fridge",
    evidenceObservationIds: ["catalog-found-view"],
  };
  for (const productId of ["product:create-other", "ocr:create-internal", "fixture:create-internal", "product:missing"]) {
    const rejected = await app.inject({ method: "POST", url, payload: { ...body, productId } });
    assert.equal(rejected.statusCode, 404, rejected.body);
    const loaded = await app.inject({ method: "GET", url: `/stocktakes/${session.id}` });
    assert.deepEqual(loaded.json<{ stocktake: { foundItems: unknown[] } }>().stocktake.foundItems, []);
  }
  assert.equal((await app.inject({ method: "POST", url, payload: {
    ...body, productId: "",
  } })).statusCode, 400);

  const linked = { ...body, productId: "product:create-private" };
  const created = await app.inject({ method: "POST", url, payload: linked });
  assert.equal(created.statusCode, 200, created.body);
  assert.equal((await app.inject({ method: "POST", url, payload: linked })).statusCode, 200);
  assert.equal((await app.inject({ method: "POST", url, payload: {
    ...linked, productId: "product:create-shared",
  } })).statusCode, 409);
  const found = created.json<{ stocktake: { foundItems: Array<Record<string, unknown>> } }>().stocktake.foundItems;
  assert.equal(found.length, 1);
  assert.equal(found[0]?.productId, linked.productId);
  assert.equal(found[0]?.countedQuantity, 2);
  assert.deepEqual(found[0]?.evidenceObservationIds, body.evidenceObservationIds);
  assert.deepEqual((await app.inject({ method: "GET", url: "/pantry" })).json<{ pantry: unknown[] }>().pantry, []);

  const applyUrl = `/stocktakes/${session.id}/apply`;
  const operationId = "stocktake-apply:create-linked-stock-01";
  assert.equal((await app.inject({ method: "POST", url: applyUrl, payload: { operationId } })).statusCode, 200);
  assert.equal((await app.inject({ method: "POST", url: applyUrl, payload: { operationId } })).statusCode, 200);
  const lots = await db.query<{ product_id: string; remaining_quantity: number | string; location: string } & Record<string, unknown>>(
    "SELECT product_id, remaining_quantity, location FROM stock_lots WHERE household_id=$1", [householdId],
  );
  assert.deepEqual(lots.rows.map(({ product_id, remaining_quantity, location }) => ({
    productId: product_id, quantity: Number(remaining_quantity), location,
  })), [{ productId: "product:create-private", quantity: 2, location: "Fridge" }]);
  const movements = await db.query<{ count: number | string } & Record<string, unknown>>(
    "SELECT count(*)::int AS count FROM stock_movements WHERE metadata->>'source'='stocktake_found'",
  );
  assert.equal(Number(movements.rows[0]?.count), 1);
});

test("reviewed photo-only stock is durable, applied once, and recorded as a traceable correction", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const stocktake = await createStocktake(app, "stocktake-found-item-001", "fridge");
  assert.equal(stocktake.items.length, 0);
  const uploaded = await uploadStocktakeObservation(app, stocktake.id, "found-view-00001", jpegBytes("new item"));
  assert.equal(uploaded.statusCode, 200, uploaded.body);

  const item = {
    clientItemId: "found-item-00001",
    sourceProposalId: "new-proposal-01",
    displayName: "Untracked pear",
    countedQuantity: 3,
    unit: "piece",
    location: "fridge",
    evidenceObservationIds: ["found-view-00001"],
  };
  const url = `/stocktakes/${encodeURIComponent(stocktake.id)}/found-items`;
  const added = await app.inject({ method: "POST", url, payload: item });
  assert.equal(added.statusCode, 200, added.body);
  assert.deepEqual(added.json<{ stocktake: { foundItems: unknown[] } }>().stocktake.foundItems.length, 1);

  const before = await db.query<{ count: number | string } & Record<string, unknown>>(
    `SELECT count(*)::int AS count FROM stock_movements WHERE metadata->>'source'='stocktake_found'`,
  );
  assert.equal(Number(before.rows[0]?.count), 0);
  const retry = await app.inject({ method: "POST", url, payload: item });
  assert.equal(retry.statusCode, 200, retry.body);
  const duplicate = await app.inject({ method: "POST", url, payload: { ...item, clientItemId: "found-item-00002" } });
  assert.equal(duplicate.statusCode, 409, duplicate.body);
  const changed = await app.inject({ method: "POST", url, payload: { ...item, countedQuantity: 4 } });
  assert.equal(changed.statusCode, 409, changed.body);
  const outsidePhoto = await app.inject({ method: "POST", url, payload: {
    ...item, clientItemId: "found-item-00003", sourceProposalId: "new-proposal-02",
    evidenceObservationIds: ["photo-from-elsewhere"],
  } });
  assert.equal(outsidePhoto.statusCode, 409, outsidePhoto.body);
  const invalidQuantity = await app.inject({ method: "POST", url, payload: {
    ...item, clientItemId: "found-item-00004", sourceProposalId: "new-proposal-03", countedQuantity: 0,
  } });
  assert.equal(invalidQuantity.statusCode, 400, invalidQuantity.body);

  const resumed = await app.inject({ method: "GET", url: `/stocktakes/${stocktake.id}` });
  assert.equal(resumed.statusCode, 200, resumed.body);
  assert.equal(resumed.json<{ stocktake: { foundItems: unknown[] } }>().stocktake.foundItems.length, 1);
  const applyUrl = `/stocktakes/${stocktake.id}/apply`;
  const applied = await app.inject({ method: "POST", url: applyUrl, payload: { operationId: "found-stocktake-apply-01" } });
  assert.equal(applied.statusCode, 200, applied.body);
  const result = applied.json<{ result: { corrections: Array<{ previousRemaining: number; remaining: number; lotId: string }> } }>().result;
  assert.equal(result.corrections.length, 1);
  assert.equal(result.corrections[0]?.previousRemaining, 0);
  assert.equal(result.corrections[0]?.remaining, 3);

  const recorded = await db.query<{
    display_name: string; remaining_quantity: number | string; metadata: { source: string; evidenceObservationIds: string[] };
  } & Record<string, unknown>>(
    `SELECT p.display_name, l.remaining_quantity, m.metadata
       FROM stock_movements m
       JOIN stock_lots l ON l.id=m.lot_id
       JOIN products p ON p.id=l.product_id
      WHERE m.metadata->>'source'='stocktake_found'`,
  );
  assert.equal(recorded.rows.length, 1);
  assert.equal(recorded.rows[0]?.display_name, "Untracked pear");
  assert.equal(Number(recorded.rows[0]?.remaining_quantity), 3);
  assert.deepEqual(recorded.rows[0]?.metadata.evidenceObservationIds, ["found-view-00001"]);

  const replay = await app.inject({ method: "POST", url: applyUrl, payload: { operationId: "found-stocktake-apply-01" } });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json().result, result);
  const closed = await app.inject({ method: "POST", url, payload: {
    ...item, clientItemId: "found-item-00005", sourceProposalId: "new-proposal-04",
  } });
  assert.equal(closed.statusCode, 409, closed.body);
  const stillOneMovement = await db.query<{ count: number | string } & Record<string, unknown>>(
    `SELECT count(*)::int AS count FROM stock_movements WHERE metadata->>'source'='stocktake_found'`,
  );
  assert.equal(Number(stillOneMovement.rows[0]?.count), 1);
});

test("removed found-stock drafts stay removed on retry and cancellation never changes pantry", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());
  const stocktake = await createStocktake(app, "stocktake-found-remove-001");
  const uploaded = await uploadStocktakeObservation(app, stocktake.id, "found-view-00002", jpegBytes("another new item"));
  assert.equal(uploaded.statusCode, 200, uploaded.body);
  const url = `/stocktakes/${stocktake.id}/found-items`;
  const item = {
    clientItemId: "found-item-remove-01", sourceProposalId: "new-proposal-01",
    displayName: "Untracked peach", countedQuantity: 2, unit: "piece",
    evidenceObservationIds: ["found-view-00002"],
  };
  const added = await app.inject({ method: "POST", url, payload: item });
  assert.equal(added.statusCode, 200, added.body);
  const removedUrl = `${url}/${item.clientItemId}`;
  const removed = await app.inject({ method: "DELETE", url: removedUrl });
  assert.equal(removed.statusCode, 200, removed.body);
  assert.equal(removed.json<{ stocktake: { foundItems: unknown[] } }>().stocktake.foundItems.length, 0);
  assert.equal((await app.inject({ method: "DELETE", url: removedUrl })).statusCode, 200);
  assert.equal((await app.inject({ method: "POST", url, payload: item })).statusCode, 200);
  const resumed = await app.inject({ method: "GET", url: `/stocktakes/${stocktake.id}` });
  assert.equal(resumed.json<{ stocktake: { foundItems: unknown[] } }>().stocktake.foundItems.length, 0);
  const cancelled = await app.inject({ method: "POST", url: `/stocktakes/${stocktake.id}/cancel` });
  assert.equal(cancelled.statusCode, 200, cancelled.body);
  const counts = await db.query<{ count: number | string } & Record<string, unknown>>(
    `SELECT count(*)::int AS count FROM stock_lots`,
  );
  assert.equal(Number(counts.rows[0]?.count), 0);
});

test("stocktake item and apply reject malformed requests without durable writes", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  await createConfirmedLots(app, "stocktake-malformed-write-1");
  const stocktake = await createStocktake(app, "stocktake-session-malformed-write-0001");
  const item = stocktake.items[0];
  assert.ok(item);

  const before = await db.query<{
    intents: number | string;
    movements: number | string;
  } & Record<string, unknown>>(
    `SELECT (SELECT count(*) FROM operation_intents) AS intents,
            (SELECT count(*) FROM stock_movements) AS movements`,
  );

  const malformedItem = await app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/items/${encodeURIComponent(item.id)}`,
    payload: { action: "count" },
  });
  assert.equal(malformedItem.statusCode, 400, malformedItem.body);

  const malformedApply = await app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/apply`,
    payload: {},
  });
  assert.equal(malformedApply.statusCode, 400, malformedApply.body);

  const after = await db.query<{
    intents: number | string;
    movements: number | string;
  } & Record<string, unknown>>(
    `SELECT (SELECT count(*) FROM operation_intents) AS intents,
            (SELECT count(*) FROM stock_movements) AS movements`,
  );
  assert.deepEqual(after.rows[0], before.rows[0]);

  const persisted = await db.query<{
    session_state: string;
    item_state: string;
    counted_quantity: number | string | null;
  } & Record<string, unknown>>(
    `SELECT s.state AS session_state, i.state AS item_state, i.counted_quantity
       FROM stocktake_sessions s
       JOIN stocktake_items i ON i.session_id=s.id
      WHERE s.client_session_id=$1 AND i.id=$2`,
    [stocktake.id, item.id],
  );
  assert.equal(persisted.rows[0]?.session_state, "open");
  assert.equal(persisted.rows[0]?.item_state, "unseen");
  assert.equal(persisted.rows[0]?.counted_quantity, null);
});

test("stocktake creation snapshots positive lots, scopes by location, and retries by stable session id", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const lots = await createConfirmedLots(app, "stocktake-create-1");
  assert.ok(lots.length >= 2);
  await db.query("UPDATE stock_lots SET location='fridge' WHERE id=$1", [lots[0]!.lotId]);
  await db.query("UPDATE stock_lots SET location='pantry' WHERE id=$1", [lots[1]!.lotId]);

  const created = await createStocktake(app, "stocktake-session-create-0001", "fridge");
  assert.equal(created.state, "open");
  assert.equal(created.locationScope, "fridge");
  assert.deepEqual(created.items.map((item) => item.lotId), [lots[0]!.lotId]);
  assert.equal(created.items[0]?.state, "unseen");
  assert.equal(created.items[0]?.expectedRemaining, lots[0]!.remaining);

  const replayed = await createStocktake(app, "stocktake-session-create-0001", "fridge");
  assert.deepEqual(replayed, created);

  const converged = await createStocktake(app, "stocktake-session-create-0002", "fridge");
  assert.deepEqual(converged, created);

  const openCount = await db.query<{ count: number | string } & Record<string, unknown>>(
    `SELECT count(*)::int AS count
       FROM stocktake_sessions
      WHERE state='open'`,
  );
  assert.equal(Number(openCount.rows[0]?.count), 1);

  const conflictingReplay = await app.inject({
    method: "POST",
    url: "/stocktakes",
    payload: { sessionId: "stocktake-session-create-0001", locationScope: "pantry" },
  });
  assert.equal(conflictingReplay.statusCode, 409, conflictingReplay.body);

  const conflictingOpen = await app.inject({
    method: "POST",
    url: "/stocktakes",
    payload: { sessionId: "stocktake-session-create-0003", locationScope: "pantry" },
  });
  assert.equal(conflictingOpen.statusCode, 409, conflictingOpen.body);

  const remaining = await db.query<{ remaining_quantity: number | string } & Record<string, unknown>>(
    "SELECT remaining_quantity FROM stock_lots WHERE id=$1",
    [lots[0]!.lotId],
  );
  assert.equal(Number(remaining.rows[0]?.remaining_quantity), lots[0]!.remaining);
});

test("stocktake photo observations persist multi-view evidence without mutating stock", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const lots = await createConfirmedLots(app, "stocktake-photo-observation-1");
  assert.ok(lots[0]);
  await db.query("UPDATE stock_lots SET location='fridge' WHERE id=$1", [lots[0].lotId]);
  const stocktake = await createStocktake(app, "stocktake-session-photo-observation-0001", "fridge");
  const initialRemaining = await db.query<{ id: string; remaining_quantity: number | string } & Record<string, unknown>>(
    "SELECT id, remaining_quantity FROM stock_lots ORDER BY id",
  );
  const initialMovementCount = await db.query<{ count: number | string } & Record<string, unknown>>(
    "SELECT count(*)::int AS count FROM stock_movements",
  );
  const bytes = jpegBytes("fridge perspective one");

  const uploaded = await uploadStocktakeObservation(
    app,
    stocktake.id,
    "fridge-view-0001",
    bytes,
  );
  assert.equal(uploaded.statusCode, 200, uploaded.body);
  const afterUpload = uploaded.json<{ stocktake: Stocktake }>().stocktake;
  assert.equal(afterUpload.observations.length, 1);
  assert.deepEqual(
    {
      id: afterUpload.observations[0]?.id,
      viewType: afterUpload.observations[0]?.viewType,
      contentType: afterUpload.observations[0]?.contentType,
      sizeBytes: afterUpload.observations[0]?.sizeBytes,
      capturedAt: afterUpload.observations[0]?.capturedAt,
    },
    {
      id: "fridge-view-0001",
      viewType: "perspective",
      contentType: "image/jpeg",
      sizeBytes: bytes.length,
      capturedAt: "2026-11-27T20:10:00.000Z",
    },
  );
  assert.ok(afterUpload.observations[0]?.createdAt);

  const replayed = await uploadStocktakeObservation(app, stocktake.id, "fridge-view-0001", bytes);
  assert.equal(replayed.statusCode, 200, replayed.body);
  assert.equal(replayed.json<{ stocktake: Stocktake }>().stocktake.observations.length, 1);

  const conflictingBytes = await uploadStocktakeObservation(
    app,
    stocktake.id,
    "fridge-view-0001",
    jpegBytes("different fridge evidence"),
  );
  assert.equal(conflictingBytes.statusCode, 409, conflictingBytes.body);

  const conflictingView = await uploadStocktakeObservation(
    app,
    stocktake.id,
    "fridge-view-0001",
    bytes,
    "overview",
  );
  assert.equal(conflictingView.statusCode, 409, conflictingView.body);

  const media = await app.inject({
    method: "GET",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/observations/fridge-view-0001/media`,
  });
  assert.equal(media.statusCode, 200, media.body);
  assert.equal(media.headers["content-type"], "image/jpeg");
  assert.deepEqual(media.rawPayload, bytes);

  const observationRows = await db.query<{ count: number | string } & Record<string, unknown>>(
    "SELECT count(*)::int AS count FROM stocktake_observations",
  );
  assert.equal(Number(observationRows.rows[0]?.count), 1);
  const afterRemaining = await db.query<{ id: string; remaining_quantity: number | string } & Record<string, unknown>>(
    "SELECT id, remaining_quantity FROM stock_lots ORDER BY id",
  );
  const afterMovementCount = await db.query<{ count: number | string } & Record<string, unknown>>(
    "SELECT count(*)::int AS count FROM stock_movements",
  );
  assert.deepEqual(afterRemaining.rows, initialRemaining.rows);
  assert.equal(Number(afterMovementCount.rows[0]?.count), Number(initialMovementCount.rows[0]?.count));
  const applied = await app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/apply`,
    payload: { operationId: "stocktake-photo-apply-0001" },
  });
  assert.equal(applied.statusCode, 200, applied.body);
  const closedUpload = await uploadStocktakeObservation(
    app,
    stocktake.id,
    "fridge-view-0002",
    jpegBytes("late evidence"),
  );
  assert.equal(closedUpload.statusCode, 409, closedUpload.body);

  const mediaAfterApply = await app.inject({
    method: "GET",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/observations/fridge-view-0001/media`,
  });
  assert.equal(mediaAfterApply.statusCode, 200, mediaAfterApply.body);
  assert.deepEqual(mediaAfterApply.rawPayload, bytes);
});

test("concurrent PostgreSQL stocktake creation converges on one household session", { skip: !postgresDatabaseUrl }, async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  await createConfirmedLots(app, "stocktake-create-concurrent-1");
  const responses = await Promise.all([
    app.inject({
      method: "POST",
      url: "/stocktakes",
      payload: { sessionId: "stocktake-session-create-concurrent-0001" },
    }),
    app.inject({
      method: "POST",
      url: "/stocktakes",
      payload: { sessionId: "stocktake-session-create-concurrent-0002" },
    }),
  ]);
  assert.deepEqual(responses.map((response) => response.statusCode), [200, 200]);
  const sessionIds = responses.map((response) => response.json<{ stocktake: Stocktake }>().stocktake.id);
  assert.equal(sessionIds[0], sessionIds[1]);

  const openCount = await db.query<{ count: number | string } & Record<string, unknown>>(
    `SELECT count(*)::int AS count
       FROM stocktake_sessions
      WHERE state='open'`,
  );
  assert.equal(Number(openCount.rows[0]?.count), 1);
});

test("stocktake photo analysis groups retained evidence without mutating household state", async (context) => {
  let analyzerInput: StocktakePhotoAnalysisInput | undefined;
  const { app } = await createTestServer({
    databaseUrl: postgresDatabaseUrl ?? "pglite:",
    resetDatabase: postgresDatabaseUrl !== undefined,
    routeDependencies: {
      stocktakePhotoAnalyzer: async (input) => {
        analyzerInput = input;
        return {
          proposals: [{
            proposalId: "proposal-yogurt",
            displayName: input.items[0]?.displayName ?? "Yogurt",
            stocktakeItemId: input.items[0]?.id,
            packageState: "opened",
            quantity: { status: "unknown" },
            confidence: 0.82,
            evidenceObservationIds: input.observations.map((observation) => observation.id),
          }],
          followUps: [{
            requestId: "follow-up-yogurt-label",
            viewType: "label",
            prompt: "Photograph the opened package label so the exact variant can be checked.",
            relatedProposalIds: ["proposal-yogurt"],
          }],
        };
      },
    },
  });
  context.after(() => app.close());

  await createConfirmedLots(app, "stocktake-photo-analysis-1");
  const stocktake = await createStocktake(app, "stocktake-session-photo-analysis-0001", "fridge");
  const firstObservation = jpegBytes("perspective-one");
  const secondObservation = jpegBytes("package-two");
  const uploadedFirst = await uploadStocktakeObservation(
    app,
    stocktake.id,
    "stocktake-photo-analysis-view-0001",
    firstObservation,
    "perspective",
  );
  assert.equal(uploadedFirst.statusCode, 200, uploadedFirst.body);
  const uploadedSecond = await uploadStocktakeObservation(
    app,
    stocktake.id,
    "stocktake-photo-analysis-view-0002",
    secondObservation,
    "package",
  );
  assert.equal(uploadedSecond.statusCode, 200, uploadedSecond.body);

  const stateUrls = ["/pantry", "/history/purchases", "/history/movements", "/history/prices"];
  const before = await Promise.all(stateUrls.map(async (url) => (await app.inject({ method: "GET", url })).body));
  const stocktakeBefore = (await app.inject({ method: "GET", url: `/stocktakes/${encodeURIComponent(stocktake.id)}` })).body;

  const response = await app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/analyze-photos`,
  });
  assert.equal(response.statusCode, 200, response.body);
  const analysis = response.json<{
    analysis: { proposals: Array<{ productId?: string; quantity: { status: string }; evidenceObservationIds: string[] }> };
  }>().analysis;
  assert.equal(analysis.proposals[0]?.quantity.status, "unknown");
  assert.equal(analysis.proposals[0]?.productId, stocktake.items[0]?.productId);
  assert.deepEqual(analysis.proposals[0]?.evidenceObservationIds, [
    "stocktake-photo-analysis-view-0001",
    "stocktake-photo-analysis-view-0002",
  ]);

  assert.equal(analyzerInput?.sessionId, stocktake.id);
  assert.equal(analyzerInput?.locationScope, "fridge");
  assert.equal(analyzerInput?.observations.length, 2);
  assert.deepEqual(analyzerInput?.observations.map((observation) => observation.viewType), ["perspective", "package"]);
  assert.deepEqual(analyzerInput?.observations[0]?.image, firstObservation);
  assert.deepEqual(analyzerInput?.observations[1]?.image, secondObservation);

  const after = await Promise.all(stateUrls.map(async (url) => (await app.inject({ method: "GET", url })).body));
  const stocktakeAfter = (await app.inject({ method: "GET", url: `/stocktakes/${encodeURIComponent(stocktake.id)}` })).body;
  assert.deepEqual(after, before);
  assert.equal(stocktakeAfter, stocktakeBefore);
});

test("stocktake photo review and apply preserve lots absent from photo proposals", async (context) => {
  const { app } = await createTestServer({
    databaseUrl: postgresDatabaseUrl ?? "pglite:",
    resetDatabase: postgresDatabaseUrl !== undefined,
    routeDependencies: {
      stocktakePhotoAnalyzer: async (input) => {
        const matched = input.items[0];
        const evidence = input.observations[0];
        assert.ok(matched);
        assert.ok(evidence);
        return {
          proposals: [{
            proposalId: "proposal-reviewed-lot",
            displayName: matched.displayName,
            stocktakeItemId: matched.id,
            packageState: "sealed",
            quantity: {
              status: "observed",
              value: matched.expectedRemaining + 1,
              unit: matched.unit,
            },
            confidence: 0.95,
            evidenceObservationIds: [evidence.id],
          }],
          followUps: [],
        };
      },
    },
  });
  context.after(() => app.close());

  const lots = await createConfirmedLots(app, "stocktake-photo-preserve-1");
  assert.ok(lots.length >= 2);
  const stocktake = await createStocktake(app, "stocktake-session-photo-preserve-0001");
  assert.ok(stocktake.items.length >= 2);
  const reviewed = stocktake.items[0]!;
  const unseen = stocktake.items[1]!;

  const pantryBeforeResponse = await app.inject({ method: "GET", url: "/pantry" });
  assert.equal(pantryBeforeResponse.statusCode, 200, pantryBeforeResponse.body);
  const pantryBefore = pantryBeforeResponse.json<{
    pantry: Array<{ lotId: string; remaining: number; unit: "piece" | "g" | "ml" }>;
  }>().pantry;
  const reviewedBefore = pantryBefore.find((item) => item.lotId === reviewed.lotId);
  const unseenBefore = pantryBefore.find((item) => item.lotId === unseen.lotId);
  assert.ok(reviewedBefore);
  assert.ok(unseenBefore);

  const uploaded = await uploadStocktakeObservation(
    app,
    stocktake.id,
    "stocktake-photo-preserve-view-0001",
    jpegBytes("one visible package"),
    "overview",
  );
  assert.equal(uploaded.statusCode, 200, uploaded.body);

  const analyzed = await app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/analyze-photos`,
  });
  assert.equal(analyzed.statusCode, 200, analyzed.body);
  const analysis = analyzed.json<{
    analysis: {
      proposals: Array<{
        stocktakeItemId?: string;
        quantity: { status: "observed" | "estimated" | "unknown"; value?: number; unit?: "piece" | "g" | "ml" };
      }>;
    };
  }>().analysis;
  assert.equal(analysis.proposals.length, 1);
  assert.equal(analysis.proposals[0]?.stocktakeItemId, reviewed.id);
  assert.equal(analysis.proposals.some((proposal) => proposal.stocktakeItemId === unseen.id), false);
  const reviewedRemaining = analysis.proposals[0]?.quantity.value;
  assert.equal(reviewedRemaining, reviewed.expectedRemaining + 1);

  const reviewedResponse = await app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/items/${encodeURIComponent(reviewed.id)}`,
    payload: {
      action: "count",
      countedRemaining: reviewedRemaining,
      expectedState: reviewed.state,
      operationId: "stocktake-photo-preserve-review-0001",
    },
  });
  assert.equal(reviewedResponse.statusCode, 200, reviewedResponse.body);

  const applied = await app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/apply`,
    payload: { operationId: "stocktake-photo-preserve-apply-0001" },
  });
  assert.equal(applied.statusCode, 200, applied.body);
  const appliedBody = applied.json<{
    result: { corrections: Array<{ lotId: string; remaining: number }> };
    stocktake: Stocktake;
  }>();
  assert.deepEqual(appliedBody.result.corrections.map((correction) => correction.lotId), [reviewed.lotId]);
  assert.equal(appliedBody.stocktake.items.find((item) => item.id === reviewed.id)?.state, "counted");
  assert.equal(appliedBody.stocktake.items.find((item) => item.id === unseen.id)?.state, "unseen");

  const pantryAfterResponse = await app.inject({ method: "GET", url: "/pantry" });
  assert.equal(pantryAfterResponse.statusCode, 200, pantryAfterResponse.body);
  const pantryAfter = pantryAfterResponse.json<{
    pantry: Array<{ lotId: string; remaining: number; unit: "piece" | "g" | "ml" }>;
  }>().pantry;
  assert.equal(pantryAfter.find((item) => item.lotId === reviewed.lotId)?.remaining, reviewedRemaining);
  assert.equal(pantryAfter.find((item) => item.lotId === unseen.lotId)?.remaining, unseenBefore.remaining);
});

test("stocktake photo analysis enriches an unmatched barcode with exact product facts", async (context) => {
  const barcode = "4006381333931";
  const originalFetch = globalThis.fetch;
  let providerCalls = 0;
  globalThis.fetch = (async () => {
    providerCalls += 1;
    return new Response(JSON.stringify({
      status: "success",
      product: {
        code: barcode,
        product_name_de: "Photo milk",
        brands: "Example Dairy",
        quantity: "1 l",
        product_quantity: 1,
        product_quantity_unit: "l",
        ingredients_text: "Milk",
        nutriments: { energy_kcal_100g: 64 },
      },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { app } = await createTestServer({
    databaseUrl: postgresDatabaseUrl ?? "pglite:",
    resetDatabase: postgresDatabaseUrl !== undefined,
    routeDependencies: {
      stocktakePhotoAnalyzer: async (input) => ({
        proposals: [{
          proposalId: "proposal-photo-milk",
          displayName: "Milk package",
          barcode,
          packageState: "sealed",
          quantity: { status: "unknown" },
          confidence: 0.91,
          evidenceObservationIds: input.observations.map((observation) => observation.id),
          labelFacts: [
            {
              fieldName: "brand",
              value: "Package Dairy",
              confidence: 0.94,
              evidenceObservationId: "stocktake-photo-product-label-0001",
            },
            {
              fieldName: "ingredients",
              value: "Milk, vitamin D",
              confidence: 0.92,
              evidenceObservationId: "stocktake-photo-product-label-0001",
            },
            {
              fieldName: "pack_count",
              value: 6,
              confidence: 0.93,
              evidenceObservationId: "stocktake-photo-product-label-0001",
            },
            {
              fieldName: "allergens",
              value: "Milk",
              confidence: 0.99,
              evidenceObservationId: "stocktake-photo-product-label-0001",
            },
            {
              fieldName: "nutriments",
              value: {
                basis: {
                  kind: "serving",
                  printedText: "per glass (200 ml)",
                },
                "energy-kcal": 130,
                proteins_g: 6.8,
                fat_g: 7.2,
                carbohydrates_g: null,
              },
              confidence: 0.9,
              evidenceObservationId: "stocktake-photo-product-label-0001",
            },
          ],
        }],
        followUps: [],
      }),
    },
  });
  context.after(() => app.close());

  await createConfirmedLots(app, "stocktake-photo-product-enrichment-1");
  const stocktake = await createStocktake(app, "stocktake-session-product-enrichment-0001", "fridge");
  const uploaded = await uploadStocktakeObservation(
    app,
    stocktake.id,
    "stocktake-photo-product-barcode-0001",
    jpegBytes("barcode"),
    "barcode",
  );
  assert.equal(uploaded.statusCode, 200, uploaded.body);
  const uploadedLabel = await uploadStocktakeObservation(
    app,
    stocktake.id,
    "stocktake-photo-product-label-0001",
    jpegBytes("label"),
    "label",
    "2026-11-26T14:15:00.000Z",
  );
  assert.equal(uploadedLabel.statusCode, 200, uploadedLabel.body);

  const response = await app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/analyze-photos`,
  });
  assert.equal(response.statusCode, 200, response.body);
  const proposal = response.json<{ analysis: { proposals: Array<{ productId?: string }> } }>().analysis.proposals[0];
  assert.equal(proposal?.productId, `gtin:${barcode}`);
  assert.equal(providerCalls, 1);

  const detailResponse = await app.inject({
    method: "GET",
    url: `/products/${encodeURIComponent(`gtin:${barcode}`)}`,
  });
  assert.equal(detailResponse.statusCode, 200, detailResponse.body);
  const detail = detailResponse.json<{
    detail: {
      fields: Array<{
        fieldName: string;
        value: unknown;
        provider: string;
        providerRecordId?: string;
        fetchedAt: string;
        confidence?: number;
      }>;
    };
  }>().detail;
  assert.equal(detail.fields.find((field) => field.fieldName === "ingredients")?.provider, "openfoodfacts");
  assert.equal(detail.fields.find((field) => field.fieldName === "ingredients")?.providerRecordId, barcode);
  const brandFields = detail.fields.filter((field) => field.fieldName === "brand");
  assert.equal(brandFields.length, 2);
  assert.equal(brandFields.find((field) => field.provider === "openfoodfacts")?.value, "Example Dairy");
  const labelBrand = brandFields.find((field) => field.provider === "stocktake_label");
  assert.equal(labelBrand?.value, "Package Dairy");
  assert.equal(
    labelBrand?.providerRecordId,
    `${stocktake.id}:stocktake-photo-product-label-0001:proposal-photo-milk`,
  );
  assert.equal(labelBrand?.fetchedAt, "2026-11-26T14:15:00.000Z");
  assert.equal(labelBrand?.confidence, 0.94);
  const labelIngredients = detail.fields.find(
    (field) => field.fieldName === "ingredients" && field.provider === "stocktake_label",
  );
  assert.equal(labelIngredients?.value, "Milk, vitamin D");
  assert.equal(labelIngredients?.fetchedAt, "2026-11-26T14:15:00.000Z");
  assert.equal(labelIngredients?.confidence, 0.92);
  assert.equal(
    detail.fields.find((field) => field.fieldName === "allergens" && field.provider === "stocktake_label")?.value,
    "Milk",
  );
  const labelPackCount = detail.fields.find(
    (field) => field.fieldName === "pack_count" && field.provider === "stocktake_label",
  );
  assert.equal(labelPackCount?.value, 6);
  assert.equal(labelPackCount?.fetchedAt, "2026-11-26T14:15:00.000Z");
  assert.equal(labelPackCount?.confidence, 0.93);
  const labelNutriments = detail.fields.find(
    (field) => field.fieldName === "nutriments" && field.provider === "stocktake_label",
  );
  assert.deepEqual(labelNutriments?.value, {
    basis: {
      kind: "serving",
      printedText: "per glass (200 ml)",
    },
    "energy-kcal": 130,
    proteins_g: 6.8,
    fat_g: 7.2,
    carbohydrates_g: null,
  });
  assert.equal(
    labelNutriments?.providerRecordId,
    `${stocktake.id}:stocktake-photo-product-label-0001:proposal-photo-milk`,
  );
  assert.equal(labelNutriments?.fetchedAt, "2026-11-26T14:15:00.000Z");
  assert.equal(labelNutriments?.confidence, 0.9);
});

test("stocktake scanner barcode resolves a targeted follow-up without changing household stock history", async (context) => {
  const barcode = "5410126262025";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({
    status: "success",
    product: {
      code: barcode,
      product_name: "Philadelphia",
      brands: "Philadelphia",
      quantity: "175 g",
    },
  }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { app } = await createTestServer({
    databaseUrl: postgresDatabaseUrl ?? "pglite:",
    resetDatabase: postgresDatabaseUrl !== undefined,
  });
  context.after(() => app.close());

  await createConfirmedLots(app, "stocktake-photo-scanner-resolution-1");
  const stocktake = await createStocktake(app, "stocktake-session-scanner-resolution-0001", "fridge");
  const observationId = "stocktake-photo-scanner-overview-0001";
  const uploaded = await uploadStocktakeObservation(
    app,
    stocktake.id,
    observationId,
    jpegBytes("overview"),
    "overview",
  );
  assert.equal(uploaded.statusCode, 200, uploaded.body);

  const analysis = {
    proposals: [{
      proposalId: "proposal-philadelphia",
      displayName: "PHILADELPHIA",
      packageState: "opened",
      quantity: { status: "unknown" },
      confidence: 0.95,
      evidenceObservationIds: [observationId],
    }],
    followUps: [{
      requestId: "follow-up-philadelphia-barcode",
      viewType: "barcode",
      prompt: "Confirm the PHILADELPHIA barcode.",
      relatedProposalIds: ["proposal-philadelphia"],
    }],
  };
  const payload = {
    analysis,
    requestId: "follow-up-philadelphia-barcode",
    proposalId: "proposal-philadelphia",
    barcode,
  };
  const stateUrls = ["/pantry", "/history/purchases", "/history/movements", "/history/prices"];
  const before = await Promise.all(stateUrls.map(async (url) => (await app.inject({ method: "GET", url })).body));

  const invalidBarcode = await app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/resolve-photo-barcode`,
    payload: { ...payload, barcode: "123" },
  });
  assert.equal(invalidBarcode.statusCode, 400, invalidBarcode.body);

  const staleFollowUp = await app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/resolve-photo-barcode`,
    payload: { ...payload, requestId: "follow-up-from-stale-analysis" },
  });
  assert.equal(staleFollowUp.statusCode, 409, staleFollowUp.body);

  const first = await app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/resolve-photo-barcode`,
    payload,
  });
  assert.equal(first.statusCode, 200, first.body);
  const firstAnalysis = first.json<{
    analysis: {
      proposals: Array<{ barcode?: string; productId?: string; quantity: { status: string } }>;
      followUps: unknown[];
    };
  }>().analysis;
  assert.equal(firstAnalysis.proposals[0]?.barcode, barcode);
  assert.equal(firstAnalysis.proposals[0]?.productId, `gtin:${barcode}`);
  assert.equal(firstAnalysis.proposals[0]?.quantity.status, "unknown");
  assert.deepEqual(firstAnalysis.followUps, []);

  const retry = await app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/resolve-photo-barcode`,
    payload,
  });
  assert.equal(retry.statusCode, 200, retry.body);
  assert.deepEqual(retry.json(), first.json());

  const after = await Promise.all(stateUrls.map(async (url) => (await app.inject({ method: "GET", url })).body));
  assert.deepEqual(after, before);
});

test("stocktake photo analysis rejects invalid analyzer references", async (context) => {
  const { app } = await createTestServer({
    databaseUrl: postgresDatabaseUrl ?? "pglite:",
    resetDatabase: postgresDatabaseUrl !== undefined,
    routeDependencies: {
      stocktakePhotoAnalyzer: async () => ({
        proposals: [{
          proposalId: "proposal-invalid",
          displayName: "Unknown item",
          packageState: "unknown",
          quantity: { status: "unknown" },
          confidence: 0.4,
          evidenceObservationIds: ["observation-from-another-stocktake"],
        }],
        followUps: [],
      }),
    },
  });
  context.after(() => app.close());

  await createConfirmedLots(app, "stocktake-photo-analysis-invalid-1");
  const stocktake = await createStocktake(app, "stocktake-session-photo-analysis-invalid-0001");
  const uploaded = await uploadStocktakeObservation(
    app,
    stocktake.id,
    "stocktake-photo-analysis-invalid-view-0001",
    jpegBytes("overview"),
    "overview",
  );
  assert.equal(uploaded.statusCode, 200, uploaded.body);

  const response = await app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/analyze-photos`,
  });
  assert.equal(response.statusCode, 502, response.body);
});

test("stocktake item edits replay by operation id and reject stale same-item writes", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  await createConfirmedLots(app, "stocktake-item-replay-1");
  const stocktake = await createStocktake(app, "stocktake-session-item-replay-0001");
  const item = stocktake.items[0];
  assert.ok(item);
  const countedRemaining = item.expectedRemaining + 1;
  const firstPayload = {
    action: "count" as const,
    countedRemaining,
    expectedState: "unseen" as const,
    operationId: "stocktake-item-replay-0001",
    eventAt: "2026-11-20T12:34:56.000Z",
  };

  const first = await app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/items/${encodeURIComponent(item.id)}`,
    payload: firstPayload,
  });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json<{ stocktake: Stocktake }>().stocktake.items[0]?.state, "counted");

  const replay = await app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/items/${encodeURIComponent(item.id)}`,
    payload: firstPayload,
  });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal(replay.json<{ stocktake: Stocktake }>().stocktake.items[0]?.countedRemaining, countedRemaining);

  const changedReplay = await app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/items/${encodeURIComponent(item.id)}`,
    payload: { ...firstPayload, countedRemaining: countedRemaining + 1 },
  });
  assert.equal(changedReplay.statusCode, 409, changedReplay.body);
  assert.match(changedReplay.body, /different payload/);

  const stale = await app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/items/${encodeURIComponent(item.id)}`,
    payload: {
      action: "skip",
      expectedState: "unseen",
      operationId: "stocktake-item-stale-write-0001",
    },
  });
  assert.equal(stale.statusCode, 409, stale.body);
  assert.match(stale.body, /changed from expected unseen to counted/);

  const guarded = await app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/items/${encodeURIComponent(item.id)}`,
    payload: {
      action: "skip",
      expectedState: "counted",
      expectedCountedRemaining: countedRemaining,
      operationId: "stocktake-item-guarded-write-0001",
    },
  });
  assert.equal(guarded.statusCode, 200, guarded.body);
  assert.equal(guarded.json<{ stocktake: Stocktake }>().stocktake.items[0]?.state, "skipped");

  const intents = await db.query<{ count: number | string } & Record<string, unknown>>(
    `SELECT count(*)::int AS count
       FROM operation_intents
      WHERE client_operation_id IN ('stocktake-item-replay-0001', 'stocktake-item-guarded-write-0001')
        AND kind='stocktake_item_update'`,
  );
  assert.equal(Number(intents.rows[0]?.count), 2);
});

test("count and skip remain read-only until an idempotent Apply writes correction movements", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const lots = await createConfirmedLots(app, "stocktake-apply-1");
  assert.ok(lots.length >= 2);
  const stocktake = await createStocktake(app, "stocktake-session-apply-0001");
  const counted = stocktake.items.find((item) => item.lotId === lots[0]!.lotId);
  const skipped = stocktake.items.find((item) => item.lotId === lots[1]!.lotId);
  assert.ok(counted);
  assert.ok(skipped);
  const correctedRemaining = counted.expectedRemaining + 2;

  const countedResponse = await app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/items/${encodeURIComponent(counted.id)}`,
    payload: {
      action: "count",
      countedRemaining: correctedRemaining,
      expectedState: counted.state,
      operationId: "stocktake-item-count-0001",
    },
  });
  assert.equal(countedResponse.statusCode, 200, countedResponse.body);
  const skippedResponse = await app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/items/${encodeURIComponent(skipped.id)}`,
    payload: {
      action: "skip",
      expectedState: skipped.state,
      operationId: "stocktake-item-skip-0001",
    },
  });
  assert.equal(skippedResponse.statusCode, 200, skippedResponse.body);

  const beforeApply = await db.query<{ remaining_quantity: number | string } & Record<string, unknown>>(
    "SELECT remaining_quantity FROM stock_lots WHERE id=$1",
    [counted.lotId],
  );
  assert.equal(Number(beforeApply.rows[0]?.remaining_quantity), counted.expectedRemaining);

  const applyPayload = { operationId: "stocktake-apply-operation-0001" };
  const applied = await app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/apply`,
    payload: applyPayload,
  });
  assert.equal(applied.statusCode, 200, applied.body);
  const appliedBody = applied.json<{
    result: { corrections: Array<{ movementId: string; lotId: string; remaining: number }> };
    stocktake: Stocktake;
  }>();
  assert.equal(appliedBody.stocktake.state, "applied");
  assert.equal(appliedBody.result.corrections.length, 1);
  assert.equal(appliedBody.result.corrections[0]?.lotId, counted.lotId);
  assert.equal(appliedBody.result.corrections[0]?.remaining, correctedRemaining);
  assert.equal(appliedBody.stocktake.items.find((item) => item.id === skipped.id)?.state, "skipped");

  const replayed = await app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/apply`,
    payload: applyPayload,
  });
  assert.equal(replayed.statusCode, 200, replayed.body);
  assert.deepEqual(replayed.json().result, appliedBody.result);

  const secondApply = await app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/apply`,
    payload: { operationId: "stocktake-apply-operation-0002" },
  });
  assert.equal(secondApply.statusCode, 409, secondApply.body);

  const movement = await db.query<{
    kind: string;
    metadata: Record<string, unknown> | string;
  } & Record<string, unknown>>(
    "SELECT kind, metadata FROM stock_movements WHERE id=$1",
    [appliedBody.result.corrections[0]!.movementId],
  );
  assert.equal(movement.rows[0]?.kind, "correction");
  const metadata = typeof movement.rows[0]?.metadata === "string"
    ? JSON.parse(movement.rows[0].metadata) as Record<string, unknown>
    : movement.rows[0]?.metadata;
  assert.equal(metadata?.stocktakeSessionId, stocktake.id);
  assert.equal(metadata?.stocktakeItemId, counted.id);
});

test("Apply rejects a counted lot moved out of the stocktake location after its snapshot", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const lots = await createConfirmedLots(app, "stocktake-relocation-1");
  const lot = lots[0];
  assert.ok(lot);
  await db.query("UPDATE stock_lots SET location='fridge' WHERE id=$1", [lot.lotId]);
  const stocktake = await createStocktake(app, "stocktake-relocation-session-0001", "fridge");
  const item = stocktake.items.find((candidate) => candidate.lotId === lot.lotId);
  assert.ok(item);

  const reviewed = await app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/items/${encodeURIComponent(item.id)}`,
    payload: {
      action: "count", countedRemaining: item.expectedRemaining + 1,
      expectedState: item.state, operationId: "stocktake-relocation-count-0001",
    },
  });
  assert.equal(reviewed.statusCode, 200, reviewed.body);

  const relocated = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/relocate`,
    payload: {
      operationId: "stocktake-relocation-move-0001",
      expectedRemaining: item.expectedRemaining,
      expectedLocation: "fridge", location: "freezer",
    },
  });
  assert.equal(relocated.statusCode, 200, relocated.body);

  const applied = await app.inject({
    method: "POST", url: `/stocktakes/${encodeURIComponent(stocktake.id)}/apply`,
    payload: { operationId: "stocktake-relocation-apply-0001" },
  });
  assert.equal(applied.statusCode, 409, applied.body);
  assert.match(applied.body, /snapshot is stale/i);
  assert.match(applied.body, /freezer/);

  const current = await db.query<{ location: string | null; remaining_quantity: number | string }>(
    "SELECT location, remaining_quantity FROM stock_lots WHERE id=$1", [lot.lotId],
  );
  assert.equal(current.rows[0]?.location, "freezer");
  assert.equal(Number(current.rows[0]?.remaining_quantity), item.expectedRemaining);
  const intents = await db.query<{ count: number | string }>(
    "SELECT count(*)::int AS count FROM operation_intents WHERE client_operation_id=$1",
    ["stocktake-relocation-apply-0001"],
  );
  assert.equal(Number(intents.rows[0]?.count), 0);
});

test("Apply rolls back every counted correction when any counted lot changed after the snapshot", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const lots = await createConfirmedLots(app, "stocktake-stale-1");
  assert.ok(lots.length >= 2);
  const stocktake = await createStocktake(app, "stocktake-session-stale-0001");
  const firstItem = stocktake.items.find((candidate) => candidate.lotId === lots[0]!.lotId);
  const secondItem = stocktake.items.find((candidate) => candidate.lotId === lots[1]!.lotId);
  assert.ok(firstItem);
  assert.ok(secondItem);

  const reviewedFirst = await app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/items/${encodeURIComponent(firstItem.id)}`,
    payload: {
      action: "count",
      countedRemaining: firstItem.expectedRemaining + 1,
      expectedState: firstItem.state,
      operationId: "stocktake-item-stale-first-0001",
    },
  });
  assert.equal(reviewedFirst.statusCode, 200, reviewedFirst.body);
  const reviewedSecond = await app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/items/${encodeURIComponent(secondItem.id)}`,
    payload: {
      action: "count",
      countedRemaining: secondItem.expectedRemaining + 2,
      expectedState: secondItem.state,
      operationId: "stocktake-item-stale-second-0001",
    },
  });
  assert.equal(reviewedSecond.statusCode, 200, reviewedSecond.body);

  const changedRemaining = secondItem.expectedRemaining + 0.5;
  const changed = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(secondItem.lotId)}/correct`,
    payload: {
      operationId: "stocktake-stale-external-change-0001",
      expectedRemaining: secondItem.expectedRemaining,
      correctedRemaining: changedRemaining,
      unit: secondItem.unit,
    },
  });
  assert.equal(changed.statusCode, 200, changed.body);

  const applied = await app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/apply`,
    payload: { operationId: "stocktake-stale-apply-0001" },
  });
  assert.equal(applied.statusCode, 409, applied.body);
  assert.match(applied.body, /snapshot is stale/i);

  const session = await app.inject({
    method: "GET",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}`,
  });
  assert.equal(session.statusCode, 200, session.body);
  assert.equal(session.json<{ stocktake: Stocktake }>().stocktake.state, "open");

  const current = await db.query<{ id: string; remaining_quantity: number | string } & Record<string, unknown>>(
    "SELECT id, remaining_quantity FROM stock_lots WHERE id IN ($1,$2)",
    [firstItem.lotId, secondItem.lotId],
  );
  const remainingByLot = new Map(current.rows.map((row) => [row.id, Number(row.remaining_quantity)]));
  assert.equal(remainingByLot.get(firstItem.lotId), firstItem.expectedRemaining);
  assert.equal(remainingByLot.get(secondItem.lotId), changedRemaining);
  const correctionMovements = await db.query<{ count: number | string } & Record<string, unknown>>(
    `SELECT count(*)::int AS count
       FROM stock_movements
      WHERE kind='correction'
        AND metadata->>'stocktakeSessionId'=$1`,
    [stocktake.id],
  );
  assert.equal(Number(correctionMovements.rows[0]?.count), 0);
  const failedOperation = await db.query<{ count: number | string } & Record<string, unknown>>(
    "SELECT count(*)::int AS count FROM operation_intents WHERE client_operation_id=$1",
    ["stocktake-stale-apply-0001"],
  );
  assert.equal(Number(failedOperation.rows[0]?.count), 0);
});

test("two PostgreSQL stale item edits serialize and persist exactly one decision", { skip: !postgresDatabaseUrl }, async (context) => {
  const primary = await createTestServer({ databaseUrl: postgresDatabaseUrl!, resetDatabase: true });
  context.after(() => primary.app.close());
  const secondary = await createTestServer({ databaseUrl: postgresDatabaseUrl!, applyMigrations: false });
  context.after(() => secondary.app.close());

  await createConfirmedLots(primary.app, "stocktake-item-race-1");
  const stocktake = await createStocktake(primary.app, "stocktake-session-item-race-0001");
  const item = stocktake.items[0];
  assert.ok(item);

  let releaseSessionLock!: () => void;
  let markSessionLockHeld!: () => void;
  const sessionLockRelease = new Promise<void>((resolve) => {
    releaseSessionLock = resolve;
  });
  const sessionLockHeld = new Promise<void>((resolve) => {
    markSessionLockHeld = resolve;
  });
  const blockingTransaction = primary.db.transaction(async (tx) => {
    await tx.query("SELECT id FROM stocktake_sessions WHERE client_session_id=$1 FOR UPDATE", [stocktake.id]);
    markSessionLockHeld();
    await sessionLockRelease;
  });
  await sessionLockHeld;

  const firstEdit = primary.app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/items/${encodeURIComponent(item.id)}`,
    payload: {
      action: "count",
      countedRemaining: item.expectedRemaining + 1,
      expectedState: "unseen",
      operationId: "stocktake-item-race-count-0001",
    },
  });
  await waitForBlockedQueries(primary.db, "FROM stocktake_sessions", 1);
  const staleEdit = secondary.app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/items/${encodeURIComponent(item.id)}`,
    payload: {
      action: "skip",
      expectedState: "unseen",
      operationId: "stocktake-item-race-skip-0001",
    },
  });

  try {
    await waitForBlockedQueries(primary.db, "FROM stocktake_sessions", 2);
  } finally {
    releaseSessionLock();
    await blockingTransaction;
  }

  const [firstResponse, staleResponse] = await Promise.all([firstEdit, staleEdit]);
  assert.equal(firstResponse.statusCode, 200, firstResponse.body);
  assert.equal(staleResponse.statusCode, 409, staleResponse.body);
  assert.match(staleResponse.body, /changed from expected unseen to counted/);

  const current = await secondary.app.inject({
    method: "GET",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}`,
  });
  assert.equal(current.statusCode, 200, current.body);
  const currentItem = current.json<{ stocktake: Stocktake }>().stocktake.items.find((candidate) => candidate.id === item.id);
  assert.equal(currentItem?.state, "counted");
  assert.equal(currentItem?.countedRemaining, item.expectedRemaining + 1);

  const intents = await primary.db.query<{ count: number | string } & Record<string, unknown>>(
    `SELECT count(*)::int AS count
       FROM operation_intents
      WHERE client_operation_id IN ('stocktake-item-race-count-0001', 'stocktake-item-race-skip-0001')
        AND kind='stocktake_item_update'`,
  );
  assert.equal(Number(intents.rows[0]?.count), 1);
});

test("PostgreSQL Apply serializes ahead of a competing lot action on the same snapshot", { skip: !postgresDatabaseUrl }, async (context) => {
  const primary = await createTestServer({ databaseUrl: postgresDatabaseUrl!, resetDatabase: true });
  context.after(() => primary.app.close());
  const secondary = await createTestServer({ databaseUrl: postgresDatabaseUrl!, applyMigrations: false });
  context.after(() => secondary.app.close());

  const lots = await createConfirmedLots(primary.app, "stocktake-apply-action-race-1");
  const stocktake = await createStocktake(primary.app, "stocktake-session-apply-action-race-0001");
  const item = stocktake.items.find((candidate) => candidate.lotId === lots[0]?.lotId);
  assert.ok(item);
  const countedRemaining = item.expectedRemaining + 1;
  const reviewed = await primary.app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/items/${encodeURIComponent(item.id)}`,
    payload: {
      action: "count",
      countedRemaining,
      expectedState: item.state,
      operationId: "stocktake-item-apply-action-race-0001",
    },
  });
  assert.equal(reviewed.statusCode, 200, reviewed.body);

  let releaseLotLock!: () => void;
  let markLotLockHeld!: () => void;
  let released = false;
  const lotLockRelease = new Promise<void>((resolve) => {
    releaseLotLock = resolve;
  });
  const lotLockHeld = new Promise<void>((resolve) => {
    markLotLockHeld = resolve;
  });
  const blockingTransaction = primary.db.transaction(async (tx) => {
    await tx.query("SELECT id FROM stock_lots WHERE id=$1 FOR UPDATE", [item.lotId]);
    markLotLockHeld();
    await lotLockRelease;
  });
  await lotLockHeld;

  const applyOperationId = "stocktake-apply-action-race-apply-0001";
  const actionOperationId = "stocktake-apply-action-race-consume-0001";
  const applyRequest = primary.app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/apply`,
    payload: { operationId: applyOperationId, eventAt: "2026-11-23T13:00:00.000Z" },
  });
  let actionRequest: Promise<Awaited<typeof applyRequest>> | undefined;

  try {
    await waitForBlockedQueries(primary.db, "FROM stocktake_items", 1);
    actionRequest = secondary.app.inject({
      method: "POST",
      url: `/lots/${encodeURIComponent(item.lotId)}/action`,
      payload: {
        operationId: actionOperationId,
        kind: "consume",
        expectedRemaining: item.expectedRemaining,
        quantity: Math.min(1, item.expectedRemaining),
        unit: item.unit,
        eventAt: "2026-11-23T13:00:01.000Z",
      },
    });
    await waitForBlockedQueries(primary.db, "FROM stock_lots", 1);
  } finally {
    if (!released) {
      released = true;
      releaseLotLock();
    }
    await blockingTransaction;
  }

  assert.ok(actionRequest);
  const [applyResponse, actionResponse] = await Promise.all([applyRequest, actionRequest]);
  assert.equal(applyResponse.statusCode, 200, applyResponse.body);
  assert.equal(actionResponse.statusCode, 409, actionResponse.body);
  assert.match(actionResponse.body, /Lot changed from expected/);

  for (const app of [primary.app, secondary.app]) {
    const pantry = await app.inject({ method: "GET", url: "/pantry" });
    assert.equal(pantry.statusCode, 200, pantry.body);
    const currentLot: { lotId: string; remaining: number } | undefined = pantry.json<{
      pantry: Array<{ lotId: string; remaining: number }>;
    }>().pantry.find((candidate) => candidate.lotId === item.lotId);
    assert.equal(currentLot?.remaining, countedRemaining);
  }

  const corrections = await primary.db.query<{
    quantity: number | string;
    previous_remaining: string | null;
    corrected_remaining: string | null;
  } & Record<string, unknown>>(
    `SELECT quantity,
            metadata->>'previousRemaining' AS previous_remaining,
            metadata->>'correctedRemaining' AS corrected_remaining
       FROM stock_movements
      WHERE lot_id=$1
        AND kind='correction'
        AND metadata->>'stocktakeSessionId'=$2`,
    [item.lotId, stocktake.id],
  );
  assert.equal(corrections.rows.length, 1);
  assert.equal(Number(corrections.rows[0]?.quantity), 1);
  assert.equal(Number(corrections.rows[0]?.previous_remaining), item.expectedRemaining);
  assert.equal(Number(corrections.rows[0]?.corrected_remaining), countedRemaining);

  const consumeMovements = await primary.db.query<{ count: number | string } & Record<string, unknown>>(
    "SELECT count(*)::int AS count FROM stock_movements WHERE lot_id=$1 AND kind='consume'",
    [item.lotId],
  );
  assert.equal(Number(consumeMovements.rows[0]?.count), 0);
  const intents = await primary.db.query<{
    client_operation_id: string;
    kind: string;
    state: string;
  } & Record<string, unknown>>(
    `SELECT client_operation_id, kind, state
       FROM operation_intents
      WHERE client_operation_id IN ($1,$2)
      ORDER BY client_operation_id`,
    [applyOperationId, actionOperationId],
  );
  assert.deepEqual(intents.rows, [{
    client_operation_id: applyOperationId,
    kind: "stocktake_apply",
    state: "committed",
  }]);
});

test("stocktake sessions and items remain household scoped", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  await createConfirmedLots(app, "stocktake-household-1");
  const legacy = await createStocktake(app, "stocktake-session-household-0001");
  assert.ok(legacy.items.length > 0);

  await db.query("INSERT INTO households(id, display_name) VALUES($1,$2)", ["household:stocktake-other", "Other household"]);
  await db.query("INSERT INTO members(id, display_name) VALUES($1,$2)", ["member:stocktake-other", "Other member"]);
  await db.query(
    "INSERT INTO household_memberships(household_id, member_id) VALUES($1,$2)",
    ["household:stocktake-other", "member:stocktake-other"],
  );
  const otherHeaders = {
    "x-groceries-household-id": "household:stocktake-other",
    "x-groceries-member-id": "member:stocktake-other",
  };

  const uploaded = await uploadStocktakeObservation(app, legacy.id, "legacy-found-view-001", jpegBytes("legacy-private-photo"));
  assert.equal(uploaded.statusCode, 200, uploaded.body);
  const foundPayload = {
    clientItemId: "foreign-found-item-001", sourceProposalId: "foreign-photo-proposal-001",
    displayName: "Private found product", countedQuantity: 2, unit: "piece",
    evidenceObservationIds: ["legacy-found-view-001"],
  };
  const unauthorizedFound = await app.inject({
    method: "POST", url: `/stocktakes/${legacy.id}/found-items`,
    headers: otherHeaders, payload: foundPayload,
  });
  assert.equal(unauthorizedFound.statusCode, 404, unauthorizedFound.body);

  const hidden = await app.inject({
    method: "GET",
    url: `/stocktakes/${encodeURIComponent(legacy.id)}`,
    headers: otherHeaders,
  });
  assert.equal(hidden.statusCode, 404, hidden.body);

  const separate = await app.inject({
    method: "POST",
    url: "/stocktakes",
    headers: otherHeaders,
    payload: { sessionId: legacy.id },
  });
  assert.equal(separate.statusCode, 200, separate.body);
  const separateStocktake = separate.json<{ stocktake: Stocktake }>().stocktake;
  assert.equal(separateStocktake.id, legacy.id);
  assert.deepEqual(separateStocktake.items, []);
  const crossHouseholdEvidence = await app.inject({
    method: "POST", url: `/stocktakes/${legacy.id}/found-items`,
    headers: otherHeaders, payload: foundPayload,
  });
  assert.equal(crossHouseholdEvidence.statusCode, 409, crossHouseholdEvidence.body);
  const otherFound = await app.inject({
    method: "GET", url: `/stocktakes/${legacy.id}`, headers: otherHeaders,
  });
  assert.deepEqual(otherFound.json<{ stocktake: { foundItems: unknown[] } }>().stocktake.foundItems, []);

  const legacyAgain = await app.inject({ method: "GET", url: `/stocktakes/${encodeURIComponent(legacy.id)}` });
  assert.equal(legacyAgain.statusCode, 200, legacyAgain.body);
  assert.equal(legacyAgain.json<{ stocktake: Stocktake }>().stocktake.items.length, legacy.items.length);
});

test("the latest open stocktake is resumable and cancellation is durable", async (context) => {
  const { app } = await createHarness();
  context.after(() => app.close());

  await createConfirmedLots(app, "stocktake-resume-1");
  const stocktake = await createStocktake(app, "stocktake-session-resume-0001");

  const open = await app.inject({ method: "GET", url: "/stocktakes/open" });
  assert.equal(open.statusCode, 200, open.body);
  assert.equal(open.json<{ stocktake: Stocktake | null }>().stocktake?.id, stocktake.id);

  const cancelled = await app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/cancel`,
  });
  assert.equal(cancelled.statusCode, 200, cancelled.body);
  assert.equal(cancelled.json<{ stocktake: Stocktake }>().stocktake.state, "cancelled");

  const replayed = await app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/cancel`,
  });
  assert.equal(replayed.statusCode, 200, replayed.body);
  assert.equal(replayed.json<{ stocktake: Stocktake }>().stocktake.state, "cancelled");

  const noOpen = await app.inject({ method: "GET", url: "/stocktakes/open" });
  assert.equal(noOpen.statusCode, 200, noOpen.body);
  assert.equal(noOpen.json<{ stocktake: Stocktake | null }>().stocktake, null);

  const applyCancelled = await app.inject({
    method: "POST",
    url: `/stocktakes/${encodeURIComponent(stocktake.id)}/apply`,
    payload: { operationId: "stocktake-cancelled-apply-0001" },
  });
  assert.equal(applyCancelled.statusCode, 409, applyCancelled.body);
});

test("concurrent PostgreSQL Apply retries converge and competing operations serialize", { skip: !postgresDatabaseUrl }, async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  await createConfirmedLots(app, "stocktake-concurrency-1");
  const first = await createStocktake(app, "stocktake-session-concurrency-0001");
  const firstItem = first.items[0];
  assert.ok(firstItem);
  const reviewedFirst = await app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(first.id)}/items/${encodeURIComponent(firstItem.id)}`,
    payload: {
      action: "count",
      countedRemaining: firstItem.expectedRemaining + 1,
      expectedState: firstItem.state,
      operationId: "stocktake-item-concurrency-0001",
    },
  });
  assert.equal(reviewedFirst.statusCode, 200, reviewedFirst.body);

  const duplicatePayload = { operationId: "stocktake-concurrent-apply-0001" };
  const duplicateApplies = await Promise.all([
    app.inject({ method: "POST", url: `/stocktakes/${encodeURIComponent(first.id)}/apply`, payload: duplicatePayload }),
    app.inject({ method: "POST", url: `/stocktakes/${encodeURIComponent(first.id)}/apply`, payload: duplicatePayload }),
  ]);
  assert.deepEqual(duplicateApplies.map((response) => response.statusCode), [200, 200]);
  assert.deepEqual(duplicateApplies[0]!.json().result, duplicateApplies[1]!.json().result);
  const duplicateMovementCount = await db.query<{ count: number | string } & Record<string, unknown>>(
    `SELECT count(*)::int AS count
       FROM stock_movements
      WHERE metadata->>'stocktakeSessionId'=$1`,
    [first.id],
  );
  assert.equal(Number(duplicateMovementCount.rows[0]?.count), 1);

  const second = await createStocktake(app, "stocktake-session-concurrency-0002");
  const secondItem = second.items[0];
  assert.ok(secondItem);
  const reviewedSecond = await app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(second.id)}/items/${encodeURIComponent(secondItem.id)}`,
    payload: {
      action: "count",
      countedRemaining: secondItem.expectedRemaining + 1,
      expectedState: secondItem.state,
      operationId: "stocktake-item-concurrency-0002",
    },
  });
  assert.equal(reviewedSecond.statusCode, 200, reviewedSecond.body);

  const competing = await Promise.all([
    app.inject({
      method: "POST",
      url: `/stocktakes/${encodeURIComponent(second.id)}/apply`,
      payload: { operationId: "stocktake-competing-apply-0001" },
    }),
    app.inject({
      method: "POST",
      url: `/stocktakes/${encodeURIComponent(second.id)}/apply`,
      payload: { operationId: "stocktake-competing-apply-0002" },
    }),
  ]);
  assert.deepEqual(competing.map((response) => response.statusCode).sort(), [200, 409]);
  const competingMovementCount = await db.query<{ count: number | string } & Record<string, unknown>>(
    `SELECT count(*)::int AS count
       FROM stock_movements
      WHERE metadata->>'stocktakeSessionId'=$1`,
    [second.id],
  );
  assert.equal(Number(competingMovementCount.rows[0]?.count), 1);
});
