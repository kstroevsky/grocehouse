import { requestJson } from "./request";
import type { PrintedLabelCommand, StockActionEvidence } from "@groceries/contracts";
import type {
  HouseholdStatistics,
  MovementItem,
  PantryItem,
  PriceHistoryItem,
  PurchaseItem,
  PurchaseDetail,
} from "./types";

export async function fetchPantry(): Promise<PantryItem[]> {
  return (await requestJson<{ pantry: PantryItem[] }>("/pantry")).pantry;
}

export async function fetchMovements(): Promise<MovementItem[]> {
  return (await requestJson<{ movements: MovementItem[] }>("/history/movements")).movements;
}

export async function fetchOlderMovements(beforeMovementId: string): Promise<{
  movements: MovementItem[];
  nextBeforeMovementId?: string;
}> {
  return requestJson(`/history/movements?before=${encodeURIComponent(beforeMovementId)}`);
}

export async function fetchLotMovements(lotId: string, beforeMovementId?: string): Promise<{
  movements: MovementItem[];
  nextBeforeMovementId?: string;
}> {
  const before = beforeMovementId ? `?before=${encodeURIComponent(beforeMovementId)}` : "";
  return requestJson(`/lots/${encodeURIComponent(lotId)}/movements${before}`);
}

export async function fetchPurchases(): Promise<PurchaseItem[]> {
  return (await requestJson<{ purchases: PurchaseItem[] }>("/history/purchases")).purchases;
}

export async function fetchPurchaseHistoryPage(beforePurchaseId?: string): Promise<{
  purchases: PurchaseItem[];
  nextBeforePurchaseId?: string;
}> {
  const before = beforePurchaseId === undefined ? "" : `?before=${encodeURIComponent(beforePurchaseId)}`;
  return requestJson(`/history/purchases/page${before}`);
}

export async function fetchPurchaseDetail(purchaseId: string): Promise<PurchaseDetail> {
  return requestJson(`/history/purchases/${encodeURIComponent(purchaseId)}`);
}

export async function fetchPrices(): Promise<PriceHistoryItem[]> {
  return (await fetchPriceHistoryPage()).prices;
}

export async function fetchPriceHistoryPage(beforePriceId?: string): Promise<{
  prices: PriceHistoryItem[];
  nextBeforePriceId?: string;
}> {
  const before = beforePriceId === undefined ? "" : `?before=${encodeURIComponent(beforePriceId)}`;
  return requestJson(`/history/prices${before}`);
}

export async function fetchOlderPrices(beforePriceId: string): Promise<{
  prices: PriceHistoryItem[];
  nextBeforePriceId?: string;
}> {
  return fetchPriceHistoryPage(beforePriceId);
}

export async function fetchHouseholdStatistics(): Promise<HouseholdStatistics> {
  return (await requestJson<{ statistics: HouseholdStatistics }>("/history/statistics")).statistics;
}

export async function stockAction(args: StockActionEvidence & {
  lotId: string;
  operationId: string;
  kind: "consume" | "discard";
  expectedRemaining?: number;
  quantity: number;
  unit: "piece" | "g" | "ml";
  eventAt?: string;
}): Promise<{ movementId: string; pantry: PantryItem[] }> {
  const result = await requestJson<{ result: { movementId: string }; pantry: PantryItem[] }>(
    `/lots/${encodeURIComponent(args.lotId)}/action`,
    {
      method: "POST",
      body: JSON.stringify({
        operationId: args.operationId,
        kind: args.kind,
        ...(args.expectedRemaining !== undefined ? { expectedRemaining: args.expectedRemaining } : {}),
        quantity: args.quantity,
        unit: args.unit,
        ...(args.reason !== undefined ? { reason: args.reason } : {}),
        ...(args.approximate !== undefined ? { approximate: args.approximate } : {}),
        ...(args.eventAt ? { eventAt: args.eventAt } : {}),
      }),
    },
  );
  return { movementId: result.result.movementId, pantry: result.pantry };
}

export async function relocateLot(args: {
  lotId: string;
  operationId: string;
  expectedRemaining: number;
  expectedLocation: string | null;
  location: string | null;
  eventAt?: string;
}): Promise<{ movementId: string; pantry: PantryItem[] }> {
  const result = await requestJson<{ result: { movementId: string }; pantry: PantryItem[] }>(
    `/lots/${encodeURIComponent(args.lotId)}/relocate`,
    {
      method: "POST",
      body: JSON.stringify({
        operationId: args.operationId,
        expectedRemaining: args.expectedRemaining,
        expectedLocation: args.expectedLocation,
        location: args.location,
        ...(args.eventAt ? { eventAt: args.eventAt } : {}),
      }),
    },
  );
  return { movementId: result.result.movementId, pantry: result.pantry };
}

export async function openLot(args: {
  lotId: string;
  operationId: string;
  eventAt?: string;
}): Promise<PantryItem[]> {
  const result = await requestJson<{ pantry: PantryItem[] }>(`/lots/${encodeURIComponent(args.lotId)}/open`, {
    method: "POST",
    body: JSON.stringify({
      operationId: args.operationId,
      ...(args.eventAt ? { eventAt: args.eventAt } : {}),
    }),
  });
  return result.pantry;
}

export async function recordPrintedExpiry(args: (
  PrintedLabelCommand | { lotId: string; date: string; source: string }
) & { operationId: string; eventAt?: string }): Promise<PantryItem[]> {
  const { lotId, operationId, eventAt, ...fields } = args;
  const typed = "labelType" in fields;
  const result = await requestJson<{ pantry: PantryItem[] }>(
    `/lots/${encodeURIComponent(lotId)}/${typed ? "printed-label" : "printed-expiry"}`,
    {
      method: "POST",
      body: JSON.stringify({ operationId, ...(typed ? { review: fields } : fields), eventAt }),
    },
  );
  return result.pantry;
}

export async function recordFreshnessAssessment(args: {
  lotId: string;
  operationId: string;
  assessment: "fresh" | "use_soon" | "spoiled";
  note?: string;
  eventAt?: string;
}): Promise<PantryItem[]> {
  const result = await requestJson<{ pantry: PantryItem[] }>(
    `/lots/${encodeURIComponent(args.lotId)}/freshness-assessment`,
    {
      method: "POST",
      body: JSON.stringify({
        operationId: args.operationId,
        assessment: args.assessment,
        ...(args.note ? { note: args.note } : {}),
        ...(args.eventAt ? { eventAt: args.eventAt } : {}),
      }),
    },
  );
  return result.pantry;
}

export async function correctStock(args: {
  lotId: string;
  operationId: string;
  expectedRemaining: number;
  correctedRemaining: number;
  unit: "piece" | "g" | "ml";
  eventAt?: string;
}): Promise<{ movementId: string; pantry: PantryItem[] }> {
  const result = await requestJson<{ result: { movementId: string }; pantry: PantryItem[] }>(
    `/lots/${encodeURIComponent(args.lotId)}/correct`,
    {
      method: "POST",
      body: JSON.stringify({
        operationId: args.operationId,
        expectedRemaining: args.expectedRemaining,
        correctedRemaining: args.correctedRemaining,
        unit: args.unit,
        ...(args.eventAt ? { eventAt: args.eventAt } : {}),
      }),
    },
  );
  return { movementId: result.result.movementId, pantry: result.pantry };
}

export async function undoMovement(movementId: string, operationId: string, eventAt?: string): Promise<PantryItem[]> {
  const result = await requestJson<{ pantry: PantryItem[] }>(`/movements/${encodeURIComponent(movementId)}/undo`, {
    method: "POST",
    body: JSON.stringify({ operationId, ...(eventAt ? { eventAt } : {}) }),
  });
  return result.pantry;
}
