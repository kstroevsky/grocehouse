import { kitchenDay, needsDateCheck, normalizeQuantity } from "@groceries/domain";
import type { DatabaseSession } from "../db/client.js";
import { loadPantry } from "../household/pantryRead.js";
import { payloadHash } from "../operationIntents.js";

export interface UsableStockLot {
  evidence: string;
  checkDate: boolean;
  useSoon: boolean;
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
  return lots.filter(item => item.freshnessAssessment?.assessment !== "spoiled")
    .map(({ lotId, productId, remaining, unit, freshnessEventId, freshnessAssessment,
      location, openedAt, printedExpiry, effectiveExpiry }) => ({
      lotId, productId,
      remaining: normalizeQuantity({ value: remaining, unit }),
      checkDate: needsDateCheck({ printedExpiry, effectiveExpiry, freshnessAssessment }, today),
      useSoon: freshnessAssessment?.assessment === "use_soon",
      evidence: payloadHash({ lotId, freshnessEventId, location, openedAt, printedExpiry, effectiveExpiry }),
    }));
}
