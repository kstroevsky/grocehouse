import assert from "node:assert/strict";
import Fastify from "fastify";
import test from "node:test";
import { registerTestP1Routes } from "../../testing/testRoutes.js";
import { createTestDatabase } from "../../db/testDatabase.js";

async function createHarness() {
  const db = await createTestDatabase();
  const app = Fastify();
  registerTestP1Routes(app, db);
  await app.ready();
  return { app, db };
}

async function createFixture(app: Fastify.FastifyInstance, intakeId: string) {
  const response = await app.inject({
    method: "POST",
    url: "/receipt-drafts/from-fixture",
    payload: { intakeId, fixtureId: "edeka", originalName: `${intakeId}.jpg` },
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<{
    draft: {
      id: string;
      reviewRevision: number;
      productMatchRevision: number;
      duplicateReview?: {
        state: string;
        matchedDraftId?: string;
        reason?: string;
      };
    };
  }>().draft;
}

function confirmationPayload(
  draft: { reviewRevision: number; productMatchRevision: number },
  operationId: string,
) {
  return {
    operationId,
    eventAt: "2026-11-16T10:00:00.000Z",
    reviewRevision: draft.reviewRevision,
    productMatchRevision: draft.productMatchRevision,
  };
}

test("repeat receipt import is reviewable separately from confirmation idempotency", async () => {
  const { app, db } = await createHarness();
  try {
    const first = await createFixture(app, "identity-edeka-first");
    assert.equal(first.duplicateReview?.state, "clear");

    const repeated = await createFixture(app, "identity-edeka-repeat");
    assert.equal(repeated.duplicateReview?.state, "needs_review");
    assert.equal(repeated.duplicateReview?.matchedDraftId, first.id);
    assert.equal(repeated.duplicateReview?.reason, "content_fingerprint");

    const blocked = await app.inject({
      method: "POST",
      url: `/receipt-drafts/${encodeURIComponent(repeated.id)}/confirm`,
      payload: confirmationPayload(repeated, "identity-repeat-confirm"),
    });
    assert.equal(blocked.statusCode, 409, blocked.body);
    assert.match(blocked.body, /duplicate review/i);

    const distinct = await app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${encodeURIComponent(repeated.id)}/duplicate-review`,
      payload: { action: "distinct_purchase" },
    });
    assert.equal(distinct.statusCode, 200, distinct.body);
    const distinctDraft = distinct.json<{
      draft: {
        reviewRevision: number;
        productMatchRevision: number;
        duplicateReview: { state: string };
      };
    }>().draft;
    assert.equal(distinctDraft.duplicateReview.state, "distinct_purchase");

    const confirmed = await app.inject({
      method: "POST",
      url: `/receipt-drafts/${encodeURIComponent(repeated.id)}/confirm`,
      payload: confirmationPayload(distinctDraft, "identity-repeat-confirm"),
    });
    assert.equal(confirmed.statusCode, 200, confirmed.body);

    const identityRows = await db.query<{ count: number } & Record<string, unknown>>(
      "SELECT count(*)::int AS count FROM receipt_import_identities",
    );
    assert.equal(identityRows.rows[0]?.count, 2);
  } finally {
    await app.close();
    await db.close();
  }
});

test("same-purchase resolution blocks a second authoritative purchase", async () => {
  const { app, db } = await createHarness();
  try {
    const first = await createFixture(app, "identity-same-first");
    const repeated = await createFixture(app, "identity-same-repeat");
    assert.equal(repeated.duplicateReview?.matchedDraftId, first.id);

    const reviewed = await app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${encodeURIComponent(repeated.id)}/duplicate-review`,
      payload: { action: "same_purchase" },
    });
    assert.equal(reviewed.statusCode, 200, reviewed.body);
    const reviewedDraft = reviewed.json<{
      draft: {
        reviewRevision: number;
        productMatchRevision: number;
        duplicateReview: { state: string };
      };
    }>().draft;
    assert.equal(reviewedDraft.duplicateReview.state, "same_purchase");

    const blocked = await app.inject({
      method: "POST",
      url: `/receipt-drafts/${encodeURIComponent(repeated.id)}/confirm`,
      payload: confirmationPayload(reviewedDraft, "identity-same-confirm"),
    });
    assert.equal(blocked.statusCode, 409, blocked.body);
    assert.match(blocked.body, /same purchase/i);

    const purchases = await db.query<{ count: number } & Record<string, unknown>>(
      "SELECT count(*)::int AS count FROM purchases",
    );
    assert.equal(purchases.rows[0]?.count, 0);
  } finally {
    await app.close();
    await db.close();
  }
});
