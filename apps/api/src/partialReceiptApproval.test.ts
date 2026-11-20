import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import type { ReceiptDraft } from "@groceries/domain";
import { createTestServer } from "./testServer.js";

type PartialDraft = ReceiptDraft & { status: string };
const postgresDatabaseUrl = process.env.GROCERIES_SAFE_WRITES_POSTGRES_URL;

function createHarness() {
  return createTestServer({
    databaseUrl: postgresDatabaseUrl ?? "pglite:",
    resetDatabase: postgresDatabaseUrl !== undefined,
  });
}

async function createDraft(app: FastifyInstance): Promise<PartialDraft> {
  const response = await app.inject({
    method: "POST",
    url: "/receipt-drafts/from-fixture",
    payload: {
      intakeId: randomUUID().replaceAll("-", ""),
      fixtureId: "edeka",
      originalName: "partial-receipt.png",
    },
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<{ draft: PartialDraft }>().draft;
}

async function readDraft(app: FastifyInstance, draftId: string): Promise<PartialDraft> {
  const response = await app.inject({ method: "GET", url: `/receipt-drafts/${encodeURIComponent(draftId)}` });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<{ draft: PartialDraft }>().draft;
}

function subsetPayload(draft: PartialDraft, operationId: string, lineIds: string[]) {
  return {
    operationId,
    reviewRevision: draft.reviewRevision ?? 0,
    productMatchRevision: draft.productMatchRevision ?? 0,
    lineIds,
  };
}

async function confirmSubset(app: FastifyInstance, draft: PartialDraft, operationId: string, lineIds: string[]) {
  return app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`,
    payload: subsetPayload(draft, operationId, lineIds),
  });
}

function stockLines(draft: PartialDraft) {
  return draft.lines.filter((line) => line.role === "stock");
}

test("partial approvals extend one purchase and only final approval completes the draft", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());
  let draft = await createDraft(app);
  const [firstLine, secondLine] = stockLines(draft);
  assert.ok(firstLine && secondLine);

  const first = await confirmSubset(app, draft, `partial-first-${randomUUID()}`, [firstLine.id]);
  assert.equal(first.statusCode, 200, first.body);
  const firstSummary = first.json<{
    confirmation: { purchaseId: string; confirmedLineIds: string[]; remainingLineCount: number; fullyConfirmed: boolean };
  }>().confirmation;
  assert.deepEqual(firstSummary.confirmedLineIds, [firstLine.id]);
  assert.equal(firstSummary.fullyConfirmed, false);
  assert.ok(firstSummary.remainingLineCount > 0);

  draft = await readDraft(app, draft.id);
  assert.notEqual(draft.status, "confirmed");
  assert.equal(draft.lines.find((line) => line.id === firstLine.id)?.confirmationState, "confirmed");
  assert.equal(draft.lines.find((line) => line.id === secondLine.id)?.confirmationState, "pending");

  const second = await confirmSubset(app, draft, `partial-second-${randomUUID()}`, [secondLine.id]);
  assert.equal(second.statusCode, 200, second.body);
  const secondSummary = second.json<{ confirmation: { purchaseId: string } }>().confirmation;
  assert.equal(secondSummary.purchaseId, firstSummary.purchaseId);

  draft = await readDraft(app, draft.id);
  const remainingIds = draft.lines
    .filter((line) => line.confirmationState !== "confirmed")
    .map((line) => line.id);
  assert.ok(remainingIds.length > 0);
  const final = await confirmSubset(app, draft, `partial-final-${randomUUID()}`, remainingIds);
  assert.equal(final.statusCode, 200, final.body);
  const finalSummary = final.json<{
    confirmation: { purchaseId: string; remainingLineCount: number; fullyConfirmed: boolean };
  }>().confirmation;
  assert.equal(finalSummary.purchaseId, firstSummary.purchaseId);
  assert.equal(finalSummary.remainingLineCount, 0);
  assert.equal(finalSummary.fullyConfirmed, true);

  draft = await readDraft(app, draft.id);
  assert.equal(draft.status, "confirmed");
  assert.ok(draft.lines.every((line) => line.confirmationState === "confirmed"));

  const purchases = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM purchases");
  const purchaseLines = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM purchase_lines");
  assert.equal(purchases.rows[0]?.count, 1);
  assert.equal(purchaseLines.rows[0]?.count, draft.lines.length);
});

test("review-ready subset can commit first and the receipt completes after low-confidence lines are reviewed", async (context) => {
  const { app } = await createHarness();
  context.after(() => app.close());
  let draft = await createDraft(app);
  const needsReview = draft.lines.filter((line) => line.role === "stock" && (line.confidence ?? 0) < 0.4);
  const readyLineIds = draft.lines
    .filter((line) => line.role !== "stock" || (line.confidence ?? 0) >= 0.4)
    .map((line) => line.id);
  assert.ok(needsReview.length > 0);
  assert.ok(readyLineIds.length > 0);
  assert.ok(draft.lines.some((line) => line.role !== "stock" && readyLineIds.includes(line.id)));

  const first = await confirmSubset(app, draft, `partial-review-ready-${randomUUID()}`, readyLineIds);
  assert.equal(first.statusCode, 200, first.body);
  const firstSummary = first.json<{
    confirmation: { remainingLineCount: number; fullyConfirmed: boolean };
  }>().confirmation;
  assert.equal(firstSummary.fullyConfirmed, false);
  assert.equal(firstSummary.remainingLineCount, needsReview.length);

  draft = await readDraft(app, draft.id);
  assert.deepEqual(
    draft.lines.filter((line) => line.confirmationState !== "confirmed").map((line) => line.id).sort(),
    needsReview.map((line) => line.id).sort(),
  );

  for (const line of needsReview) {
    const edit = await app.inject({
      method: "PATCH",
      url: `/receipt-drafts/${encodeURIComponent(draft.id)}/lines/${encodeURIComponent(line.id)}`,
      payload: { paidMinor: line.paidAmount.minor },
    });
    assert.equal(edit.statusCode, 200, edit.body);
    draft = edit.json<{ draft: PartialDraft }>().draft;
  }

  const finalLineIds = draft.lines
    .filter((line) => line.confirmationState !== "confirmed" && (line.role !== "stock" || (line.confidence ?? 0) >= 0.4))
    .map((line) => line.id);
  const final = await confirmSubset(app, draft, `partial-review-final-${randomUUID()}`, finalLineIds);
  assert.equal(final.statusCode, 200, final.body);
  const finalSummary = final.json<{
    confirmation: { remainingLineCount: number; fullyConfirmed: boolean };
  }>().confirmation;
  assert.equal(finalSummary.remainingLineCount, 0);
  assert.equal(finalSummary.fullyConfirmed, true);
});

test("subset replay is exact and changed or duplicate approval attempts do not duplicate effects", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());
  const draft = await createDraft(app);
  const [firstLine, secondLine] = stockLines(draft);
  assert.ok(firstLine && secondLine);
  const operationId = `partial-replay-${randomUUID()}`;
  const payload = subsetPayload(draft, operationId, [firstLine.id]);
  const url = `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`;

  const first = await app.inject({ method: "POST", url, payload });
  assert.equal(first.statusCode, 200, first.body);
  const retry = await app.inject({ method: "POST", url, payload });
  assert.equal(retry.statusCode, 200, retry.body);
  assert.deepEqual(retry.json<{ confirmation: unknown }>().confirmation, first.json<{ confirmation: unknown }>().confirmation);

  const changed = await app.inject({
    method: "POST",
    url,
    payload: subsetPayload(draft, operationId, [secondLine.id]),
  });
  assert.equal(changed.statusCode, 409, changed.body);

  const duplicateFreshOperation = await confirmSubset(app, draft, `partial-duplicate-${randomUUID()}`, [firstLine.id]);
  assert.equal(duplicateFreshOperation.statusCode, 409, duplicateFreshOperation.body);

  for (const table of ["purchase_lines", "stock_lots", "stock_movements", "price_observations"]) {
    const count = await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`);
    assert.equal(count.rows[0]?.count, 1, `${table} should contain one effect for the approved stock line`);
  }
});

test("confirmed lines are immutable while pending edits advance revisions and stale approval conflicts", async (context) => {
  const { app } = await createHarness();
  context.after(() => app.close());
  let draft = await createDraft(app);
  const [confirmedLine, pendingLine] = stockLines(draft);
  assert.ok(confirmedLine && pendingLine);

  const approval = await confirmSubset(app, draft, `partial-immutable-${randomUUID()}`, [confirmedLine.id]);
  assert.equal(approval.statusCode, 200, approval.body);

  const confirmedAmountEdit = await app.inject({
    method: "PATCH",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/lines/${encodeURIComponent(confirmedLine.id)}`,
    payload: { paidMinor: confirmedLine.paidAmount.minor },
  });
  assert.equal(confirmedAmountEdit.statusCode, 409, confirmedAmountEdit.body);

  const confirmedProductEdit = await app.inject({
    method: "PATCH",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/lines/${encodeURIComponent(confirmedLine.id)}/product`,
    payload: { action: "create" },
  });
  assert.equal(confirmedProductEdit.statusCode, 409, confirmedProductEdit.body);

  const pendingEdit = await app.inject({
    method: "PATCH",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/lines/${encodeURIComponent(pendingLine.id)}`,
    payload: { paidMinor: pendingLine.paidAmount.minor + 1 },
  });
  assert.equal(pendingEdit.statusCode, 200, pendingEdit.body);
  const editedDraft = pendingEdit.json<{ draft: PartialDraft }>().draft;
  assert.ok((editedDraft.reviewRevision ?? 0) > (draft.reviewRevision ?? 0));

  const stale = await confirmSubset(app, draft, `partial-stale-${randomUUID()}`, [pendingLine.id]);
  assert.equal(stale.statusCode, 409, stale.body);

  draft = editedDraft;
  const current = await confirmSubset(app, draft, `partial-current-${randomUUID()}`, [pendingLine.id]);
  assert.equal(current.statusCode, 200, current.body);
});

test("a valid subset can commit while the whole receipt is unbalanced", async (context) => {
  const { app } = await createHarness();
  context.after(() => app.close());
  let draft = await createDraft(app);
  const [changedLine, selectedLine] = stockLines(draft);
  assert.ok(changedLine && selectedLine);

  const edit = await app.inject({
    method: "PATCH",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/lines/${encodeURIComponent(changedLine.id)}`,
    payload: { paidMinor: changedLine.paidAmount.minor + 17 },
  });
  assert.equal(edit.statusCode, 200, edit.body);
  draft = edit.json<{ draft: PartialDraft }>().draft;

  const partial = await confirmSubset(app, draft, `partial-unbalanced-${randomUUID()}`, [selectedLine.id]);
  assert.equal(partial.statusCode, 200, partial.body);
  assert.equal(partial.json<{ confirmation: { fullyConfirmed: boolean } }>().confirmation.fullyConfirmed, false);

  draft = await readDraft(app, draft.id);
  const remainingLineIds = draft.lines
    .filter((line) => line.confirmationState !== "confirmed")
    .map((line) => line.id);
  const prematureFinal = await confirmSubset(
    app,
    draft,
    `partial-unbalanced-final-${randomUUID()}`,
    remainingLineIds,
  );
  assert.equal(prematureFinal.statusCode, 409, prematureFinal.body);

  const afterRejectedFinal = await readDraft(app, draft.id);
  assert.ok(afterRejectedFinal.lines.some((line) => line.confirmationState !== "confirmed"));
});

test("concurrent first subsets converge on one purchase and overlapping approvals book a line once", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());
  const draft = await createDraft(app);
  const [firstLine, secondLine, overlappingLine] = stockLines(draft);
  assert.ok(firstLine && secondLine && overlappingLine);

  const [first, second] = await Promise.all([
    confirmSubset(app, draft, `partial-concurrent-a-${randomUUID()}`, [firstLine.id]),
    confirmSubset(app, draft, `partial-concurrent-b-${randomUUID()}`, [secondLine.id]),
  ]);
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(second.statusCode, 200, second.body);
  const firstPurchaseId = first.json<{ confirmation: { purchaseId: string } }>().confirmation.purchaseId;
  const secondPurchaseId = second.json<{ confirmation: { purchaseId: string } }>().confirmation.purchaseId;
  assert.equal(firstPurchaseId, secondPurchaseId);

  const [overlapA, overlapB] = await Promise.all([
    confirmSubset(app, draft, `partial-overlap-a-${randomUUID()}`, [overlappingLine.id]),
    confirmSubset(app, draft, `partial-overlap-b-${randomUUID()}`, [overlappingLine.id]),
  ]);
  assert.deepEqual([overlapA.statusCode, overlapB.statusCode].sort(), [200, 409]);

  const purchases = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM purchases");
  const overlappingPurchaseLines = await db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM purchase_lines WHERE source_candidate_id=$1",
    [overlappingLine.id],
  );
  assert.equal(purchases.rows[0]?.count, 1);
  assert.equal(overlappingPurchaseLines.rows[0]?.count, 1);
});
