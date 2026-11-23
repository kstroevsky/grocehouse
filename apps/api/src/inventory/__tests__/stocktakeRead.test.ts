import assert from "node:assert/strict";
import test from "node:test";
import { LEGACY_HOUSEHOLD_ID } from "../../household/accessContext.js";
import { loadOpenStocktake, loadStocktake } from "../stocktakeRead.js";
import { createTestServer } from "../../testing/testServer.js";

type Stocktake = Awaited<ReturnType<typeof loadStocktake>>;

test("stocktake read model matches public reads after item edits and remains household-scoped", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());

  const createdDraft = await app.inject({
    method: "POST",
    url: "/receipt-drafts/from-fixture",
    payload: {
      intakeId: "stocktake-read-model-0001",
      fixtureId: "edeka",
      originalName: "stocktake-read-model.jpg",
    },
  });
  assert.equal(createdDraft.statusCode, 200, createdDraft.body);
  const draft = createdDraft.json<{
    draft: { id: string; reviewRevision: number; productMatchRevision: number };
  }>().draft;

  const confirmed = await app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`,
    payload: {
      operationId: "stocktake-read-confirm-0001",
      reviewRevision: draft.reviewRevision,
      productMatchRevision: draft.productMatchRevision,
    },
  });
  assert.equal(confirmed.statusCode, 200, confirmed.body);

  const created = await app.inject({
    method: "POST",
    url: "/stocktakes",
    payload: { sessionId: "stocktake-read-session-0001" },
  });
  assert.equal(created.statusCode, 200, created.body);
  const initial = created.json<{ stocktake: Stocktake }>().stocktake;
  const item = initial.items[0];
  assert.ok(item, "Confirmed fixture should create a stocktake item");

  const countedRemaining = item.expectedRemaining + 2;
  const counted = await app.inject({
    method: "PATCH",
    url: `/stocktakes/${encodeURIComponent(initial.id)}/items/${encodeURIComponent(item.id)}`,
    payload: {
      action: "count",
      countedRemaining,
      expectedState: "unseen",
      operationId: "stocktake-read-count-0001",
    },
  });
  assert.equal(counted.statusCode, 200, counted.body);

  const direct = await loadStocktake(db, LEGACY_HOUSEHOLD_ID, initial.id);
  const publicRead = await app.inject({
    method: "GET",
    url: `/stocktakes/${encodeURIComponent(initial.id)}`,
  });
  assert.equal(publicRead.statusCode, 200, publicRead.body);
  const wireProjection = JSON.parse(JSON.stringify(direct)) as Stocktake;
  assert.deepEqual(wireProjection, publicRead.json<{ stocktake: Stocktake }>().stocktake);
  assert.equal(direct.state, "open");
  assert.equal(direct.items.find((candidate) => candidate.id === item.id)?.state, "counted");
  assert.equal(
    direct.items.find((candidate) => candidate.id === item.id)?.countedRemaining,
    countedRemaining,
  );

  const openDirect = await loadOpenStocktake(db, LEGACY_HOUSEHOLD_ID);
  const openRead = await app.inject({ method: "GET", url: "/stocktakes/open" });
  assert.equal(openRead.statusCode, 200, openRead.body);
  assert.deepEqual(openDirect, direct);
  assert.deepEqual(openRead.json<{ stocktake: Stocktake | null }>().stocktake, wireProjection);

  const otherHouseholdId = "household:stocktake-read-other";
  await db.query("INSERT INTO households(id, display_name) VALUES($1,$2)", [
    otherHouseholdId,
    "Stocktake read other",
  ]);
  assert.equal(await loadOpenStocktake(db, otherHouseholdId), undefined);
  await assert.rejects(
    () => loadStocktake(db, otherHouseholdId, initial.id),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as Error & { statusCode?: number }).statusCode, 404);
      assert.equal(error.message, `Stocktake ${initial.id} was not found`);
      return true;
    },
  );
});
