import { normalizeQuantity } from "./quantity.js";
import { reconcileReceipt } from "./reconcile.js";
import type {
  ConfirmationResult,
  InMemoryLedger,
  PriceObservation,
  Purchase,
  PurchaseLine,
  ReceiptDraft,
  StockLot,
  StockMovement,
} from "./model.js";

export interface ConfirmPurchaseInput {
  operationId: string;
  draft: ReceiptDraft;
  now?: string;
}

function id(operationId: string, kind: string, suffix: string | number): string {
  return `${operationId}:${kind}:${suffix}`;
}

export function createLedger(): InMemoryLedger {
  return { confirmationsByOperationId: new Map() };
}

export function confirmPurchase(input: ConfirmPurchaseInput, ledger: InMemoryLedger): ConfirmationResult {
  const existing = ledger.confirmationsByOperationId.get(input.operationId);
  if (existing) return existing;

  const reconciliation = reconcileReceipt(input.draft);
  if (!reconciliation.balanced) {
    throw new Error(`Receipt does not reconcile: residual=${reconciliation.residualMinor}`);
  }

  const now = input.now ?? input.draft.purchasedAt;
  const purchaseId = id(input.operationId, "purchase", "root");
  const purchaseLines: PurchaseLine[] = input.draft.lines.map((line) => ({
    id: id(input.operationId, "line", line.id),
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
    printedTotal: { ...input.draft.printedTotal },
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
    const lotId = id(input.operationId, "lot", line.sourceLineId);
    lots.push({
      id: lotId,
      productId: line.productId,
      purchaseLineId: line.id,
      acquired: { ...acquired },
      remaining: { ...acquired },
    });
    movements.push({
      id: id(input.operationId, "movement", line.sourceLineId),
      kind: "purchase",
      operationId: input.operationId,
      lotId,
      purchaseLineId: line.id,
      quantity: { ...acquired },
      occurredAt: now,
    });
    prices.push({
      id: id(input.operationId, "price", line.sourceLineId),
      purchaseLineId: line.id,
      productId: line.productId,
      storeName: input.draft.storeName,
      observedAt: input.draft.purchasedAt,
      paid: { ...line.paidAmount },
      basis: structuredClone(line.priceBasis),
    });
  }

  const result = { purchase, lots, movements, prices };
  ledger.confirmationsByOperationId.set(input.operationId, result);
  return result;
}
