import assert from "node:assert/strict";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import type { Database } from "../../db/client.js";
import { createTestServer } from "../../testing/testServer.js";

interface PantryItem {
  lotId: string;
  productId: string;
  remaining: number;
  unit: "piece" | "g" | "ml";
  openedAt?: string;
  printedExpiry?: {
    date: string;
    source: string;
    observedAt: string;
  };
  openedShelfLife?: {
    days: number;
    provider: string;
    fetchedAt: string;
  };
  effectiveExpiry?: {
    date: string;
    basis: Array<"printed_expiry" | "opened_shelf_life">;
  };
  freshnessAssessment?: {
    assessment: "fresh" | "use_soon" | "spoiled";
    note?: string;
    assessedAt: string;
  };
}

const postgresDatabaseUrl = process.env.GROCERIES_LOT_FRESHNESS_TEST_DATABASE_URL;

async function createHarness() {
  return createTestServer({
    databaseUrl: postgresDatabaseUrl ?? "pglite:",
    resetDatabase: postgresDatabaseUrl !== undefined,
  });
}

async function createConfirmedLots(app: FastifyInstance, intakeId: string): Promise<PantryItem[]> {
  const existingLotIds = new Set((await readPantry(app)).map((candidate) => candidate.lotId));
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

  const pantry = await readPantry(app);
  const lots = pantry.filter((candidate) => !existingLotIds.has(candidate.lotId));
  assert.ok(lots.length > 0, "The receipt fixture should create stock lots without freshness evidence");
  return lots;
}

async function createConfirmedLot(app: FastifyInstance, intakeId: string): Promise<PantryItem> {
  const lot = (await createConfirmedLots(app, intakeId))[0];
  assert.ok(lot);
  return lot;
}

async function readPantry(app: FastifyInstance): Promise<PantryItem[]> {
  const response = await app.inject({ method: "GET", url: "/pantry" });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<{ pantry: PantryItem[] }>().pantry;
}

async function pantryLot(app: FastifyInstance, lotId: string): Promise<PantryItem> {
  const lot = (await readPantry(app)).find((candidate) => candidate.lotId === lotId);
  assert.ok(lot, `Pantry should contain lot ${lotId}`);
  return lot;
}

async function setOpenedShelfLife(db: Database, productId: string, days: number) {
  await db.query(
    `INSERT INTO enrichment_fields
      (id, product_id, field_name, value_json, provider, provider_record_id, fetched_at, confidence, user_override)
     VALUES($1,$2,'opened_shelf_life_days',$3::jsonb,'test-fixture',$4,'2026-10-01T00:00:00.000Z',1,false)
     ON CONFLICT (product_id, field_name, provider, provider_record_id)
     DO UPDATE SET value_json=excluded.value_json, fetched_at=excluded.fetched_at`,
    [
      `freshness-shelf-life:${productId}`,
      productId,
      JSON.stringify({ days }),
      `opened-shelf-life:${productId}`,
    ],
  );
}

test("malformed lot evidence writes return 400 without changing inventory state", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const lot = await createConfirmedLot(app, "lot-freshness-malformed-1");
  const before = await pantryLot(app, lot.lotId);
  const operationIds = [
    "malformed-open-0001",
    "malformed-expiry-0001",
    "malformed-freshness-0001",
  ];
  const beforeEvents = await db.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM stock_lot_events WHERE lot_id=$1",
    [lot.lotId],
  );
  const beforeEvidence = await db.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM stock_lot_evidence WHERE lot_id=$1",
    [lot.lotId],
  );

  const responses = await Promise.all([
    app.inject({
      method: "POST",
      url: `/lots/${encodeURIComponent(lot.lotId)}/open`,
      payload: { operationId: operationIds[0], eventAt: "not-an-instant" },
    }),
    app.inject({
      method: "POST",
      url: `/lots/${encodeURIComponent(lot.lotId)}/printed-expiry`,
      payload: { operationId: operationIds[1], date: "2026-02-31", source: "package_print" },
    }),
    app.inject({
      method: "POST",
      url: `/lots/${encodeURIComponent(lot.lotId)}/freshness-assessment`,
      payload: { operationId: operationIds[2], assessment: "unknown" },
    }),
  ]);
  for (const response of responses) assert.equal(response.statusCode, 400, response.body);

  assert.deepEqual(await pantryLot(app, lot.lotId), before);
  const intents = await db.query<{ client_operation_id: string }>(
    `SELECT client_operation_id
       FROM operation_intents
      WHERE client_operation_id IN ($1,$2,$3)`,
    operationIds,
  );
  assert.deepEqual(intents.rows, []);
  const afterEvents = await db.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM stock_lot_events WHERE lot_id=$1",
    [lot.lotId],
  );
  const afterEvidence = await db.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM stock_lot_evidence WHERE lot_id=$1",
    [lot.lotId],
  );
  assert.equal(afterEvents.rows[0]?.count, beforeEvents.rows[0]?.count);
  assert.equal(afterEvidence.rows[0]?.count, beforeEvidence.rows[0]?.count);
});

test("opening a lot records one explicit event and replays idempotently", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const lot = await createConfirmedLot(app, "lot-freshness-open-1");
  const payload = {
    operationId: "lot-open-operation-0001",
    eventAt: "2026-11-01T10:00:00.000Z",
  };
  const opened = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/open`,
    payload,
  });
  assert.equal(opened.statusCode, 200, opened.body);
  const result = opened.json<{ result: { eventId: string; lotId: string; openedAt: string } }>().result;
  assert.equal(result.lotId, lot.lotId);
  assert.equal(result.openedAt, payload.eventAt);

  const replay = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/open`,
    payload,
  });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json().result, result);

  const conflictingReuse = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/freshness-assessment`,
    payload: { operationId: payload.operationId, assessment: "fresh" },
  });
  assert.equal(conflictingReuse.statusCode, 409, conflictingReuse.body);

  const secondOpen = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/open`,
    payload: { operationId: "lot-open-operation-0002" },
  });
  assert.equal(secondOpen.statusCode, 409, secondOpen.body);

  const events = await db.query<{ count: number | string } & Record<string, unknown>>(
    "SELECT count(*)::int AS count FROM stock_lot_events WHERE lot_id=$1 AND kind='opened'",
    [lot.lotId],
  );
  assert.equal(Number(events.rows[0]?.count), 1);
  assert.equal((await pantryLot(app, lot.lotId)).openedAt, payload.eventAt);
});

test("lot freshness routes enforce household isolation", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const lot = await createConfirmedLot(app, "lot-freshness-household-1");
  await db.query("INSERT INTO households(id, display_name) VALUES('household:freshness-other','Other household')");
  await db.query("INSERT INTO members(id, display_name) VALUES('member:freshness-other','Other member')");
  await db.query(
    "INSERT INTO household_memberships(household_id, member_id) VALUES('household:freshness-other','member:freshness-other')",
  );
  const otherHeaders = {
    "x-groceries-household-id": "household:freshness-other",
    "x-groceries-member-id": "member:freshness-other",
  };

  for (const request of [
    { url: `/lots/${encodeURIComponent(lot.lotId)}/open`, payload: { operationId: "isolated-open-operation-0001" } },
    { url: `/lots/${encodeURIComponent(lot.lotId)}/printed-label`, payload: { operationId: "foreign-review",
      review: { date: "2030-01-01", labelType: "use_by", expected: null } } },
    {
      url: `/lots/${encodeURIComponent(lot.lotId)}/printed-expiry`,
      payload: { operationId: "isolated-expiry-operation-0001", date: "2026-12-01", source: "package_print" },
    },
    {
      url: `/lots/${encodeURIComponent(lot.lotId)}/freshness-assessment`,
      payload: { operationId: "isolated-freshness-operation-0001", assessment: "fresh" },
    },
  ]) {
    const response = await app.inject({ method: "POST", url: request.url, headers: otherHeaders, payload: request.payload });
    assert.equal(response.statusCode, 404, response.body);
  }

  const otherPantry = await app.inject({ method: "GET", url: "/pantry", headers: otherHeaders });
  assert.equal(otherPantry.statusCode, 200, otherPantry.body);
  assert.deepEqual(otherPantry.json<{ pantry: PantryItem[] }>().pantry, []);
});

test("printed expiry is preserved while effective expiry derives from independent opened shelf-life evidence", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const lot = await createConfirmedLot(app, "lot-freshness-expiry-1");
  assert.equal((await pantryLot(app, lot.lotId)).effectiveExpiry, undefined);
  await setOpenedShelfLife(db, lot.productId, 5);

  const printed = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/printed-expiry`,
    payload: {
      operationId: "printed-expiry-operation-0001",
      date: "2026-11-20",
      source: "package_print",
      eventAt: "2026-11-01T09:00:00.000Z",
    },
  });
  assert.equal(printed.statusCode, 200, printed.body);
  const replay = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/printed-expiry`,
    payload: {
      operationId: "printed-expiry-operation-0001",
      date: "2026-11-20",
      source: "package_print",
      eventAt: "2026-11-01T09:00:00.000Z",
    },
  });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json().result, printed.json().result);

  const replacement = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/printed-expiry`,
    payload: {
      operationId: "printed-expiry-operation-0002",
      date: "2026-11-25",
      source: "manual_correction",
    },
  });
  assert.equal(replacement.statusCode, 409, replacement.body);

  const opened = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/open`,
    payload: { operationId: "expiry-open-operation-0001", eventAt: "2026-11-10T12:00:00.000Z" },
  });
  assert.equal(opened.statusCode, 200, opened.body);

  const afterOpen = await pantryLot(app, lot.lotId);
  assert.deepEqual(afterOpen.printedExpiry, {
    date: "2026-11-20",
    source: "package_print",
    observedAt: "2026-11-01T09:00:00.000Z",
  });
  assert.deepEqual(afterOpen.openedShelfLife, {
    days: 5,
    provider: "test-fixture",
    fetchedAt: "2026-10-01T00:00:00.000Z",
  });
  assert.deepEqual(afterOpen.effectiveExpiry, { date: "2026-11-15", basis: ["opened_shelf_life"] });

  const evidence = await db.query<{ count: number | string; date: string } & Record<string, unknown>>(
    `SELECT count(*)::int AS count, max(value_json->>'date') AS date
       FROM stock_lot_evidence
      WHERE lot_id=$1 AND kind='printed_expiry'`,
    [lot.lotId],
  );
  assert.equal(Number(evidence.rows[0]?.count), 1);
  assert.equal(evidence.rows[0]?.date, "2026-11-20");
});

test("effective expiry chooses the earlier candidate and preserves both bases on a tie", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const lots = await createConfirmedLots(app, "lot-freshness-candidates-1");
  assert.ok(lots.length >= 3, "The receipt fixture should create at least three lots for expiry scenarios");
  const [printedFirst, openedFirst, tied] = lots;
  assert.ok(printedFirst && openedFirst && tied);
  for (const lot of [printedFirst, openedFirst, tied]) await setOpenedShelfLife(db, lot.productId, 5);

  const scenarios = [
    { lot: printedFirst, printed: "2026-11-12", opened: "2026-11-10T08:00:00.000Z", expected: { date: "2026-11-12", basis: ["printed_expiry"] } },
    { lot: openedFirst, printed: "2026-11-20", opened: "2026-11-10T08:00:00.000Z", expected: { date: "2026-11-15", basis: ["opened_shelf_life"] } },
    { lot: tied, printed: "2026-11-15", opened: "2026-11-10T08:00:00.000Z", expected: { date: "2026-11-15", basis: ["printed_expiry", "opened_shelf_life"] } },
  ] as const;

  for (const [index, scenario] of scenarios.entries()) {
    const printed = await app.inject({
      method: "POST",
      url: `/lots/${encodeURIComponent(scenario.lot.lotId)}/printed-expiry`,
      payload: {
        operationId: `candidate-printed-operation-000${index + 1}`,
        date: scenario.printed,
        source: "package_print",
      },
    });
    assert.equal(printed.statusCode, 200, printed.body);
    const opened = await app.inject({
      method: "POST",
      url: `/lots/${encodeURIComponent(scenario.lot.lotId)}/open`,
      payload: { operationId: `candidate-open-operation-000${index + 1}`, eventAt: scenario.opened },
    });
    assert.equal(opened.statusCode, 200, opened.body);
    assert.deepEqual((await pantryLot(app, scenario.lot.lotId)).effectiveExpiry, scenario.expected);
  }
});

test("freshness reassessment appends history and never rewrites printed expiry", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());

  const lot = await createConfirmedLot(app, "lot-freshness-assessment-1");
  const printed = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/printed-expiry`,
    payload: { operationId: "assessment-printed-operation-0001", date: "2026-12-10", source: "package_print" },
  });
  assert.equal(printed.statusCode, 200, printed.body);

  const first = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/freshness-assessment`,
    payload: {
      operationId: "freshness-assessment-operation-0001",
      assessment: "fresh",
      eventAt: "2026-11-05T12:00:00.000Z",
    },
  });
  assert.equal(first.statusCode, 200, first.body);
  const stalePantry = await pantryLot(app, lot.lotId);
  const changedRemaining = stalePantry.remaining / 2;
  const changed = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/correct`,
    payload: {
      operationId: "freshness-assessment-external-correction-0001",
      expectedRemaining: stalePantry.remaining,
      correctedRemaining: changedRemaining,
      unit: stalePantry.unit,
    },
  });
  assert.equal(changed.statusCode, 200, changed.body);

  const secondPayload = {
    operationId: "freshness-assessment-operation-0002",
    assessment: "use_soon" as const,
    note: "Smell is still normal, texture is softer",
    eventAt: "2026-11-07T12:00:00.000Z",
  };
  const second = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/freshness-assessment`,
    payload: secondPayload,
  });
  assert.equal(second.statusCode, 200, second.body);
  const secondBody = second.json<{ result: unknown; pantry: PantryItem[] }>();
  assert.equal(secondBody.pantry.find((candidate) => candidate.lotId === lot.lotId)?.remaining, changedRemaining);
  const replay = await app.inject({
    method: "POST",
    url: `/lots/${encodeURIComponent(lot.lotId)}/freshness-assessment`,
    payload: secondPayload,
  });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json().result, secondBody.result);

  const current = await pantryLot(app, lot.lotId);
  assert.equal(current.remaining, changedRemaining);
  assert.equal(current.printedExpiry?.date, "2026-12-10");
  assert.deepEqual(current.freshnessAssessment, {
    assessment: "use_soon",
    note: secondPayload.note,
    assessedAt: secondPayload.eventAt,
  });

  const events = await db.query<{
    occurred_at: string | Date;
    created_by_member_id: string | null;
    assessment: string | null;
    note: string | null;
  } & Record<string, unknown>>(
    `SELECT occurred_at, created_by_member_id,
            metadata->>'assessment' AS assessment,
            metadata->>'note' AS note
       FROM stock_lot_events
      WHERE lot_id=$1 AND kind='freshness_assessment'
      ORDER BY occurred_at, id`,
    [lot.lotId],
  );
  assert.equal(events.rows.length, 2);
  assert.equal(events.rows[1]?.assessment, secondPayload.assessment);
  assert.equal(events.rows[1]?.note, secondPayload.note);
  assert.equal(events.rows[1]?.created_by_member_id, "member:legacy");
  assert.equal(new Date(events.rows[1]!.occurred_at).toISOString(), secondPayload.eventAt);
  const evidence = await db.query<{ date: string } & Record<string, unknown>>(
    "SELECT value_json->>'date' AS date FROM stock_lot_evidence WHERE lot_id=$1 AND kind='printed_expiry'",
    [lot.lotId],
  );
  assert.equal(evidence.rows[0]?.date, "2026-12-10");
});

test("review appends label evidence, checks the prior version and replays before revalidation", async context => {
  const { app, db } = await createHarness();
  context.after(() => app.close());
  const lot = await createConfirmedLot(app, "lot-label-review-001");
  const base = `/lots/${encodeURIComponent(lot.lotId)}`;
  const date = "2030-01-02";
  const original = await app.inject({ method: "POST", url: base + "/printed-expiry",
    payload: { operationId: "original-date", date, source: "manual_entry" } });
  assert.equal(original.statusCode, 200, original.body);
  const review = (operationId: string, labelType: string, revision: number | null, eventAt = "2026-01-01T10:00:00Z") =>
    app.inject({ method: "POST", url: base + "/printed-label", payload: {
      operationId, eventAt, review: { date, labelType, expected: revision === null ? null : { revision, date } },
    } });
  assert.equal((await review("invalid-label", "manual_entry", 0)).statusCode, 400);
  assert.equal((await review("stale-create", "use_by", null)).statusCode, 409);
  const first = await review("review-first", "best_before", 0);
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json().result.revision, 1);
  assert.equal((await review("other-member", "use_by", 0)).statusCode, 409);
  const second = await review("review-second", "use_by", 1, "2025-01-01T10:00:00Z");
  assert.equal(second.statusCode, 200, second.body);
  const current = second.json().pantry.find((item: PantryItem) => item.lotId === lot.lotId);
  assert.equal(current.printedExpiry.labelType, "use_by");
  assert.equal(current.printedExpiry.revision, 2);
  assert.deepEqual((await review("review-first", "best_before", 0)).json().result, first.json().result);
  assert.equal((await review("review-first", "use_by", 0)).statusCode, 409);
  const history = await db.query("SELECT source_kind FROM stock_lot_evidence WHERE lot_id=$1", [lot.lotId]);
  assert.equal(history.rows.length, 3);
  assert.ok(history.rows.some(row => row.source_kind === "manual_entry"));
});
