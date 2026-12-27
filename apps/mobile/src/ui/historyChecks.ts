import { priceBasisSchema, receiptLineRoleSchema } from "@groceries/contracts";
import { receiptLineSumCheck } from "@groceries/domain";
import type { PriceHistoryItem, PurchaseDetail, PurchaseLineDetail } from "../api";
import { euro } from "./displayFormatting";

export function purchaseTotalCheck({ purchase, lines }: PurchaseDetail): string {
  const unknown = "Not enough reliable line information to check the total.";
  if (purchase.lineCount !== lines.length || lines.some(line => !line.id || !line.sourceCandidateId)
    || new Set(lines.map(line => line.id)).size !== lines.length
    || new Set(lines.map(line => line.sourceCandidateId)).size !== lines.length
    || !Number.isSafeInteger(purchase.printedTotalMinor) || purchase.printedTotalMinor < 0) return unknown;
  const check = receiptLineSumCheck({
    currency: purchase.currency,
    printedTotal: { minor: purchase.printedTotalMinor, currency: purchase.currency },
    lines: lines.map(line => ({
      id: line.id,
      role: receiptLineRoleSchema.safeParse(line.role).data ?? "other",
      paidAmount: { minor: line.paidMinor, currency: line.currency },
    })),
  });
  const sum = check.evidence?.computedMinor;
  if (typeof sum !== "number" || !Number.isSafeInteger(sum)) return unknown;
  if (check.state === "pass") return `Confirmed lines add up to the recorded total · ${euro(sum)}`;
  const delta = sum - purchase.printedTotalMinor;
  if (!Number.isSafeInteger(delta)) return unknown;
  return `Confirmed lines total ${euro(sum)}, ${euro(Math.abs(delta))} ${delta > 0 ? "above" : "below"} the recorded total. Some lines may still be awaiting confirmation.`;
}

export function priceSourceCheck(price: PriceHistoryItem, detail: PurchaseDetail, line: PurchaseLineDetail): string {
  if (!price.purchaseId || price.purchaseId !== detail.purchase.id || !price.purchaseLineId || line.id !== price.purchaseLineId
    || detail.lines.filter(row => row.id === price.purchaseLineId).length !== 1 || line.role !== "stock") {
    return "Could not verify the source line.";
  }
  if (!line.productId || line.productId !== price.productId) return "Could not match the product to the saved line.";
  if (!Number.isSafeInteger(price.paidMinor) || price.paidMinor !== line.paidMinor
    || line.currency !== "EUR" || detail.purchase.currency !== line.currency || price.currency !== line.currency) {
    return "Paid amount or currency differs from the saved line.";
  }
  const saved = priceBasisSchema.safeParse(line.priceBasis).data;
  const observed = priceBasisSchema.safeParse(price.basis).data;
  if (!saved || !observed) return "Price basis unavailable for comparison.";
  if (saved.paid.minor !== line.paidMinor || JSON.stringify(saved) !== JSON.stringify(observed)) {
    return "Price basis differs from the saved line.";
  }
  return "Product, paid amount and price basis match the saved line.";
}
