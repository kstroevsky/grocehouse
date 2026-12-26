import { kitchenDay, dateReview, normalizeQuantity } from "@groceries/domain";
import type { DatabaseSession } from "../db/client.js";
import { loadPantry } from "../household/pantryRead.js";
import { payloadHash } from "../operationIntents.js";

export interface UsableStockLot {
  evidence: string;
  checkDate: boolean;
  useSoon: boolean;
  priorityDate?: { kind: "use_by" | "best_before"; date: string };
  lotId: string;
  productId: string;
  remaining: ReturnType<typeof normalizeQuantity>;
}

export async function loadUsableStockLots(
  db: DatabaseSession,
  householdId: string,
  productIds: readonly string[],
): Promise<UsableStockLot[]> {
  if (productIds.length === 0) return [];
  const lots = await loadPantry(db, householdId, productIds);
  const today = kitchenDay();
  return lots.flatMap<UsableStockLot>(item => {
    const { lotId, productId, remaining, unit, freshnessEventId, freshnessAssessment,
      location, openedAt, printedExpiry, effectiveExpiry } = item;
    const review = dateReview(item, today);
    if (freshnessAssessment?.assessment === "spoiled" || review === "past_use_by") return [];
    return [{
      lotId, productId,
      remaining: normalizeQuantity({ value: remaining, unit }),
      checkDate: review !== null,
      useSoon: freshnessAssessment?.assessment === "use_soon",
      ...(printedExpiry?.labelType && printedExpiry.date >= today
        ? { priorityDate: { kind: printedExpiry.labelType, date: printedExpiry.date } } : {}),
      evidence: payloadHash({ lotId, freshnessEventId, location, openedAt, printedExpiry, effectiveExpiry }),
    }];
  });
}
