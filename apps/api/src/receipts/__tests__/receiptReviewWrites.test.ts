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

test("malformed review writes return 400 without changing receipt state", async (context) => {
  const { app, db } = await createTestServer({ databaseUrl: "pglite:" });
  context.after(() => app.close());
  const draft = await createDraft(app, "malformed-review-writes-0001");
  const line = draft.lines.find((candidate) => candidate.rawText === "SPRITE ZERO 1,25L")!;

  const duplicate = await app.inject({
    method: "PATCH",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/duplicate-review`,
    payload: {
      action: "invalid_action",
      operationId: "malformed-duplicate-review-0001",
      reviewRevision: draft.reviewRevision,
    },
  });
  assert.equal(duplicate.statusCode, 400, duplicate.body);

  const lineEdit = await app.inject({
    method: "PATCH",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/lines/${encodeURIComponent(line.id)}`,
    payload: {
      paidMinor: "129",
      operationId: "malformed-line-edit-0001",
      reviewRevision: draft.reviewRevision,
    },
  });
  assert.equal(lineEdit.statusCode, 400, lineEdit.body);

  const productDecision = await app.inject({
    method: "PATCH",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/lines/${encodeURIComponent(line.id)}/product`,
    payload: {
      action: "create",
      operationId: "malformed-product-write-0001",
      reviewRevision: draft.reviewRevision,
    },
  });
  assert.equal(productDecision.statusCode, 400, productDecision.body);

  const persistedDraft = await db.query<{
    review_revision: number | string;
    product_match_revision: number | string;
  } & Record<string, unknown>>(
    "SELECT review_revision, product_match_revision FROM receipt_drafts WHERE id=$1",
    [draft.id],
  );
  const persistedLine = await db.query<{
    paid_minor: number | string;
    product_id: string | null;
    product_resolution: string | null;
  } & Record<string, unknown>>(
    "SELECT paid_minor, product_id, product_resolution FROM receipt_line_candidates WHERE id=$1",
    [line.id],
  );
  const matchingMetrics = await db.query<{
    correction_count: number | string;
    wrong_preselection_count: number | string;
  } & Record<string, unknown>>(
    `SELECT correction_count, wrong_preselection_count
       FROM matching_session_metrics
      WHERE receipt_draft_id=$1`,
    [draft.id],
  );
  const intents = await db.query<{ count: number } & Record<string, unknown>>(
    `SELECT count(*)::int AS count
       FROM operation_intents
      WHERE client_operation_id IN (
        'malformed-duplicate-review-0001',
        'malformed-line-edit-0001',
        'malformed-product-write-0001'
      )`,
  );

  assert.equal(Number(persistedDraft.rows[0]?.review_revision), draft.reviewRevision);
  assert.equal(Number(persistedDraft.rows[0]?.product_match_revision), draft.productMatchRevision);
  assert.equal(Number(persistedLine.rows[0]?.paid_minor), line.paidAmount.minor);
  assert.equal(persistedLine.rows[0]?.product_id, line.productId ?? null);
  assert.equal(persistedLine.rows[0]?.product_resolution, line.productResolution ?? null);
  assert.equal(Number(matchingMetrics.rows[0]?.correction_count), 0);
  assert.equal(Number(matchingMetrics.rows[0]?.wrong_preselection_count), 0);
  assert.equal(intents.rows[0]?.count, 0);
});

test("receipt retry actions persist one idempotent user action and validate recovery-photo identity", async (context) => {
  const { app, db } = await createTestServer({ databaseUrl: "pglite:" });
  context.after(() => app.close());
  const draft = await createDraft(app, "receipt-retry-actions-0001");
  await db.query(
    `INSERT INTO receipt_recovery_photos
      (id, household_id, receipt_draft_id, client_photo_id, media_storage_key, original_name,
       content_type, size_bytes, sha256, created_by_member_id)
     VALUES($1,'household:legacy',$2,$3,$4,'retry.jpg','image/jpeg',1,'sha:retry','member:legacy')`,
    ["receipt-retry-photo-row-1", draft.id, "photo-retry-1", "media:receipt-retry-photo-1"],
  );

  const queuedPayload = {
    action: "queued_changes",
    operationId: "receipt-retry-queued-0001",
    eventAt: "2026-12-02T09:00:00.000Z",
  };
  const first = await app.inject({ method: "POST", url: "/receipt-effort/retry-actions", payload: queuedPayload });
  const replay = await app.inject({ method: "POST", url: "/receipt-effort/retry-actions", payload: queuedPayload });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json(), first.json());

  const reused = await app.inject({
    method: "POST",
    url: "/receipt-effort/retry-actions",
    payload: {
      action: "recovery_photo_detection",
      draftId: draft.id,
      photoId: "photo-retry-1",
      operationId: queuedPayload.operationId,
      eventAt: queuedPayload.eventAt,
    },
  });
  assert.equal(reused.statusCode, 409, reused.body);

  const detection = await app.inject({
    method: "POST",
    url: "/receipt-effort/retry-actions",
    payload: {
      action: "recovery_photo_detection",
      draftId: draft.id,
      photoId: "photo-retry-1",
      operationId: "receipt-retry-detection-0001",
      eventAt: "2026-12-02T09:01:00.000Z",
    },
  });
  assert.equal(detection.statusCode, 200, detection.body);

  const missingPhoto = await app.inject({
    method: "POST",
    url: "/receipt-effort/retry-actions",
    payload: {
      action: "recovery_photo_detection",
      draftId: draft.id,
      photoId: "missing-photo",
      operationId: "receipt-retry-missing-photo-0001",
    },
  });
  assert.equal(missingPhoto.statusCode, 404, missingPhoto.body);

  const metrics = await app.inject({ method: "GET", url: "/matching-metrics" });
  assert.equal(metrics.statusCode, 200, metrics.body);
  const parsedMetrics = metrics.json<{
    retryActions: number;
    queuedReceiptRetryActions: number;
    recoveryPhotoDetectionRetryActions: number;
  }>();
  assert.equal(parsedMetrics.retryActions, 2);
  assert.equal(parsedMetrics.queuedReceiptRetryActions, 1);
  assert.equal(parsedMetrics.recoveryPhotoDetectionRetryActions, 1);

  const intents = await db.query<{ count: number } & Record<string, unknown>>(
    "SELECT count(*)::int AS count FROM operation_intents WHERE kind='receipt_retry_action' AND household_id='household:legacy'",
  );
  assert.equal(intents.rows[0]?.count, 2);
});

test("receipt review control presses persist idempotently and stay separate from tracked interventions", async (context) => {
  const { app, db } = await createTestServer({ databaseUrl: "pglite:" });
  context.after(() => app.close());
  const draft = await createDraft(app, "receipt-review-control-press-0001");
  const payload = {
    draftId: draft.id,
    action: "save_printed_total",
    operationId: "receipt-review-control-0001",
    eventAt: "2026-12-02T09:10:00.000Z",
  };

  const first = await app.inject({ method: "POST", url: "/receipt-effort/review-control-presses", payload });
  const replay = await app.inject({ method: "POST", url: "/receipt-effort/review-control-presses", payload });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json(), first.json());

  const reused = await app.inject({
    method: "POST",
    url: "/receipt-effort/review-control-presses",
    payload: { ...payload, action: "confirm_purchase" },
  });
  assert.equal(reused.statusCode, 409, reused.body);

  const missingDraft = await app.inject({
    method: "POST",
    url: "/receipt-effort/review-control-presses",
    payload: {
      ...payload,
      draftId: "missing-draft",
      operationId: "receipt-review-control-missing-0001",
    },
  });
  assert.equal(missingDraft.statusCode, 404, missingDraft.body);

  const invalidAction = await app.inject({
    method: "POST",
    url: "/receipt-effort/review-control-presses",
    payload: {
      ...payload,
      action: "scanner_completion",
      operationId: "receipt-review-control-invalid-0001",
    },
  });
  assert.equal(invalidAction.statusCode, 400, invalidAction.body);

  const metrics = await app.inject({ method: "GET", url: "/matching-metrics" });
  assert.equal(metrics.statusCode, 200, metrics.body);
  const parsedMetrics = metrics.json<{
    reviewControlPresses: number;
    medianReviewControlPressesPerReceipt: number | null;
    trackedInterventions: number;
  }>();
  assert.equal(parsedMetrics.reviewControlPresses, 1);
  assert.equal(parsedMetrics.medianReviewControlPressesPerReceipt, 1);
  assert.equal(parsedMetrics.trackedInterventions, 0);

  const intents = await db.query<{ count: number } & Record<string, unknown>>(
    "SELECT count(*)::int AS count FROM operation_intents WHERE kind='receipt_review_control_press' AND household_id='household:legacy'",
  );
  assert.equal(intents.rows[0]?.count, 1);
});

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

test("guarded printed-total edits restore missing receipt evidence and replay one committed result", async (context) => {
  const { app, db } = await createTestServer({ databaseUrl: "pglite:" });
  context.after(() => app.close());
  const draft = await createDraft(app, "missing-total-review-0001");
  const printedTotalMinor = draft.printedTotal!.minor;
  await db.query("UPDATE receipt_drafts SET printed_total_minor=NULL WHERE id=$1", [draft.id]);

  const missing = await app.inject({ method: "GET", url: `/receipt-drafts/${encodeURIComponent(draft.id)}` });
  assert.equal(missing.statusCode, 200, missing.body);
  assert.equal(missing.json<{ draft: ReviewedDraft }>().draft.printedTotal, null);

  const url = `/receipt-drafts/${encodeURIComponent(draft.id)}/printed-total`;
  const payload = {
    operationId: "receipt-total-replay-0001",
    reviewRevision: draft.reviewRevision,
    printedTotalMinor,
    eventAt: "2026-11-26T15:20:00.000Z",
  };
  const first = await app.inject({ method: "PATCH", url, payload });
  const retry = await app.inject({ method: "PATCH", url, payload });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(retry.statusCode, 200, retry.body);
  assert.deepEqual(retry.json(), first.json());

  const updated = first.json<{ draft: ReviewedDraft }>().draft;
  assert.equal(updated.printedTotal?.minor, printedTotalMinor);
  assert.equal(updated.reviewRevision, draft.reviewRevision + 1);
  assert.equal(updated.integrityChecks?.find((check) => check.rule === "receipt_total")?.state, "pass");
  assert.equal(updated.integrityChecks?.find((check) => check.rule === "item_sum")?.state, "pass");

  const reused = await app.inject({
    method: "PATCH",
    url,
    payload: { ...payload, printedTotalMinor: printedTotalMinor + 1 },
  });
  assert.equal(reused.statusCode, 409, reused.body);

  const stale = await app.inject({
    method: "PATCH",
    url,
    payload: { ...payload, operationId: "receipt-total-stale-0002" },
  });
  assert.equal(stale.statusCode, 409, stale.body);
  assert.match(stale.body, /changed after this printed total edit/i);

  const persisted = await db.query<{ printed_total_minor: number | string; review_revision: number | string } & Record<string, unknown>>(
    "SELECT printed_total_minor, review_revision FROM receipt_drafts WHERE id=$1",
    [draft.id],
  );
  assert.equal(Number(persisted.rows[0]?.printed_total_minor), printedTotalMinor);
  assert.equal(Number(persisted.rows[0]?.review_revision), draft.reviewRevision + 1);
});

test("matching metrics count committed amount and printed-total edits once across replay", async (context) => {
  const { app } = await createTestServer({ databaseUrl: "pglite:" });
  context.after(() => app.close());
  const draft = await createDraft(app, "review-effort-metrics-0001");
  const line = draft.lines.find((candidate) => candidate.rawText === "SPRITE ZERO 1,25L")!;
  const amountPayload = {
    operationId: "review-effort-amount-0001",
    reviewRevision: draft.reviewRevision,
    paidMinor: line.paidAmount.minor + 1,
    textEntryCharacters: 4,
    eventAt: "2026-12-02T08:00:00.000Z",
  };
  const amountUrl = `/receipt-drafts/${encodeURIComponent(draft.id)}/lines/${encodeURIComponent(line.id)}`;
  const amount = await app.inject({ method: "PATCH", url: amountUrl, payload: amountPayload });
  const amountRetry = await app.inject({ method: "PATCH", url: amountUrl, payload: amountPayload });
  assert.equal(amount.statusCode, 200, amount.body);
  assert.deepEqual(amountRetry.json(), amount.json());
  const afterAmount = amount.json<{ draft: ReviewedDraft }>().draft;

  const totalPayload = {
    operationId: "review-effort-total-0001",
    reviewRevision: afterAmount.reviewRevision,
    printedTotalMinor: draft.printedTotal!.minor + 1,
    textEntryCharacters: 5,
    eventAt: "2026-12-02T08:01:00.000Z",
  };
  const totalUrl = `/receipt-drafts/${encodeURIComponent(draft.id)}/printed-total`;
  const total = await app.inject({ method: "PATCH", url: totalUrl, payload: totalPayload });
  const totalRetry = await app.inject({ method: "PATCH", url: totalUrl, payload: totalPayload });
  assert.equal(total.statusCode, 200, total.body);
  assert.deepEqual(totalRetry.json(), total.json());

  const metrics = await app.inject({ method: "GET", url: "/matching-metrics" });
  assert.equal(metrics.statusCode, 200, metrics.body);
  const body = metrics.json<{
    lineAmountEdits: number;
    printedTotalEdits: number;
    reviewTextEntryCharacters: number;
    retailerCohorts: {
      first: { lineAmountEdits: number; printedTotalEdits: number; reviewTextEntryCharacters: number };
      repeat: { lineAmountEdits: number; printedTotalEdits: number; reviewTextEntryCharacters: number };
    };
  }>();
  assert.equal(body.lineAmountEdits, 1);
  assert.equal(body.printedTotalEdits, 1);
  assert.equal(body.reviewTextEntryCharacters, 9);
  assert.equal(body.retailerCohorts.first.lineAmountEdits, 1);
  assert.equal(body.retailerCohorts.first.printedTotalEdits, 1);
  assert.equal(body.retailerCohorts.first.reviewTextEntryCharacters, 9);
  assert.equal(body.retailerCohorts.repeat.lineAmountEdits, 0);
  assert.equal(body.retailerCohorts.repeat.printedTotalEdits, 0);
  assert.equal(body.retailerCohorts.repeat.reviewTextEntryCharacters, 0);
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
