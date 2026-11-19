import { addMoney } from "./money.js";
import type { Money, ReceiptDraft } from "./model.js";

export interface Reconciliation {
  computed: Money;
  printed: Money;
  residualMinor: number;
  balanced: boolean;
}

export function reconcileReceipt(draft: ReceiptDraft): Reconciliation {
  const computed = addMoney(draft.lines.filter((line) => line.role !== "total").map((line) => line.paidAmount));
  const residualMinor = draft.printedTotal.minor - computed.minor;
  return {
    computed,
    printed: draft.printedTotal,
    residualMinor,
    balanced: residualMinor === 0,
  };
}
