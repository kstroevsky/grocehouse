import assert from "node:assert/strict";
import test from "node:test";
import { LEGACY_HOUSEHOLD_ID } from "../accessContext.js";
import { loadPantry } from "../pantryRead.js";
import { createTestServer } from "../../testing/testServer.js";

test("pantry read model matches the public pantry projection with freshness evidence", async (context) => {
  const { app, db } = await createTestServer();
  context.after(() => app.close());

  const created = await app.inject({
    method: "POST",
    url: "/receipt-drafts/from-fixture",
    payload: {
      intakeId: "pantry-read-model-0001",
      fixtureId: "edeka",
      originalName: "pantry-read-model.jpg",
    },
  });
  assert.equal(created.statusCode, 200, created.body);
  const draft = created.json<{
    draft: { id: string; reviewRevision: number; productMatchRevision: number };
  }>().draft;

  const confirmed = await app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`,
    payload: {
      operationId: "pantry-read-confirm-0001",
      reviewRevision: draft.reviewRevision,
      productMatchRevision: draft.productMatchRevision,
    },
  });
  assert.equal(confirmed.statusCode, 200, confirmed.body);

  const initial = await loadPantry(db, LEGACY_HOUSEHOLD_ID);
  const lot = initial[0];
  assert.ok(lot, "Confirming the fixture should create at least one pantry lot");

  await db.query(
    `INSERT INTO enrichment_fields
      (id, product_id, field_name, value_json, provider, provider_record_id, fetched_at, confidence, user_override)
     VALUES($1,$2,'opened_shelf_life_days',$3::jsonb,'pantry-read-test',$4,'2026-11-01T00:00:00.000Z',1,false)`,
    [
      `pantry-read-shelf-life:${lot.productId}`,
      lot.productId,
      JSON.stringify({ days: 5 }),
      `pantry-read-shelf-life:${lot.productId}`,
    ],
  );

  const printedExpiry = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/printed-expiry`,
    payload: {
      operationId: "pantry-read-expiry-0001",
      date: "2026-11-20",
      source: "package_print",
      eventAt: "2026-11-02T09:00:00.000Z",
    },
  });
  assert.equal(printedExpiry.statusCode, 200, printedExpiry.body);

  const opened = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/open`,
    payload: {
      operationId: "pantry-read-open-0001",
      eventAt: "2026-11-10T12:00:00.000Z",
    },
  });
  assert.equal(opened.statusCode, 200, opened.body);

  const freshness = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/freshness-assessment`,
    payload: {
      operationId: "pantry-read-freshness-0001",
      assessment: "use_soon",
      note: "Use this week",
      eventAt: "2026-11-11T08:30:00.000Z",
    },
  });
  assert.equal(freshness.statusCode, 200, freshness.body);

  const direct = await loadPantry(db, LEGACY_HOUSEHOLD_ID);
  const response = await app.inject({ method: "GET", url: "/pantry" });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(direct, response.json<{ pantry: typeof direct }>().pantry);

  const projected = direct.find((item) => item.lotId === lot.lotId);
  assert.ok(projected);
  assert.deepEqual(projected.printedExpiry, {
    date: "2026-11-20",
    source: "package_print",
    observedAt: "2026-11-02T09:00:00.000Z",
  });
  assert.deepEqual(projected.openedShelfLife, {
    days: 5,
    provider: "pantry-read-test",
    fetchedAt: "2026-11-01T00:00:00.000Z",
  });
  assert.deepEqual(projected.effectiveExpiry, {
    date: "2026-11-15",
    basis: ["opened_shelf_life"],
  });
  assert.deepEqual(projected.freshnessAssessment, {
    assessment: "use_soon",
    note: "Use this week",
    assessedAt: "2026-11-11T08:30:00.000Z",
  });

  await db.query(
    `INSERT INTO enrichment_fields
      (id, product_id, field_name, value_json, provider, provider_record_id, fetched_at, confidence, user_override)
     VALUES($1,$2,'opened_shelf_life_days',$3::jsonb,'pantry-read-agreement',$4,'2026-11-11T00:00:00.000Z',1,false)`,
    [
      `pantry-read-shelf-life-agreement:${lot.productId}`,
      lot.productId,
      JSON.stringify({ days: 5 }),
      `pantry-read-shelf-life-agreement:${lot.productId}`,
    ],
  );
  const agreed = (await loadPantry(db, LEGACY_HOUSEHOLD_ID)).find((item) => item.lotId === lot.lotId);
  assert.ok(agreed);
  assert.deepEqual(agreed.openedShelfLife, {
    days: 5,
    provider: "pantry-read-agreement",
    fetchedAt: "2026-11-11T00:00:00.000Z",
  });

  await db.query(
    `INSERT INTO enrichment_fields
      (id, product_id, field_name, value_json, provider, provider_record_id, fetched_at, confidence, user_override)
     VALUES($1,$2,'opened_shelf_life_days',$3::jsonb,'pantry-read-conflict',$4,'2026-11-12T00:00:00.000Z',1,false)`,
    [
      `pantry-read-shelf-life-conflict:${lot.productId}`,
      lot.productId,
      JSON.stringify({ days: 7 }),
      `pantry-read-shelf-life-conflict:${lot.productId}`,
    ],
  );

  const conflicted = (await loadPantry(db, LEGACY_HOUSEHOLD_ID)).find((item) => item.lotId === lot.lotId);
  assert.ok(conflicted);
  assert.equal(conflicted.openedShelfLife, undefined);
  assert.deepEqual(conflicted.effectiveExpiry, {
    date: "2026-11-20",
    basis: ["printed_expiry"],
  });

  await db.query(
    `UPDATE enrichment_fields
        SET user_override=true
      WHERE id=$1`,
    [`pantry-read-shelf-life:${lot.productId}`],
  );
  const overridden = (await loadPantry(db, LEGACY_HOUSEHOLD_ID)).find((item) => item.lotId === lot.lotId);
  assert.ok(overridden);
  assert.deepEqual(overridden.openedShelfLife, {
    days: 5,
    provider: "pantry-read-test",
    fetchedAt: "2026-11-01T00:00:00.000Z",
  });
  assert.deepEqual(overridden.effectiveExpiry, {
    date: "2026-11-15",
    basis: ["opened_shelf_life"],
  });

  await db.query("INSERT INTO households(id, display_name) VALUES($1,$2)", [
    "household:pantry-read-other",
    "Pantry read other",
  ]);
  assert.deepEqual(await loadPantry(db, "household:pantry-read-other"), []);
});
