import type { Money, ReceiptDraft, ReceiptIntegrityState } from "../shared/model.js";
import { evaluateReceiptIntegrity } from "./receiptIntegrity.js";

export interface Reconciliation {
  computed: Money | null;
  printed: Money | null;
  residualMinor: number | null;
  balanced: boolean;
  state: ReceiptIntegrityState;
}

export function reconcileReceipt(draft: ReceiptDraft): Reconciliation {
  const itemSum = evaluateReceiptIntegrity(draft).find((check) => check.rule === "item_sum");
  const computedMinor = itemSum?.evidence?.computedMinor;
  const hasComputedTotal = typeof computedMinor === "number" && Number.isSafeInteger(computedMinor);
  const computed = hasComputedTotal
    ? { minor: computedMinor, currency: draft.currency }
    : null;
  const residualMinor = hasComputedTotal && draft.printedTotal
    ? draft.printedTotal.minor - computedMinor
    : null;
  const state = itemSum?.state ?? "insufficient_evidence";
  return {
    computed,
    printed: draft.printedTotal,
    residualMinor,
    balanced: state === "pass",
    state,
  };
}
