import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { receiptLineApprovalState, type ReceiptDraft } from "@groceries/domain";
import { createTestServer } from "../../testing/testServer.js";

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

function fullPayload(draft: PartialDraft, operationId: string) {
  return {
    operationId,
    reviewRevision: draft.reviewRevision ?? 0,
    productMatchRevision: draft.productMatchRevision ?? 0,
  };
}

async function confirmSubset(app: FastifyInstance, draft: PartialDraft, operationId: string, lineIds: string[]) {
  return app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`,
    payload: subsetPayload(draft, operationId, lineIds),
  });
}

async function confirmFull(app: FastifyInstance, draft: PartialDraft, operationId: string) {
  return app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`,
    payload: fullPayload(draft, operationId),
  });
}

function stockLines(draft: PartialDraft) {
  return draft.lines.filter((line) => line.role === "stock");
}

async function confirmationEffectCounts(
  db: Awaited<ReturnType<typeof createTestServer>>["db"],
  draftId: string,
  operationIds: readonly [string, string],
) {
  const result = await db.query<{
    purchases: number;
    purchase_lines: number;
    stock_lots: number;
    stock_movements: number;
    price_observations: number;
    product_aliases: number;
    products: number;
    operation_intents: number;
  } & Record<string, unknown>>(
    `SELECT
       (SELECT count(*)::int FROM purchases WHERE receipt_draft_id=$1) AS purchases,
       (SELECT count(*)::int FROM purchase_lines line
          JOIN purchases purchase ON purchase.id=line.purchase_id
         WHERE purchase.receipt_draft_id=$1) AS purchase_lines,
       (SELECT count(*)::int FROM stock_lots
         WHERE purchase_line_id IN (
           SELECT line.id FROM purchase_lines line
           JOIN purchases purchase ON purchase.id=line.purchase_id
           WHERE purchase.receipt_draft_id=$1
         )) AS stock_lots,
       (SELECT count(*)::int FROM stock_movements
         WHERE purchase_line_id IN (
           SELECT line.id FROM purchase_lines line
           JOIN purchases purchase ON purchase.id=line.purchase_id
           WHERE purchase.receipt_draft_id=$1
         )) AS stock_movements,
       (SELECT count(*)::int FROM price_observations
         WHERE purchase_line_id IN (
           SELECT line.id FROM purchase_lines line
           JOIN purchases purchase ON purchase.id=line.purchase_id
           WHERE purchase.receipt_draft_id=$1
         )) AS price_observations,
       (SELECT count(*)::int FROM product_aliases) AS product_aliases,
       (SELECT count(*)::int FROM products) AS products,
       (SELECT count(*)::int FROM operation_intents
         WHERE client_operation_id IN ($2,$3)) AS operation_intents`,
    [draftId, ...operationIds],
  );
  return result.rows[0];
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

  const stockLineCount = stockLines(draft).length;
  const stockLots = await db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM stock_lots WHERE purchase_line_id IN (SELECT id FROM purchase_lines WHERE purchase_id=$1 AND role='stock')",
    [firstSummary.purchaseId],
  );
  const purchaseMovements = await db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM stock_movements WHERE kind='purchase' AND purchase_line_id IN (SELECT id FROM purchase_lines WHERE purchase_id=$1 AND role='stock')",
    [firstSummary.purchaseId],
  );
  const priceObservations = await db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM price_observations WHERE purchase_line_id IN (SELECT id FROM purchase_lines WHERE purchase_id=$1 AND role='stock')",
    [firstSummary.purchaseId],
  );
  assert.equal(stockLots.rows[0]?.count, stockLineCount);
  assert.equal(purchaseMovements.rows[0]?.count, stockLineCount);
  assert.equal(priceObservations.rows[0]?.count, stockLineCount);

  const inconsistentStockLines = await db.query<{ count: number }>(
    `SELECT count(*)::int AS count
       FROM purchase_lines line
       LEFT JOIN stock_lots lot ON lot.purchase_line_id=line.id
       LEFT JOIN stock_movements movement ON movement.purchase_line_id=line.id AND movement.kind='purchase'
       LEFT JOIN price_observations price ON price.purchase_line_id=line.id
      WHERE line.purchase_id=$1 AND line.role='stock'
        AND (lot.id IS NULL OR movement.id IS NULL OR price.id IS NULL
          OR lot.acquired_quantity <> movement.quantity
          OR lot.remaining_quantity <> lot.acquired_quantity
          OR lot.normalized_unit <> movement.normalized_unit
          OR price.product_id <> line.product_id)`,
    [firstSummary.purchaseId],
  );
  assert.equal(inconsistentStockLines.rows[0]?.count, 0);
});

test("full and explicit confirmation reject low-confidence lines before creating any effects", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());
  let draft = await createDraft(app);
  const lowConfidenceLine = stockLines(draft)[0];
  assert.ok(lowConfidenceLine);
  await db.query(
    "UPDATE receipt_line_candidates SET confidence=$1 WHERE id=$2 AND draft_id=$3",
    [0.2, lowConfidenceLine.id, draft.id],
  );
  draft = await readDraft(app, draft.id);
  const persistedLowConfidenceLine = draft.lines.find((line) => line.id === lowConfidenceLine.id);
  assert.ok(persistedLowConfidenceLine);
  assert.equal(receiptLineApprovalState(draft, persistedLowConfidenceLine), "requires_review");

  const explicitOperationId = `partial-review-explicit-${randomUUID()}`;
  const fullOperationId = `partial-review-full-${randomUUID()}`;
  const before = await confirmationEffectCounts(db, draft.id, [explicitOperationId, fullOperationId]);

  const explicit = await confirmSubset(
    app,
    draft,
    explicitOperationId,
    draft.lines.map((line) => line.id),
  );
  assert.equal(explicit.statusCode, 409, explicit.body);
  assert.match(explicit.body, new RegExp(lowConfidenceLine.id));

  const full = await confirmFull(app, draft, fullOperationId);
  assert.equal(full.statusCode, 409, full.body);
  assert.match(full.body, new RegExp(lowConfidenceLine.id));

  const after = await confirmationEffectCounts(db, draft.id, [explicitOperationId, fullOperationId]);
  assert.deepEqual(after, before);
});

test("review-ready subset can commit first and the receipt completes after low-confidence lines are reviewed", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());
  let draft = await createDraft(app);
  const lowConfidenceLine = draft.lines.find((line) => line.role === "stock");
  assert.ok(lowConfidenceLine);
  await db.query(
    "UPDATE receipt_line_candidates SET confidence=$1 WHERE id=$2 AND draft_id=$3",
    [0.2, lowConfidenceLine.id, draft.id],
  );
  draft = await readDraft(app, draft.id);

  const needsReview = draft.lines.filter((line) => receiptLineApprovalState(draft, line) === "requires_review");
  const readyLineIds = draft.lines
    .filter((line) => receiptLineApprovalState(draft, line) === "ready")
    .map((line) => line.id);
  assert.deepEqual(needsReview.map((line) => line.id), [lowConfidenceLine.id]);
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
    .filter((line) => receiptLineApprovalState(draft, line) === "ready")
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

test("a missing printed total preserves an approved subset until the verified total completes the same purchase", async (context) => {
  const { app, db } = await createHarness();
  context.after(() => app.close());
  let draft = await createDraft(app);
  const printedTotalMinor = draft.printedTotal!.minor;
  await db.query("UPDATE receipt_drafts SET printed_total_minor=NULL WHERE id=$1", [draft.id]);
  draft = await readDraft(app, draft.id);
  assert.equal(draft.printedTotal, null);

  const selectedLine = stockLines(draft).find((line) => receiptLineApprovalState(draft, line) === "ready");
  assert.ok(selectedLine);
  const partialOperationId = `partial-missing-total-${randomUUID()}`;
  const partialPayload = {
    ...subsetPayload(draft, partialOperationId, [selectedLine.id]),
    eventAt: "2026-11-26T15:39:00.000Z",
  };
  const partial = await app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`,
    payload: partialPayload,
  });
  assert.equal(partial.statusCode, 200, partial.body);
  const partialSummary = partial.json<{
    confirmation: { purchaseId: string; remainingLineCount: number; fullyConfirmed: boolean };
  }>().confirmation;
  assert.equal(partialSummary.fullyConfirmed, false);
  assert.ok(partialSummary.remainingLineCount > 0);

  const purchaseBeforeTotal = await db.query<{ printed_total_minor: number | string | null } & Record<string, unknown>>(
    "SELECT printed_total_minor FROM purchases WHERE id=$1",
    [partialSummary.purchaseId],
  );
  assert.equal(purchaseBeforeTotal.rows[0]?.printed_total_minor, null);

  const historyBeforeTotal = await app.inject({ method: "GET", url: "/history/purchases" });
  assert.equal(historyBeforeTotal.statusCode, 200, historyBeforeTotal.body);
  assert.equal(
    historyBeforeTotal.json<{ purchases: Array<{ id: string }> }>().purchases.some(
      (purchase) => purchase.id === partialSummary.purchaseId,
    ),
    false,
  );

  draft = await readDraft(app, draft.id);
  const remainingLineIds = draft.lines
    .filter((line) => line.confirmationState !== "confirmed")
    .map((line) => line.id);
  const blockedFinal = await confirmSubset(
    app,
    draft,
    `partial-missing-total-final-${randomUUID()}`,
    remainingLineIds,
  );
  assert.equal(blockedFinal.statusCode, 409, blockedFinal.body);

  const totalUpdate = await app.inject({
    method: "PATCH",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/printed-total`,
    payload: {
      operationId: `partial-missing-total-edit-${randomUUID()}`,
      reviewRevision: draft.reviewRevision ?? 0,
      printedTotalMinor,
      eventAt: "2026-11-26T15:40:00.000Z",
    },
  });
  assert.equal(totalUpdate.statusCode, 200, totalUpdate.body);
  draft = totalUpdate.json<{ draft: PartialDraft }>().draft;
  assert.equal(draft.printedTotal?.minor, printedTotalMinor);

  const purchaseAfterTotal = await db.query<{ printed_total_minor: number | string | null } & Record<string, unknown>>(
    "SELECT printed_total_minor FROM purchases WHERE id=$1",
    [partialSummary.purchaseId],
  );
  assert.equal(Number(purchaseAfterTotal.rows[0]?.printed_total_minor), printedTotalMinor);

  const historyAfterTotal = await app.inject({ method: "GET", url: "/history/purchases" });
  assert.equal(historyAfterTotal.statusCode, 200, historyAfterTotal.body);
  const restoredHistoryPurchase = historyAfterTotal
    .json<{ purchases: Array<{ id: string; printedTotalMinor: number }> }>()
    .purchases.find((purchase) => purchase.id === partialSummary.purchaseId);
  assert.equal(restoredHistoryPurchase?.printedTotalMinor, printedTotalMinor);

  const finalLineIds = draft.lines
    .filter((line) => line.confirmationState !== "confirmed")
    .map((line) => line.id);
  const final = await confirmSubset(app, draft, `partial-missing-total-complete-${randomUUID()}`, finalLineIds);
  assert.equal(final.statusCode, 200, final.body);
  const finalSummary = final.json<{
    confirmation: { purchaseId: string; remainingLineCount: number; fullyConfirmed: boolean };
  }>().confirmation;
  assert.equal(finalSummary.purchaseId, partialSummary.purchaseId);
  assert.equal(finalSummary.remainingLineCount, 0);
  assert.equal(finalSummary.fullyConfirmed, true);

  const countsBeforeReplay = await db.query<{
    purchases: number | string;
    purchase_lines: number | string;
    stock_lots: number | string;
    stock_movements: number | string;
    price_observations: number | string;
  } & Record<string, unknown>>(
    `SELECT
       (SELECT count(*) FROM purchases) AS purchases,
       (SELECT count(*) FROM purchase_lines) AS purchase_lines,
       (SELECT count(*) FROM stock_lots) AS stock_lots,
       (SELECT count(*) FROM stock_movements WHERE kind='purchase') AS stock_movements,
       (SELECT count(*) FROM price_observations) AS price_observations`,
  );
  const replay = await app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`,
    payload: partialPayload,
  });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json<{ confirmation: typeof partialSummary }>().confirmation, partialSummary);

  const conflictingReplay = await app.inject({
    method: "POST",
    url: `/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`,
    payload: { ...partialPayload, reviewRevision: partialPayload.reviewRevision + 1 },
  });
  assert.equal(conflictingReplay.statusCode, 409, conflictingReplay.body);
  assert.match(conflictingReplay.body, /already used with a different payload/);

  const countsAfterReplay = await db.query<{
    purchases: number | string;
    purchase_lines: number | string;
    stock_lots: number | string;
    stock_movements: number | string;
    price_observations: number | string;
  } & Record<string, unknown>>(
    `SELECT
       (SELECT count(*) FROM purchases) AS purchases,
       (SELECT count(*) FROM purchase_lines) AS purchase_lines,
       (SELECT count(*) FROM stock_lots) AS stock_lots,
       (SELECT count(*) FROM stock_movements WHERE kind='purchase') AS stock_movements,
       (SELECT count(*) FROM price_observations) AS price_observations`,
  );
  assert.deepEqual(countsAfterReplay.rows, countsBeforeReplay.rows);

  const purchaseCount = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM purchases");
  assert.equal(purchaseCount.rows[0]?.count, 1);
  const stockLineCount = stockLines(draft).length;
  const lotCount = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM stock_lots");
  const priceCount = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM price_observations");
  const movementCount = await db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM stock_movements WHERE kind='purchase'",
  );
  assert.equal(lotCount.rows[0]?.count, stockLineCount);
  assert.equal(priceCount.rows[0]?.count, stockLineCount);
  assert.equal(movementCount.rows[0]?.count, stockLineCount);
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
