import {
  evaluateReceiptIntegrity,
  receiptIntegrityAllowsCompletion,
  receiptLineApprovalState,
} from "@groceries/domain";
import type { ReviewDraft } from "../../api";
import { isUnresolvedProductId } from "../../ui/displayFormatting";
import { isPendingReceiptLine } from "./receiptConfirmationWorkflow";

export function receiptReviewScreenModel(draft: ReviewDraft) {
  const pendingLines = draft.lines.filter(isPendingReceiptLine);
  const confirmedLines = draft.lines.filter((line) => !isPendingReceiptLine(line));
  const approvalStates = new Map(
    pendingLines.map((line) => [line.id, receiptLineApprovalState(draft, line)]),
  );
  const needsReview = pendingLines.filter((line) => approvalStates.get(line.id) === "requires_review");
  const unresolvedEvidence = pendingLines.filter(
    (line) => approvalStates.get(line.id) === "unresolved_evidence",
  );
  const readyForConfirmation = pendingLines.filter((line) => approvalStates.get(line.id) === "ready");
  const stockLines = draft.lines.filter((line) => line.role === "stock");
  const pendingStockLines = pendingLines.filter((line) => line.role === "stock");
  const unresolvedStockLines = pendingStockLines.filter(
    (line) => isUnresolvedProductId(line.productId),
  );
  const unresolvedProductCount = unresolvedStockLines.length;
  const integrityChecks = evaluateReceiptIntegrity(draft);
  const itemSumCheck = integrityChecks.find((check) => check.rule === "item_sum");
  const computedMinor = typeof itemSumCheck?.evidence?.computedMinor === "number"
    ? itemSumCheck.evidence.computedMinor
    : null;
  const duplicateState = draft.duplicateReview?.state ?? "clear";
  const completingReadySubset = pendingLines.length > 0 && readyForConfirmation.length === pendingLines.length;
  const completionBlocked = completingReadySubset && !receiptIntegrityAllowsCompletion(integrityChecks);

  return {
    pendingLines,
    confirmedLines,
    needsReview,
    unresolvedEvidence,
    readyForConfirmation,
    stockLines,
    pendingStockLines,
    unresolvedStockLines,
    unresolvedProductCount,
    itemSumCheck,
    computedMinor,
    printedTotalMissing: draft.printedTotal === null,
    completionBlocked,
    duplicateState,
    duplicateBlocksConfirmation: duplicateState === "needs_review" || duplicateState === "same_purchase",
  };
}

export function receiptReviewConfirmationState(
  model: ReturnType<typeof receiptReviewScreenModel>,
  state: { busy: boolean; confirmationNeedsRecovery: boolean },
) {
  const disabled = state.busy
    || model.readyForConfirmation.length === 0
    || model.completionBlocked
    || model.duplicateBlocksConfirmation
    || state.confirmationNeedsRecovery;

  let label: string;
  if (model.duplicateBlocksConfirmation) {
    label = model.duplicateState === "same_purchase"
      ? "Same purchase · confirmation blocked"
      : "Resolve duplicate review first";
  } else if (state.busy) {
    label = "Saving purchase…";
  } else if (model.completionBlocked) {
    label = model.printedTotalMissing ? "Enter printed total to finish" : "Resolve receipt evidence to finish";
  } else if (model.readyForConfirmation.length > 0) {
    const count = model.readyForConfirmation.length;
    label = `Confirm ${count} ready line${count === 1 ? "" : "s"}`;
  } else if (model.unresolvedEvidence.length > 0) {
    label = "Resolve remaining evidence";
  } else {
    label = "Review remaining lines";
  }

  return { disabled, label };
}
