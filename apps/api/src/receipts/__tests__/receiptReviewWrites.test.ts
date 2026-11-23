import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import type { ReceiptDraft } from "@groceries/domain";
import { createTestServer } from "../../testing/testServer.js";

type ReviewedDraft = ReceiptDraft & {
  status: string;
  reviewRevision: number;
  productMatchRevision: number;
};

async function createDraft(app: FastifyInstance, intakeId = randomUUID().replaceAll("-", "")): Promise<ReviewedDraft> {
  const response = await app.inject({
    method: "POST",
    url: "/receipt-drafts/from-fixture",
    payload: { intakeId, fixtureId: "edeka", originalName: `${intakeId}.png` },
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<{ draft: ReviewedDraft }>().draft;
}

test("guarded amount edits replay one committed result and reject stale writes", async (context) => {
  const { app, db } = await createTestServer({ databaseUrl: "pglite:" });
  context.after(() => app.close());
  const draft = await createDraft(app);
  const line = draft.lines.find((candidate) => candidate.rawText === "SPRITE ZERO 1,25L")!;
  const url = `/receipt-drafts/${encodeURIComponent(draft.id)}/lines/${encodeURIComponent(line.id)}`;
  const payload = {
    operationId: "receipt-amount-replay-0001",
    reviewRevision: draft.reviewRevision,
    paidMinor: line.paidAmount.minor + 17,
    eventAt: "2026-11-21T12:00:00.000Z",
  };

  const first = await app.inject({ method: "PATCH", url, payload });
  const retry = await app.inject({ method: "PATCH", url, payload });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(retry.statusCode, 200, retry.body);
  assert.deepEqual(retry.json(), first.json());

  const reused = await app.inject({ method: "PATCH", url, payload: { ...payload, paidMinor: payload.paidMinor + 1 } });
  assert.equal(reused.statusCode, 409, reused.body);

  const stale = await app.inject({
    method: "PATCH",
    url,
    payload: { ...payload, operationId: "receipt-amount-stale-0002" },
  });
  assert.equal(stale.statusCode, 409, stale.body);
  assert.match(stale.body, /changed after this amount edit/i);

  const intents = await db.query<{ client_operation_id: string } & Record<string, unknown>>(
    `SELECT client_operation_id FROM operation_intents
      WHERE client_operation_id IN ('receipt-amount-replay-0001','receipt-amount-stale-0002')
      ORDER BY client_operation_id`,
  );
  assert.deepEqual(intents.rows.map((row) => row.client_operation_id), ["receipt-amount-replay-0001"]);
});

test("guarded product decisions preserve both receipt revisions across replay", async (context) => {
  const { app, db } = await createTestServer({ databaseUrl: "pglite:" });
  context.after(() => app.close());
  const draft = await createDraft(app);
  const line = draft.lines.find((candidate) => candidate.rawText === "SPRITE ZERO 1,25L")!;
  const url = `/receipt-drafts/${encodeURIComponent(draft.id)}/lines/${encodeURIComponent(line.id)}/product`;
  const payload = {
    operationId: "receipt-product-replay-0001",
    reviewRevision: draft.reviewRevision,
    productMatchRevision: draft.productMatchRevision,
    action: "create" as const,
    eventAt: "2026-11-21T12:05:00.000Z",
  };

  const first = await app.inject({ method: "PATCH", url, payload });
  const retry = await app.inject({ method: "PATCH", url, payload });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(retry.statusCode, 200, retry.body);
  assert.deepEqual(retry.json(), first.json());

  const updated = first.json<{ draft: ReviewedDraft }>().draft;
  assert.equal(updated.reviewRevision, draft.reviewRevision + 1);
  assert.equal(updated.productMatchRevision, draft.productMatchRevision + 1);

  const reused = await app.inject({
    method: "PATCH",
    url,
    payload: { ...payload, action: "create_generic" },
  });
  assert.equal(reused.statusCode, 409, reused.body);

  const stale = await app.inject({
    method: "PATCH",
    url,
    payload: { ...payload, operationId: "receipt-product-stale-0002" },
  });
  assert.equal(stale.statusCode, 409, stale.body);
  assert.match(stale.body, /changed after this product decision/i);

  const staleIntent = await db.query<{ count: number } & Record<string, unknown>>(
    "SELECT count(*)::int AS count FROM operation_intents WHERE client_operation_id='receipt-product-stale-0002'",
  );
  assert.equal(staleIntent.rows[0]?.count, 0);
});

test("guarded duplicate decisions replay safely and serialize against later review changes", async (context) => {
  const { app, db } = await createTestServer({ databaseUrl: "pglite:" });
  context.after(() => app.close());
  await createDraft(app, "duplicate-review-source-0001");
  const repeated = await createDraft(app, "duplicate-review-copy-0002");
  assert.equal(repeated.duplicateReview?.state, "needs_review");

  const url = `/receipt-drafts/${encodeURIComponent(repeated.id)}/duplicate-review`;
  const payload = {
    operationId: "receipt-duplicate-replay-0001",
    reviewRevision: repeated.reviewRevision,
    action: "distinct_purchase" as const,
    eventAt: "2026-11-21T12:10:00.000Z",
  };
  const first = await app.inject({ method: "PATCH", url, payload });
  const retry = await app.inject({ method: "PATCH", url, payload });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(retry.statusCode, 200, retry.body);
  assert.deepEqual(retry.json(), first.json());

  const reused = await app.inject({
    method: "PATCH",
    url,
    payload: { ...payload, action: "same_purchase" },
  });
  assert.equal(reused.statusCode, 409, reused.body);

  const stale = await app.inject({
    method: "PATCH",
    url,
    payload: { ...payload, operationId: "receipt-duplicate-stale-0002" },
  });
  assert.equal(stale.statusCode, 409, stale.body);
  assert.match(stale.body, /changed after this duplicate decision/i);

  const staleIntent = await db.query<{ count: number } & Record<string, unknown>>(
    "SELECT count(*)::int AS count FROM operation_intents WHERE client_operation_id='receipt-duplicate-stale-0002'",
  );
  assert.equal(staleIntent.rows[0]?.count, 0);
});

test("semantic review failures roll back the guarded operation intent", async (context) => {
  const { app, db } = await createTestServer({ databaseUrl: "pglite:" });
  context.after(() => app.close());
  const draft = await createDraft(app, "duplicate-review-none-0001");
  const operationId = "receipt-duplicate-invalid-0001";

  const response = await app.inject({
    method: "PATCH",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/duplicate-review`,
    payload: {
      operationId,
      reviewRevision: draft.reviewRevision,
      action: "distinct_purchase",
      eventAt: "2026-11-21T12:15:00.000Z",
    },
  });
  assert.equal(response.statusCode, 409, response.body);
  assert.match(response.body, /no duplicate candidate/i);

  const intents = await db.query<{ count: number } & Record<string, unknown>>(
    "SELECT count(*)::int AS count FROM operation_intents WHERE client_operation_id=$1",
    [operationId],
  );
  assert.equal(intents.rows[0]?.count, 0);
});
