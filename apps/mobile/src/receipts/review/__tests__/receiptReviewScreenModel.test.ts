import assert from "node:assert/strict";
import test from "node:test";
import { eur, type ReceiptLineCandidate } from "@groceries/domain";
import type { ReviewDraft } from "../../../api";
import { receiptReviewConfirmationState, receiptReviewScreenModel } from "../receiptReviewScreenModel";

function line(args: {
  id: string;
  paidMinor: number;
  ready?: boolean;
  confirmed?: boolean;
  confidence?: number;
}): ReceiptLineCandidate {
  return {
    id: args.id,
    sequence: 1,
    rawText: args.id,
    role: "stock",
    paidAmount: eur(args.paidMinor),
    ...(args.ready
      ? {
          productId: `product-${args.id}`,
          acquisitionQuantity: { value: 1, unit: "piece" as const },
          priceBasis: { kind: "line" as const, paid: eur(args.paidMinor) },
        }
      : {}),
    ...(args.confirmed ? { confirmationState: "confirmed" as const } : {}),
    ...(args.confidence === undefined ? {} : { confidence: args.confidence }),
  };
}

function draft(
  lines: ReceiptLineCandidate[],
  duplicateState: NonNullable<ReviewDraft["duplicateReview"]>["state"] = "clear",
): ReviewDraft {
  return {
    id: "draft-review",
    storeName: "Test Market",
    purchasedAt: "2026-11-22T12:00:00.000Z",
    currency: "EUR",
    printedTotal: eur(lines.reduce((sum, item) => sum + item.paidAmount.minor, 0)),
    parser: { provider: "test", version: "1" },
    lines,
    duplicateReview: { state: duplicateState },
    status: "review",
    reviewRevision: 3,
    productMatchRevision: 4,
  };
}

test("receipt review model preserves approval partitions and confirmation counts", () => {
  const model = receiptReviewScreenModel(draft([
    line({ id: "ready", paidMinor: 199, ready: true }),
    line({ id: "unresolved", paidMinor: 250 }),
    line({ id: "review", paidMinor: 300, ready: true, confidence: 0.2 }),
    line({ id: "confirmed", paidMinor: 125, ready: true, confirmed: true }),
  ]));

  assert.deepEqual(model.readyForConfirmation.map((item) => item.id), ["ready"]);
  assert.deepEqual(model.unresolvedEvidence.map((item) => item.id), ["unresolved"]);
  assert.deepEqual(model.needsReview.map((item) => item.id), ["review"]);
  assert.deepEqual(model.confirmedLines.map((item) => item.id), ["confirmed"]);
  assert.deepEqual(model.stockLines.map((item) => item.id), ["ready", "unresolved", "review", "confirmed"]);
  assert.deepEqual(model.unresolvedStockLines.map((item) => item.id), ["unresolved"]);
  assert.equal(model.unresolvedProductCount, 1);
  assert.equal(model.computedMinor, 874);
  assert.equal(model.itemSumCheck?.state, "pass");
  assert.equal(model.duplicateBlocksConfirmation, false);
});

test("receipt review model blocks confirmation for unresolved duplicate decisions", () => {
  const ready = [line({ id: "ready", paidMinor: 199, ready: true })];

  assert.equal(receiptReviewScreenModel(draft(ready, "needs_review")).duplicateBlocksConfirmation, true);
  assert.equal(receiptReviewScreenModel(draft(ready, "same_purchase")).duplicateBlocksConfirmation, true);
  assert.equal(receiptReviewScreenModel(draft(ready, "distinct_purchase")).duplicateBlocksConfirmation, false);
});

test("missing printed total preserves known line evidence and blocks only final completion", () => {
  const finalDraft = draft([line({ id: "ready", paidMinor: 199, ready: true })]);
  finalDraft.printedTotal = null;
  const finalModel = receiptReviewScreenModel(finalDraft);

  assert.deepEqual(finalModel.readyForConfirmation.map((item) => item.id), ["ready"]);
  assert.equal(finalModel.computedMinor, 199);
  assert.equal(finalModel.itemSumCheck?.state, "insufficient_evidence");
  assert.equal(finalModel.completionBlocked, true);
  assert.deepEqual(
    receiptReviewConfirmationState(finalModel, { busy: false, confirmationNeedsRecovery: false }),
    { disabled: true, label: "Enter printed total to finish" },
  );

  const partialDraft = draft([
    line({ id: "ready", paidMinor: 199, ready: true }),
    line({ id: "unresolved", paidMinor: 250 }),
  ]);
  partialDraft.printedTotal = null;
  const partialModel = receiptReviewScreenModel(partialDraft);

  assert.equal(partialModel.completionBlocked, false);
  assert.deepEqual(
    receiptReviewConfirmationState(partialModel, { busy: false, confirmationNeedsRecovery: false }),
    { disabled: false, label: "Confirm 1 ready line" },
  );
});

test("receipt review confirmation state preserves labels and blocking rules", () => {
  const readyModel = receiptReviewScreenModel(draft([
    line({ id: "ready-1", paidMinor: 199, ready: true }),
    line({ id: "ready-2", paidMinor: 250, ready: true }),
  ]));
  assert.deepEqual(
    receiptReviewConfirmationState(readyModel, { busy: false, confirmationNeedsRecovery: false }),
    { disabled: false, label: "Confirm 2 ready lines" },
  );
  assert.deepEqual(
    receiptReviewConfirmationState(readyModel, { busy: true, confirmationNeedsRecovery: false }),
    { disabled: true, label: "Saving purchase…" },
  );
  assert.equal(
    receiptReviewConfirmationState(readyModel, { busy: false, confirmationNeedsRecovery: true }).disabled,
    true,
  );

  const unresolvedModel = receiptReviewScreenModel(draft([
    line({ id: "unresolved", paidMinor: 199 }),
  ]));
  assert.deepEqual(
    receiptReviewConfirmationState(unresolvedModel, { busy: false, confirmationNeedsRecovery: false }),
    { disabled: true, label: "Resolve remaining evidence" },
  );

  const duplicateModel = receiptReviewScreenModel(draft([
    line({ id: "ready", paidMinor: 199, ready: true }),
  ], "same_purchase"));
  assert.deepEqual(
    receiptReviewConfirmationState(duplicateModel, { busy: false, confirmationNeedsRecovery: false }),
    { disabled: true, label: "Same purchase · confirmation blocked" },
  );
});
