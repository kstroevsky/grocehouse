import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import type { ReceiptDraft } from "@groceries/domain";
import { createTestServer } from "../../testing/testServer.js";

type ReviewedDraft = ReceiptDraft & { status: string };
const postgresDatabaseUrl = process.env.GROCERIES_SAFE_WRITES_POSTGRES_URL;

function createSafeWritesTestServer() {
  return createTestServer({
    databaseUrl: postgresDatabaseUrl ?? "pglite:",
    resetDatabase: postgresDatabaseUrl !== undefined,
  });
}

async function createDraft(app: FastifyInstance): Promise<ReviewedDraft> {
  const intakeId = randomUUID().replaceAll("-", "");
  const response = await app.inject({
    method: "POST",
    url: "/receipt-drafts/from-fixture",
    payload: { intakeId, fixtureId: "edeka", originalName: "receipt-fixture.png" },
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<{ draft: ReviewedDraft }>().draft;
}

function confirmationPayload(draft: ReviewedDraft, operationId = `confirm-${draft.id}`) {
  return {
    operationId,
    reviewRevision: draft.reviewRevision ?? 0,
    productMatchRevision: draft.productMatchRevision ?? 0,
  };
}

async function patchLineAmount(app: FastifyInstance, draftId: string, lineId: string, paidMinor: number) {
  return app.inject({
    method: "PATCH",
    url: `/receipt-drafts/${encodeURIComponent(draftId)}/lines/${encodeURIComponent(lineId)}`,
    payload: { paidMinor },
  });
}

test("draft reads expose the revision used by confirmation", async (context) => {
  const { app } = await createSafeWritesTestServer();
  context.after(() => app.close());
  const draft = await createDraft(app);
  assert.equal(draft.reviewRevision, 0);
  assert.equal(draft.productMatchRevision, 0);
});

test("confirmation rejects malformed requests without durable write side effects", async (context) => {
  const { app, db } = await createSafeWritesTestServer();
  context.after(() => app.close());
  const draft = await createDraft(app);
  const tables = ["operation_intents", "purchases", "purchase_lines", "stock_lots", "stock_movements", "price_observations"];
  const before = new Map<string, number>();

  for (const table of tables) {
    const count = await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`);
    before.set(table, count.rows[0]?.count ?? 0);
  }

  const response = await app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`,
    payload: {},
  });
  assert.equal(response.statusCode, 400, response.body);

  for (const table of tables) {
    const count = await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`);
    assert.equal(count.rows[0]?.count, before.get(table), `${table} changed after malformed confirmation`);
  }
});

test("confirmation rejects a receipt whose money changed after review", async (context) => {
  const { app, db } = await createSafeWritesTestServer();
  context.after(() => app.close());
  const draft = await createDraft(app);
  const sprite = draft.lines.find((line) => line.rawText === "SPRITE ZERO 1,25L")!;
  const mangos = draft.lines.find((line) => line.rawText === "MANGOS")!;

  assert.equal((await patchLineAmount(app, draft.id, sprite.id, 112)).statusCode, 200);
  assert.equal((await patchLineAmount(app, draft.id, mangos.id, 399)).statusCode, 200);

  const response = await app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`,
    payload: confirmationPayload(draft),
  });
  assert.equal(response.statusCode, 409, response.body);
  const purchases = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM purchases");
  assert.equal(purchases.rows[0]?.count, 0);
});

test("confirmation rejects a product identity changed after review", async (context) => {
  const { app, db } = await createSafeWritesTestServer();
  context.after(() => app.close());
  const draft = await createDraft(app);
  const sprite = draft.lines.find((line) => line.rawText === "SPRITE ZERO 1,25L")!;

  const edit = await app.inject({
    method: "PATCH",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/lines/${encodeURIComponent(sprite.id)}/product`,
    payload: { action: "create" },
  });
  assert.equal(edit.statusCode, 200, edit.body);

  const response = await app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`,
    payload: confirmationPayload(draft),
  });
  assert.equal(response.statusCode, 409, response.body);
  const purchases = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM purchases");
  assert.equal(purchases.rows[0]?.count, 0);
});

test("an unchanged confirmation retry returns the stored outcome and changed payload reuse conflicts", async (context) => {
  const { app, db } = await createSafeWritesTestServer();
  context.after(() => app.close());
  const draft = await createDraft(app);
  const payload = confirmationPayload(draft);
  const url = `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`;

  const first = await app.inject({ method: "POST", url, payload });
  assert.equal(first.statusCode, 200, first.body);
  const firstResult = first.json<{ confirmation: unknown }>().confirmation;

  const retry = await app.inject({ method: "POST", url, payload });
  assert.equal(retry.statusCode, 200, retry.body);
  assert.deepEqual(retry.json<{ confirmation: unknown }>().confirmation, firstResult);

  const changedPayload = { ...payload, reviewRevision: payload.reviewRevision + 1 };
  const changed = await app.inject({ method: "POST", url, payload: changedPayload });
  assert.equal(changed.statusCode, 409, changed.body);

  for (const table of ["purchases", "purchase_lines", "stock_lots", "stock_movements", "price_observations"]) {
    const count = await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`);
    assert.ok(count.rows[0]!.count > 0, `${table} should contain the original confirmation`);
  }
  const purchases = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM purchases");
  assert.equal(purchases.rows[0]?.count, 1);
});

test("concurrent edit and confirmation have one serialized winner", async (context) => {
  const { app, db } = await createSafeWritesTestServer();
  context.after(() => app.close());
  const draft = await createDraft(app);
  const sprite = draft.lines.find((line) => line.rawText === "SPRITE ZERO 1,25L")!;
  const url = `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`;

  const editPromise = patchLineAmount(app, draft.id, sprite.id, 112);
  const confirmPromise = app.inject({ method: "POST", url, payload: confirmationPayload(draft) });
  const [edit, confirmation] = await Promise.all([editPromise, confirmPromise]);

  assert.ok([200, 409].includes(edit.statusCode), edit.body);
  assert.ok([200, 409].includes(confirmation.statusCode), confirmation.body);
  assert.notEqual(edit.statusCode === 200, confirmation.statusCode === 200);

  const purchases = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM purchases");
  if (confirmation.statusCode === 200) {
    assert.equal(purchases.rows[0]?.count, 1);
    assert.equal(edit.statusCode, 409);
  } else {
    assert.equal(purchases.rows[0]?.count, 0);
    assert.equal(edit.statusCode, 200);
  }
});

test("parallel retries with the same operation ID commit one purchase", async (context) => {
  const { app, db } = await createSafeWritesTestServer();
  context.after(() => app.close());
  const draft = await createDraft(app);
  const url = `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`;
  const payload = confirmationPayload(draft);

  const [first, second] = await Promise.all([
    app.inject({ method: "POST", url, payload }),
    app.inject({ method: "POST", url, payload }),
  ]);

  assert.equal(first.statusCode, 200, first.body);
  assert.equal(second.statusCode, 200, second.body);
  assert.deepEqual(first.json<{ confirmation: unknown }>().confirmation, second.json<{ confirmation: unknown }>().confirmation);
  const purchases = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM purchases");
  assert.equal(purchases.rows[0]?.count, 1);
});

test("legacy clients can replay an already committed confirmation", async (context) => {
  const { app, db } = await createSafeWritesTestServer();
  context.after(() => app.close());
  const draft = await createDraft(app);
  const operationId = `legacy-${randomUUID()}`;
  const result = { purchaseId: "legacy-purchase", receiptDraftId: draft.id, lotCount: 0, movementCount: 0, priceCount: 0 };
  const legacyHash = createHash("sha256")
    .update(JSON.stringify({ kind: "confirm-purchase", draftId: draft.id }))
    .digest("hex");

  await db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO operation_intents(id, kind, payload_hash, state, result_json, original_event_at)
       VALUES($1, 'confirm_purchase', $2, 'committed', $3::jsonb, now())`,
      [operationId, legacyHash, JSON.stringify(result)],
    );
    await tx.query(
      `INSERT INTO purchases(id, operation_id, receipt_draft_id, store_name, purchased_at, currency, printed_total_minor)
       VALUES($1, $2, $3, 'E-CENTER PLÄRRER', now(), 'EUR', 2015)`,
      [result.purchaseId, operationId, draft.id],
    );
    await tx.query("UPDATE receipt_drafts SET status='confirmed' WHERE id=$1", [draft.id]);
  });

  const response = await app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`,
    payload: { operationId },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json<{ confirmation: unknown }>().confirmation, result);
});
