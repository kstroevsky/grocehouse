import { normalizeQuantity } from "../shared/quantity.js";
import { reconcileReceipt } from "./reconcile.js";
import {
  evaluateReceiptIntegrity,
  receiptIntegrityAllowsCompletion,
  receiptLineApprovalState,
} from "./receiptIntegrity.js";
import type {
  ConfirmationResult,
  InMemoryLedger,
  PriceObservation,
  Purchase,
  PurchaseLine,
  ReceiptDraft,
  StockLot,
  StockMovement,
} from "../shared/model.js";

export interface ConfirmPurchaseInput {
  operationId: string;
  draft: ReceiptDraft;
  now?: string;
}

export interface ConfirmPurchaseSubsetInput extends ConfirmPurchaseInput {
  lineIds: readonly string[];
  purchaseId?: string;
}

function id(operationId: string, kind: string, suffix: string | number): string {
  return `${operationId}:${kind}:${suffix}`;
}

export function createLedger(): InMemoryLedger {
  return { confirmationsByOperationId: new Map() };
}

function createConfirmation(
  input: ConfirmPurchaseInput,
  lines: ReceiptDraft["lines"],
  purchaseId: string,
  identitySeed: string,
): ConfirmationResult {
  const now = input.now ?? input.draft.purchasedAt;
  const purchaseLines: PurchaseLine[] = lines.map((line) => ({
    id: id(identitySeed, "line", line.id),
    purchaseId,
    sourceLineId: line.id,
    sequence: line.sequence,
    rawText: line.rawText,
    role: line.role,
    paidAmount: { ...line.paidAmount },
    productId: line.productId,
    acquisitionQuantity: line.acquisitionQuantity ? { ...line.acquisitionQuantity } : undefined,
    packageQuantity: line.packageQuantity ? { ...line.packageQuantity } : undefined,
    priceBasis: line.priceBasis ? structuredClone(line.priceBasis) : undefined,
  }));

  const purchase: Purchase = {
    id: purchaseId,
    operationId: input.operationId,
    receiptDraftId: input.draft.id,
    storeName: input.draft.storeName,
    purchasedAt: input.draft.purchasedAt,
    printedTotal: input.draft.printedTotal ? { ...input.draft.printedTotal } : null,
    lines: purchaseLines,
  };

  const lots: StockLot[] = [];
  const movements: StockMovement[] = [];
  const prices: PriceObservation[] = [];

  for (const line of purchaseLines) {
    if (line.role !== "stock") continue;
    if (!line.productId) throw new Error(`Stock line ${line.sourceLineId} is missing product identity`);
    if (!line.acquisitionQuantity) throw new Error(`Stock line ${line.sourceLineId} is missing acquisition quantity`);
    if (!line.priceBasis) throw new Error(`Stock line ${line.sourceLineId} is missing price basis`);

    const acquired = normalizeQuantity(line.acquisitionQuantity);
    const lotId = id(identitySeed, "lot", line.sourceLineId);
    lots.push({
      id: lotId,
      productId: line.productId,
      purchaseLineId: line.id,
      acquired: { ...acquired },
      remaining: { ...acquired },
    });
    movements.push({
      id: id(identitySeed, "movement", line.sourceLineId),
      kind: "purchase",
      operationId: input.operationId,
      lotId,
      purchaseLineId: line.id,
      quantity: { ...acquired },
      occurredAt: now,
    });
    prices.push({
      id: id(identitySeed, "price", line.sourceLineId),
      purchaseLineId: line.id,
      productId: line.productId,
      storeName: input.draft.storeName,
      observedAt: input.draft.purchasedAt,
      paid: { ...line.paidAmount },
      basis: structuredClone(line.priceBasis),
    });
  }

  return { purchase, lots, movements, prices };
}

export function confirmPurchase(input: ConfirmPurchaseInput, ledger: InMemoryLedger): ConfirmationResult {
  const existing = ledger.confirmationsByOperationId.get(input.operationId);
  if (existing) return existing;

  const reconciliation = reconcileReceipt(input.draft);
  if (reconciliation.state !== "pass") {
    throw new Error(
      `Receipt does not reconcile: state=${reconciliation.state}, residual=${reconciliation.residualMinor ?? "unknown"}`,
    );
  }
  const blockedLines = input.draft.lines
    .map((line) => ({ line, state: receiptLineApprovalState(input.draft, line) }))
    .filter(({ state }) => state !== "ready");
  if (blockedLines.length > 0) {
    throw new Error(
      `Receipt contains lines that are not ready for approval: ${blockedLines.map(({ line, state }) => `${line.id} (${state})`).join(", ")}`,
    );
  }
  if (!receiptIntegrityAllowsCompletion(evaluateReceiptIntegrity(input.draft))) {
    throw new Error("Receipt-level integrity evidence must be resolved before confirmation");
  }
  const purchaseId = id(input.operationId, "purchase", "root");
  const result = createConfirmation(input, input.draft.lines, purchaseId, input.operationId);
  ledger.confirmationsByOperationId.set(input.operationId, result);
  return result;
}

export function confirmPurchaseSubset(input: ConfirmPurchaseSubsetInput): ConfirmationResult {
  const selectedIds = new Set(input.lineIds);
  const lines = input.draft.lines.filter((line) => selectedIds.has(line.id));
  if (lines.length !== selectedIds.size) {
    throw new Error("Receipt subset contains an unknown line identity");
  }
  const blockedLines = lines.filter((line) => receiptLineApprovalState(input.draft, line) !== "ready");
  if (blockedLines.length > 0) {
    throw new Error(`Receipt subset contains lines that are not ready for approval: ${blockedLines.map((line) => line.id).join(", ")}`);
  }
  const remainingPendingLines = input.draft.lines.filter((line) => (
    line.confirmationState !== "confirmed" && !selectedIds.has(line.id)
  ));
  if (
    remainingPendingLines.length === 0
    && !receiptIntegrityAllowsCompletion(evaluateReceiptIntegrity(input.draft))
  ) {
    throw new Error("Receipt cannot be completed while receipt-level integrity evidence is unresolved");
  }
  const purchaseId = input.purchaseId ?? id(input.draft.id, "purchase", "root");
  return createConfirmation(input, lines, purchaseId, input.draft.id);
}
